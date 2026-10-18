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
- `akatuki-knowledge` Workerはデプロイ済み。最新の有効版は2026-10-17 16:48 UTCのSecret Change版。ローカルの最新版は未デプロイ。
- リモートD1では `0001_initial.sql` と `0002_ai_privacy.sql` が適用済み。Telegramワークフロー用の `0003` と機微語の確認待ちを解除する `0004` は未適用。
- Worker Secretは `API_TOKEN`、`GEMINI_API_KEY`、`TELEGRAM_BOT_TOKEN` を確認。Webhook secretと許可チャットIDは未設定。
- Cloudflareの請求プランは未確認。有料プランへの変更やカード登録は行わない。
- 実環境のAPI・同期・AI・Telegram動作、旧D1削除は未完了。旧D1は変更・削除しない。
