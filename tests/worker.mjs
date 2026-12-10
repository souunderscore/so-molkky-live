import test from 'node:test';
import assert from 'node:assert/strict';
import worker,{youtubeTarget} from '../worker/index.mjs';
const origin='https://example.workers.dev';
const env={DB:{prepare(){throw Error('DB must not be accessed for rejected requests');}},GOOGLE_CLIENT_ID:'test',GOOGLE_CLIENT_SECRET:'test',OWNER_EMAIL:'owner@example.com',TOKEN_ENCRYPTION_KEY:'test',GOOGLE_REDIRECT_URI:origin+'/auth/callback',ASSETS:{fetch:()=>new Response('asset')}};
test('static requests do not need auth',async()=>assert.equal(await (await worker.fetch(new Request(origin+'/'),env)).text(),'asset'));
test('missing server configuration fails closed',async()=>assert.equal((await worker.fetch(new Request(origin+'/auth/session'),{})).status,503));
test('cross origin writes are blocked',async()=>assert.equal((await worker.fetch(new Request(origin+'/auth/logout',{method:'POST',headers:{Origin:'https://evil.example','X-SO-Live':'1'}}),env)).status,403));
test('unauthenticated requests do not reach YouTube',async()=>assert.equal((await worker.fetch(new Request(origin+'/api/youtube/liveBroadcasts',{headers:{'X-SO-Live':'1'}}),env)).status,401));
test('invalid callback state fails without DB access',async()=>assert.equal((await worker.fetch(new Request(origin+'/auth/callback?state=bad&code=bad'),env)).headers.get('Location'),'/?auth=failed'));
test('proxy limits URLs and HTTP methods',()=>{
 assert.equal(youtubeTarget('/api/youtube/liveBroadcasts','POST','?part=snippet,status,contentDetails'),'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=snippet%2Cstatus%2CcontentDetails');
 assert.equal(youtubeTarget('/api/youtube/liveBroadcasts','POST','?part=snippet,status,contentDetails&key=abc'),null);
 assert.equal(youtubeTarget('/api/youtube/videos','DELETE','?id=abcdefghijk'),null);
 assert.equal(youtubeTarget('/api/youtube/thumbnails','GET','?videoId=abcdefghijk&uploadType=media'),null);
 assert.equal(youtubeTarget('/api/youtube/liveBroadcasts','GET','?part=id,snippet,status&mine=true&broadcastType=all&maxResults=50'),'https://www.googleapis.com/youtube/v3/liveBroadcasts?part=id%2Csnippet%2Cstatus&mine=true&broadcastType=all&maxResults=50');
});
