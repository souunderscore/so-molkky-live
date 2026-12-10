// Produce reproducible self-contained Worker packages without external asset uploads.
const fs=require('node:fs'),path=require('node:path'),cp=require('node:child_process');
const production=process.argv.includes('--production');
const root=path.resolve(__dirname,'..'),out=path.join(root,production?'release-worker-dist':'test-worker-dist');
cp.execFileSync(process.execPath,[path.join(root,'scripts/build-worker.cjs'),...(production?[]:['--test-only'])],{stdio:'inherit'});
fs.rmSync(out,{recursive:true,force:true});fs.mkdirSync(out,{recursive:true});
const files={'/index.html':'text/html; charset=utf-8','/app.css':'text/css; charset=utf-8','/client.js':'application/javascript; charset=utf-8','/ui.js':'application/javascript; charset=utf-8','/privacy.html':'text/html; charset=utf-8','/icons/apple-touch-icon.png':'image/png','/icons/icon-192.png':'image/png'};
const assets={};
for(const [name,type] of Object.entries(files)){const b=fs.readFileSync(path.join(root,'worker-dist',name.slice(1)));const base64=type==='image/png';assets[name]={type,base64,content:b.toString(base64?'base64':'utf8')};}
for(const name of ['index.mjs','reservations.mjs','test-app.mjs'])fs.copyFileSync(path.join(root,'worker',name),path.join(out,name));
fs.writeFileSync(path.join(out,production?'release-entry.mjs':'test-entry.mjs'),"import {bundledApp} from './test-app.mjs';\nexport default bundledApp("+JSON.stringify(assets)+",{testOnly:"+!production+"});\n");
