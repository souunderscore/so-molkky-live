// Same-origin bundled assets for deployments through the Worker module API.
import backend from './index.mjs';
const headers={'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Content-Security-Policy':"default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"};
export function bundledApp(assets,{testOnly=true}={}){
 return {async fetch(req,env){
   const p=new URL(req.url).pathname;
   if(p.startsWith('/auth/')||p.startsWith('/api/'))return backend.fetch(req,{...env,TEST_ONLY:testOnly?'1':'0'});
   const item=assets[p==='/'?'/index.html':p];
   if(req.method!=='GET'&&req.method!=='HEAD')return new Response('Method not allowed',{status:405,headers});
   if(!Object.hasOwn(assets,p==='/'?'/index.html':p)||!item)return new Response('Not found',{status:404,headers});
   const body=item.base64?Uint8Array.from(atob(item.content),c=>c.charCodeAt(0)):item.content;
   return new Response(req.method==='HEAD'?null:body,{headers:{...headers,'Content-Type':item.type}});
 }};
}

export const testApp=assets=>bundledApp(assets,{testOnly:true});
