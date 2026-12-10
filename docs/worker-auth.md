# SÖ Live: Google自動連携・公開運用

## 正式URL
https://so-molkky-live-api.sou-underscore.workers.dev/

旧GitHub Pages（https://souunderscore.github.io/so-molkky-live/）は切り戻し用に維持する。GASとSÖ Scoreは変更しない。旧版と新版で同じ予約を並行作成しない。旧版の未確定登録結果はYouTube Studioで解消し、必要な下書きはテキストをコピーして移行する（異なるオリジンのlocalStorageは自動移行されない）。

## 構成
同一HTTPSオリジンで画面・OAuth callback・APIを提供する。現在の公開経路はCloudflareのモジュールアップロードAPIで画面ファイルを同梱する方式（小規模個人用、別途Static Assetsアップロード権限を必要としない）。将来Static Assetsに移行する場合はworker/index.mjsとworker-distを使用できる。

- Worker: so-molkky-live-api
- DB: 専用D1、worker/schema.sql
- GOOGLE_CLIENT_ID (Text), GOOGLE_CLIENT_SECRET (Secret), GOOGLE_REDIRECT_URI (Text): 既存値を維持する。callbackは正式URL + auth/callback。
- OWNER_EMAIL (Secret), TOKEN_ENCRYPTION_KEY (Secret): 既存値を維持する。Gitに格納しない。

Google認証はopenid/email/youtube.force-ssl、PKCE・state・nonceを検証し、直接HTTPSで取得したIDトークンの発行元・audience・有効期限・メールアドレスを照合する。トークンはD1でAES-GCM暗号化する。端末別Secure/HttpOnly Cookieと30日間の絶対有効期限を設ける。必要時にアクセストークンを自動更新する。失効・解除・Cookie削除などの場合は再認証する。端末間の下書き同期は行わない。

## 開発・リリース手順
1. featureブランチで改修し、Node 24で npm ci / npm test を実行する。
2. npm run build:worker:test で test-worker-dist を作成する（テスト用タイトルの非公開予約のみ変更可能）。
3. npm run build:worker:release で release-worker-dist を作成する。release-entry.mjs が正式版のエントリ、index.mjs / reservations.mjs / test-app.mjs が同梱モジュール。Workerの既存Secret、Text、D1バインディングを保持し、同じWorkerにアップロードする。
4. PRのCI成功とレビューを確認してmainへマージ。GitHub Pagesは旧版のままCIで更新される。Cloudflareはこのリリース用ビルドを別途明示的にデプロイする（自動デプロイは未設定）。
5. 公開後、接続状態・一覧・必要な操作を確認する。既存Workerのバージョンから切り戻し可能。ただしYouTube予約やD1の書き込みはロールバックされない。

## 予約の安全対策
サーバー側でも本人チャンネル・配信待機状態を確認してから編集・削除・サムネイル変更を許可する。D1で同じリクエストIDや同じタイトル・時刻の登録を抑止し、不明な登録結果は確認するまで新規作成を止める。旧版やYouTube Studioからの操作はこの共有ロックの対象外。通信エラー時は無条件再送しない。

## 実機テスト
2026-12-11: iPhone SafariのGoogle認証・再起動時の接続・ホーム画面・一覧取得・非公開テスト予約の作成/編集/サムネイル/削除を利用者が確認。Android Chrome・ホーム画面と実際の期限切れ後の更新確認は後日（ユーザー承認によりiPhone版を先行）。トークン更新と重複抑止のモックテストをCIで実施する。自動テストは実際のYouTube予約を作成しない。
