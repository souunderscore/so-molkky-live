import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {makeMcpActions} from '../worker/mcp-actions.mjs';
import {handleMcp} from '../worker/mcp-server.mjs';
function setup(writesEnabled=true){
 const raw=new DatabaseSync(':memory:');
 raw.exec(readFileSync(new URL('../worker/schema.sql',import.meta.url),'utf8'));
 const adapt=(sql,a=[])=>({bind:(...b)=>adapt(sql,b),first:async()=>raw.prepare(sql).get(...a),run:async()=>({meta:{changes:Number(raw.prepare(sql).run(...a).changes)}})});
 const db={prepare:adapt,batch:async xs=>{for(const x of xs)await x.run();}};
 const b={id:'abcdefghijk',snippet:{channelId:'ch',title:'未定 vs SÖ',description:'keep me',scheduledStartTime:new Date(Date.now()+3600000).toISOString()},status:{privacyStatus:'private',lifeCycleStatus:'ready'}};
 const other={id:'abcdefghijl',snippet:{...b.snippet,channelId:'other'},status:b.status};
 let writes=0;
 const dispatch=async req=>{
   if(req.method==='GET'){
     const id=new URL(req.url).searchParams.get('id');
     return Response.json({items:id?(id===b.id?[b]:[other]):[b,other]});
   }
   writes++;if(req.method==='DELETE')return new Response(null,{status:204});
   const p=await req.json();if(req.method==='PUT'){assert.equal(p.snippet.description,'keep me');b.snippet.title=p.snippet.title;return Response.json(b);}
   return Response.json({id:'abcdefghijm'});
 };
 const actions=makeMcpActions({db,origin:'https://test.example',sid:'owner',channel:'ch',dispatch,writesEnabled});
 return {actions,b,raw,writes:()=>writes};
}
test('only own waiting reservations; preview is non-mutating; update preserves description',async()=>{
 const {actions,b,raw,writes}=setup();
 assert.equal((await actions.list()).items.length,1);
 const p=await actions.preview({changes:[{action:'update',id:b.id,title:'まさやん vs SÖ'}]});
 assert.equal(writes(),0);assert.equal(p.changes[0].before.title,'未定 vs SÖ');
 await assert.rejects(actions.apply({planId:p.planId,confirmed:false}));
 assert.equal((await actions.apply({planId:p.planId,confirmed:true})).results[0].status,'success');
 assert.equal(writes(),1);assert.equal(b.snippet.title,'まさやん vs SÖ');
 await assert.rejects(actions.apply({planId:p.planId,confirmed:true}));assert.equal(writes(),1);
 raw.close();
});
test('stale target, other channel, live, duplicate create and read-only mode cannot write',async()=>{
 const {actions,b,raw,writes}=setup();
 await assert.rejects(actions.preview({changes:[{action:'delete',id:'abcdefghijl'}]}));
 const p=await actions.preview({changes:[{action:'delete',id:b.id}]});b.status.lifeCycleStatus='live';
 await assert.rejects(actions.apply({planId:p.planId,confirmed:true}));
 const create={action:'create',title:'Test',scheduledStartTime:new Date(Date.now()+3600000).toISOString().replace(/\.\d{3}Z$/,'Z'),privacy:'private'};
 await assert.rejects(actions.preview({changes:[create,create]}));assert.equal(writes(),0);raw.close();
 const ro=setup(false);const plan=await ro.actions.preview({changes:[create]});
 await assert.rejects(ro.actions.apply({planId:plan.planId,confirmed:true}));assert.equal(ro.writes(),0);ro.raw.close();
});
test('MCP SDK discovers read-only tools without credentials for writes',async()=>{
 const ctx={props:{sessionId:'id',channelId:'ch'},auth:{scope:['mcp:read']}};
 const request=data=>new Request('https://test.example/mcp',{method:'POST',headers:{'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify(data)});
 const r=await handleMcp(request({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),{},ctx);
 assert.equal(r.status,200);
 const data=await r.json();
 assert.deepEqual(data.result.tools.map(t=>t.name),['list_reservations']);
 const w=await handleMcp(request({jsonrpc:'2.0',id:1,method:'tools/list',params:{}}),{MCP_WRITE_ENABLED:'1'},{...ctx,auth:{scope:['mcp:read','mcp:write']}});
 assert.equal((await w.json()).result.tools.length,3);
 assert.equal((await handleMcp(request({jsonrpc:'2.0',id:2,method:'tools/list'}),{},{})).status,403);
});
