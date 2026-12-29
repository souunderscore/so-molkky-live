// Same-origin backend for SÖ Live. Google tokens never leave this Worker.
import {ledger,markDeleted,markUpdated} from './reservations.mjs';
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
      if(savedState===state&&dest.origin===url.origin&&dest.pathname==='/oauth/authorize')next=dest.pathname+dest.search;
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
export default {async fetch(req,env){
  const url=new URL(req.url), path=url.pathname;
  if(!path.startsWith('/auth/')&&!path.startsWith('/api/'))return env.ASSETS.fetch(req);
  if(!configured(env,url))return problem('認証設定が完了していません',503);
  try{
    if(path==='/auth/callback'&&req.method==='GET'){
      try{return await callback(req,env,url);}catch{return redirect('/?auth=failed',true);}
    }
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
