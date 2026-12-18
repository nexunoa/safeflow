# TASKS.md — タスク管理

- 更新：2026-12-18 Agent 01（PM）。D-041（Neon 構成）を反映
- 状態：✓ 完了／✱ 進行中／○ 未着手／⏸ ユーザー待ち

## Phase 0 準備・設計

| ID | タスク | 担当 | 状態 | 備考 |
|---|---|---|---|---|
| T0-01 | MVP 承認の記録 | PM | ✓ | DECISIONS D-001〜D-008 |
| T0-02 | DB 設計（DATABASE.md） | Agent 04 | ✓ | v0.1 ドラフト |
| T0-03 | API 設計（API.md） | Agent 04 | ✓ | v0.1 ドラフト |
| T0-04 | デザイン規約・画面構成（DESIGN_SYSTEM.md / SCREENS.md） | Agent 05 | ✓ | ボタン 56/64px は【推測】、実機で検証 |
| T0-05 | セキュリティ方針（SECURITY.md） | Agent 09 | ✓ | |
| T0-06 | テスト計画（TEST_PLAN.md） | Agent 10 | ✓ | |
| T0-07 | 各エージェントの判断事項の整理 | PM | ✓ | DECISIONS D-011〜D-027 |
| T0-08 | 公開 GitHub リポジトリの作成 | ユーザー | ✓ | nexunoa/safeflow |
| T0-09 | ドキュメント一式の初回コミット | Agent 11 | ✓ | main 60a285a |
| T0-10 | 設計書の安全性レビュー（禁止文言、確定＝作業開始許可でないこと、緊急情報） | Agent 03 | ✓ | 指摘は D-028〜D-040 で対応 |
| T0-10b | 設計書の相互整合チェック | Agent 12 | ✓ | 同上 |
| T0-10c | DB 基盤の比較と Neon への変更（ユーザー承認）、設計書 v0.2 | Agent 04/05/09/10 | ✓ | D-041〜D-049 |
| T0-10d | v0.2 の最終レビュー（安全性・整合） | Agent 03 / 12 | ✱ | |
| T0-11 | プロジェクト雛形（Next.js / TypeScript / Tailwind / shadcn/ui / Vitest / Playwright）と CI | Agent 11 | ○ | T0-08 の後 |
| T0-12 | **技術スパイク①** iOS ホーム画面アプリでの IndexedDB 保存・永続化・outbox 送信 | Agent 04 / 06 | ○ | 実機確認が必要 |
| T0-13 | **技術スパイク②** 招待QR＋登録済み端末＋PIN による作業員ログイン（Better Auth 独自プラグイン）、iOS ホーム画面アプリでの Cookie セッション維持 | Agent 04 / 07 | ○ | Neon の開発用 DB（無料プラン、Vercel Marketplace 経由）が必要 |
| T0-14 | Neon の `app_user` ロール・RLS・withTenantTx の検証（スパイク③） | Agent 04 / 09 | ○ | |

## Phase 1 KY の中核（Phase 0 完了後に詳細化）

| ID | タスク | 担当 |
|---|---|---|
| T1-01 | マイグレーション（Drizzle）：テナント・現場・ロール・招待・Better Auth・監査ログ | Agent 07 |
| T1-02 | RLS ポリシーと RLS 自動テスト | Agent 07 / 10 |
| T1-03 | 認証（Better Auth。管理者・職長はメール、作業員は個人招待QR＋登録済み端末＋PIN） | Agent 07 / 06 |
| T1-04 | KY テンプレート・KY シート作成・確定（F-02） | Agent 06 / 07 |
| T1-05 | 参加者確認（本人端末・共有端末）（F-03） | Agent 06 / 07 |
| T1-06 | 禁止文言の自動チェック | Agent 10 |
| T1-07 | コードレビュー・セキュリティレビュー・安全レビュー | Agent 12 / 09 / 03 |

## ユーザーの判断・協力が必要なもの

| 項目 | 時期 |
|---|---|
| 公開リポジトリの作成 | 今 |
| Vercel Marketplace から Neon（無料プラン）を追加すること、または追加の許可（Vercel のアカウント操作が必要） | Phase 0 スパイク前 |
| 本番用メール送信サービスの選定・契約（管理者・職長の招待・パスワード再設定用。Better Auth はメール送信を持たない） | Phase 1 中 |
| iOS / Android 実機確認の担当と端末 | Phase 2 まで |
| パイロット先と専門家監修の当て | Phase 5 まで |
| パイロット時の増分費用（Neon 約 $10〜20/月【試算】＋AI。Vercel Pro は契約済み） | パイロット前 |
| データの国外（シンガポール）保存についての法務確認 | パイロット前 |
