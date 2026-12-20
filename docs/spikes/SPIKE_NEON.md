# SPIKE_NEON.md — Neon 実環境の確認（T0-14 の残り、T0-17）

- 実施：2026-12-20 13:11（日本時間）。PM（メインセッション）が Agent 04・09・11 の役割で作成・実行。コードレビューは Agent 12（サブエージェント、2回）
- 対象：Vercel の Preview デプロイ（コミット d6165a1、関数は `sin1`）から、Vercel Marketplace の Neon（無料プラン、`ap-southeast-1`）に接続
- コード：`spikes/neon-check/`（実行時は `src/app/spike/neon-check/` に置いていた。§6）
- 前提資料：SPIKE_AUTH_RLS.md §6、DECISIONS.md D-041・D-052〜D-054
- 状態：**設計の成立性を確かめるための使い捨ての確認**。本実装のテストの合格ではない。安全や性能を保証するものではない

## 1. 結果一覧

| ID | 確かめたこと | 結果 | 根拠（実行結果） |
|---|---|---|---|
| C0 | 関数（sin1）から Neon への接続時間と往復時間 | 記録 | プーラー経由：接続 44 ms、`select 1` の中央値 1.7 ms（最大 3.8 ms）。直接：接続 85 ms、中央値 1.5 ms。**コンピュートは起動済みだった可能性が高く、停止からの起動時間は測れていない** |
| C1 | Vercel 連携が入れた `DATABASE_URL`・`DATABASE_URL_UNPOOLED` のロール（T0-17） | 記録 | どちらも `neondb_owner`。`rolsuper=f`、**`rolbypassrls=t`**、`rolcreaterole=t`、`rolcreatedb=t`、`neon_superuser` に所属。`neon_superuser` 自体も `rolbypassrls=t`（ログイン不可）。PostgreSQL **18.7**。サーバーの TimeZone は **GMT** |
| C2 | プーラー経由で、SQL で作った NOBYPASSRLS ロール・RLS・関数の既定権限が効くか（すべて ROLLBACK） | 成立 | `CREATE ROLE … NOBYPASSRLS` で作ったロールは `rolbypassrls=f`・`neon_superuser` に属さない。`GRANT … WITH SET TRUE` で所有者から `SET LOCAL ROLE` できる。RLS で会社ごとに1件ずつ見え、未設定では0件。スキーマを指定しない `ALTER DEFAULT PRIVILEGES REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` 後に作った関数は、そのロールから実行できない（`proacl` は所有者だけ）。そのロールで `row_security = off` にして読むと 42501（row-level security）。ROLLBACK 後にロール・スキーマが残っていないことも確認 |
| C3 | プーラー（PgBouncer のトランザクションモード）経由の `set_config(…, true)` と並行要求（V-5、RLS-08 に相当） | 成立 | 40 トランザクションを 10 接続で並行：取り違え 0、COMMIT 後の持ち越し 0、エラー 0。**サーバー接続の使い回しを観測**（10 本のサーバー接続がすべて複数のクライアントに使われ、COMMIT 後の問い合わせの 18/40 件が別のサーバー接続で動いた）。陽性対照：**セッション単位（`false`）で入れた値は、別のクライアントから 4 回見えた** |
| C4 | SQL で作った LOGIN・NOBYPASSRLS ロールでプーラーに接続できるか | 成立 | 一時ロール（`VALID UNTIL` 10分）で、プーラー経由の接続に1回で成功。`current_user` はそのロール、`rolbypassrls=f`。確認後に削除し、`pg_roles` から消えたことを確認 |
| C5 | DB の現状 | 記録 | スキーマ：`public`（表 0）、**`neon_auth`（表 9）**。拡張：plpgsql のみ。ロール：`neondb_owner`、`neon_superuser`、`neon_auth` ほか Neon の管理用。確認用のロール（`sf_chk_*`）は残っていない |

所要時間は約 0.9 秒。

## 2. 設計に影響すること

1. **連携が入れる接続文字列は、RLS を素通りできる所有者ロール**（C1）。SECURITY.md §9.1・DATABASE.md §4.1 の想定どおり。アプリは `DATABASE_URL` を読まず、起動時の接続ロールの確認（SEC-06）を必ず入れる。実行環境から外す手順は D-057
2. **Neon は PostgreSQL 18**（C1）。スパイク②③はローカルの PostgreSQL 16 で確かめた。CI とローカルの DB テストは 18 にそろえる（D-058）。スパイク A1〜A4 を 18 で通し直すのは Phase 1 の CI 整備のとき（TASKS T0-19）
3. **セッション単位の設定は他の利用者に漏れることを Neon で再現した**（C3 の陽性対照）。DATABASE.md §4.2 の「セッション単位の `SET` は使わない」を、`set_config(…, false)` と `LOCAL` なしの `SET` の禁止としてコードレビューの確認項目にする
4. **サーバーの TimeZone は GMT**（C1）。`current_date` などサーバーの時計の日付を、作業日など日本時間の日付の既定値に使わない（DATABASE.md §3 の「会社のタイムゾーンで解釈する」を徹底）
5. **Neon Auth が有効になっている**（C5、環境変数 `NEON_AUTH_*`）。本製品は Better Auth を使い、Neon Auth は使わない（D-041）。`neon_auth` スキーマと関連の環境変数は使わない認証の入口になるため、パイロット前に Neon の管理画面で無効にする（ユーザーの操作。無効にできるかは未確認）
6. 連携は Preview と Production に、`NEON_DATA_API_URL`・`NEON_AI_GATEWAY_*`・`AWS_*` なども入れている。アプリはどれも読まない。D-057 の手順で連携の接続を外すと、これらも実行環境から消える

## 3. 確かめていないこと

| 項目 | 理由・次の確認 |
|---|---|
| Neon のブランチに `app_user`・`auth_user` と権限が複製されるか（V-4） | ブランチの作成は Neon の管理画面か API が必要。Phase 1 の CI 整備（TEST_PLAN §2 の (b)）で確かめる |
| Neon Auth を無効にできるか（D-041-1） | Neon の管理画面での操作が必要 |
| コンピュートが停止している状態からの起動時間 | 今回は起動済みだった。現場の初回表示の体感に関わるため、Phase 1 の Preview で測る |
| スパイク A1〜A4 のテストそのものを Neon（PostgreSQL 18）で実行 | 今回は同じ観点を短い確認で行った。テストそのものは T0-19 で |
| 実際の `app_user`・`auth_user` の作成と、それぞれの接続文字列での動作 | Phase 1 のマイグレーションで作る。C4 で同じ属性の一時ロールが接続できることは確認済み |
| Preview と Production が同じ Neon のブランチを指しているか（SEC-07） | 接続文字列の値は読んでいない。Production は今は DB を使っていない（仮ページのみ） |

## 4. DB への影響と後片付け

- C2 はすべて1つのトランザクションの中で行い ROLLBACK した。ROLLBACK 後にロール・スキーマが残っていないことを確認した
- C4 の一時 LOGIN ロールは削除し、消えたことを確認した。万一残っても 10 分でパスワードが無効になる（`VALID UNTIL`）。残っていれば `select rolname from pg_roles where rolname like 'sf_chk_%'` に出る。消すときは `drop role <名前>`
- C3 の陽性対照で入れたセッション単位の値（`app.chk_session_<乱数>`、中身は意味のない文字列）は、プーラーのサーバー接続が閉じるまで残る。アプリは読まず、コンピュートが停止すると消える
- 実行に使った Preview デプロイ（このルートを含む3つ）は Vercel のログインで保護されたまま残っている。ルートはこの記録のコミットで `src/app` から外したため、以後のデプロイには含まれない

## 5. 安全のための作り（レビューで確かめた点）

- Preview 以外は 404。`?run=1` のときだけ DB に接続。応答に接続文字列・ホスト名（エンドポイント ID を含む）・パスワードを出さない
- SQL に入れる識別子は固定の接頭辞と乱数（16進）、パスワードは base64url だけで、リクエストの値は SQL に入らない
- 一時ロールは、CREATE を送る前に削除の対象として記録し、応答が無くても新しい接続から削除する。開始時刻の締切を設け、時間が足りなければ実行しない
- C3 は、サーバー接続の使い回しを観測できなければ「判定不能」にする（プーラーなしでも合格になる誤りを防ぐ）

## 6. 再実行の方法

1. `spikes/neon-check/route.ts` と `checks.ts` を `src/app/spike/neon-check/` に戻し、ブランチを push する（Vercel が Preview を作る）
2. Vercel にログインした状態で `https://<Preview の URL>/spike/neon-check?run=1` を開く
3. 結果を記録したら、ルートを再び `src/app` から外す

ローカルでは、PostgreSQL（`spikes/auth-rls/scripts/pg-up.sh`）に CREATEROLE・BYPASSRLS を持つ非スーパーユーザーを作り、PgBouncer（`pool_mode = transaction`）を前に置くと C2〜C4 まで同じ判定で動く（2026-12-20 に PgBouncer 1.22 で確認）。プーラーを置かないと C3 は「判定不能」、C2・C4 は「プーラー経由でない」として不合格になる。

## 7. 出典（2026-12-20 確認）

- Neon のロール：https://neon.com/docs/manage/roles （`neon_superuser` の BYPASSRLS、SQL で作ったロールは `neon_superuser` に属さない、パスワードの強度は COMMIT 時に確認）
- Neon の接続プール：https://neon.com/docs/connect/connection-pooling （PgBouncer のトランザクションモード、`SET` は不可、`set_config(…, true)` を使う）
