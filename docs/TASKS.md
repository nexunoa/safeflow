# TASKS.md — タスク管理

- 更新：2026-12-18 Agent 01（PM）。D-041（Neon 構成）を反映
- 更新：2026-12-18 Agent 04。技術スパイク②③の結果（docs/spikes/SPIKE_AUTH_RLS.md）と D-052〜D-056 を反映（T0-13〜T0-17、Phase 1 着手の条件）
- 状態：✓ 完了／✱ 進行中（一部完了を含む）／○ 未着手／⏸ ユーザー待ち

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
| T0-10d | v0.2 の最終レビュー（安全性・整合） | Agent 03 / 12 | ✓ | 前回指摘22件中20件解消、残り2件は D-051 で修正。PR 取り込み可。Phase 1 は下記 T0-15〜17 と スパイク②③の結果が条件 |
| T0-11 | プロジェクト雛形（Next.js / TypeScript / Tailwind / shadcn/ui / Vitest / Playwright）と CI | Agent 11 | ✓ | T0-08 の後 |
| T0-12 | **技術スパイク①** iOS ホーム画面アプリでの IndexedDB 保存・永続化・outbox 送信 | Agent 04 / 06 | ○ | 実機確認が必要 |
| T0-13 | **技術スパイク②** 招待QR＋登録済み端末＋PIN による作業員ログイン（Better Auth 独自プラグイン）、iOS ホーム画面アプリでの Cookie セッション維持 | Agent 04 / 07 | ✱ 一部完了 | **一部完了：ローカル Postgres で成立**（Better Auth 1.7.30。職長アカウント・端末登録・PIN ログイン・ロック・Cookie の発行。SPIKE_AUTH_RLS.md B5〜B8）。**iOS 実機の Cookie（V-2）・アプリ内の QR 読み取りと端末登録（V-10）・Next 上の動作（`next dev`／Vercel Functions、`nextCookies`）は未検証**。Agent 09・10・12 の独立した確認は未実施。結果は D-055 に反映 |
| T0-14 | Neon の `app_user` ロール・RLS・withTenantTx の検証（スパイク③） | Agent 04 / 09 | ✓ | ローカル（PostgreSQL 16。SPIKE_AUTH_RLS.md A1〜A4）と **Neon 実環境（2026-12-20。SPIKE_NEON.md C1〜C4）で成立**：SQL で作った NOBYPASSRLS ロールは `neon_superuser` に属さない、スキーマ指定なしの既定権限の取り消しが効く、プーラー経由の `set_config(…, true)` は並行40件で取り違え0。ブランチへの複製（V-4）は T0-19 へ。結果は D-052〜D-054・D-056〜D-058 に反映 |

### 最終レビューで残った課題（Phase 1 着手前に解消）

| ID | タスク | 担当 | 状態 | 備考 |
|---|---|---|---|---|
| T0-15 | SECURITY DEFINER 関数の所有者と FORCE RLS の要否を決め、SECURITY §3.4.2・DATABASE §4.1／§5.2・TEST_PLAN RLS-01 をそろえる（所有者に BYPASSRLS があると FORCE が効かない） | Agent 04 / 09 | ✓ | **D-052**（所有者が所有、ENABLE のみで FORCE なし、関数内で絞り込み）・D-053（PUBLIC の EXECUTE の取り消し）。設計書 v0.3 で SECURITY §3.4.2・DATABASE §4.1／§5.2・TEST_PLAN RLS-01 をそろえた（Agent 04。Agent 09 の確認は未実施） |
| T0-16 | unlock_pin・revoke_user_sessions の管理者の分岐に「対象が自社の人か」の条件を追加し、RLS-09 に列挙（DATABASE §4.3・§8.8） | Agent 04 / 10 | ✓ | DATABASE §4.3（`can_manage_worker` の最初に自社の確認）・§8.8、TEST_PLAN RLS-09 を修正（v0.3）。スパイク A4 でローカルに確認。Agent 10 の確認は未実施 |
| T0-17 | Neon 連携がアプリ環境に自動で入れる所有者ロールの接続文字列を外す手順を確定（ARCHITECTURE §2.2、SECURITY §9.3） | Agent 11 / 09 | ✓ | 連携の `DATABASE_URL`・`DATABASE_URL_UNPOOLED` は `neondb_owner`（BYPASSRLS あり）と確認（SPIKE_NEON C1）。手順は **D-057**：Phase 1 で `DATABASE_URL_APP`・`DATABASE_URL_AUTH` を設定したあと、プロジェクトと Neon の接続を外す（ユーザーの操作）。実施は T1 の最初のマイグレーションのとき |
| T0-19 | Phase 1 の CI 整備：PostgreSQL 18 で DB テストを動かし、スパイク A1〜A4 を通し直す（D-058）。Neon のブランチに `app_user`・`auth_user` と権限が複製されるか（V-4）を確かめる | Agent 11 / 04 | ○ | Phase 1 の最初に行う（Phase 1 着手は妨げない） |
| T0-18 | 軽微な修正：PDF 出力を POST に（API §7.2）、利用者交代・担当外れ時の端末の緊急情報は新しい情報の取得成功後に置き換え（SECURITY §4.2、SCREENS §6.3）、ログアウトの入口・「新しい版あり」・緊急連絡先未登録の表示（SCREENS WK-01・FM-01・§4.4）、ヒヤリハット区分の例 | Agent 04 / 05 | ○ | |

### Phase 1 着手の条件（スパイク②③の残り。D-052〜D-056 の構成を実環境で確かめる）

ローカルの PostgreSQL 16 では成立したが、次の2つは実環境でしか確かめられない。**両方を満たすまで Phase 1（T1-01 以降）に着手しない**。

1. **Neon 実環境での確認**（T0-14 の残り、T0-17。SPIKE_AUTH_RLS.md §6。Neon の開発用 DB が必要）→ **2026-12-20 に完了**（SPIKE_NEON.md）。ブランチへの複製（V-4）は T0-19、Neon Auth の無効化はユーザーの操作（パイロット前）に回した
   - `neondb_owner` の属性（`rolbypassrls`・`rolsuper`・`neon_superuser` への所属）を記録する（D-052 の構成はどちらでも成り立つが、記録として残す）
   - SQL で作った `app_user`・`auth_user`（NOBYPASSRLS）が `neon_superuser` に属さないこと
   - スキーマを指定しない `ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` が Neon でも効くこと（D-053。スパイク A1 を Neon のブランチで実行）
   - プーラー（`-pooler` の接続文字列）経由で `set_config(…, true)` と並行要求の取り違えがないこと（V-5。スパイク A2 を `DATABASE_URL_APP` をプーラーにして実行）
   - Vercel 連携が入れる `DATABASE_URL` のロールを確かめ、アプリの実行環境から外す手順を確定する（T0-17）
   - Neon のブランチに `app_user`・`auth_user` と権限が複製されるか（V-4）、Neon Auth を無効にできるか（D-041-1）
2. **iOS 実機の確認**（T0-13 の残り。実機と担当者が必要：下の「ユーザーの判断・協力が必要なもの」）
   - ホーム画面アプリでの Cookie セッションの維持（V-2。TEST_PLAN SPIKE-01〜07）
   - ホーム画面アプリ内での QR 読み取りと、そこからの端末登録（V-10）
   - 実機での確認は Next.js（Vercel のプレビュー）上で行うため、T0-13 の残りの「Next 上の動作」もあわせて確かめる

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
| Vercel Marketplace から Neon（無料プラン）を追加すること、または追加の許可（Vercel のアカウント操作が必要） | **Phase 1 着手前**（スパイク③の Neon 実環境での確認、T0-17 に必要） |
| 本番用メール送信サービスの選定・契約（管理者・職長の招待・パスワード再設定用。Better Auth はメール送信を持たない） | Phase 1 中 |
| iOS 実機確認の担当と端末 | **Phase 1 着手前**（スパイク②の iOS 実機の確認に必要） |
| Android 実機確認の担当と端末 | Phase 2 まで |
| パイロット先と専門家監修の当て | Phase 5 まで |
| パイロット時の増分費用（Neon 約 $10〜20/月【試算】＋AI。Vercel Pro は契約済み） | パイロット前 |
| データの国外（シンガポール）保存についての法務確認 | パイロット前 |
