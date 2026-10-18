# 認証・同期・本番状態

更新日：2026-10-18

## 認証の役割

- Akatuki KnowledgeのAPIはWorker Secret `API_TOKEN` とBearer認証を使用する。ローカル同期スクリプトはWindowsユーザー用DPAPI暗号化ファイルから値を読み、プロセス環境変数に一時設定する。
- Telegram webhookは専用secret headerと許可チャットIDを検証する。BotトークンとWebhook secretはWorker Secretに保存し、値をログや通知へ含めない。
- YAOSの短期チケット（`aud: "yaos-ws"`）はYAOSのVault WebSocket用であり、Knowledge API認証とは独立している。YAOS Workerの変更やD1向けイベントAPI追加は行わない。

## YAOSとiPhoneの同期

- 実Vault `C:\Users\sou\Documents\Obsidian Vault` にYAOS Obsidianプラグイン v2.1.1 が導入されている。manifestの `isDesktopOnly` は `false`。
- したがって、YAOSをPCとiPhoneのVault同期層として使える。構成は `D1 ↔ Windows同期スクリプト ↔ Windows Vault ↔ YAOS ↔ iPhone Vault`。
- ローカルのD1同期スクリプトはWindows用で、iPhone上では動かさない。YAOSは同じVaultのファイルを端末間で運び、D1 APIを直接呼ばない。
- YAOS Worker・プラグイン設定・認証情報は変更していない。iPhone実機のYAOS同期は蒼太さんの申告で動作中（2026-10-18）。D1経由の往復は未確認。実機のYAOS側同期を有効にし、iCloud等ほかの同期サービスと同じVaultを重ねて同期しないこと。
- Windows側のD1同期はタスクスケジューラの `AkatukiKnowledgeSync`（ログオン時と5分ごと、無人実行）が担当する。API_TOKENは保存済みのDPAPI暗号化ファイルから読む。ログは `C:\Users\sou\AppData\Local\AkatukiKnowledge\sync.log`。
- D1同期はD1版とVault版の同時変更を競合フォルダへ両方保存する。YAOS端末間で同時編集した場合の競合挙動は実機未確認。

## 最新のCloudflare確認

- `wrangler whoami` はOAuthログイン済みを確認。
- `0001`〜`0007` の本番D1マイグレーション適用済み。`wrangler d1 migrations list --remote` は未適用なし。
- `bot_alerts` テーブルが存在。2026-10-18 09:00 UTCの処理失敗通知は09:00:47 UTCにTelegramへ配信済み。現在はTelegramノート1件が2回失敗し、次回対象時刻は09:30:46 UTC。Obsidianノートの失敗は0件。
- Worker Version ID `17c3215e-69e5-4e4b-88ef-520c41b560cd` がデプロイ済み。Cronは1時間ごと。
- 2026-10-18 09:07 UTCに `/health` が `ok: true`。本番D1はObsidian 600ノート、Telegram 2ノート、論理アーカイブ0、約3.46 MB。
- Cloudflare Freeプランはユーザー確認済み。秘密値は表示・取得していない。

## 障害通知

- Gemini上限、AI設定不足、整理処理失敗を種類別にD1通知outboxへ保存し、Telegramへ本文を含めない通知を送る。同種の通知は1日単位でまとめる。
- Telegram送信失敗は期限付きclaimとバックオフで再試行し、Cronから再配信する。
- 今回の一般処理失敗は原因段階を保存しておらず、Gemini送信の前後どちらで失敗したか遡って特定できない。Worker/D1/Telegram自体が同時に利用できない場合は通知を配信できない。

## 実行した検証

- 全33テスト通過。Worker build成功、`git diff --check` 成功。
- Worker buildと `src/index.js`、双方向同期スクリプトの構文確認に成功。
- 本番migration、Worker deploy、health、migration一覧、D1テーブルと件数を確認。Telegramの実メッセージがD1にユーザー・Bot双方で記録され、会話処理成功の監査記録も確認。実障害の通知もTelegramへ配信された。
- 実Vault双方向同期は過去に初回4件送信・3件出力・競合1件を保存し、2回目0件送信・0件出力で安定することを確認。
- 制御された障害シミュレーションと、D1経由のiPhone往復は未確認（YAOS自体のPC↔iPhone同期は蒼太さんの申告で動作中）。
