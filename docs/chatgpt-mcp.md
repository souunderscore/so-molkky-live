# SÖ Live × ChatGPT (MCP)
 
既存の SÖ Live と同じ Worker に MCP の Streamable HTTP 接続口 /mcp を追加。
App に渡すのは OAuth の MCP 専用トークンであり、Google トークンや Cookie は渡さない。
初回の ChatGPT 認可では SÖ Live の本人 Google セッションでログインし、チャンネルと許可内容を確認する。
OAuth の認可コード・PKCE・CIMD・DCR・トークン検証は Cloudflare Workers OAuth Provider 1.5.0、
ツール通信は MCP SDK 1.32.3 を使用。
 
## ツール
- list_reservations: 待機中の本人チャンネル予約を取得。日付 (JST)・タイトル指定可。
- preview_reservation_changes: 作成/更新/削除の差分を生成。最大10件、10分で期限切れ。
- apply_reservation_changes: 確認済みのプレビューを一度限り実行。対象が変化した場合は中止。
  作成は既存の共有記録に従う。更新は動画IDを保持する。失敗時は残りを止める。
 
Google認証とチャンネル検証は既存の backend を再利用し、配信中・終了済みの変更は拒否。
認可は連携時のブラウザセッションに紐づく。ログアウトや30日経過後は再接続。
MCP_WRITE_ENABLED を設定しない／0 の場合は読み取りツールだけを公開し、サーバーでも変更を拒否する。
本番での変更を有効にする前に、読み取り・OAuth・非公開テスト予約の作成/編集/削除を実機確認する。
有効化後は ChatGPT の接続をやり直して、mcp:write を含む認可を得る。
 
## リリース
1. npm ci / npm test。既存ブラウザと GAS のテストも実行する。
2. 専用の Workers KV namespace を OAUTH_KV として追加（他アプリと共用しない）。
3. 既存の D1 へ schema.sql の mcp_plans と index のみ追加。
4. npm run build:worker:release の release-worker-dist/worker-bundle.mjs をメインモジュールとしてアップロード。
   既存の D1, Text, Secret を維持する。互換性フラグ global_fetch_strictly_public を追加し、MCP_WRITE_ENABLED は 0。
5. /mcp の未認証リクエストが 401、/.well-known/oauth-protected-resource/mcp が正しい resource を返すこと、
   既存アプリと /auth/session が従来通り動くことを確認。
6. ChatGPT の個人プラグインに正確な MCP endpoint を設定し、本人 Google 認証と予約取得を確認。
   既存セッションを再利用する場合も明示的な認可が必要。
7. 非公開テスト予約で変更を検証後に MCP_WRITE_ENABLED=1 とし、再認可する。
 
Cloudflare のバージョン切り戻しでコードを戻せる。YouTube予約変更は元に戻らない。
確定操作で通信結果が不明な場合は無条件に再実行しない。


## iPhone: private Site MCP bridge
The owner-private Site MCP exposes a read-only list of waiting reservations for a JST date.
The server-side `SITE_BRIDGE_SECRET` is shared only between the Site and this Worker.
The Site verifies the authenticated caller's verified email against its `SITE_OWNER_EMAIL`;
the Worker never trusts a caller-supplied email or browser header for bridge requests.
Use `/api/site-bridge/connect` on the production Worker to approve or revoke the
link explicitly from an authenticated owner browser session. The link is bound to
one existing encrypted D1 session; revocation, logout or expiry disables access.
The bridge accepts only GET on `/api/site-bridge/reservations`, has no write endpoint,
and does not expose Google tokens or session identifiers. Apply the updated
`worker/schema.sql` before deployment. Keep `MCP_WRITE_ENABLED=0` for this stage.

Mobile form approval uses a fresh host-only, Secure, HttpOnly, SameSite=Strict CSRF cookie and matching hidden form token. Known foreign origins and cross-site submissions are rejected; Safari's null/omitted Origin is safe only with the matching token.

## Mobile Site: separate title/time update grant
The existing read-only consent remains read-only. An authenticated owner can separately
enable title and scheduled start time edits on the same /api/site-bridge/connect page.
The owner can revoke edit access without revoking reads. The read link and the edit
grant are checked at each request and both are disabled on logout or session expiry.
Only the Site's authenticated bridge can preview or apply updates (POST /api/site-bridge/preview,
POST /api/site-bridge/apply). No direct MCP write flag is enabled. Preview stores a
single-use, ten-minute plan tied to the grant generation. Apply requires explicit
confirmation and rejects stale, already used or revoked plans. Only waiting videos
on the linked owner channel may be edited; no create, delete, description or privacy changes
can be requested. Existing video IDs and links are preserved. All tests use mocked
Google/YouTube responses. The existing D1 table is reused; no migrations are needed.

## Mobile Site: separate create/delete grant
The owner may additionally allow creation/deletion on the same connect page, independently
from title/time edits. Existing grants are not upgraded automatically. Preview accepts up to
10 create/update/delete actions; new reservations require title, future JST start and explicit
privacy, optional description. Existing video IDs must be selected from the actual list.
Creation checks actual waiting reservations for duplicate title/time at preview and apply,
then uses the shared create ledger (including its uncertainty lock). Deletion is irreversible;
only explicitly approved, unchanged, owner-channel waiting videos are eligible.
The plan is single-use and bound to the exact grant generations. Revoking either grant,
relinking or signing out invalidates plans. No enabling of global MCP_WRITE_ENABLED is needed.
Existing D1 tables are reused; no migration is required.

### 共通サムネイル付き新規予約
Site bridge の preview に任意の `thumbnail: {mime, base64}` を渡せます。全件が create のプランに限定し、JPEG/PNG の実データ（512 KiB以下）を一度だけ期限付きプランに保存します。プレビューは画像の MIME、バイト数、SHA-256 を返すだけで、YouTube への変更はありません。利用者が画像と新規予約の内容を明示的に承認してから、作成成功で得た本人の配信待機中動画IDにのみ画像をアップロードします。アップロードに失敗した場合は予約の成功と `thumbnailState: error` を区別し、予約を再作成しないでください。旧プランは配列形式も読めます。添付画像は公開リポジトリに保存しません。
