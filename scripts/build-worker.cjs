// Build an isolated same-origin Worker distribution; leave GitHub Pages unchanged.
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname,'..'), out=path.join(root,'worker-dist');
fs.rmSync(out,{recursive:true,force:true});
fs.mkdirSync(out,{recursive:true});
for (const name of ['index.html','app.css','client.js','ui.js']) fs.copyFileSync(path.join(root,'pages',name),path.join(out,name));
fs.cpSync(path.join(root,'pages','icons'),path.join(out,'icons'),{recursive:true});
let html=fs.readFileSync(path.join(out,'index.html'),'utf8');
html=html.replace('<title>Live Scheduler</title>','<meta name="so-live-server" content="1"><title>SÖ Live</title>').replace('<h1>Live Scheduler</h1>','<h1>SÖ Live</h1>').replace('<script src="https://accounts.google.com/gsi/client" async></script>','').replace('<label for="oauthClientId">クライアントID</label>','<label for="oauthClientId" hidden>クライアントID</label>').replace('初回のみ設定します。接続情報はページを閉じると失われます。','この端末の接続を保持し、必要な時に自動更新します。接続を解除すると、この端末の接続を終了します。').replace('href="https://github.com/souunderscore/so-molkky-live/blob/main/docs/pages-migration.md"','href="/privacy.html"').replace('>設定手順</a>','>プライバシーポリシー</a>');
if(process.argv.includes('--test-only')){
  html=html.replace('<meta name="so-live-server" content="1">','<meta name="so-live-server" content="1"><meta name="so-live-test" content="1">').replace('<p class="muted">YouTubeの試合予約</p>','<p class="muted">実機検証版：非公開の「【SÖ Liveテスト】」予約だけ変更できます。</p>').replace('<option value="public">公開</option>','').replace('<option value="unlisted">限定公開</option>','').replace('<option value="private">非公開</option>','<option value="private" selected>非公開</option>');
}
fs.writeFileSync(path.join(out,'index.html'),html);
fs.copyFileSync(path.join(root,'worker','privacy.html'),path.join(out,'privacy.html'));
