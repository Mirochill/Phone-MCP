import test from 'node:test';
import assert from 'node:assert/strict';
import {digest} from '../../server/src/config.js';
const {CloudOAuth}=process.env.PHONE_MCP_OAUTH_TEST_MODULE?await import(process.env.PHONE_MCP_OAUTH_TEST_MODULE):await import('../src/oauth.js');
const DAY=86400000,origin='https://phone-mcp.example.com',clientId='6845d8d4-6e90-4d3c-92cb-2ac68ff8453d',refreshToken='test_refresh_012345678901234567890123456789012345',family='test-family';
class Store {
 constructor(){this.map=new Map();this.queue=Promise.resolve();}
 async get(k){return structuredClone(this.map.get(k));}async put(k,v){this.map.set(k,structuredClone(v));}async delete(k){for(const x of Array.isArray(k)?k:[k])this.map.delete(x);}async list({prefix='',limit=999}={}){return new Map([...this.map].filter(([k])=>k.startsWith(prefix)).slice(0,limit));}
 async transaction(fn){let release;const before=this.queue;this.queue=new Promise(r=>release=r);await before;try{return await fn(this);}finally{release();}}
}
async function fixture({metadata='expired',grantExpires=Date.now()+14*DAY,revoked=false,familyExpires=Date.now()+15*DAY,scopes=['phone.read','phone.write']}={}){
 const store=new Store(),oauth=new CloudOAuth(store,{PUBLIC_URL:origin,ADMIN_PASSWORD:'test_admin_password_01234567890123456789'});
 if(metadata!=='missing')await store.put('client:'+clientId,{client_id:clientId,client_name:'Test retained registration',redirect_uris:['https://chatgpt.com/connector_platform/oauth/callback'],token_endpoint_auth_method:'none',expires:Date.now()+(metadata==='expired'?-1:5)*DAY});
 await store.put('refresh:'+digest(refreshToken),{clientId,scopes,family,expires:grantExpires});await store.put('family:'+family,{revoked,expires:familyExpires});
 const refresh=async(extra={})=>{const payload={grant_type:'refresh_token',client_id:clientId,refresh_token:refreshToken,...extra};return oauth.route(new Request(origin+'/token',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)}),payload);};return {store,oauth,refresh};
}
for(const metadata of ['expired','missing','active'])test('valid refresh survives '+metadata+' client metadata and retains the exact authorization',async()=>{
 const f=await fixture({metadata});const r=await f.refresh();assert.equal(r.status,200);const tokens=await r.json();assert.equal(tokens.scope,'phone.read phone.write');const c=await f.store.get('client:'+clientId),renewal=await f.store.get('refresh:'+digest(tokens.refresh_token));assert.ok(c.expires>renewal.expires);assert.equal(c.client_id,clientId);assert.deepEqual(c.redirect_uris,metadata==='missing'?[]:['https://chatgpt.com/connector_platform/oauth/callback']);assert.equal(await f.store.get('refresh:'+digest(refreshToken)),undefined);
 const replay=await f.refresh();assert.equal(replay.status,400);const grant=await f.oauth.authenticate(new Request(origin+'/mcp',{headers:{Authorization:'Bearer '+tokens.access_token}}));assert.equal(grant.clientId,clientId);assert.deepEqual(grant.scopes,['phone.read','phone.write']);
});
for(const [name,opts,extra]of [
 ['expired refresh token',{metadata:'missing',grantExpires:Date.now()-DAY},{}],
 ['revoked family',{metadata:'missing',revoked:true},{}],
 ['expired family',{metadata:'missing',familyExpires:Date.now()-DAY},{}],
 ['wrong client',{metadata:'missing'},{client_id:'another-client'}],
 ['unknown refresh token',{metadata:'missing'},{refresh_token:'unknown_refresh_01234567890123456789'}],
 ['scope escalation',{metadata:'missing',scopes:['phone.read']},{scope:'phone.read phone.write'}],
 ['wrong resource',{metadata:'missing'},{resource:'https://untrusted.example/mcp'}]
])test('legacy recovery refuses '+name+' without creating a registration or token',async()=>{
 const f=await fixture(opts),before=new Map([...(await f.store.list())].filter(([k])=>!k.startsWith('limit:')));const r=await f.refresh(extra);assert.equal(r.status,400);assert.equal(await f.store.get('client:'+clientId),undefined);assert.deepEqual(new Map([...(await f.store.list())].filter(([k])=>!k.startsWith('limit:'))),before);
});
test('two concurrent legacy refreshes rotate once without replay or duplicate grant',async()=>{const f=await fixture({metadata:'missing'});const r=await Promise.all([f.refresh(),f.refresh()]);assert.deepEqual(r.map(x=>x.status).sort(),[200,400]);assert.equal((await f.store.list({prefix:'access:'})).size,1);assert.equal((await f.store.list({prefix:'refresh:'})).size,1);});
test('initial issuance renews client registration beyond its new refresh lifetime and preserves redirects',async()=>{const f=await fixture({metadata:'active'});const tokens=await f.store.transaction(tx=>f.oauth.issue(tx,{clientId,family,scopes:['phone.read']}));const c=await f.store.get('client:'+clientId),rt=await f.store.get('refresh:'+digest(tokens.refresh_token));assert.ok(c.expires>rt.expires);assert.equal(c.client_name,'Test retained registration');assert.deepEqual(c.redirect_uris,['https://chatgpt.com/connector_platform/oauth/callback']);});
test('lost metadata recovery never invents an authorization callback',async()=>{const f=await fixture({metadata:'missing'});const r=await f.refresh();assert.equal(r.status,200);const q=new URLSearchParams({client_id:clientId,redirect_uri:'https://untrusted.example/callback',response_type:'code',code_challenge_method:'S256',code_challenge:'x'.repeat(43)});const denied=await f.oauth.route(new Request(origin+'/authorize?'+q));assert.equal(denied.status,400);});
test('revocation still disables tokens issued by a recovered registration',async()=>{const f=await fixture({metadata:'missing'});const issued=await f.refresh();assert.equal(issued.status,200);const tokens=await issued.json();const payload={client_id:clientId,token:tokens.refresh_token};await f.oauth.route(new Request(origin+'/revoke',{method:'POST'}),payload);assert.equal(await f.oauth.authenticate(new Request(origin+'/mcp',{headers:{Authorization:'Bearer '+tokens.access_token}})),null);const rt=await f.refresh({refresh_token:tokens.refresh_token});assert.equal(rt.status,400);});