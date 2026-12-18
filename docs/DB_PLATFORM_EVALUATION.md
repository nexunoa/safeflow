# DB基盤の比較：Supabase と Neon（評価・未決定）

- 作成：2026-12-18 Agent 04（アーキテクト）、PM が整形
- 前提：ユーザーは Vercel Pro を契約済み。まだコードはなく、変更コストは設計書の書き直しのみ
- 料金・仕様は 2026-12 時点の公開情報。試算・推測を含む

## 結論

Neon への切り替えは**可能**。推奨は **Neon ＋ Better Auth ＋ Vercel Blob**。ただし、Neon には東京リージョンがなく、データが国外（シンガポール）に保存される点の確認が必要。

## 構成案（Neon）

| 要素 | 案 | 出典 |
|---|---|---|
| DB | Neon（Vercel Marketplace から追加。請求は Vercel にまとまる。Neon 側への移管は不可で、離れるにはデータのコピーが必要） | https://neon.com/docs/guides/vercel-native-integration |
| 認証 | Better Auth を Next.js に組み込み、データは Neon に保存。作業員の「登録済み端末＋PIN」は独自プラグインでセッションを発行（公式の拡張点）。Neon Auth は独自プラグイン不可のため使わない | https://better-auth.com/docs/concepts/plugins 、https://neon.com/docs/auth/guides/plugins |
| 写真 | Vercel Blob の非公開ストア。サーバで権限を確認してから署名付きURLを発行。東京（hnd1）に置ける | https://vercel.com/docs/vercel-blob/private-storage 、https://vercel.com/docs/pricing/regional-pricing/hnd1 |
| テナント分離 | ブラウザは DB に触れない。サーバはトランザクション内でセッション変数を設定し、既存の RLS を流用。アプリ側のテナント限定ラッパーと二重化 | https://neon.com/guides/rls-multi-tenant-apps |

## 比較

| 項目 | Supabase | Neon |
|---|---|---|
| 作業員ログイン | 標準外の工夫が必要【要検証】 | 素直に実装できる。運用責任は自社 |
| テナント分離 | ブラウザから DB に直結し、RLS が最終防御 | DB を公開しない。ラッパー＋RLS |
| バックアップ | Pro で毎日・7日保存。任意時点復元は月$100 | 7日以内の任意時点へ復元（$0.20/GB月） |
| 一時停止 | 無料プランは1週間未使用で停止 | 停止なし（計算資源のみ自動休止、数百msで復帰） |
| 東京リージョン | あり | **なし**（最寄りはシンガポール） |
| 開発時の費用 | $0 | $0 |
| パイロット時の増分 | 約$25/月 | 約$10〜20/月【試算】 |
| サーバ API の工数 | 少ない | 読み取り API で +3〜5日、作業員認証で −数日【推測】 |

出典：https://supabase.com/pricing 、https://neon.com/pricing 、https://neon.com/docs/introduction/regions 、https://supabase.com/docs/guides/platform/regions

## リスク（Neon 案）

1. 国外保存：作業員の氏名などがシンガポールに保存される。プライバシーポリシーでの国名の明示など、個人情報保護法上の対応を法務で確認【要確認】。顧客が国内保管を求める場合は Supabase が有利
2. 認証を自社で持つため、セキュリティ担当（Agent 09）のレビューを必須にする
3. iOS のホーム画面アプリで Cookie のセッションが保たれるか【要検証】
4. Vercel 経由では Neon Auth が既定で有効になる。無効化できるか【要確認】

## 設計書への影響

約2,550行のうち600〜800行を書き直す（ARCHITECTURE、DATABASE の認証・Storage・補助関数、API のアクセス経路、SECURITY、TEST_PLAN の RLS テスト方法）。テーブル定義・確定処理・監査ログ・AI はほぼそのまま使える。
