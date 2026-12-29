// MCP uses the same authorization, reservation ledger, and waiting-video checks as the web UI.
const wait = new Set(['created','ready']);
const privacy = new Set(['private','unlisted','public']);
const vid = id=>typeof id==='string'&&/^[\w-]{11}$/.test(id);
const epoch=()=>Math.floor(Date.now()/1000);
const validStart=v=>typeof v==='string'&&/^\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d)?(?:Z|[+-]\d\d:\d\d)$/.test(v)&&Number.isFinite(Date.parse(v));
const canon=v=>new Date(v).toISOString();
const view=b=>({id:b.id,title:b.snippet.title,scheduledStartTime:b.snippet.scheduledStartTime,privacy:b.status.privacyStatus,lifeCycle:b.status.lifeCycleStatus,url:'https://www.youtube.com/watch?v='+b.id});
const snapshot=b=>JSON.stringify({id:b.id,channelId:b.snippet.channelId,title:b.snippet.title,description:b.snippet.description||'',scheduledStartTime:b.snippet.scheduledStartTime,scheduledEndTime:b.snippet.scheduledEndTime||'',categoryId:b.snippet.categoryId||'',privacy:b.status.privacyStatus,lifeCycle:b.status.lifeCycleStatus,madeForKids:!!b.status.selfDeclaredMadeForKids});
const api='/api/youtube/liveBroadcasts';
const part='part=id,snippet,status';
const makeReq=(origin,path,method='GET',body)=>new Request(origin+path,{method,...(body?{headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{})});
async function read(res){
 if(!res.ok)throw Error('SÖ Live API: HTTP '+res.status+'。予約管理で状態を確認してください。');
 return res.json();
}
function assertTitle(s){if(typeof s!=='string'||!s.trim()||s.trim().length>100)throw Error('タイトルは1〜100文字です。');return s.trim();}
function assertStart(s){if(!validStart(s)||Date.parse(s)<=Date.now())throw Error('開始時刻はタイムゾーンを明示した未来の日時にしてください。');return canon(s);}
function assertPrivacy(p){if(!privacy.has(p))throw Error('公開設定が不正です。');return p;}
function assertDescription(d){if(typeof d!=='string'||d.length>4900)throw Error('説明文は4900文字以内です。');return d;}
function owns(b, channel){return vid(b?.id)&&b.snippet?.channelId===channel&&typeof b.snippet?.title==='string'&&!!b.status;}
export function makeMcpActions({db,origin,sid,channel,dispatch,writesEnabled,checkLiveDuplicates=false}){
 const send=(path,method,body)=>dispatch(makeReq(origin,path,method,body));
 const get=async id=>{
   if(!vid(id))throw Error('動画IDが不正です。');
   const b=(await read(await send(api+'?'+part+'&id='+id))).items?.[0];
   if(!owns(b,channel)||b.id!==id||!wait.has(b.status.lifeCycleStatus))throw Error('本人の配信待機中の予約だけ変更できます。');
   return b;
 };
 const list=async({date,query,includeNonWaiting=false}={})=>{
   if(date!==undefined&&(!/^\d{4}-\d\d-\d\d$/.test(date)||!Number.isFinite(Date.parse(date))))throw Error('日付は YYYY-MM-DD です。');
   let pageToken='',items=[];
   for(let i=0;i<10;i++){
     const data=await read(await send(api+'?'+part+'&mine=true&broadcastType=all&maxResults=50'+(pageToken?'&pageToken='+encodeURIComponent(pageToken):'')));
     for(const b of data.items||[]){
       if(!owns(b,channel)||(!includeNonWaiting&&!wait.has(b.status.lifeCycleStatus)))continue;
       const start=Date.parse(b.snippet.scheduledStartTime);
       if(date&&(!Number.isFinite(start)||new Date(start+9*3600000).toISOString().slice(0,10)!==date))continue;
       if(query&&!b.snippet.title.toLowerCase().includes(query.toLowerCase()))continue;
       items.push(view(b));
     }
     pageToken=data.nextPageToken||'';if(!pageToken)break;
   }
   items.sort((a,b)=>String(a.scheduledStartTime).localeCompare(String(b.scheduledStartTime)));
   return {items,hasMore:!!pageToken,timezone:'Asia/Tokyo',writesEnabled};
 };
 // The ledger protects SÖ Live writes. Also check actual waiting reservations
 // at preview and immediately before apply to reduce external Studio duplicates.
 async function assertNoLiveDuplicates(plan){
   if(!checkLiveDuplicates)return;
   const creates=plan.filter(p=>p.action==='create');
   if(!creates.length)return;
   const current=await list();
   if(current.hasMore)throw Error('一覧が不完全なため重複を確認できません。SÖ Liveで確認してください。');
   for(const p of creates){
     const s=p.body.snippet;
     if(current.items.some(b=>b.title.trim()===s.title&&Date.parse(b.scheduledStartTime)===Date.parse(s.scheduledStartTime)))throw Error('同じタイトル・時刻の予約がすでに存在します。');
   }
 }
 const preview=async({changes})=>{
   if(!Array.isArray(changes)||!changes.length||changes.length>10)throw Error('1〜10件ずつ指定してください。');
   const seen=new Set(),createKeys=new Set(),plan=[],summary=[];
   for(const c of changes){
     if(c.action==='create'){
       const title=assertTitle(c.title),scheduledStartTime=assertStart(c.scheduledStartTime),description=assertDescription(c.description||''),privacyStatus=assertPrivacy(c.privacy);
       const createKey=title+'\n'+scheduledStartTime;if(createKeys.has(createKey))throw Error('同一タイトル・時刻の作成が重複しています。');createKeys.add(createKey);
       const body={snippet:{title,description,scheduledStartTime},status:{privacyStatus,selfDeclaredMadeForKids:false},contentDetails:{enableAutoStart:false,enableAutoStop:false,enableDvr:true}};
       plan.push({action:'create',requestId:crypto.randomUUID(),body});
       summary.push({action:'create',after:{title,scheduledStartTime,description,privacy:privacyStatus}});
       continue;
     }
     if(!['update','delete'].includes(c.action)||seen.has(c.id))throw Error('操作または動画IDが重複・不正です。');
     seen.add(c.id);
     const b=await get(c.id),before=view(b);
     if(c.action==='delete'){plan.push({action:'delete',id:b.id,snapshot:snapshot(b)});summary.push({action:'delete',before});continue;}
     const s=b.snippet,t=b.status;
     const title=c.title===undefined?s.title:assertTitle(c.title);
     const scheduledStartTime=c.scheduledStartTime===undefined?s.scheduledStartTime:assertStart(c.scheduledStartTime);
     const description=c.description===undefined?s.description||'':assertDescription(c.description);
     const privacyStatus=c.privacy===undefined?t.privacyStatus:assertPrivacy(c.privacy);
     if(c.title===undefined&&c.scheduledStartTime===undefined&&c.description===undefined&&c.privacy===undefined)throw Error('更新項目を指定してください。');
     if(s.scheduledEndTime&&Date.parse(s.scheduledEndTime)<=Date.parse(scheduledStartTime))throw Error('終了予定時刻より後には変更できません。');
     const snippet={title,description,scheduledStartTime,...(s.scheduledEndTime?{scheduledEndTime:s.scheduledEndTime}:{}),...(s.categoryId?{categoryId:s.categoryId}:{})};
     const body={id:b.id,snippet,status:{privacyStatus,selfDeclaredMadeForKids:!!t.selfDeclaredMadeForKids}};
     plan.push({action:'update',id:b.id,snapshot:snapshot(b),body});
     summary.push({action:'update',before:{...before,...(c.description!==undefined?{description:s.description||''}:{})},after:{...before,title,scheduledStartTime,privacy:privacyStatus,...(c.description!==undefined?{description}:{})}});
   }
   await assertNoLiveDuplicates(plan);
   const id=crypto.randomUUID();
   await db.batch([db.prepare('DELETE FROM mcp_plans WHERE expires_at<=?').bind(epoch()),db.prepare('INSERT INTO mcp_plans(id,session_id,channel_id,plan,expires_at) VALUES(?,?,?,?,?)').bind(id,sid,channel,JSON.stringify(plan),epoch()+600)]);
   return {planId:id,expiresInSeconds:600,writesEnabled,changes:summary,warning:'未実行です。変更内容・削除対象をユーザーに提示し、明示的な承認後のみ apply を実行してください。'};
 };
 const apply=async({planId,confirmed})=>{
   if(!writesEnabled)throw Error('この接続では予約の変更は未有効化です。');
   if(confirmed!==true||typeof planId!=='string')throw Error('変更内容を確認してから実行してください。');
   // DELETE RETURNING is atomic in D1: never replay an accepted plan.
   const row=await db.prepare('DELETE FROM mcp_plans WHERE id=? AND session_id=? AND channel_id=? AND expires_at>? RETURNING plan').bind(planId,sid,channel,epoch()).first();
   if(!row)throw Error('確認内容が期限切れ・実行済みです。予約一覧を再取得してください。');
   const plan=JSON.parse(row.plan);
   await assertNoLiveDuplicates(plan);
   // All existing targets are checked before any write. During execution check each again.
   for(const p of plan)if(p.id&&snapshot(await get(p.id))!==p.snapshot)throw Error('予約が確認時点から変更されています。変更内容を作り直してください。');
   const results=[];
   for(let i=0;i<plan.length;i++){
     const p=plan[i];
     try{
       if(p.id&&snapshot(await get(p.id))!==p.snapshot)throw Error('予約内容が変わりました。');
       const res=p.action==='create'?await send('/api/reservations/create','POST',{requestId:p.requestId,body:p.body}):p.action==='update'?await send(api+'?part=snippet,status','PUT',p.body):await send(api+'?id='+p.id,'DELETE');
       if(!res.ok)throw Error('HTTP '+res.status);
       const b=p.action==='delete'?null:await res.json();
       results.push({action:p.action,id:p.id||b.id,status:'success',url:p.action==='delete'?undefined:'https://www.youtube.com/watch?v='+(p.id||b.id)});
     }catch{
       results.push({action:p.action,id:p.id,status:'needs_review',message:'結果が不明、または変更に失敗しました。一覧を再取得してください。'});
       for(const rest of plan.slice(i+1))results.push({action:rest.action,id:rest.id,status:'not_attempted'});
       break;
     }
   }
   return {results};
 };
 return {list,preview,apply};
}
