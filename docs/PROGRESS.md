# PROGRESS.md — 開発進捗

## 2026-12-18 初回起動（CLAUDE.md 第12章）

**目的**：実装前の現状確認、調査、コンセプト整理、MVP 提案

**担当エージェント**
- Agent 01 PM：統括、コンセプト整理、MVP 策定、ロードマップ、ドキュメント統合（メインセッションが担当）
- Agent 02 業務分析：業界・業務フロー・課題・競合・ペルソナの調査（**サブエージェントとして実際に起動**）
- Agent 03 安全性：法令・指針、個人情報、AI 誤判定・障害リスクの調査（**サブエージェントとして実際に起動**）
- Agent 04 アーキテクト：技術スタック評価、PWA、RLS、AI、費用の調査。Agent 08（AI）・09（セキュリティ）・11（DevOps）の観点も兼務（**サブエージェントとして実際に起動**）
- Agent 05〜07、10、12：実装前のため今回は起動していない。UI/UX は REQUIREMENTS.md の非機能要件に原則のみ記載

**完了した作業**
- 現状確認：GitHub リポジトリ未接続、既存コード・ファイルなし
- 調査3件（Web 検索ベース。出典は各ドキュメントに記載）
- ドキュメント案：PRODUCT / REQUIREMENTS / SAFETY / ARCHITECTURE / ROADMAP / DECISIONS / PROGRESS

**未実施**
- 実装・環境構築・テスト：一切なし（ルールどおり）
- 現場ヒアリング、専門家監修：未実施
- 法令条文の一部照合（e-Gov の本文を取得できず）
- DESIGN_SYSTEM / DATABASE / API / TASKS / SECURITY / TEST_PLAN / CHANGELOG：MVP 承認後に作成

**ユーザーの判断待ち**
- MVP 案の承認（AI 提案を含めるか）
- GitHub リポジトリの作成・接続

## 2026-12-18 MVP承認

- ユーザーがMVP案を承認（F-10 AI提案は既定OFFの任意機能として Phase 4 で実装）。DECISIONS.md の D-001〜D-008 を確定に変更
- 次：Phase 0（設計書の作成、ヒアリング質問票）。GitHub リポジトリの作成はユーザーの返答待ち

## 2026-12-18 Phase 0 設計書

**担当エージェント（いずれも実際にサブエージェントとして起動）**：Agent 04（DATABASE.md / API.md）、Agent 05（DESIGN_SYSTEM.md / SCREENS.md）、Agent 09・10 兼務（SECURITY.md / TEST_PLAN.md）。PM が判断事項を整理（DECISIONS D-011〜D-027）、TASKS.md を作成、ROADMAP を更新。

**ユーザー回答**：現場ヒアリングの機会なし（D-009）、GitHub は公開リポジトリ（D-010）。

**未実施**：コード・テストは一切なし。Agent 03 による設計書の安全性レビュー、Agent 12 による相互整合チェックは未実施。リポジトリはこの環境から作成できず、ユーザーの作成待ち。

## 2026-12-18 Phase 0 レビューと Neon への変更

**目的**：設計書のレビュー指摘の解消と、DB 基盤の変更（ユーザー承認）

**担当エージェント（いずれも実際にサブエージェントとして起動）**
- Agent 03：安全性レビュー（重大2件・中10件）
- Agent 12：相互整合チェック（ブロッカー4件）
- Agent 04：Neon 構成の比較評価、ARCHITECTURE / DATABASE / API の v0.2、文書間の整合修正
- Agent 05：DESIGN_SYSTEM / SCREENS の v0.2
- Agent 09・10（兼務）：SECURITY / TEST_PLAN の v0.2
- PM：DECISIONS D-028〜D-049、SAFETY / REQUIREMENTS / TASKS / ROADMAP の更新

**ユーザー判断**：DB 基盤を Neon ＋ Better Auth ＋ Vercel Blob に変更（D-041）。Vercel Pro は契約済み。

**未実施**：コード・テストは一切なし。v0.2 の最終レビュー（Agent 03・12）は実施中。技術スパイクは Neon の開発用 DB が必要。

## 2026-12-18 雛形・CI と技術スパイク②③

- PR #1（設計書 v0.2）、PR #2（Next.js 雛形と CI）をユーザーがマージ。PR #2 の GitHub Actions は lint・型・単体テスト・ビルド・E2E（Playwright）すべて成功
- 技術スパイク②③（Agent 04・07 兼務、サブエージェント）：ローカルの PostgreSQL 16 で、テナント分離（`app_user`＋セッション変数の RLS、`withTenantTx`）と作業員の端末登録＋PIN ログイン（Better Auth 独自プラグイン）を自動テスト54件で検証し、すべて成功。結果は docs/spikes/SPIKE_AUTH_RLS.md
- PM 判断 D-052〜D-056（FORCE RLS を付けない構成など）を設計書 v0.3 に反映（Agent 04）
- **未実施**：Neon 実環境での確認（この作業環境から Neon に接続できない）、iOS 実機での確認、スパイクコードのセキュリティレビュー（Agent 09）とコードレビュー（Agent 12）。スパイクのテストは CI には含めていない（PostgreSQL が必要）

## 2026-12-20 Neon 実環境の確認（T0-14 の残り、T0-17）

**目的**：ローカルでしか確かめていなかったテナント分離の前提を、Neon の実環境で確かめる

**担当**
- PM（メインセッション）：Agent 04・09・11 の役割で、確認用のコードと記録を作成。**サブエージェントは使っていない**
- Agent 12（サブエージェント、2回）：確認用コードのレビュー。1回目の必須2点、2回目の必須1点を修正。最後の修正は PM が手元の PostgreSQL ＋ PgBouncer で動作を確かめた（Agent 12 による3回目のレビューはしていない）

**準備**：Vercel のプロジェクト `safeflow`（GitHub 連携、全デプロイを Vercel のログインで保護、関数は sin1）を作成。ユーザーが Neon を Vercel のプロジェクトに接続（Preview と Production。Development は未接続）

**結果**（docs/spikes/SPIKE_NEON.md）
- 連携の `DATABASE_URL` は所有者ロール `neondb_owner`（BYPASSRLS あり）→ D-057（Phase 1 で連携の接続を外す）
- SQL で作った NOBYPASSRLS ロール、RLS、既定権限の取り消し、プーラー経由の `set_config(…, true)` の並行40件、SQL で作った LOGIN ロールのプーラー接続：すべて成立
- Neon は PostgreSQL 18.7 → D-058。サーバーの TimeZone は GMT。Neon Auth が有効（使わないため、パイロット前に無効化）
- DB に残したものなし（ROLLBACK と削除を確認）

**変更ファイル**：docs/spikes/SPIKE_NEON.md（新規）、spikes/neon-check/（新規）、package.json（`pg` を dependencies へ）、docs/DECISIONS・TASKS・SECURITY・DATABASE・ARCHITECTURE・TEST_PLAN・spikes/SPIKE_AUTH_RLS・PROGRESS、CHANGELOG.md

**テスト**：lint・型チェック・単体テスト・ビルドは成功。確認用コードは自動テストに含めていない（Neon が必要）

**未実施**：Neon のブランチへのロールの複製（V-4、T0-19）、Neon Auth の無効化、コンピュート停止からの起動時間、スパイク A1〜A4 の PostgreSQL 18 での再実行（T0-19）、iOS 実機での確認（T0-12・T0-13）
