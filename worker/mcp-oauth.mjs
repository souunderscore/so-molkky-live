import {OAuthProvider,AuthorizationError} from '@cloudflare/workers-oauth-provider';
import {mcpSession,mcpLogin} from './index.mjs';
import {handleMcp} from './mcp-server.mjs';

const remoteRedirect=value=>{
 try{const u=new URL(value);return u.origin==='https://chatgpt.com'&&!u.username&&!u.password&&!u.search&&!u.hash&&(u.pathname==='/connector_platform_oauth_redirect'||/^\/connector\/oauth\/[A-Za-z0-9_-]+$/.test(u.pathname));}catch{return false;}
};
const approvedCimd=value=>{
 try{const u=new URL(value);return u.origin==='https://chatgpt.com'&&!u.username&&!u.password&&!u.search&&!u.hash&&(u.pathname==='/oauth/client.json'||/^\/oauth\/[A-Za-z0-9_-]+\/client\.json$/.test(u.pathname));}catch{return false;}
};
function allowClient(req){return remoteRedirect(req.redirectUri)&&(!req.clientId.startsWith('https:')||approvedCimd(req.clientId))&&req.codeChallengeMethod==='S256';}
const escape=value=>String(value).replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const headers={'Cache-Control':'no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','Content-Security-Policy':"default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"};
const page=(body,status=200,h={})=>{
 const hd=new Headers(h);for(const [k,v] of Object.entries(headers))hd.set(k,v);hd.set('Content-Type','text/html; charset=utf-8');
 return new Response('<!doctype html><html lang="ja"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>SÖ Live 接続</title><style>body{font:16px system-ui;max-width:440px;margin:32px auto;padding:0 20px;color:#1d2735}button{display:block;padding:14px;width:100%;margin:12px 0;border:1px solid #b2bac4;border-radius:10px;background:white;font:inherit}button[value=approve]{background:#172d44;color:white}</style><h1>SÖ Live × ChatGPT</h1>'+body+'</html>',{status,headers:hd});
};
function configured(env){return env.OAUTH_KV&&env.GOOGLE_REDIRECT_URI;}
export function isMcpRoute(path){return path==='/mcp'||path==='/oauth/authorize'||path==='/oauth/login'||path==='/oauth/token'||path==='/oauth/register'||path==='/oauth/revoke'||path.startsWith('/.well-known/oauth-');}
export async function mcpOAuth(req,env,ctx){
 const origin=new URL(req.url).origin;
 if(!configured(env)||env.GOOGLE_REDIRECT_URI!==origin+'/auth/callback')return new Response('MCP is not configured',{status:503});
 // The stock OAuth provider owns PKCE, code exchanges, revocation, metadata,
 // token audience, consent handles, and encrypted grant props.
 const provider=new OAuthProvider({
   apiRoute:origin+'/mcp',apiHandler:{fetch:handleMcp},
   authorizeEndpoint:'/oauth/authorize',tokenEndpoint:'/oauth/token',clientRegistrationEndpoint:'/oauth/register',
   resourceMetadata:{resource:origin+'/mcp',authorization_servers:[origin]},
   scopesSupported:env.MCP_WRITE_ENABLED==='1'?['mcp:read','mcp:write','offline_access']:['mcp:read','offline_access'],
   requiredScopes:env.MCP_WRITE_ENABLED==='1'?['mcp:read','mcp:write']:['mcp:read'],
   clientIdMetadataDocumentEnabled:true,
   clientIdMetadataDocumentFallback:false,
   clientRegistrationCallback:({clientMetadata})=>Array.isArray(clientMetadata.redirect_uris)&&clientMetadata.redirect_uris.length&&clientMetadata.redirect_uris.every(remoteRedirect)?undefined:{code:'invalid_redirect_uri',description:'Only ChatGPT redirects are supported.'},
   accessTokenTTL:3600,refreshTokenTTL:30*86400,
   defaultHandler:{async fetch(request,e){
     const url=new URL(request.url),oauth=e.OAUTH_PROVIDER;
     if(url.pathname==='/oauth/login')return mcpLogin(request,e);
     if(url.pathname!=='/oauth/authorize')return new Response('Not found',{status:404});
     try{
       if(request.method==='GET'){
         // Reject untrusted CIMD clients before the provider resolves their URL.
         const cid=url.searchParams.get('client_id')||'';
         if((cid.includes('://')||cid.startsWith('https:'))&&!approvedCimd(cid))return page('<p>ChatGPT以外は接続できません。</p>',400);
         const auth=await oauth.parseAuthRequest(request);
         if(!allowClient(auth))return page('<p>この接続先またはPKCE方式は許可されていません。</p>',400);
         const session=await mcpSession(request,e);
         if(!session)return page('<p>まずGoogleへ接続し、SÖ Liveの本人アカウントを確認してください。</p><form method="post" action="/oauth/login"><input type="hidden" name="return" value="'+escape(url.pathname+url.search)+'"><button value="approve">Googleに接続する</button></form>');
         const details=await oauth.describeConsent(auth),consent=await oauth.beginConsent(auth);
         const permissions=auth.scope.includes('mcp:write')?'予約の閲覧・作成・編集・削除（変更前に確認）':'予約の閲覧のみ';
         return page('<p>接続先：<strong>'+escape(details.redirectHost)+'</strong></p><p>アプリ：'+escape(details.clientName)+'</p><p>チャンネル：<strong>'+escape(session.channel.title)+'</strong></p><p>許可内容：'+escape(permissions)+'</p><form method="post"><input type="hidden" name="handle" value="'+escape(consent.handle)+'"><button name="decision" value="approve">許可する</button><button name="decision" value="deny">キャンセル</button></form>',200,consent.headers);
       }
       if(request.method!=='POST'||request.headers.get('Origin')!==origin)return page('<p>許可されていないアクセスです。</p>',403);
       const form=await request.formData(),handle=String(form.get('handle')||'');
       if(form.get('decision')!=='approve'){
         const denied=await oauth.denyConsent(request,handle);return new Response(null,{status:302,headers:denied.headers});
       }
       const session=await mcpSession(request,e);
       if(!session)return page('<p>Google接続が期限切れです。ChatGPTから連携をやり直してください。</p>',401);
       const approved=await oauth.approveConsent(request,handle);
       if(!allowClient(approved.request))return page('<p>許可されていない接続先です。</p>',400);
       const scopes=approved.request.scope.filter(s=>s==='mcp:read'||s==='offline_access'||(s==='mcp:write'&&e.MCP_WRITE_ENABLED==='1'));
       if(!scopes.includes('mcp:read'))return page('<p>読み取り権限が必要です。連携をやり直してください。</p>',400);
       const {redirectTo}=await oauth.completeAuthorization({request:approved.request,userId:session.id,metadata:{},scope:scopes,props:{sessionId:session.id,channelId:session.channel.id},revokeExistingGrants:true});
       approved.headers.set('Location',redirectTo);
       return new Response(null,{status:302,headers:approved.headers});
     }catch(err){
       if(err instanceof AuthorizationError&&err.redirectTo&&remoteRedirect(new URL(err.redirectTo).origin+new URL(err.redirectTo).pathname))return Response.redirect(err.redirectTo,302);
       return page('<p>接続に失敗しました。ChatGPTからもう一度連携を開始してください。</p>',400);
     }
   }}
 });
 return provider.fetch(req,env,ctx);
}
