// Same-origin backend for SÖ Live. Google tokens never leave this Worker.
import {ledger,markDeleted,markUpdated} from './reservations.mjs';
import {makeMcpActions} from './mcp-actions.mjs';
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';
const SESSION = '__Host-so_live_session', STATE = '__Host-so_live_oauth', MCP_RETURN = '__Host-so_live_mcp_return';
const TTL = 30 * 86400, FLOW_TTL = 600;
const enc = new TextEncoder(), dec = new TextDecoder();
const b64 = bytes => btoa(String.fromCharCode(...bytes)).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
const unb64 = str => Uint8Array.from(atob(str.replace(/-/g,'+').replace(/_/g,'/')), c=>c.charCodeAt(0));
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const hash = async value => b64(new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(value))));
const epoch = () => Math.floor(Date.now()/1000);
const cookie = (name,value,age) => name+'='+value+'; Path=/; Max-Age='+age+'; HttpOnly; Secure; SameSite=Lax';
const readCookie = (req,name) => (req.headers.get('Cookie')||'').split(';').map(x=>x.trim()).find(x=>x.startsWith(name+'='))?.slice(name.length+1)||'';
const safeHeaders = {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'};
const json = (value,status=200,headers={}) => new Response(JSON.stringify(value),{status,headers:{...safeHeaders,'Content-Type':'application/json; charset=utf-8',...headers}});
const problem = (message,status=400) => json({error:{message}},status);
const redirect = (location,clearState=false) => {const headers=new Headers({...safeHeaders,Location:location});if(clearState)headers.append('Set-Cookie',cookie(STATE,'',0));return new Response(null,{status:303,headers});};
const isKey = x => /^[A-Za-z0-9_-]{43}$/.test(x);
async function key(env){
  const bytes=unb64(env.TOKEN_ENCRYPTION_KEY||'');
  if(bytes.length!==32)throw Error('Missing token encryption key');
  return crypto.subtle.importKey('raw',bytes,'AES-GCM',false,['encrypt','decrypt']);
}
async function seal(env, value, id){
  const iv=crypto.getRandomValues(new Uint8Array(12));
  const ciphertext=await crypto.subtle.encrypt({name:'AES-GCM',iv,additionalData:enc.encode(id)},await key(env),enc.encode(JSON.stringify(value)));
  return b64(iv)+'.'+b64(new Uint8Array(ciphertext));
}
async function open(env,value,id){
  const [iv,data]=value.split('.');
  return JSON.parse(dec.decode(await crypto.subtle.decrypt({name:'AES-GCM',iv:unb64(iv),additionalData:enc.encode(id)},await key(env),unb64(data))));
}
class TokenTransportError extends Error {
  constructor(code){super(code);this.code=code;}
}
async function googleToken(env,params){
  const body=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID.trim(),client_secret:env.GOOGLE_CLIENT_SECRET.trim(),...params}).toString();
  let res;
  try{
    // Send a literal form-encoded string and reject redirects without forwarding credentials.
    res=await fetch('https://oauth2.googleapis.com/token',{method:'POST',headers:{'Content-Type':'application/x-www-form-urlencoded','Accept':'application/json'},body,redirect:'manual',signal:AbortSignal.timeout(20000)});
  }catch(e){
    throw new TokenTransportError(e?.name==='TimeoutError'||e?.name==='AbortError'?'token_timeout':'token_network');
  }
  if(res.status>=300&&res.status<400)throw new TokenTransportError('token_redirect');
  let data;
  try{data=await res.json();}catch{throw new TokenTransportError('token_non_json_'+res.status);}
  if(!data||typeof data!=='object')throw new TokenTransportError('token_invalid_response');
  return {ok:res.ok,data};
}
// Only called with the ID token received directly from the fixed HTTPS Google
// token endpoint (never a browser-supplied JWT). OIDC Core 3.1.3.7 permits
// TLS server validation in this direct code exchange in place of signature checking.
export async function directGoogleIdentity(idToken,clientId,nonce,accessToken){
  if(typeof idToken!=='string'||idToken.length>16000)throw Error('Missing ID token');
  const parts=idToken.split('.');
  if(parts.length!==3||parts.some(p=>!p||!/^[A-Za-z0-9_-]+$/.test(p)))throw Error('Invalid ID token');
  const header=JSON.parse(dec.decode(unb64(parts[0]))),p=JSON.parse(dec.decode(unb64(parts[1])));
  if(header.alg!=='RS256'||!['https://accounts.google.com','accounts.google.com'].includes(p.iss)||
    p.aud!==clientId||(p.azp!==undefined&&p.azp!==clientId)||typeof p.sub!=='string'||!p.sub||
    !Number.isFinite(p.exp)||p.exp<=epoch()||!Number.isFinite(p.iat)||p.iat>epoch()+60||p.nonce!==nonce)throw Error('Invalid ID token claims');
  if(p.at_hash!==undefined){
    const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',enc.encode(accessToken)));
    if(p.at_hash!==b64(digest.slice(0,16)))throw Error('Access token binding mismatch');
  }
  return p;
}
class GoogleApiError extends Error{
  constructor(code){super(code);this.code=code;}
}
async function googleFetch(url,init={}){
  let res;
  try{res=await fetch(url,{...init,method:init.method||'GET',headers:{Accept:'application/json',...init.headers},redirect:'manual',signal:AbortSignal.timeout(30000)});}
  catch(e){throw new GoogleApiError(e?.name==='TimeoutError'||e?.name==='AbortError'?'timeout':'network');}
  if(res.status>=300&&res.status<400)throw new GoogleApiError('redirect');
  return res;
}
async function bearerJson(url,token){
  const res=await googleFetch(url,{headers:{Authorization:'Bearer '+token}});
  if(!res.ok)throw new GoogleApiError('http_'+res.status);
  try{return await res.json();}catch{throw new GoogleApiError('non_json');}
}
function sameOrigin(req,url){
  return req.headers.get('X-SO-Live')==='1' &&
    (!req.headers.has('Origin') || req.headers.get('Origin')===url.origin) &&
    (req.headers.get('Sec-Fetch-Site')||'same-origin')==='same-origin' &&
    (req.method==='GET'||req.headers.get('Origin')===url.origin);
}
function configured(env,url){
  return !!(env.DB&&env.GOOGLE_CLIENT_ID&&env.GOOGLE_CLIENT_SECRET&&env.OWNER_EMAIL&&env.TOKEN_ENCRYPTION_KEY&&env.GOOGLE_REDIRECT_URI===url.origin+'/auth/callback');
}
async function start(req,env){
  const state=random(), verifier=random(), digest=await hash(state);
  await env.DB.batch([
    env.DB.prepare('DELETE FROM oauth_flows WHERE expires_at <= ?').bind(epoch()),
    env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(epoch()),
    env.DB.prepare('INSERT INTO oauth_flows(id,verifier,expires_at) VALUES(?,?,?)').bind(digest,verifier,epoch()+FLOW_TTL)
  ]);
  const url=new URL('https://accounts.google.com/o/oauth2/v2/auth');
  url.search=new URLSearchParams({client_id:env.GOOGLE_CLIENT_ID,redirect_uri:env.GOOGLE_REDIRECT_URI,response_type:'code',scope:'openid email '+SCOPE,access_type:'offline',prompt:'consent',state,nonce:await hash('oidc:'+verifier),code_challenge:await hash(verifier),code_challenge_method:'S256'}).toString();
  return json({url:url.href},200,{'Set-Cookie':cookie(STATE,state,FLOW_TTL)});
}
async function callback(req,env,url){
  // Diagnostic codes contain no authorization codes, tokens, email addresses or other credentials.
  const fail=reason=>redirect('/?auth='+reason,true);
  const state=url.searchParams.get('state')||'', code=url.searchParams.get('code');
  if(url.searchParams.has('error'))return fail(url.searchParams.get('error')==='access_denied'?'consent_denied':'google_error');
  if(!isKey(state)||!code)return fail('callback_invalid');
  if(state!==readCookie(req,STATE))return fail('state_cookie');
  let stage='flow';
  try{
    const digest=await hash(state);
    const flow=await env.DB.prepare('DELETE FROM oauth_flows WHERE id=? AND expires_at>? RETURNING verifier').bind(digest,epoch()).first();
    if(!flow)return fail('flow_expired');
    stage='token';
    const {ok,data}=await googleToken(env,{grant_type:'authorization_code',code,code_verifier:flow.verifier,redirect_uri:env.GOOGLE_REDIRECT_URI});
    if(!ok)return fail(['invalid_client','invalid_grant','redirect_uri_mismatch','unauthorized_client','invalid_scope'].includes(data.error)?'token_'+data.error:'token_rejected');
    if(!data.access_token)return fail('token_missing');
    if(!data.refresh_token)return fail('refresh_missing');
    if(!String(data.scope||'').split(' ').includes(SCOPE))return fail('scope_missing');
    stage='identity';
    const user=await directGoogleIdentity(data.id_token,env.GOOGLE_CLIENT_ID.trim(),await hash('oidc:'+flow.verifier),data.access_token);
    if(user.email_verified!==true||typeof user.email!=='string'||user.email.toLowerCase()!==env.OWNER_EMAIL.trim().toLowerCase())return fail('denied');
    stage='youtube';
    const channels=await bearerJson('https://www.googleapis.com/youtube/v3/channels?part=id,snippet&mine=true',data.access_token);
    if(channels.items?.length!==1||!channels.items[0].id)return fail('channel');
    const channel={id:channels.items[0].id,title:channels.items[0].snippet?.title||channels.items[0].id};
    stage='encryption';
    const sid=random(), id=await hash(sid), expires=epoch()+TTL;
    const tokens={refresh:data.refresh_token,access:data.access_token,accessExpires:epoch()+Number(data.expires_in||0),channel};
    const encrypted=await seal(env,tokens,id);
    stage='session_store';
    const old=readCookie(req,SESSION);
    const queries=[env.DB.prepare('INSERT INTO sessions(id,encrypted,expires_at) VALUES(?,?,?)').bind(id,encrypted,expires)];
    if(isKey(old))queries.push(env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(await hash(old)));
    await env.DB.batch(queries);
    let next='/';
    const returnCookie=readCookie(req,MCP_RETURN);
    try {
      const split=returnCookie.indexOf('.'),savedState=returnCookie.slice(0,split),encoded=returnCookie.slice(split+1);
      const dest=new URL(decodeURIComponent(encoded),url.origin);
      if(savedState===state&&dest.origin===url.origin&&(dest.pathname==='/oauth/authorize'||(dest.pathname==='/api/site-bridge/connect'&&!dest.search)))next=dest.pathname+dest.search;
    }catch{}
    const response=redirect(next,true);
    response.headers.append('Set-Cookie',cookie(MCP_RETURN,'',0));
    response.headers.append('Set-Cookie',cookie(SESSION,sid,TTL));
    return response;
  }catch(e){return fail(stage==='token'&&e instanceof TokenTransportError?e.code:stage==='youtube'&&e instanceof GoogleApiError?'youtube_'+e.code:stage+'_error');}
}
async function load(req,env){
  const sid=readCookie(req,SESSION);
  if(!isKey(sid))return null;
  return loadById(env,await hash(sid));
}
async function loadById(env,id){
  if(!isKey(id))return null;
  const row=await env.DB.prepare('SELECT encrypted,expires_at FROM sessions WHERE id=? AND expires_at>?').bind(id,epoch()).first();
  if(!row)return null;
  const value=await open(env,row.encrypted,id);
  return {id,row,value};
}
async function access(env,s){
  if(s.value.access&&s.value.accessExpires>epoch()+90)return s.value.access;
  const {ok,data}=await googleToken(env,{grant_type:'refresh_token',refresh_token:s.value.refresh});
  if(!ok||!data.access_token){
    if(data.error==='invalid_grant'){await env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(s.id).run();return null;}
    throw Error('Google refresh temporarily failed');
  }
  const next={...s.value,access:data.access_token,refresh:data.refresh_token||s.value.refresh,accessExpires:epoch()+Number(data.expires_in||0)};
  // Do not restore a deleted or changed session after a concurrent request.
  const result=await env.DB.prepare('UPDATE sessions SET encrypted=? WHERE id=? AND encrypted=? AND expires_at>?').bind(await seal(env,next,s.id),s.id,s.row.encrypted,epoch()).run();
  if(!result.meta.changes)throw Error('Session changed; try again');
  return next.access;
}
export function youtubeTarget(path,method,search){
  const p=new URLSearchParams(search), names=[...p.keys()];
  const allowed=(keys)=>names.every(k=>keys.includes(k))&&new Set(names).size===names.length;
  const video=x=>/^[\w-]{11}$/.test(x||'');
  if(path==='/api/youtube/liveBroadcasts'){
    const part=p.get('part');
    if(method==='GET'){
      if(!allowed(['part','id','mine','broadcastType','maxResults','pageToken'])||part!=='id,snippet,status')return null;
      if(p.has('id')?(!video(p.get('id'))||names.length!==2):p.get('mine')!=='true'||p.get('broadcastType')!=='all'||p.get('maxResults')!=='50')return null;
    }else if(method==='POST'){if(!allowed(['part'])||part!=='snippet,status,contentDetails')return null;}
    else if(method==='PUT'){if(!allowed(['part'])||part!=='snippet,status')return null;}
    else if(method==='DELETE'){if(!allowed(['id'])||!video(p.get('id')))return null;}
    else return null;
    return 'https://www.googleapis.com/youtube/v3/liveBroadcasts?'+p;
  }
  if(path==='/api/youtube/thumbnails'&&method==='POST'&&allowed(['uploadType','videoId'])&&p.get('uploadType')==='media'&&video(p.get('videoId')))return 'https://www.googleapis.com/upload/youtube/v3/thumbnails/set?'+p;
  return null;
}
// Test deployment can mutate only private reservations created in its own ledger.
export const TEST_PREFIX='【SÖ Liveテスト】';
export function privateTestBody(body){return body?.status?.privacyStatus==='private'&&typeof body?.snippet?.title==='string'&&body.snippet.title.startsWith(TEST_PREFIX);}
async function verifyWaitingVideo(env,s,token,id,testOnly){
  if(!/^[\w-]{11}$/.test(id||''))return false;
  if(testOnly){
    const row=await env.DB.prepare("SELECT video_id FROM reservation_requests WHERE channel_id=? AND video_id=? AND state='created' AND title LIKE ?").bind(s.value.channel.id,id,TEST_PREFIX+'%').first();
    if(!row)return false;
  }
  const data=await bearerJson('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&id='+id,token);
  const b=data.items?.[0];
  return b?.id===id&&b.snippet?.channelId===s.value.channel.id&&['created','ready'].includes(b.status?.lifeCycleStatus)&&(!testOnly||privateTestBody(b));
}
async function proxy(req,env,url,s){
  const target=youtubeTarget(url.pathname,req.method,url.search);
  if(!target)return problem('未対応の操作です',404);
  const contentType=req.headers.get('Content-Type')||'';
  let body;
  if(['POST','PUT'].includes(req.method)){
    const image=url.pathname.endsWith('/thumbnails'),limit=image?2*1024*1024:64*1024;
    if(image?!['image/jpeg','image/png'].includes(contentType):contentType!=='application/json')return problem('不正なデータ形式');
    if(Number(req.headers.get('Content-Length')||0)>limit)return problem('データが大きすぎます',413);
    const reader=req.body?.getReader();if(!reader)return problem('入力がありません');
    const chunks=[];let size=0;
    for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>limit){await reader.cancel();return problem('データが大きすぎます',413);}chunks.push(value);}
    body=new Uint8Array(size);let offset=0;for(const chunk of chunks){body.set(chunk,offset);offset+=chunk.length;}
  }
  const token=await access(env,s);
  if(!token)return problem('Googleへの再接続が必要です',401);
  if(req.method!=='GET'){
    const testOnly=env.TEST_ONLY==='1';
    let id=url.searchParams.get('id')||url.searchParams.get('videoId');
    if(req.method==='PUT'){
      let value;try{value=JSON.parse(dec.decode(body));}catch{return problem('入力形式が不正です');}
      if(testOnly&&!privateTestBody(value))return problem('検証版では非公開の【SÖ Liveテスト】予約のみ変更できます',403);
      id=value.id;
    }
    if(!await verifyWaitingVideo(env,s,token,id,testOnly))return problem(testOnly?'検証版ではこのアプリで作成した非公開テスト予約のみ変更できます':'接続先チャンネルの配信待機中の予約のみ変更できます',403);
  }
  // Restrict the destination; do not allow arbitrary proxy URLs or automatic retries of writes.
  const response=await googleFetch(target,{method:req.method,headers:{Authorization:'Bearer '+token,...(body?{'Content-Type':contentType}:{})},body});
  if(response.status===401){
    // No automatic replay; discard the cached access token only.
    const next={...s.value,accessExpires:0};
    await env.DB.prepare('UPDATE sessions SET encrypted=? WHERE id=? AND encrypted=?').bind(await seal(env,next,s.id),s.id,s.row.encrypted).run();
  }
  if(response.ok&&url.pathname==='/api/youtube/liveBroadcasts'){
    if(req.method==='DELETE')await markDeleted(env.DB,s.value.channel.id,url.searchParams.get('id'));
    if(req.method==='PUT')await markUpdated(env.DB,s.value.channel.id,await response.clone().json());
  }
  return new Response(response.body,{status:response.status,headers:{...safeHeaders,'Content-Type':'application/json; charset=utf-8'}});
}
// MCP's OAuth grant is bound to the existing authenticated browser session's
// hashed ID; a browser logout or expired/revoked Google session disables it.
export async function mcpSession(req,env){
  if(!configured(env,new URL(req.url)))return null;
  const s=await load(req,env);
  if(!s||!await access(env,s))return null;
  return {id:s.id,channel:s.value.channel};
}
export async function mcpLogin(req,env){
  const url=new URL(req.url);
  if(!configured(env,url)||req.method!=='POST'||req.headers.get('Origin')!==url.origin)return problem('許可されていないアクセス',403);
  if(Number(req.headers.get('Content-Length')||0)>8000)return problem('不正な入力',400);
  const form=new URLSearchParams(await req.text()),dest=new URL(form.get('return')||'/',url.origin);
  if(dest.origin!==url.origin||dest.pathname!=='/oauth/authorize'||encodeURIComponent(dest.pathname+dest.search).length>3400)return problem('不正な認証先',400);
  return beginMcpLogin(req,env,dest);
}
// Only called after the relevant browser form's origin/CSRF validation.
async function beginMcpLogin(req,env,dest){
  const response=await start(req,env),auth=new URL((await response.json()).url);
  const headers=new Headers({...safeHeaders,Location:auth.href});
  headers.append('Set-Cookie',response.headers.get('Set-Cookie'));
  headers.append('Set-Cookie',cookie(MCP_RETURN,auth.searchParams.get('state')+'.'+encodeURIComponent(dest.pathname+dest.search),FLOW_TTL));
  return new Response(null,{status:303,headers});
}
export async function mcpDispatch(req,env,sessionId){
  const url=new URL(req.url);
  if(!configured(env,url))return problem('認証設定が完了していません',503);
  try{
    const s=await loadById(env,sessionId);
    if(!s)return problem('Googleへの再接続が必要です',401);
    if(req.method!=='GET'&&env.MCP_WRITE_ENABLED!=='1')return problem('ChatGPTからの変更は未有効化です',403);
    if(url.pathname==='/api/reservations/create'&&req.method==='POST'){
      const token=await access(env,s);if(!token)return problem('Googleへの再接続が必要です',401);
      return ledger(req,env.DB,s.value.channel.id,(target,init)=>googleFetch(target,{...init,headers:{...init.headers,Authorization:'Bearer '+token}}),env.TEST_ONLY==='1');
    }
    if(url.pathname==='/api/youtube/liveBroadcasts'&&['GET','PUT','DELETE'].includes(req.method))return await proxy(req,env,url,s);
    return problem('未対応の操作です',404);
  }catch{return problem('認証または通信処理に失敗しました。時間をおいて再試行してください',503);}
}
// Mobile Site bridge: fixed owner-private client, explicit browser approval,
// independent secret, live session binding, and separately approved title/time updates.
const BRIDGE='/api/site-bridge/';
const BRIDGE_ID='so-live-owner-site-v1';
const BRIDGE_UPDATE_ID='so-live-owner-site-update-v1';
const BRIDGE_MANAGE_ID='so-live-owner-site-manage-v1';
const BRIDGE_CSRF='__Host-so_live_bridge_csrf';
const bridgeEscape=x=>String(x).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
function bridgePage(body,status=200,csrf){
  return new Response('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>SÖ Live × ChatGPT</title><style>body{font:16px system-ui;max-width:440px;margin:36px auto;padding:0 20px;color:#172b3a;line-height:1.65}button,a{font:inherit}button{width:100%;padding:14px;border:1px solid #a4b3be;border-radius:12px;background:#18364a;color:#fff;margin:8px 0}button.secondary{background:white;color:#172b3a}</style><h1>SÖ Live × ChatGPT</h1>'+body+'</html>',{status,headers:{...safeHeaders,'Referrer-Policy':'same-origin',...(csrf?{'Set-Cookie':cookie(BRIDGE_CSRF,csrf,FLOW_TTL).replace('SameSite=Lax','SameSite=Strict')} : {}),'Content-Type':'text/html; charset=utf-8','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://accounts.google.com"}});
}
const bridgeRetry=(message,status=403)=>bridgePage('<p>'+bridgeEscape(message)+'</p><p><a href="'+BRIDGE+'connect">連携画面を開き直す</a></p>',status);
const bridgeCsrfInput=csrf=>'<input type="hidden" name="csrf" value="'+csrf+'">';
async function bridgeFormVerified(req,url){
  if(req.method!=='POST')return false;
  const origin=req.headers.get('Origin'),fetchSite=req.headers.get('Sec-Fetch-Site');
  // Safari can omit Origin or send "null" under privacy/referrer settings.
  // Reject a known foreign origin. Always require the unpredictable first-party
  // form token AND its host-only, HttpOnly, SameSite=Strict cookie.
  if((origin&&origin!=='null'&&origin!==url.origin)||(fetchSite&&fetchSite!=='same-origin'&&fetchSite!=='none'))return false;
  if(!/^application\/x-www-form-urlencoded(?:;|$)/i.test(req.headers.get('Content-Type')||'')||Number(req.headers.get('Content-Length')||0)>8000)return false;
  const token=readCookie(req,BRIDGE_CSRF);
  if(!isKey(token))return false;
  const body=await req.text();
  if(body.length>8000)return false;
  const form=new URLSearchParams(body);
  return form.getAll('csrf').length===1&&form.get('csrf')===token&&[...form.keys()].every(k=>k==='csrf');
}
function clearBridgeCsrf(response){
  response.headers.append('Set-Cookie',cookie(BRIDGE_CSRF,'',0).replace('SameSite=Lax','SameSite=Strict'));
  return response;
}
async function bridgeAuthorized(req,env){
  const secret=env.SITE_BRIDGE_SECRET, bearer=req.headers.get('Authorization')||'';
  if(typeof secret!=='string'||!(/^[a-f0-9]{64}$/).test(secret)||!/^Bearer [a-f0-9]{64}$/.test(bearer))return false;
  // HMAC verification avoids a variable-time comparison of the secret.
  const signing=await crypto.subtle.importKey('raw',enc.encode(secret),{name:'HMAC',hash:'SHA-256'},false,['sign','verify']);
  const supplied=await crypto.subtle.importKey('raw',enc.encode(bearer.slice(7)),{name:'HMAC',hash:'SHA-256'},false,['sign']);
  const data=enc.encode('so-live-site-bridge-v1');
  return crypto.subtle.verify('HMAC',signing,await crypto.subtle.sign('HMAC',supplied,data),data);
}
function validBridgeDate(date){
  if(!/^\d{4}-\d\d-\d\d$/.test(date))return false;
  const d=new Date(date+'T00:00:00Z');return Number.isFinite(d.getTime())&&d.toISOString().slice(0,10)===date;
}
// A separate grant does not upgrade existing read-only consent. Bind plans to
// its generation so they are invalidated on revoke, relink, or reapproval.
const bridgeLink=(env,id)=>env.DB.prepare('SELECT session_id,linked_at FROM site_bridge_links WHERE id=?').bind(id).first();
async function updateGrant(env,s){
  const [read,write]=await Promise.all([bridgeLink(env,BRIDGE_ID),bridgeLink(env,BRIDGE_UPDATE_ID)]);
  return read?.session_id===s.id&&write?.session_id===s.id?write:null;
}
async function manageGrant(env,s){
  const [read,write]=await Promise.all([bridgeLink(env,BRIDGE_ID),bridgeLink(env,BRIDGE_MANAGE_ID)]);
  return read?.session_id===s.id&&write?.session_id===s.id?write:null;
}
async function limitedBridgeJson(req,limit=196608){
  if(req.headers.get('Content-Type')?.split(';')[0].trim()!=='application/json'||Number(req.headers.get('Content-Length')||0)>limit)throw Error('invalid');
  const r=req.body?.getReader();if(!r)throw Error('invalid');
  let size=0,text='';const decoder=new TextDecoder();
  for(;;){const {done,value}=await r.read();if(done)break;size+=value.byteLength;if(size>limit){await r.cancel();throw Error('invalid');}text+=decoder.decode(value,{stream:true});}
  return JSON.parse(text+decoder.decode());
}
const objectOnly=x=>x&&typeof x==='object'&&!Array.isArray(x);
const exactFields=(x,allowed)=>objectOnly(x)&&Object.keys(x).every(k=>allowed.includes(k));
const bridgeVideoId=v=>typeof v==='string'&&/^[\w-]{11}$/.test(v);
const bridgeTitle=v=>typeof v==='string'&&v.trim().length>=1&&v.trim().length<=100;
const bridgeStart=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?\+09:00$/.test(v)&&Number.isFinite(Date.parse(v))&&Date.parse(v)>Date.now()&&new Date(Date.parse(v)+32400000).toISOString().slice(0,16)===v.slice(0,16);
function validBridgeChanges(input){
  return exactFields(input,['changes','thumbnail'])&&Array.isArray(input.changes)&&input.changes.length>=1&&input.changes.length<=10&&(input.thumbnail===undefined||input.changes.every(c=>c?.action==='create')&&exactFields(input.thumbnail,['mime','base64'])&&['image/jpeg','image/png'].includes(input.thumbnail.mime)&&typeof input.thumbnail.base64==='string'&&input.thumbnail.base64.length<=700000)&&input.changes.every(c=>{
    if(!objectOnly(c))return false;
    if(c.action==='update')return exactFields(c,['action','id','title','scheduledStartTime'])&&bridgeVideoId(c.id)&&(c.title!==undefined||c.scheduledStartTime!==undefined)&&(c.title===undefined||bridgeTitle(c.title))&&(c.scheduledStartTime===undefined||bridgeStart(c.scheduledStartTime));
    if(c.action==='delete')return exactFields(c,['action','id'])&&bridgeVideoId(c.id);
    if(c.action==='create')return exactFields(c,['action','title','scheduledStartTime','privacy','description'])&&bridgeTitle(c.title)&&bridgeStart(c.scheduledStartTime)&&['public','unlisted','private'].includes(c.privacy)&&(c.description===undefined||typeof c.description==='string'&&c.description.length<=4900);
    return false;
  });
}
async function bridgeUpdate(req,env,url,operation){
  if(req.method!=='POST')return problem('POSTのみ対応しています',405);
  if(!await bridgeAuthorized(req,env))return problem('許可されていないアクセス',401);
  if(env.TEST_ONLY==='1')return problem('検証環境では無効です',403);
  if(url.search)return problem('不正なリクエストです',400);
  let args;try{args=await limitedBridgeJson(req,operation==='preview'?950000:196608);}catch{return problem('入力形式が不正です',400);}
  if(operation==='preview'&&!validBridgeChanges(args))return problem('1〜10件の作成・更新・削除を正しい形式で指定してください。時刻は+09:00付き、作成時は公開設定が必須です。',400);
  if(operation==='apply'&&(!exactFields(args,['planId','confirmed'])||args.confirmed!==true||typeof args.planId!=='string'||!/^[-a-f0-9]{36}$/.test(args.planId)))return problem('変更プレビューを確認したうえで承認してください',400);
  const link=await bridgeLink(env,BRIDGE_ID),s=link?await loadById(env,link.session_id):null;
  if(!s)return json({connected:false,code:'needs_connection'},401);
  const [edit,manage]=await Promise.all([updateGrant(env,s),manageGrant(env,s)]);
  const permission=(code,message)=>json({code,message},403);
  if(operation==='preview'&&args.changes.some(c=>c.action==='update')&&!edit)return permission('needs_update_permission','SÖ Liveでタイトル・開始時刻の編集連携を許可してください。');
  if(operation==='preview'&&args.changes.some(c=>c.action!=='update')&&!manage)return permission('needs_manage_permission','SÖ Liveで新規作成・削除の連携を許可してください。');
  if(!edit&&!manage)return permission('needs_update_permission','SÖ Liveで編集・作成・削除の連携を許可してください。');
  // Grant generations are part of the plan key; changing any grant invalidates old plans.
  const active=async()=>{const [e,m]=await Promise.all([updateGrant(env,s),manageGrant(env,s)]);return e?.linked_at===edit?.linked_at&&m?.linked_at===manage?.linked_at&&!!await loadById(env,s.id);};
  const actions=makeMcpActions({db:env.DB,origin:url.origin,sid:'site-manage:'+s.id+':'+(edit?.linked_at||'none')+':'+(manage?.linked_at||'none'),channel:s.value.channel.id,writesEnabled:true,
    dispatch:async r=>{
      const target=new URL(r.url);
      if(target.origin!==url.origin||!await active())return problem('許可されていない操作です',403);
      if(r.method!=='GET'&&operation!=='apply')return problem('プレビューでは変更を行いません',403);
      const current=await loadById(env,s.id);
      if(!current)return problem('接続が解除されました',401);
      if(target.pathname==='/api/youtube/liveBroadcasts'&&(r.method==='GET'||r.method==='PUT'&&edit||r.method==='DELETE'&&manage))return proxy(r,env,target,current);
      if(target.pathname==='/api/youtube/thumbnails'&&r.method==='POST'&&manage)return proxy(r,env,target,current);
      if(target.pathname==='/api/reservations/create'&&r.method==='POST'&&manage){
        const token=await access(env,current);if(!token)return problem('Googleへの再接続が必要です',401);
        if(!await active())return problem('連携が解除されました',403);
        // Use the existing shared ledger and duplicate/unknown-write locks.
        return ledger(r,env.DB,current.value.channel.id,(target,init)=>googleFetch(target,{...init,headers:{...init.headers,Authorization:'Bearer '+token}}),false);
      }
      return problem('許可されていない操作です',403);
    },checkLiveDuplicates:true,allowThumbnail:true});
  try{
    if(operation==='preview'){
      const plan=await actions.preview(args);
      if(!await active())return problem('編集連携が解除されました',403);
      return json(plan);
    }
    return json(await actions.apply(args));
  }catch{return json({code:operation==='preview'?'preview_failed':'apply_unconfirmed',message:operation==='preview'?'対象の予約・開始時刻・接続状態を確認してください。':'変更を確認できませんでした。一覧を再取得してください。同じプレビューを再送しないでください。'},409);}
}
async function bridge(req,env,url){
  if(url.pathname===BRIDGE+'preview')return bridgeUpdate(req,env,url,'preview');
  if(url.pathname===BRIDGE+'apply')return bridgeUpdate(req,env,url,'apply');
  if(url.pathname===BRIDGE+'reservations'){
    if(req.method!=='GET')return problem('閲覧専用です',405);
    if(!await bridgeAuthorized(req,env))return problem('許可されていないアクセス',401);
    const date=url.searchParams.get('date')||new Date(Date.now()+9*3600000).toISOString().slice(0,10);
    const query=url.searchParams.get('query')||'';
    if(!validBridgeDate(date)||query.length>100||[...url.searchParams.keys()].some(k=>!['date','query'].includes(k))||new Set(url.searchParams.keys()).size!==[...url.searchParams.keys()].length)return problem('日付または検索条件が不正です',400);
    const link=await env.DB.prepare('SELECT session_id FROM site_bridge_links WHERE id=?').bind(BRIDGE_ID).first();
    const s=link?await loadById(env,link.session_id):null;
    if(!s)return json({connected:false,code:'needs_connection'},401);
    const actions=makeMcpActions({db:env.DB,origin:url.origin,sid:s.id,channel:s.value.channel.id,writesEnabled:false,
      dispatch:async r=>{
        // Recheck the link before each request so revocation stops subsequent pages.
        const active=await env.DB.prepare('SELECT session_id FROM site_bridge_links WHERE id=?').bind(BRIDGE_ID).first();
        if(active?.session_id!==s.id||r.method!=='GET')return problem('接続が解除されました',401);
        return mcpDispatch(r,env,s.id);
      }});
    try{
      const result=await actions.list({date,query});
      // Do not release results if access was revoked while the fetch was in progress.
      const active=await env.DB.prepare('SELECT session_id FROM site_bridge_links WHERE id=?').bind(BRIDGE_ID).first();
      if(active?.session_id!==s.id||!await loadById(env,s.id))return json({connected:false,code:'needs_connection'},401);
      return json({connected:true,date,channel:s.value.channel.title,...result,updateEnabled:env.TEST_ONLY!=='1'&&!!await updateGrant(env,s),manageEnabled:env.TEST_ONLY!=='1'&&!!await manageGrant(env,s)});
    }catch{
      if(!await loadById(env,s.id))return json({connected:false,code:'needs_connection'},401);
      return problem('予約一覧の取得に失敗しました。SÖ LiveでGoogle接続をご確認ください。',503);
    }
  }
  if(url.pathname===BRIDGE+'connect'&&req.method==='GET'){
    if(!env.SITE_BRIDGE_SECRET)return bridgePage('<p>連携の準備中です。</p>',503);
    const s=await load(req,env),csrf=random(),input=bridgeCsrfInput(csrf);
    if(!s)return bridgePage('<p>まずSÖ LiveのGoogleアカウントにログインしてください。</p><form method="post" action="'+BRIDGE+'login">'+input+'<button>Googleに接続する</button></form>',200,csrf);
    const link=await env.DB.prepare('SELECT session_id FROM site_bridge_links WHERE id=?').bind(BRIDGE_ID).first();
    const linked=link?.session_id===s.id;
    const editable=linked&&!!await updateGrant(env,s);
    const manageable=linked&&!!await manageGrant(env,s);
    return bridgePage('<p>接続先：自分専用の SÖ Live 接続テスト（ChatGPT）</p><p>チャンネル：<strong>'+bridgeEscape(s.value.channel.title)+'</strong></p><p>閲覧、タイトル・開始時刻の編集、新規作成・削除は個別に許可できます。配信待機中の本人チャンネルの予約だけが対象です。作成は公開設定を指定し、削除は元に戻せません。ChatGPTでプレビューし、明示的に承認してから実行します。ログアウト・セッション期限切れで無効になります。</p>'+
      (linked?'<p><strong>読み取り連携済み</strong>。ChatGPTへ戻り、予約一覧を取得してください。</p>':'<form method="post" action="'+BRIDGE+'approve">'+input+'<button>予約の閲覧を許可する</button></form>')+
      (linked&&env.TEST_ONLY!=='1'?(editable?'<p><strong>タイトル・開始時刻の編集連携済み</strong></p><form method="post" action="'+BRIDGE+'revoke-update">'+input+'<button class="secondary">編集連携だけ解除する</button></form>':'<form method="post" action="'+BRIDGE+'approve-update">'+input+'<button>タイトル・開始時刻の編集を許可する</button></form>'):'')+
      (linked&&env.TEST_ONLY!=='1'?(manageable?'<p><strong>新規作成・削除連携済み</strong></p><form method="post" action="'+BRIDGE+'revoke-manage">'+input+'<button class="secondary">新規作成・削除連携だけ解除する</button></form>':'<p>削除した予約・配信URLを復元できないことがあります。</p><form method="post" action="'+BRIDGE+'approve-manage">'+input+'<button>配信予約の新規作成・削除を許可する</button></form>'):'')+
      (link?'<form method="post" action="'+BRIDGE+'revoke">'+input+'<button class="secondary">連携を解除する</button></form>':'')+'<p><a href="/">SÖ Liveに戻る</a></p>',200,csrf);
  }
  if(!await bridgeFormVerified(req,url))return bridgeRetry('セキュリティ確認ができませんでした。連携画面を開き直してください。');
  if(url.pathname===BRIDGE+'login')return clearBridgeCsrf(await beginMcpLogin(req,env,new URL(BRIDGE+'connect',url.origin)));
  const s=await load(req,env);
  if(!s)return bridgeRetry('Googleへの再接続が必要です。',401);
  if(url.pathname===BRIDGE+'approve'){
    if(!env.SITE_BRIDGE_SECRET||!await access(env,s))return bridgeRetry('Googleへの再接続が必要です。',401);
    await env.DB.batch([env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_UPDATE_ID),env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_MANAGE_ID),env.DB.prepare('INSERT INTO site_bridge_links(id,session_id,linked_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, linked_at=excluded.linked_at').bind(BRIDGE_ID,s.id,epoch())]);
    return clearBridgeCsrf(redirect(BRIDGE+'connect'));
  }
  if(url.pathname===BRIDGE+'approve-update'){
    const read=await bridgeLink(env,BRIDGE_ID);
    if(env.TEST_ONLY==='1'||!env.SITE_BRIDGE_SECRET||read?.session_id!==s.id||!await access(env,s))return bridgeRetry('先にこの端末で閲覧連携を許可してください。',403);
    await env.DB.prepare('INSERT INTO site_bridge_links(id,session_id,linked_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, linked_at=excluded.linked_at').bind(BRIDGE_UPDATE_ID,s.id,Date.now()).run();
    return clearBridgeCsrf(redirect(BRIDGE+'connect'));
  }
  if(url.pathname===BRIDGE+'revoke-update'){
    await env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_UPDATE_ID).run();
    return clearBridgeCsrf(redirect(BRIDGE+'connect'));
  }
  if(url.pathname===BRIDGE+'approve-manage'){
    const read=await bridgeLink(env,BRIDGE_ID);
    if(env.TEST_ONLY==='1'||!env.SITE_BRIDGE_SECRET||read?.session_id!==s.id||!await access(env,s))return bridgeRetry('先にこの端末で閲覧連携を許可してください。',403);
    await env.DB.prepare('INSERT INTO site_bridge_links(id,session_id,linked_at) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET session_id=excluded.session_id, linked_at=excluded.linked_at').bind(BRIDGE_MANAGE_ID,s.id,Date.now()).run();
    return clearBridgeCsrf(redirect(BRIDGE+'connect'));
  }
  if(url.pathname===BRIDGE+'revoke-manage'){
    await env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_MANAGE_ID).run();
    return clearBridgeCsrf(redirect(BRIDGE+'connect'));
  }
  if(url.pathname===BRIDGE+'revoke'){
    await env.DB.batch([env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_UPDATE_ID),env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_MANAGE_ID),env.DB.prepare('DELETE FROM site_bridge_links WHERE id=?').bind(BRIDGE_ID)]);
    return clearBridgeCsrf(redirect(BRIDGE+'connect'));
  }
  return problem('未対応の操作です',404);
}
export default {async fetch(req,env){
  const url=new URL(req.url), path=url.pathname;
  if(!path.startsWith('/auth/')&&!path.startsWith('/api/'))return env.ASSETS.fetch(req);
  if(!configured(env,url))return problem('認証設定が完了していません',503);
  try{
    if(path==='/auth/callback'&&req.method==='GET'){
      try{return await callback(req,env,url);}catch{return redirect('/?auth=failed',true);}
    }
    if(path.startsWith(BRIDGE))return await bridge(req,env,url);
    if(!sameOrigin(req,url))return problem('許可されていないアクセス',403);
    if(path==='/auth/start'&&req.method==='POST')return await start(req,env);
    if(path==='/auth/logout'&&req.method==='POST'){
      const sid=readCookie(req,SESSION);if(isKey(sid))await env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(await hash(sid)).run();
      return json({ok:true},200,{'Set-Cookie':cookie(SESSION,'',0)});
    }
    const s=await load(req,env);
    if(path==='/auth/session'&&req.method==='GET'){
      if(!s)return json({connected:false});
      const token=await access(env,s);if(!token)return json({connected:false},200,{'Set-Cookie':cookie(SESSION,'',0)});
      return json({connected:true,channel:s.value.channel,expiresAt:s.row.expires_at*1000});
    }
    if(!s)return problem('Googleへの再接続が必要です',401);
    if(path.startsWith('/api/reservations/')){
      const token=await access(env,s);
      if(!token)return problem('Googleへの再接続が必要です',401);
      return await ledger(req,env.DB,s.value.channel.id,(target,init)=>googleFetch(target,{...init,headers:{...init.headers,Authorization:'Bearer '+token}}),env.TEST_ONLY==='1');
    }
    if(path==='/api/youtube/liveBroadcasts'&&req.method==='POST')return problem('予約作成は共有記録経由で行ってください',403);
    if(path.startsWith('/api/youtube/'))return await proxy(req,env,url,s);
    return problem('未対応の操作です',404);
  }catch{return problem('認証または通信処理に失敗しました。時間をおいて再試行してください',503);}
}};
