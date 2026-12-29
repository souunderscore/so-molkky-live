// Produce reproducible self-contained Worker packages without external asset uploads.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const production=process.argv.includes('--production');
const root=path.resolve(__dirname,'..'),out=path.join(root,production?'release-worker-dist':'test-worker-dist');
cp.execFileSync(process.execPath,[path.join(root,'scripts/build-worker.cjs'),...(production?[]:['--test-only'])],{stdio:'inherit'});
fs.rmSync(out,{recursive:true,force:true});fs.mkdirSync(out,{recursive:true});
const files={'/index.html':'text/html; charset=utf-8','/app.css':'text/css; charset=utf-8','/client.js':'application/javascript; charset=utf-8','/ui.js':'application/javascript; charset=utf-8','/privacy.html':'text/html; charset=utf-8','/icons/apple-touch-icon.png':'image/png','/icons/icon-192.png':'image/png'};
const assets={};
for(const [name,type] of Object.entries(files)){const b=fs.readFileSync(path.join(root,'worker-dist',name.slice(1)));const base64=type==='image/png';assets[name]={type,base64,content:b.toString(base64?'base64':'utf8')};}
for(const name of ['index.mjs','reservations.mjs','test-app.mjs','mcp-actions.mjs','mcp-server.mjs','mcp-oauth.mjs'])fs.copyFileSync(path.join(root,'worker',name),path.join(out,name));
fs.writeFileSync(path.join(out,production?'release-entry.mjs':'test-entry.mjs'),"import {bundledApp} from './test-app.mjs';\nimport {isMcpRoute,mcpOAuth} from './mcp-oauth.mjs';\nconst app=bundledApp("+JSON.stringify(assets)+",{testOnly:"+!production+"});\nexport default {fetch(req,env,ctx){return isMcpRoute(new URL(req.url).pathname)?mcpOAuth(req,{...env,TEST_ONLY:'"+(production?"0":"1")+"' },ctx):app.fetch(req,env,ctx);}};\n");

// Bundle SDK/provider dependencies for the existing Cloudflare module upload path.
require('esbuild').buildSync({entryPoints:[path.join(out,production?'release-entry.mjs':'test-entry.mjs')],outfile:path.join(out,'worker-bundle.mjs'),bundle:true,format:'esm',minify:true,platform:'browser',target:'es2022',external:['cloudflare:workers'],logLevel:'warning'});
