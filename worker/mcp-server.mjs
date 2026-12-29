import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {z} from 'zod';
import {makeMcpActions} from './mcp-actions.mjs';
import {mcpDispatch} from './index.mjs';

const title=z.string().trim().min(1).max(100);
const description=z.string().max(4900);
const start=z.string().describe('ISO 8601 date-time with explicit offset, e.g. 2027-01-02T13:00:00+09:00');
const privacy=z.enum(['public','unlisted','private']);
const id=z.string().regex(/^[\w-]{11}$/);
const change=z.discriminatedUnion('action',[
 z.object({action:z.literal('create'),title,scheduledStartTime:start,description:description.optional(),privacy}).strict(),
 z.object({action:z.literal('update'),id,title:title.optional(),scheduledStartTime:start.optional(),description:description.optional(),privacy:privacy.optional()}).strict(),
 z.object({action:z.literal('delete'),id}).strict()
]);
const textResult=value=>({content:[{type:'text',text:JSON.stringify(value)}]});
const run=fn=>async args=>{try{return textResult(await fn(args));}catch(e){return {...textResult({error:e.message}),isError:true};}};
export async function handleMcp(req,env,ctx){
 if(new URL(req.url).pathname!=='/mcp')return new Response('Not found',{status:404});
 if(req.headers.has('Origin')&&req.headers.get('Origin')!=='https://chatgpt.com')return new Response('Forbidden',{status:403});
 // Grants are tied to a named channel and the existing session. The session
 // is looked up again on every individual API call, not just at OAuth consent.
 if(!ctx.auth?.scope?.includes('mcp:read')||typeof ctx.props?.sessionId!=='string'||typeof ctx.props?.channelId!=='string')return new Response('Forbidden',{status:403});
 const writesEnabled=env.MCP_WRITE_ENABLED==='1'&&ctx.auth.scope.includes('mcp:write');
 const scopedEnv={...env,MCP_WRITE_ENABLED:writesEnabled?'1':'0'};
 const actions=makeMcpActions({db:env.DB,origin:new URL(req.url).origin,sid:ctx.props.sessionId,channel:ctx.props.channelId,dispatch:r=>mcpDispatch(r,scopedEnv,ctx.props.sessionId),writesEnabled});
 const server=new McpServer({name:'SÖ Live',version:'2.0.0'});
 server.registerTool('list_reservations',{title:'配信予約一覧',description:'本人チャンネルのYouTubeライブ予約を取得する。日本時間の日付・タイトルで絞り込み。既定は待機中のみ。結果 hasMore=true の場合は全件ではない。',inputSchema:{date:z.string().regex(/^\d{4}-\d\d-\d\d$/).optional(),query:z.string().max(100).optional(),includeNonWaiting:z.boolean().optional()},annotations:{readOnlyHint:true,openWorldHint:true}},run(actions.list));
 if(writesEnabled){
   server.registerTool('preview_reservation_changes',{title:'変更プレビュー',description:'予約を変更する前のプレビュー。実際のYouTube予約は変更しない。1〜10件まで。更新/削除は必ず最新の一覧でIDを特定し、作成時は公開設定を確認する。プレビュー結果の全変更をユーザーに提示し、明示承認を得る。',inputSchema:{changes:z.array(change).min(1).max(10)},annotations:{readOnlyHint:true,openWorldHint:true}},run(actions.preview));
   server.registerTool('apply_reservation_changes',{title:'確認済みの予約変更を実行',description:'ユーザーがプレビューで全件を確認し明示承認した場合のみ呼び出す。YouTube予約の作成・更新・削除を実行する。一度のみ。失敗時は自動再実行せず最新一覧を確認。',inputSchema:{planId:z.string().uuid(),confirmed:z.literal(true)},annotations:{readOnlyHint:false,destructiveHint:true,idempotentHint:false,openWorldHint:true}},run(actions.apply));
 }
 const transport=new WebStandardStreamableHTTPServerTransport({sessionIdGenerator:undefined,enableJsonResponse:true});
 await server.connect(transport);
 try{return await transport.handleRequest(req);}finally{await server.close();}
}
