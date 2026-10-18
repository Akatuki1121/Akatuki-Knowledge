# 認証方式の調査結果

更新日：2026-10-18

## 確認できたこと

- `akatuki-knowledge` のローカル実装は、Worker Secret `API_TOKEN` と `Authorization: Bearer ...` による認証を使用する。ブラウザ画面はトークンをメモリ内でのみ保持し、ブラウザストレージには保存しない。
- 稼働中のYAOS Workerのチケット実装は、`aud: \"yaos-ws\"` を含むチケットを発行する。これはYAOSのWebSocket同期用で、Knowledge WorkerのREST API用トークンではない。標準TTLは5分。
- そのため、YAOSの既存チケットをそのままKnowledge WorkerのBearerトークンとして使う設計は不適合。YAOSを変更しない条件では、このチケットの用途をREST API認証に拡張できない。
- 既存YAOS Workerは変更していない。

## 現在の選択肢と制約

- 実装済みの方式：専用Worker画面に `API_TOKEN` を手入力する。
- 未実装の方式：YAOSから自動的に認証を引き継ぐ。これを実現するにはYAOS側の対応が必要になるため、「YAOSは変更しない」という制約と両立しない。

## Cloudflare確認結果

- `wrangler whoami` によりCloudflare認証済みを確認。
- `akatuki-knowledge` Workerは2026-10-18に最終版をデプロイ済み。Version ID: `36559878-3c84-46fc-a2c8-7f4d66110b45`。Cronは1時間間隔。
- リモートD1では `0001` から `0004` まで適用済み。既存の `d1_migrations` が独自形式だったため、0003・0004のSQLを適用して履歴を追加した。その後、Wrangler標準形式へ移し、旧履歴を `d1_migrations_legacy_backup` に保存した。`wrangler d1 migrations list --remote` は「No migrations to apply」を返し、Telegram関連テーブルも読み取り確認済み。
- Worker Secretは `API_TOKEN`、`GEMINI_API_KEY`、`TELEGRAM_BOT_TOKEN` を確認。`TELEGRAM_ALLOWED_CHAT_ID` はユーザー提供値を登録済み。`TELEGRAM_WEBHOOK_SECRET` を設定済み。Telegram webhookは登録済みで、pending update 0件を確認。
- Cloudflare Freeプランであることをユーザーが確認済み。有料プランへの変更やカード登録は行っていない。
- 本番WorkerのデプロイとCron（1時間間隔）反映を確認。Webhook設定URL、health、Webhookの未認証リクエスト拒否を確認。API・同期・Gemini実呼び出し・Telegram end-to-end は未検証。旧D1は変更・削除しない。
