# 認証方式の調査結果

更新日：2026-10-17

## 確認できたこと

- `akatuki-knowledge` のローカル実装は、Worker Secret `API_TOKEN` と `Authorization: Bearer ...` による認証を使用する。ブラウザ画面はトークンをメモリ内でのみ保持し、ブラウザストレージには保存しない。
- 稼働中のYAOS Workerのチケット実装は、`aud: \"yaos-ws\"` を含むチケットを発行する。これはYAOSのWebSocket同期用で、Knowledge WorkerのREST API用トークンではない。標準TTLは5分。
- そのため、YAOSの既存チケットをそのままKnowledge WorkerのBearerトークンとして使う設計は不適合。YAOSを変更しない条件では、このチケットの用途をREST API認証に拡張できない。
- 既存YAOS Workerは変更していない。

## 現在の選択肢と制約

- 実装済みの方式：専用Worker画面に `API_TOKEN` を手入力する。
- 未実装の方式：YAOSから自動的に認証を引き継ぐ。これを実現するにはYAOS側の対応が必要になるため、「YAOSは変更しない」という制約と両立しない。

## デプロイ前の安全条件

- CloudflareはFreeプラン前提で進める。有料プランへの変更やカード登録は行わない。アカウントの請求状態自体はAPI認証エラーにより未確認。
- Gemini APIキーは未設定のまま、同期・検索を先に検証する。
- 専用Workerのデプロイ、認証・同期・検索の実環境検証、旧D1削除はまだ完了していない。
