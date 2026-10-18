# Akatuki Knowledge

Cloudflare D1を知識データの正本として扱い、Obsidian VaultとはMarkdownで双方向同期する個人用ナレッジ管理システムです。検索・AI質問・整理・更新履歴を提供します。D1とWindows上のVaultはローカル同期スクリプトで双方向同期し、YAOSはそのVaultをWindowsとiPhone間で同期する役割に使えます。YAOSをD1のイベント通知やAPI認証には流用しません。

## 実装状況

- ローカルのソース・テスト・ビルド構成：実装済み
- Cloudflare D1 `Akatuki-knowledge`：マイグレーション `0001`〜`0007` 適用済み（2026-10-18確認）
- 専用Worker：Version ID `17c3215e-69e5-4e4b-88ef-520c41b560cd` をデプロイ済み。Cronは1時間ごと。`/health` は `ok: true` を返す
- Cloudflare Secret名：`API_TOKEN`、`GEMINI_API_KEY`、`TELEGRAM_BOT_TOKEN`、`TELEGRAM_ALLOWED_CHAT_ID`、`TELEGRAM_WEBHOOK_SECRET` を確認。秘密値は取得していない。`PRIVACY_BLOCKLIST` は未設定
- Telegram webhookのURL登録を確認済み。2026-10-18の実会話ではユーザーメッセージ・Bot応答・Gemini処理成功がD1の記録で確認済み。実障害の通知もTelegramへ1件配信された。
- 実Vault双方向同期：初回は4件D1へ送信、3件Vaultへ出力、594件変更なし、競合1件を競合フォルダへ保存、退避0件。2回目は0件送信・0件出力・602件変更なし・競合0件（2026-10-18）
- 本番D1：Obsidianノート600件、Telegramノート2件、論理アーカイブ0件（0006適用後に確認）
- YAOS：Windows上の実VaultにYAOSプラグイン v2.1.1 があり、プラグイン宣言はデスクトップ専用ではありません。YAOSをWindows↔iPhoneのVault同期に使えます。YAOS Workerや設定は変更していません。iPhone実機のYAOS同期は動作中です（蒼太さんの申告、2026-10-18）
- エラー通知：自動整理エラー・Gemini上限・AI設定不足を本文なしでD1に記録し、Telegramへ通知。送信失敗はCronで再試行。種類ごとに1日単位で重複をまとめる

## 機能

- APIトークンで保護したWorker API
- Obsidian VaultとWorker間でMarkdownを双方向同期するローカルスクリプト
- D1で明示的に論理アーカイブされたノートは `Akatuki Knowledge/Archive/` へ移動し、D1で復元すると元のパスへ再出力。Vaultで消えたファイルを削除として自動伝播することはしない
- D1への原文・タグ・要約・更新日時の保存
- Telegramの自然な会話、知識の検索・回答・記録に対応。`/save 本文` による明示保存も可能。Telegramノートはファイルパスを持たず、独立IDで管理
- `update_id` 重複排除、許可チャットIDとWebhook secret headerの検証、直近40件の会話履歴。通常会話から知識の記録・検索・回答を判断し、雑談や一時情報を避けて事実・判断根拠・手順を記録する。「今のなし」で直前の記録を履歴付きで戻し、「ここまでに出た知識まとめて」で会話を要約、「○○再整理して」で対象ノートを再整理する
- Botへの改善提案は知識とは分けて候補保存し、「反映して」の承認後だけ設定へ適用する。承認済み設定は版履歴を残し、直前の改善を戻せる
- AI整理で知識種別（事実・経緯／判断根拠／手順）と適用範囲（プロジェクト固有／汎用）を分類する
- 本文の更新前バージョンを `note_revisions` に保存
- 日本語の部分一致検索（意味検索ではありません）
- ノートごとのAI送信許可
- AI送信前のペイロードプレビュー、明示確認、プレビューと送信時の内容照合
- メールアドレス・電話番号・郵便番号・IPアドレス・クエリ付きURLなどの検出と置換
- 実際のパスワード・APIキー・トークン・秘密鍵などの認証情報を検出した場合の送信拒否
- 病歴・金融・住所などの語では保留せず、識別情報や設定したブロックリスト語を置換してAI整理
- 認証情報が検出されたノートはAI送信をブロック
- AIタグはユーザータグと別に保存し、関連語から他ノートへの実リンクを作成
- 整理の失敗回数と再試行時刻をD1に保存し、1時間ごとのCronで再試行
- APIからノートを論理削除・訂正し、訂正前の本文を履歴に保存
- Gemini APIを使った質問応答と要約・タグ付け
- 本文や質問を保存しないAI監査ログ
- Telegramから自動記録したノートはAI整理許可済み。Obsidianノートは既存どおり明示許可が必要。認証情報を含む本文はAI送信をブロック
- QueueやWorkflowを使わず、D1を整理待ちの正本として使用。受信時に整理し、失敗は15分から最大24時間のバックオフ（Cronは1時間ごと）で再試行
- 添付ファイルは同期対象外

## AI送信ルール

1. ObsidianノートのAI送信許可は初期状態でOFFです。TelegramノートはONで登録し、機微語では保留しません。認証情報を含むノートは常にブロックです。
2. 質問に関連するノートから必要な抜粋だけを使い、ノートのタイトルとパスは原則送信しません。
3. 病歴・金融・住所などの語では自動整理を保留しません。メール・電話・郵便番号・IP・URLクエリ、明示ラベル付きの口座番号・カード番号・個人番号・住所、および `PRIVACY_BLOCKLIST` に設定した語を置換します。`PRIVACY_BLOCKLIST` は初期設定では空です。実際の認証情報らしい値を含むノートは送信しません。
4. 質問や送信候補のノートに実際の認証情報が検出された場合、質問に認証情報が含まれていればリクエストを拒否し、ノート内で検出された場合はそのノートを送信候補から除外します。認証情報の説明文や単語だけでは拒否しません。
5. 検出した認証情報はプレビュー・派生プロンプトでも伏せます。パターン検出は完全ではなく、すべての秘密情報を検出できる保証はありません。
6. メールアドレス等の検出・置換は匿名化を保証しません。AI質問では、送信前プレビューを確認して明示的に送信します。自動整理を許可したノートは受信時・再試行時に送信します。
7. このシステムは、認証情報を除去・拒否したうえで、AI送信が許可されたノートの個人情報や機微情報をGeminiへ自動送信します。Gemini無料枠の入力はGoogleの製品改善に使われる場合があります。利用者がGoogleのデータ取扱条件を確認したうえで運用してください。

## 必要なもの

- Node.js 20以降
- Cloudflareアカウント
- Gemini APIキー（AI機能を使う場合のみ）

Cloudflare Freeプランであることをユーザー確認済み。有料プランへの変更やカード登録はしていません。Gemini APIキーはCloudflare Secretに存在し、本番Telegram会話でGemini処理の成功を確認済みです。プロジェクト単位のGemini利用上限は別途確認が必要です。

2026-10-18に確認した公式情報では、D1 Freeには1日500万行読み取り・10万行書き込み・合計5 GBの枠があり、日次上限を超えるとクエリが失敗します。検索は現状 `LIKE` 全行走査なので、データ量が増えたら索引方式を見直してください。[D1料金と上限](https://developers.cloudflare.com/d1/platform/pricing/)

Worker Freeはアカウント全体で1日10万リクエストです。このWorkerの1時間Cronは最大24実行/日で、その分も共通枠を使います。D1の日次上限もアカウント単位で、超えると各D1データベースのクエリが日付更新まで失敗します。2026-10-18時点でこのD1は約3.46 MB、保存ノート602件、論理アーカイブ0件です。アカウント全体の残量はCloudflareダッシュボードで確認してください。[Workersの上限](https://developers.cloudflare.com/workers/platform/limits/)、[D1料金と上限](https://developers.cloudflare.com/d1/platform/pricing/)

設定中の `gemini-3.6-flash` は公式の安定モデル一覧にあり、Free Tierの入出力単価は無料です。プロジェクトごとの利用上限は別途確認が必要です。Gemini無料枠では入力がGoogleの製品改善に使われると記載されています。利用者は個人情報を送信する方針を踏まえてGoogleのデータ取扱条件を確認してください。[Geminiモデル一覧](https://ai.google.dev/gemini-api/docs/models)、[Gemini料金とデータ利用](https://ai.google.dev/gemini-api/docs/pricing)

## ローカルでテスト・ビルド

```sh
npm test
npm run build
node --check src/index.js
node --check src/privacy.js
node --check scripts/sync-bidirectional.mjs
node --check dist/worker.js
```

ローカルWorkerの起動には、Cloudflareの設定とD1ローカル環境が必要です。

```sh
npm run db:local
npm run dev
```

`.dev.vars` はGitに登録されません。ローカルで必要な場合は以下のように設定します。

```text
API_TOKEN=十分に長いランダム文字列
# AIを試す場合のみ設定
GEMINI_API_KEY=Google AI Studioで発行したAPIキー
```

## Cloudflareの設定

`wrangler.jsonc` は専用Worker名 `akatuki-knowledge` とD1 `Akatuki-knowledge` を指定しています。デプロイ先は既存のYAOSとは別です。

APIトークンとAIキーはソースコードや設定ファイルに直接書かず、Worker Secretとして設定します。

```sh
npx wrangler secret put API_TOKEN
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put TELEGRAM_BOT_TOKEN
npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
npx wrangler secret put TELEGRAM_ALLOWED_CHAT_ID
# 任意。送信前に伏せたい追加の語をカンマ区切りで設定
npx wrangler secret put PRIVACY_BLOCKLIST
```

許可チャットID `8913169731` はWorker Secret `TELEGRAM_ALLOWED_CHAT_ID` に登録済みです。Webhookは次のコマンドで安全に登録できます。Bot tokenは画面に表示されず、ソースやシェル履歴にも保存しません。Cloudflareにログインした状態でリポジトリから実行してください。`setWebhook` は保留中の更新を破棄しません。

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\register-telegram-webhook.ps1
```

スクリプトはランダムなWebhook secretを生成してWorker Secretへ保存し、Telegram Bot APIへWebhookを設定したあと、URLを再取得して確認します。Webhookは指定チャットIDだけを処理します。画像・音声・添付ファイルは対象外です。

AIを使わない間は `GEMINI_API_KEY` を設定しなくて構いません。専用WorkerはFreeプラン前提で扱い、有料プランへの変更やカード登録は行いません。Gemini APIキーSecretは存在しますが、API呼び出しは未検証です。

## Obsidianと双方向同期

**自動実行**：`.\scripts\register-sync-task.ps1` を一度実行すると、Windowsタスクスケジューラのタスク `AkatukiKnowledgeSync` がログオン時と5分ごとに無人で同期します（`sync-vault.ps1 -Unattended`）。ログは `C:\Users\sou\AppData\Local\AkatukiKnowledge\sync.log` に変更・警告・失敗だけを記録します。削除は `.\scripts\register-sync-task.ps1 -Remove`。以下は手動実行の例です。

PowerShellの例です。`scripts/sync-vault.ps1` は実際のVault（既定は `C:\Users\sou\Documents\Obsidian Vault`）とWorkerを双方向同期します。初回はWorkerの `API_TOKEN` を入力し、同期成功後にWindowsユーザー用のDPAPI暗号化でローカル保存します。2回目以降は入力不要です。保存先はプロジェクト外の `%LOCALAPPDATA%\AkatukiKnowledge\api-token.dpapi` です。

```powershell
.\scripts\sync-vault.ps1
```

別のVaultを同期する場合は `-Vault "C:\path\to\your\vault"` を指定します。同期基準のハッシュは `%LOCALAPPDATA%\AkatukiKnowledge` に保存します。Obsidianの変更はWorkerへ送信し、Worker上の新規・変更ノート（Telegramノートを含む）はMarkdownとしてVaultへ書き出します。Telegramノートは `Akatuki Knowledge/Telegram/` に保存します。競合時はObsidianの元ファイルを残し、Worker側の版を `Akatuki Knowledge/Conflicts/` に保存します。初回に同じIDの内容が食い違う場合も競合として両方を残します。強制的に同一内容を再送する場合は `-Force` を付けます。トークンを入れ替える場合は `-SetToken` を付けます。

同期スクリプトはMarkdownファイルだけを対象にし、`.obsidian`、隠しディレクトリ、添付ファイルを同期しません。500 KBを超えるローカルファイルはスキップし、リクエスト上限の範囲内で最大10件ずつ送信します。削除は同期で伝播せず、Vaultで削除したノートもWorkerに残ります。Workerで論理削除したノートは同期一覧から外れますが、ローカルのMarkdownファイルは自動削除しません。

## API

- `GET /health` — 公開ヘルスチェック
- `GET /api/notes?limit=50` — ノート一覧
- `GET /api/notes/:id/related` — 実際に関連づいたノート一覧
- `DELETE /api/notes/:id` — ノートを論理削除
- `POST /api/notes/:id/correction` — 本文を訂正し、訂正前を履歴に保存（JSON: `content`, 任意で `title`）
- `GET /api/telegram/history?limit=40` — 許可済みチャットの直近会話履歴
- `POST /api/sync` — Markdownノートを同期
- `GET /api/sync/manifest` — 同期対象のノート一覧
- `POST /api/sync/export` — 指定ノートのMarkdown本文を取得
- `GET /api/search?q=...` — 部分一致検索
- `POST /api/notes/:id/ai-permission` — ノートごとのAI送信許可を設定
- `POST /api/ai-preview` — 送信候補を検査し、最終ペイロードをプレビュー
- `POST /api/ask` — 明示確認と確認トークンが一致した場合にAIへ送信
- `POST /api/organize` — AI送信許可済みノートを整理
- `POST /api/notes/:id/restore` — 論理削除したノートを履歴情報に基づき復元
- `POST /telegram/webhook` — Telegram webhook。`X-Telegram-Bot-Api-Secret-Token` を検証

`/api/*` には `Authorization: Bearer <API_TOKEN>` が必要です。

## 制約・未実装

- 検索は部分一致で、ベクトル検索・高度な意味検索はありません。
- AI回答は検索で取得できたノートを根拠にします。
- 定期整理は1時間ごとに最大2件を再試行します。手動整理は最大5件です。Gemini APIキーが未設定ならAI整理は動作しません。
- Vaultからの削除同期はしません。API削除は論理削除です。双方向同期の競合コピーは自動統合しないため、手動確認が必要です。Notionなど他ソースからの取り込み、複数ユーザー管理、バックアップ復元UIは未実装です。
- APIトークンは画面のメモリ内だけに保持し、ブラウザストレージには保存しません。
- 最新Worker Version ID `17c3215e-69e5-4e4b-88ef-520c41b560cd` をデプロイし、`/health` の正常応答を確認済みです。Telegram/Geminiの実会話と障害通知配信は確認済みです。2026-10-18時点でTelegramノート1件が再試行待ちで、一般的な処理失敗の原因段階は保存されていません。iPhone実機のYAOS同期は動作中です（蒼太さんの申告、2026-10-18）。D1経由の往復は未検証です。
