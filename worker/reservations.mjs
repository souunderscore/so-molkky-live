// Authoritative reservation ledger shared by all SÖ Live devices.
// Only this service's creates are covered, not external YouTube Studio or legacy Pages writes.
const validId=id=>typeof id==='string'&&/^[A-Za-z0-9_-]{12,80}$/.test(id);
const validVideo=id=>typeof id==='string'&&/^[\w-]{11}$/.test(id);
const now=()=>Math.floor(Date.now()/1000);
const reply=(data,status=200)=>new Response(JSON.stringify(data),{status,headers:{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer'}});
const fail=(message,status=400)=>reply({error:{message}},status);
const get=(db,ch,id)=>db.prepare('SELECT * FROM reservation_requests WHERE channel_id=? AND request_id=?').bind(ch,id).first();
const pending=(db,ch)=>db.prepare("SELECT request_id AS requestId,title,start_at AS scheduledStartTime,saved_at AS savedAt FROM reservation_requests WHERE channel_id=? AND state='pending'").bind(ch).all();
function canonical(body){
 const s=body?.snippet,t=body?.status,d=body?.contentDetails;
 if(!s||!t||!d||typeof s.title!=='string'||!s.title.trim()||s.title.length>100||typeof s.description!=='string'||s.description.length>4900||typeof s.scheduledStartTime!=='string'||!Number.isFinite(Date.parse(s.scheduledStartTime))||!['public','unlisted','private'].includes(t.privacyStatus)||t.selfDeclaredMadeForKids!==false||d.enableAutoStart!==false||d.enableAutoStop!==false||d.enableDvr!==true)return null;
 return {snippet:{title:s.title.trim(),description:s.description,scheduledStartTime:new Date(s.scheduledStartTime).toISOString()},status:{privacyStatus:t.privacyStatus,selfDeclaredMadeForKids:false},contentDetails:{enableAutoStart:false,enableAutoStop:false,enableDvr:true}};
}
async function readSmall(req){
 if(Number(req.headers.get('Content-Length')||0)>65536||req.headers.get('Content-Type')!=='application/json')throw Error('Invalid request body');
 const reader=req.body?.getReader();if(!reader)throw Error('No body');
 const decoder=new TextDecoder();let size=0,text='';
 for(;;){const {done,value}=await reader.read();if(done)break;size+=value.byteLength;if(size>65536){await reader.cancel();throw Error('Body too large');}text+=decoder.decode(value,{stream:true});}
 return JSON.parse(text+decoder.decode());
}
const fingerprint=async body=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(body))))).map(n=>n.toString(16).padStart(2,'0')).join('');
function result(b,title){return {id:b.id,title:b.snippet?.title||title,url:'https://www.youtube.com/watch?v='+b.id,thumbnailState:'none'};}
async function create(req,db,ch,call,testOnly=false){
 const input=await readSmall(req),id=input?.requestId,body=canonical(input?.body);
 if(!validId(id)||!body)return fail('予約内容が不正です');
 if(testOnly&&(body.status.privacyStatus!=='private'||!body.snippet.title.startsWith('【SÖ Liveテスト】')))return fail('検証版では【SÖ Liveテスト】で始まる非公開予約のみ作成できます',403);
 const fp=await fingerprint(body),{title,scheduledStartTime}=body.snippet;
 let row=await get(db,ch,id);
 if(row){
  if(row.fingerprint!==fp)return fail('同じ試合IDの内容が変更されています。予約管理から編集してください',409);
  if(row.state==='deleted')return fail('この試合の予約は削除済みです。新しい試合を作成してください',409);
  if(row.state==='pending')return fail('登録結果を確認してください。自動再送は行いません',409);
  return reply(JSON.parse(row.result_json));
 }
 if(Date.parse(scheduledStartTime)<=Date.now())return fail('開始予定時刻は未来にしてください');
 // Atomic INSERT guarded by shared pending lock and same title/time. No network call before this succeeds.
 const claim=await db.prepare("INSERT OR IGNORE INTO reservation_requests(channel_id,request_id,fingerprint,title,start_at,state,saved_at) SELECT ?,?,?,?,?,'pending',? WHERE NOT EXISTS (SELECT 1 FROM reservation_requests WHERE channel_id=? AND (state='pending' OR (state='created' AND title=? AND start_at=?)))").bind(ch,id,fp,title,scheduledStartTime,now(),ch,title,scheduledStartTime).run();
 if(!claim.meta.changes)return fail('同じ日時・タイトルの予約が登録済みか、別端末で登録中です。予約管理または登録結果の確認を開いてください',409);
 const upstream=await call('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet,status,contentDetails',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
 if(!upstream.ok){
  // Only clear when Google has explicitly rejected the write. All ambiguous results remain blocked.
  if([400,401,403,404,429].includes(upstream.status))await db.prepare("DELETE FROM reservation_requests WHERE channel_id=? AND request_id=? AND state='pending'").bind(ch,id).run();
  return fail('YouTube API（HTTP '+upstream.status+'）：登録結果を確認してください',upstream.status);
 }
 const b=await upstream.json();if(!validVideo(b?.id))return fail('登録結果が不明です。YouTube Studioで確認してください',502);
 const r=result(b,title);
 const updated=await db.prepare("UPDATE reservation_requests SET state='created',video_id=?,result_json=? WHERE channel_id=? AND request_id=? AND state='pending'").bind(b.id,JSON.stringify(r),ch,id).run();
 if(!updated.meta.changes)return fail('登録結果を保存できませんでした。YouTube Studioで確認してください',503);
 return reply(r);
}
export async function ledger(req,db,ch,call,testOnly=false){
 const p=new URL(req.url).pathname;
 if(p==='/api/reservations/pending'&&req.method==='GET')return reply((await pending(db,ch)).results||[]);
 if(req.method!=='POST')return fail('未対応の操作',404);
 if(p==='/api/reservations/create')return create(req,db,ch,call,testOnly);
 if(!['/api/reservations/resolve','/api/reservations/clear'].includes(p))return fail('未対応の操作',404);
 const input=await readSmall(req),id=input?.requestId;
 if(!validId(id))return fail('試合IDが不正です');
 const row=await get(db,ch,id);
 if(row?.state!=='pending')return fail('確認待ちの記録がありません',409);
 if(testOnly&&!row.title.startsWith('【SÖ Liveテスト】'))return fail('テスト予約のみ確認できます',403);
 // A recovery operation must not race a still-in-flight create.
 if(row.saved_at>now()-180)return fail('他端末で登録処理中の可能性があります。登録開始から3分後に確認してください',409);
 if(p.endsWith('/clear')){
  if(input.confirmedAbsent!==true)return fail('YouTube Studioで未登録を確認してください');
  const r=await db.prepare("DELETE FROM reservation_requests WHERE channel_id=? AND request_id=? AND state='pending' AND saved_at=?").bind(ch,id,row.saved_at).run();
  return r.meta.changes?reply({cleared:true}):fail('確認状態が変わりました',409);
 }
 if(!validVideo(input.id))return fail('動画IDが不正です');
 const res=await call('https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id,snippet,status&id='+input.id,{method:'GET'});
 if(!res.ok)return fail('予約を確認できません',502);
 const b=(await res.json()).items?.[0];
 if(testOnly&&b?.status?.privacyStatus!=='private')return fail('非公開のテスト予約のみ確認できます',403);
 if(b?.id!==input.id||b.snippet?.channelId!==ch||b.snippet?.title!==row.title||Date.parse(b.snippet?.scheduledStartTime)!==Date.parse(row.start_at))return fail('チャンネル・タイトル・開始時刻が一致しません',409);
 const r=result(b,row.title);
 const updated=await db.prepare("UPDATE reservation_requests SET state='created',video_id=?,result_json=? WHERE channel_id=? AND request_id=? AND state='pending' AND saved_at=?").bind(b.id,JSON.stringify(r),ch,id,row.saved_at).run();
 return updated.meta.changes?reply(r):fail('確認状態が変わりました',409);
}
export async function markDeleted(db,ch,id){
 await db.prepare("UPDATE reservation_requests SET state='deleted' WHERE channel_id=? AND video_id=? AND state='created'").bind(ch,id).run();
}
export async function markUpdated(db,ch,b){
 if(!validVideo(b?.id)||typeof b.snippet?.title!=='string'||!Number.isFinite(Date.parse(b.snippet?.scheduledStartTime)))return;
 await db.prepare("UPDATE reservation_requests SET title=?,start_at=? WHERE channel_id=? AND video_id=? AND state='created'").bind(b.snippet.title,new Date(b.snippet.scheduledStartTime).toISOString(),ch,b.id).run();
}
