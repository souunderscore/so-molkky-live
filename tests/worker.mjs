import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{youtubeTarget,directGoogleIdentity} from '../worker/index.mjs';
const origin='https://example.workers.dev';
const env={DB:{prepare(){throw Error('DB must not be accessed for rejected requests');}},GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test',OWNER_EMAIL:'owner@example.com',TOKEN_ENCRYPTION_KEY:'test',GOOGLE_REDIRECT_URI:origin+'/auth/callback',ASSETS:{fetch:()=>new Response('asset')}};
test('static requests do not need auth',async()=>assert.equal(await (await worker.fetch(new Request(origin+'/'),env)).text(),'asset'));
test('missing server configuration fails closed',async()=>assert.equal((await worker.fetch(new Request(origin+'/auth/session'),{})).status,503));
test('cross origin writes are blocked',async()=>assert.equal((await worker.fetch(new Request(origin+'/auth/logout',{method:'POST',headers:{Origin:'https://evil.example','X-SO-Live':'1'}}),env)).status,403));
test('unauthenticated requests do not reach YouTube',async()=>assert.equal((await worker.fetch(new Request(origin+'/api/youtube/liveBroadcasts',{headers:{'X-SO-Live':'1'}}),env)).status,401));
test('invalid callback state fails without DB access',async()=>assert.equal((await worker.fetch(new Request(origin+'/auth/callback?state=bad&code=bad'),env)).headers.get('Location'),'/?auth=callback_invalid'));
test('proxy limits URLs and HTTP methods',()=>{
 assert.equal(youtubeTarget('/api/youtube/liveBroadcasts','POST','?part=snippet,status,contentDetails'),'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet%2Cstatus%2CcontentDetails');
 assert.equal(youtubeTarget('/api/youtube/liveBroadcasts','POST','?part=snippet,status,contentDetails&key=abc'),null);
 assert.equal(youtubeTarget('/api/youtube/videos','DELETE','?id=abcdefghijk'),null);
 assert.equal(youtubeTarget('/api/youtube/thumbnails','GET','?videoId=abcdefghijk&uploadType=media'),null);
 assert.equal(youtubeTarget('/api/youtube/liveBroadcasts','GET','?part=id,snippet,status&mine=true&broadcastType=all&maxResults=50'),'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id%2Csnippet%2Cstatus&mine=true&broadcastType=all&maxResults=50');
});

import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {ledger,markDeleted} from '../worker/reservations.mjs';
function database(){
 const db=new DatabaseSync(':memory:');
 db.exec(readFileSync(new URL('../worker/schema.sql',import.meta.url),'utf8'));
 const adapt=(sql,args=[])=>({bind:(...a)=>adapt(sql,a),first:async()=>db.prepare(sql).get(...args)||null,all:async()=>({results:db.prepare(sql).all(...args)}),run:async()=>({meta:{changes:Number(db.prepare(sql).run(...args).changes)}})});
 return {raw:db,prepare:adapt,batch:async stmts=>{for(const s of stmts)await s.run();}};
}
const makeBody=(title='Match')=>({snippet:{title,description:'',scheduledStartTime:new Date(Date.now()+3600000).toISOString()},status:{privacyStatus:'private',selfDeclaredMadeForKids:false},contentDetails:{enableAutoStart:false,enableAutoStop:false,enableDvr:true}});
const req=(path,body)=>new Request(origin+path,{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
test('shared create guard blocks another device and does not replay same ID',async()=>{
 const db=database(), body=makeBody(), id='request00000001';let calls=0, release;
 const upstream=async()=>{calls++;await new Promise(r=>{release=r;});return Response.json({id:'abcdefghijk',snippet:{title:'Match'}});};
 const first=ledger(req('/api/reservations/create',{requestId:id,body}),db,'channel',upstream);
 while(!release)await new Promise(r=>setTimeout(r,1));
 const second=await ledger(req('/api/reservations/create',{requestId:'request00000002',body}),db,'channel',upstream);
 assert.equal(second.status,409);release();assert.equal((await first).status,200);
 assert.equal((await ledger(req('/api/reservations/create',{requestId:id,body}),db,'channel',upstream)).status,200);
 assert.equal((await ledger(req('/api/reservations/create',{requestId:'request00000003',body}),db,'channel',upstream)).status,409);
 assert.equal(calls,1);
 await markDeleted(db,'channel','abcdefghijk');
 assert.equal((await ledger(req('/api/reservations/create',{requestId:id,body}),db,'channel',upstream)).status,409);
 db.raw.close();
});
test('uncertain write is shared and cannot be cleared while in flight',async()=>{
 const db=database(),body=makeBody(),id='request00000001';
 await assert.rejects(ledger(req('/api/reservations/create',{requestId:id,body}),db,'channel',async()=>{throw Error('network');}));
 const list=await (await ledger(req('/api/reservations/pending'),db,'channel',()=>{throw Error('unexpected');})).json();
 assert.equal(list[0].requestId,id);
 assert.equal((await ledger(req('/api/reservations/clear',{requestId:id,confirmedAbsent:true}),db,'channel',()=>{})).status,409);
 db.raw.prepare('UPDATE reservation_requests SET saved_at=0').run();
 const wrong=await ledger(req('/api/reservations/resolve',{requestId:id,id:'abcdefghijk'}),db,'channel',async()=>Response.json({items:[{id:'abcdefghijk',snippet:{channelId:'other',title:body.snippet.title,scheduledStartTime:body.snippet.scheduledStartTime}}]}));
 assert.equal(wrong.status,409);
 const good=await ledger(req('/api/reservations/resolve',{requestId:id,id:'abcdefghijk'}),db,'channel',async()=>Response.json({items:[{id:'abcdefghijk',snippet:{channelId:'channel',title:body.snippet.title,scheduledStartTime:body.snippet.scheduledStartTime}}]}));
 assert.equal(good.status,200);
 assert.deepEqual(await (await ledger(req('/api/reservations/pending'),db,'channel',()=>{})).json(),[]);
 db.raw.close();
});
test('OAuth callback, encrypted storage, automatic token refresh and logout',async()=>{
 const db=database(), realFetch=globalThis.fetch;let refreshes=0, exchanges=0, targetChannel='channel', targetStatus='ready', deletes=0, updates=0, creates=0, uploads=0, created=null, title='Existing broadcast', startTime='2026-12-29T02:00:00Z';
 const cfg={...env,DB:db,TOKEN_ENCRYPTION_KEY:Buffer.alloc(32,1).toString('base64url'),SITE_BRIDGE_SECRET:'a'.repeat(64)};
 globalThis.fetch=async(url,init)=>{
  const u=String(url);
  if(u==='https://oauth2.googleapis.com/token'){
   if(new URLSearchParams(init.body).get('grant_type')==='authorization_code'){exchanges++;const verifier=new URLSearchParams(init.body).get('code_verifier');assert.ok(verifier);const nonce=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('oidc:'+verifier))).toString('base64url');const now=Math.floor(Date.now()/1000);const id_token=mockId({iss:'https://accounts.google.com',aud:cfg.GOOGLE_CLIENT_ID,sub:'test-sub',iat:now,exp:now+3600,nonce,email:'owner@example.com',email_verified:true});return Response.json({access_token:'test-access',refresh_token:'test-refresh',expires_in:0,id_token,scope:'https://www.googleapis.com/auth/youtube.force-ssl'});}
   refreshes++;assert.equal(new URLSearchParams(init.body).get('refresh_token'),'test-refresh');return Response.json({access_token:'refreshed',expires_in:3600});
  }
  if(u.includes('/channels?'))return Response.json({items:[{id:'channel',snippet:{title:'Test channel'}}]});
  if(u.includes('/liveBroadcasts?')&&init.method==='GET'){
   const items=[{id:'abcdefghijk',snippet:{channelId:targetChannel,title,description:'keep original description',scheduledStartTime:startTime},status:{privacyStatus:'public',lifeCycleStatus:targetStatus}},...(created?[created]:[])];
   const id=new URL(u).searchParams.get('id');return Response.json({items:id?items.filter(b=>b.id===id):items});
  }
  if(u.includes('/liveBroadcasts?')&&init.method==='POST'){
   creates++;const body=JSON.parse(init.body);assert.equal(body.status.privacyStatus,'private');assert.equal(body.contentDetails.enableAutoStart,false);
   created={id:'abcdefghijm',snippet:{channelId:'channel',...body.snippet},status:{...body.status,lifeCycleStatus:'ready'}};return Response.json(created);
  }
  if(u.includes('/thumbnails/set?')&&init.method==='POST'){
   uploads++;assert.equal(new URL(u).searchParams.get('videoId'),created.id);
   assert.equal(init.headers['Content-Type'],'image/jpeg');
   assert.deepEqual(Array.from(init.body),[255,216,255,...Array(15).fill(0)]);
   return Response.json({items:[{default:{url:'https://example.test/thumb'}}]});
  }
  if(u.includes('/liveBroadcasts?')&&init.method==='PUT'){updates++;const body=JSON.parse(new TextDecoder().decode(init.body));assert.equal(body.id,'abcdefghijk');assert.equal(body.snippet.description,'keep original description');assert.equal(body.status.privacyStatus,'public');title=body.snippet.title;startTime=body.snippet.scheduledStartTime;return Response.json({id:'abcdefghijk',snippet:{channelId:targetChannel,title,scheduledStartTime:startTime},status:{privacyStatus:'public',lifeCycleStatus:targetStatus}});}
  if(u.includes('/liveBroadcasts?')&&init.method==='DELETE'){deletes++;if(new URL(u).searchParams.get('id')===created?.id)created=null;return new Response(null,{status:204});}
  throw Error('Unexpected external request');
 };
 try{
  const headers={'X-SO-Live':'1',Origin:origin};
  const start=await worker.fetch(new Request(origin+'/auth/start',{method:'POST',headers}),cfg);
  assert.equal(start.status,200);
  const stateCookie=start.headers.get('Set-Cookie').split(';')[0], auth=new URL((await start.json()).url);
  assert.equal(auth.searchParams.get('access_type'),'offline');assert.equal(auth.searchParams.get('code_challenge_method'),'S256');
  const callback=()=>new Request(origin+'/auth/callback?code=test&state='+auth.searchParams.get('state'),{headers:{Cookie:stateCookie}});
  const cb=await worker.fetch(callback(),cfg);
  assert.equal(cb.headers.get('Location'),'/');
  const set=cb.headers.getSetCookie().find(s=>s.startsWith('__Host-so_live_session='));
  assert.ok(set.includes('HttpOnly')&&set.includes('Secure')&&set.includes('SameSite=Lax'));
  const sessionCookie=set.split(';')[0];
  const stored=db.raw.prepare('SELECT * FROM sessions').get();
  assert.ok(stored.encrypted&&!stored.encrypted.includes('test-refresh')&&!stored.encrypted.includes('test-access'));
  assert.notEqual(stored.id,sessionCookie.split('=')[1]);
  assert.equal((await worker.fetch(callback(),cfg)).headers.get('Location'),'/?auth=flow_expired');assert.equal(exchanges,1);
  const session=()=>worker.fetch(new Request(origin+'/auth/session',{headers:{'X-SO-Live':'1',Cookie:sessionCookie}}),cfg);
  assert.equal((await (await session()).json()).connected,true);assert.equal(refreshes,1);
  assert.equal((await (await session()).json()).connected,true);assert.equal(refreshes,1);
  const bridgeBase='/api/site-bridge/',listPath=bridgeBase+'reservations?date=2026-12-29',bearer={Authorization:'Bearer '+cfg.SITE_BRIDGE_SECRET};
  const list=()=>worker.fetch(new Request(origin+listPath,{headers:bearer}),cfg);
  const getBridgeForm=async(cookie='')=>{
   const page=await worker.fetch(new Request(origin+bridgeBase+'connect',{headers:{Cookie:cookie}}),cfg);
   assert.equal(page.status,200);
   const csrf=(await page.text()).match(/name="csrf" value="([A-Za-z0-9_-]{43})"/)?.[1];
   const set=page.headers.get('Set-Cookie');
   assert.ok(csrf&&set.startsWith('__Host-so_live_bridge_csrf='+csrf)&&set.includes('HttpOnly')&&set.includes('SameSite=Strict'));
   return {csrf,cookie:[cookie,set.split(';')[0]].filter(Boolean).join('; ')};
  };
  const submitBridge=(path,form,originHeader=origin,extra={},body)=>worker.fetch(new Request(origin+bridgeBase+path,{method:'POST',headers:{...(originHeader===null?{}:{Origin:originHeader}),Cookie:form.cookie,'Content-Type':'application/x-www-form-urlencoded',...extra},body:body??new URLSearchParams({csrf:form.csrf})}),cfg);
  const postBridge=async(path,originHeader=origin)=>submitBridge(path,await getBridgeForm(sessionCookie),originHeader);
  // iOS may send a null or no Origin on a top-level form POST. The cookie/form
  // token must match even if the origin is absent; cross-site attempts still fail.
  const loginForm=await getBridgeForm();
  const login=await submitBridge('login',loginForm,'null',{'Sec-Fetch-Site':'same-origin'});
  assert.equal(login.status,303);assert.equal(new URL(login.headers.get('Location')).origin,'https://accounts.google.com');
  assert.ok(login.headers.getSetCookie().some(x=>x.startsWith('__Host-so_live_mcp_return=')));
  const approvalForm=await getBridgeForm(sessionCookie);
  assert.equal((await submitBridge('approve',approvalForm,'null',{'Sec-Fetch-Site':'cross-site'})).status,403);
  assert.equal((await submitBridge('approve',approvalForm,'null',{},'csrf=wrong')).status,403);
  assert.equal((await submitBridge('approve',{csrf:approvalForm.csrf,cookie:sessionCookie},'null')).status,403);

  assert.equal((await worker.fetch(new Request(origin+listPath),cfg)).status,401);
  assert.equal((await worker.fetch(new Request(origin+listPath,{headers:{Authorization:'Bearer '+'b'.repeat(64)}}),cfg)).status,401);
  assert.equal((await worker.fetch(new Request(origin+bridgeBase+'reservations',{method:'POST',headers:bearer}),cfg)).status,405);
  assert.equal((await list()).status,401);
  assert.equal((await postBridge('approve','https://evil.example')).status,403);
  assert.equal((await postBridge('approve','null')).status,303);
  const listed=await (await list()).json();
  assert.equal(listed.items.length,1);assert.equal(listed.items[0].title,'Existing broadcast');assert.equal(listed.writesEnabled,false);
  targetChannel='other';assert.equal((await (await list()).json()).items.length,0);targetChannel='channel';
  assert.equal((await postBridge('revoke',null)).status,303);assert.equal((await list()).status,401);
  assert.equal((await postBridge('approve')).status,303);
  // Site edit grant is independent; no globally enabled MCP write flag.
  const tool=(op,body,auth=bearer,configuration=cfg)=>worker.fetch(new Request(origin+bridgeBase+op,{method:'POST',headers:{...auth,'Content-Type':'application/json'},body:JSON.stringify(body)}),configuration);
  const change={changes:[{action:'update',id:'abcdefghijk',title:'対戦相手確定 vs SÖ'}]};
  assert.equal((await tool('preview',change,{})).status,401);
  assert.equal((await tool('preview',change)).status,403);
  assert.equal((await postBridge('approve-update','https://evil.example')).status,403);
  assert.equal((await postBridge('approve-update')).status,303);
  assert.equal((await (await list()).json()).updateEnabled,true);
  assert.equal((await tool('preview',{changes:[{action:'delete',id:'abcdefghijk'}]})).status,403);
  assert.equal((await tool('preview',{changes:[{action:'update',id:'abcdefghijk',privacy:'private'}]})).status,400);
  const p1=await (await tool('preview',change)).json();assert.ok(p1.planId);assert.equal(updates,0);
  assert.equal(p1.changes[0].before.title,'Existing broadcast');assert.equal(p1.changes[0].after.title,'対戦相手確定 vs SÖ');
  assert.equal((await tool('apply',{planId:p1.planId,confirmed:false})).status,400);
  assert.equal((await tool('apply',{planId:p1.planId,confirmed:true},bearer,{...cfg,TEST_ONLY:'1'})).status,403);
  assert.equal((await (await tool('apply',{planId:p1.planId,confirmed:true})).json()).results[0].status,'success');
  assert.equal(updates,1);assert.equal(title,'対戦相手確定 vs SÖ');
  assert.equal((await tool('apply',{planId:p1.planId,confirmed:true})).status,409);assert.equal(updates,1);
  const future=new Date(Date.now()+7200000+32400000).toISOString().slice(0,16)+'+09:00';
  const p2=await (await tool('preview',{changes:[{action:'update',id:'abcdefghijk',scheduledStartTime:future}]})).json();
  assert.ok(p2.planId);
  assert.equal((await postBridge('revoke-update')).status,303);
  assert.equal((await (await list()).json()).updateEnabled,false);
  assert.equal((await tool('apply',{planId:p2.planId,confirmed:true})).status,403);
  assert.equal((await postBridge('approve-update')).status,303);
  assert.equal((await tool('apply',{planId:p2.planId,confirmed:true})).status,409);
  const p3=await (await tool('preview',{changes:[{action:'update',id:'abcdefghijk',scheduledStartTime:future}]})).json();
  targetStatus='live';assert.equal((await tool('apply',{planId:p3.planId,confirmed:true})).status,409);assert.equal(updates,1);
  targetStatus='ready';
  const p4=await (await tool('preview',{changes:[{action:'update',id:'abcdefghijk',scheduledStartTime:future}]})).json();
  assert.equal((await (await tool('apply',{planId:p4.planId,confirmed:true})).json()).results[0].status,'success');
  assert.equal(updates,2);assert.equal(startTime,new Date(future).toISOString());
  assert.equal((await postBridge('revoke-update')).status,303);
  const creation={action:'create',title:'【SÖ Liveテスト】 private mock',scheduledStartTime:future,privacy:'private',description:'mock only'};
  assert.equal((await tool('preview',{changes:[creation]})).status,403);
  assert.equal((await postBridge('approve-manage','https://evil.example')).status,403);
  assert.equal((await postBridge('approve-manage')).status,303);
  assert.equal((await (await list()).json()).manageEnabled,true);
  assert.equal((await (await list()).json()).updateEnabled,false);
  assert.equal((await tool('preview',change)).status,403);
  assert.equal((await tool('preview',{changes:[{...creation,privacy:undefined}]})).status,400);
  assert.equal((await tool('preview',{changes:[creation,creation]})).status,409);
  const thumbnail={mime:'image/jpeg',base64:Buffer.from([255,216,255,...Array(15).fill(0)]).toString('base64')};
  assert.equal((await tool('preview',{changes:[creation],thumbnail:{...thumbnail,base64:'aaaaaaaaaaaaaaaaaaaaaaaa'}})).status,409);
  assert.equal((await tool('preview',{changes:[{action:'delete',id:'abcdefghijk'}],thumbnail})).status,400);
  const cp=await (await tool('preview',{changes:[creation],thumbnail})).json();
  assert.equal(cp.changes[0].after.thumbnail.bytes,18);assert.equal(cp.changes[0].after.thumbnail.sha256.length,64);assert.equal(uploads,0);
  assert.ok(cp.planId);assert.equal(cp.changes[0].after.privacy,'private');assert.equal(creates,0);
  assert.equal((await tool('apply',{planId:cp.planId,confirmed:false})).status,400);
  const cresult=await (await tool('apply',{planId:cp.planId,confirmed:true})).json();
  assert.equal(cresult.results[0].status,'success');assert.equal(cresult.results[0].url,'https://www.youtube.com/watch?v=abcdefghijm');
  assert.equal(creates,1);assert.equal(uploads,1);assert.equal(cresult.results[0].thumbnailState,'ok');
  assert.equal((await tool('apply',{planId:cp.planId,confirmed:true})).status,409);assert.equal(uploads,1);
  assert.equal((await tool('preview',{changes:[creation]})).status,409);assert.equal(creates,1);
  const dp=await (await tool('preview',{changes:[{action:'delete',id:'abcdefghijm'}]})).json();
  assert.equal(dp.changes[0].before.title,creation.title);assert.equal(deletes,0);
  assert.equal((await postBridge('revoke-manage')).status,303);
  assert.equal((await tool('apply',{planId:dp.planId,confirmed:true})).status,403);assert.equal(deletes,0);
  assert.equal((await postBridge('approve-manage')).status,303);
  assert.equal((await tool('apply',{planId:dp.planId,confirmed:true})).status,409);assert.equal(deletes,0);
  const dp2=await (await tool('preview',{changes:[{action:'delete',id:'abcdefghijm'}]})).json();
  created.status.lifeCycleStatus='live';
  assert.equal((await tool('apply',{planId:dp2.planId,confirmed:true})).status,409);assert.equal(deletes,0);
  created.status.lifeCycleStatus='ready';
  const dp3=await (await tool('preview',{changes:[{action:'delete',id:'abcdefghijm'}]})).json();
  assert.equal((await (await tool('apply',{planId:dp3.planId,confirmed:true})).json()).results[0].status,'success');
  assert.equal(deletes,1);assert.equal(created,null);
  assert.equal((await tool('apply',{planId:dp3.planId,confirmed:true})).status,409);assert.equal(deletes,1);
  assert.equal((await postBridge('revoke-manage')).status,303);
  assert.equal((await (await list()).json()).manageEnabled,false);
  const testEnv={...cfg,TEST_ONLY:'1'};
  const rejectExisting=await worker.fetch(new Request(origin+'/api/youtube/liveBroadcasts?id=abcdefghijk',{method:'DELETE',headers:{...headers,Cookie:sessionCookie}}),testEnv);
  assert.equal(rejectExisting.status,403);
  const deniedBody=makeBody('Existing production title');
  const rejectCreate=await worker.fetch(new Request(origin+'/api/reservations/create',{method:'POST',headers:{...headers,Cookie:sessionCookie,'Content-Type':'application/json'},body:JSON.stringify({requestId:'request00000002',body:deniedBody})}),testEnv);
  assert.equal(rejectCreate.status,403);
  const remove=()=>worker.fetch(new Request(origin+'/api/youtube/liveBroadcasts?id=abcdefghijk',{method:'DELETE',headers:{...headers,Cookie:sessionCookie}}),cfg);
  targetChannel='other';assert.equal((await remove()).status,403);
  targetChannel='channel';targetStatus='live';assert.equal((await remove()).status,403);
  assert.equal(deletes,1);targetStatus='ready';assert.equal((await remove()).status,204);assert.equal(deletes,2);
  const logout=await worker.fetch(new Request(origin+'/auth/logout',{method:'POST',headers:{...headers,Cookie:sessionCookie}}),cfg);
  assert.equal(logout.status,200);assert.equal((await (await session()).json()).connected,false);assert.equal((await list()).status,401);
 }finally{globalThis.fetch=realFetch;db.raw.close();}
});

import validation from '../worker/validation.mjs';
test('validation deployment refuses every YouTube mutation before authentication',async()=>{
 for(const [method,path] of [['POST','/api/reservations/create'],['POST','/api/reservations/clear'],['POST','/api/reservations/resolve'],['POST','/api/youtube/liveBroadcasts'],['PUT','/api/youtube/liveBroadcasts'],['DELETE','/api/youtube/liveBroadcasts'],['POST','/api/youtube/thumbnails']]){
  const response=await validation.fetch(new Request(origin+path,{method}),{});
  assert.equal(response.status,403);
 }
 assert.equal((await validation.fetch(new Request(origin+'/'),{})).status,200);
 assert.equal((await validation.fetch(new Request(origin+'/auth/session',{headers:{'X-SO-Live':'1'}}),env)).status,200);
});

// Mock a response from the fixed HTTPS token endpoint; this helper is not exposed to clients.
function mockId(claims,alg='RS256'){return [Buffer.from(JSON.stringify({alg})).toString('base64url'),Buffer.from(JSON.stringify(claims)).toString('base64url'),'mockSignature'].join('.');}
test('direct identity checks audience, issuer, nonce, expiration and token binding',async()=>{
 const now=Math.floor(Date.now()/1000),base={iss:'https://accounts.google.com',aud:'client',sub:'subject',iat:now,exp:now+3600,nonce:'nonce',email:'owner@example.com',email_verified:true};
 assert.equal((await directGoogleIdentity(mockId(base),'client','nonce','access')).sub,'subject');
 for(const changes of [{aud:'wrong'},{iss:'https://wrong.example'},{nonce:'wrong'},{exp:now-1},{azp:'wrong'},{at_hash:'wrong'}])await assert.rejects(directGoogleIdentity(mockId({...base,...changes}),'client','nonce','access'));
 await assert.rejects(directGoogleIdentity(mockId(base,'none'),'client','nonce','access'));
});

import {testApp,bundledApp} from '../worker/test-app.mjs';
test('test application serves same-origin assets and gates private creates',async()=>{
 const app=testApp({'/index.html':{type:'text/html',content:'test'},'/app.css':{type:'text/css',content:'body{}'}});
 assert.equal(await (await app.fetch(new Request(origin+'/'),{})).text(),'test');
 assert.equal((await app.fetch(new Request(origin+'/missing'),{})).status,404);
 const db=database(), body=makeBody('【SÖ Liveテスト】Mock');
 body.status.privacyStatus='public';
 const call=async()=>{throw Error('Unexpected API call');};
 assert.equal((await ledger(req('/api/reservations/create',{requestId:'request00000001',body}),db,'channel',call,true)).status,403);
 body.status.privacyStatus='private';
 assert.equal((await ledger(req('/api/reservations/create',{requestId:'request00000001',body}),db,'channel',async()=>Response.json({id:'abcdefghijk'}),true)).status,200);
 db.raw.close();
});

test('production bundle permits normal public create through ledger, not direct YouTube POST',async()=>{
 const db=database(),body=makeBody('Normal tournament');
 body.status.privacyStatus='public';
 const result=await ledger(req('/api/reservations/create',{requestId:'request00000003',body}),db,'channel',async()=>Response.json({id:'abcdefghijk'}),false);
 assert.equal(result.status,200);db.raw.close();
 const app=bundledApp({'/index.html':{type:'text/html',content:'release'}},{testOnly:false});
 assert.equal(await (await app.fetch(new Request(origin+'/'),{})).text(),'release');
 assert.equal((await app.fetch(new Request(origin+'/constructor'),{})).status,404);
});

test('thumbnail failure does not misreport or replay a created reservation',async()=>{
 const db=database();
 const {makeMcpActions}=await import('../worker/mcp-actions.mjs');
 let creates=0,uploads=0;
 const actions=makeMcpActions({db,origin,sid:'thumb-test',channel:'channel',writesEnabled:true,allowThumbnail:true,dispatch:async request=>{
   if(request.url.includes('/reservations/create')){creates++;return Response.json({id:'abcdefghijk'});}
   if(request.url.includes('/thumbnails?')){uploads++;return new Response(null,{status:403});}
   throw Error('Unexpected request');
 }});
 try{
  const thumbnail={mime:'image/jpeg',base64:Buffer.from([255,216,255,...Array(15).fill(0)]).toString('base64')};
  const p=await actions.preview({changes:[{action:'create',title:'Thumbnail failure test',scheduledStartTime:new Date(Date.now()+3600000).toISOString().replace(/\.\d{3}Z$/,'Z'),privacy:'private'}],thumbnail});
  assert.equal(creates,0);assert.equal(uploads,0);
  const result=await actions.apply({planId:p.planId,confirmed:true});
  assert.equal(result.results[0].status,'success');assert.equal(result.results[0].thumbnailState,'error');assert.equal(result.results[0].id,'abcdefghijk');
  await assert.rejects(actions.apply({planId:p.planId,confirmed:true}));
  assert.equal(creates,1);assert.equal(uploads,1);
 }finally{db.raw.close();}
});
