# ARCHITECTURE.md — 技術設計（概略案）

- 版：v0.1（ドラフト・未実装・環境未構築）
- 作成：2026-12-18 Agent 04（アーキテクト。AI・セキュリティ・DevOps の観点を兼務）の評価を PM が統合
- 料金は USD・税別、2026-12 時点の公開情報。確認できない点は【要確認】

---

## 1. 結論

- 候補スタック（Next.js/TypeScript、Tailwind、shadcn/ui、Supabase、Vercel、Vitest/Playwright）は MVP に妥当。
- **ネイティブアプリではなく PWA で足りる**。ただし iOS では「Background Sync が使えない」「保存データが消える可能性がある」を前提に作る。
- 最大の技術リスクは iOS でのオフライン動作。Phase 0 で試作（スパイク）して早めに検証する。

## 2. 構成

```
[PWA (Next.js)] ─ IndexedDB（下書き・送信待ち・写真）─ Service Worker（アプリ本体のキャッシュ）
   │ HTTPS（Supabase JS：公開キー＋ユーザーJWT）← RLS で保護
   ├→ Supabase Postgres / Storage / Auth
   └→ Next.js Route Handler（サーバ側）─→ LLM API（F-10 採用時のみ）
          ├ JWT 検証 → 会社ごとの利用上限 → ai_suggestions に記録
          └ APIキーはサーバの環境変数のみ（クライアントに出さない）
```

## 3. オフライン設計（PWA）

| 事実 | 出典 |
|---|---|
| Background Sync は Chrome 系のみ。iOS Safari・Firefox は非対応 | https://caniuse.com/background-sync |
| iOS の Service Worker・IndexedDB は対応済み。Web Push はホーム画面追加時のみ（iOS 16.4〜） | https://firt.dev/notes/pwa-ios/ |
| Safari 17 以降、保存データはベストエフォートで、容量逼迫や未使用時に削除されうる。`navigator.storage.persist()` で永続化を要求できる | https://webkit.org/?p=14403 |

設計方針：
- 送信待ちキュー（outbox）方式。ID は端末で UUID を発行し、サーバは重複受信しても1件として保存（upsert）
- 送信タイミング：起動時、画面が前面に戻ったとき、オンライン復帰時、手動の「今すぐ送信」
- 「未送信 n件」「最終同期時刻」を常時表示し、未送信が長時間続いたら警告
- 導入時にホーム画面への追加を必須手順にする
- 実機で問題が出た場合の代替：Capacitor でネイティブアプリ化（コードの再利用が可能）

## 4. テナント分離と認証

- 業務テーブルはすべて `tenant_id NOT NULL`、全テーブルで RLS を有効化
- 所属判定は `memberships`（user_id, tenant_id, role）。ポリシーは SECURITY DEFINER 関数経由（性能対策 https://supabase.com/docs/guides/database/postgres/row-level-security-performance.md ）
- 確定処理は RPC 関数に限定し、確定済みシートの更新はトリガーで拒否
- Storage のパスは `{tenant_id}/...` で始め、RLS を適用
- CI で「会社Aのユーザーが会社Bのデータを読めない・書けない」ことを自動テスト

**認証（MVP 案）**：管理者・職長はメール。作業員は招待QR＋社員ID/PIN（試行回数制限あり）、またはスマホのない人は共有端末で確認署名。SMS 認証は有料の SMS 事業者契約が必要なため次フェーズ（https://supabase.com/docs/guides/auth/phone-login.md ）。ID/PIN 方式は Supabase Auth の標準外の工夫が必要で【要検証】。

## 5. 主要テーブル（案、すべて tenant_id を持つ）

`tenants`, `sites`, `profiles`, `memberships`, `ky_templates`, `ky_sheets`（status: draft/confirmed、version、client_uuid）, `ky_items`（source: human/ai、採否）, `ky_participants`（確認方法: own_device/shared_device）, `near_miss_reports`, `attachments`（EXIF 除去済みフラグ）, `site_emergency_info`, `ai_suggestions`, `audit_logs`（追記のみ）, `sync_receipts`

詳細は承認後に docs/DATABASE.md で設計する。

## 6. AI（F-10 を採用する場合）

- 構造化出力（JSON スキーマ）で `{hazards:[{hazard, countermeasure, rationale}]}` を返させる
- まず低価格モデル（例：Claude Haiku 5.5 は入力 $0.10／出力 $0.50 per 1M トークン https://platform.claude.com/docs/en/about-claude/pricing ）で評価データを作り、品質を比較してから選ぶ
- 試算：1回あたり入力2,000・出力800トークンとして、Haiku で約 $0.0006/回。月1,000シートで約 $1【実測で要確認】
- タイムアウト 10〜20 秒。失敗時・オフライン時は AI 機能を無効表示にし、テンプレートで代替
- 学習利用・データ保持の条件は各社の規約で【要確認】。無料枠の API は使わない

## 7. 費用の概算

| 段階 | 構成 | 月額目安 |
|---|---|---|
| 開発 | ローカル開発＋Supabase Free（1週間未使用で一時停止、バックアップなし https://supabase.com/pricing ） | $0 |
| パイロット（本番相当） | Supabase Pro $25＋Vercel Pro $20/人＋AI $1〜20 | 約 $45〜65 |

- **Vercel Hobby は規約上「個人的・非商用」に限られる**ため、顧客向けには使えない（https://vercel.com/legal/terms ）。開発中のプレビューに使えるかもグレー【要確認】
- 有料プランの契約はユーザー承認事項（CLAUDE.md 第9章）

## 8. 技術リスク

| リスク | 緩和策 |
|---|---|
| iOS で未送信データが消える | 永続化要求、ホーム画面追加、未送信表示と警告、実機検証、必要ならネイティブ化 |
| 同期の競合 | 作成者のみ編集可、版番号、確定後は更新不可 |
| RLS の設定ミス | 自動テスト、Supabase Advisor、service_role キーの使用箇所を限定 |
| AI の費用・障害・規約変更 | 会社ごとの上限、テンプレート代替、モデルを切り替えられる抽象化 |
| ベンダーの料金・規約変更 | 標準的な Postgres と Next.js を使い、移行可能にしておく |
