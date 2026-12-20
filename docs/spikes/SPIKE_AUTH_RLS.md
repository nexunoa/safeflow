# SPIKE_AUTH_RLS.md — 技術スパイク②③（作業員ログイン・テナント分離）の結果

- 日付：2026-12-18
- 担当：Agent 04（アーキテクト）／Agent 07（バックエンド）を1つのサブエージェントが兼務して実施。Agent 09（セキュリティ）・Agent 10（QA）・Agent 12（レビュー）の独立した確認は**未実施**
- 対象タスク：T0-13（スパイク②。iOS 実機の項目を除く）、T0-14（スパイク③）、T0-15、T0-16。T0-17 は Neon 実環境が必要なため対象外（§6）
- 前提資料：ブランチ `docs/neon-migration`（4964662）の DECISIONS.md（D-011、D-040、D-041、D-045、D-047、D-050）、DATABASE.md v0.2（§4、§8）、SECURITY.md（§3.4、§9）、TASKS.md
- 状態：**設計の成立性を確かめるための使い捨てのコード**。本実装ではない。Neon には接続しておらず、手元の PostgreSQL 16 で確かめた。安全や性能を保証するものではない

---

## 1. 結果一覧

判定：成立＝自動テストで期待どおりに動いた／不成立＝設計のままでは動かない／未検証＝この環境では確かめていない。テスト名は `spikes/auth-rls/test/` の各ファイルの `it(...)` の名前。

| # | 検証項目 | 判定 | 根拠（自動テスト・実行結果） |
|---|---|---|---|
| A1 | 所有者ロール `sf_owner`、`app_user`・`auth_user`（LOGIN・NOBYPASSRLS・NOSUPERUSER・NOCREATEROLE）を SQL で作成し、最小のテーブル（tenants・memberships・sites・site_members・ky_sheets と認証用の表）に RLS を有効化 | 成立 | `a1-roles.test.ts`（9件）。pg_roles で `app_user`・`auth_user` が `rolcanlogin=t, rolsuper=f, rolbypassrls=f, rolcreaterole=f`。全テーブル・関数の所有者は `sf_owner`。`app_user` は auth_* の表・`private.auth_*` に権限エラー（42501）、`auth_user` は業務テーブル・業務の関数に 42501。`app_user` で `row_security=off` にすると 42501 で失敗し、RLS を外せない。起動時のロール確認（SEC-06）は所有者の接続を拒否 |
| A2 | Drizzle ＋ node-postgres プールの `withTenantTx(userId, tenantId, fn)`。他社のデータを読めない・書けない、文脈なしならラッパーがエラー・RLS は0件、プールの接続を使い回しても値が残らない | 成立（条件付き。§3-2） | `a2-with-tenant-tx.test.ts`（12件）。他社のシートは ID 指定でも0件、他社への INSERT は `new row violates row-level security policy`、UPDATE は0件。利用者 ID が空なら `AUTH_REQUIRED`、所属のないテナント・停止中なら `MEMBERSHIP_INACTIVE` で `fn` は0回。ラッパーを通さない `app_user` は5表とも0件・INSERT は 42501。`max=1` のプールで同じ接続（同じ `pg_backend_pid`）を使い、トランザクション後の `app.user_id`・`app.tenant_id` は空文字（成功・例外の両方）。並行40件（会社A・B交互、`max=3`）で各トランザクションは自社の行と自分の設定値だけを見た。**条件**：列単位の INSERT 権限と Drizzle の INSERT の組み合わせに注意（§3-2） |
| A3 | SECURITY DEFINER 関数の所有者と FORCE RLS の関係、推奨構成 | 成立（推奨構成を決定。§2） | `a3-definer-force.test.ts`（4件）。組み合わせ表は §2.1。所有者に BYPASSRLS なし＋FORCE ありだと関数内は0件。所有者に BYPASSRLS ありだと FORCE は効かない。本スキーマの memberships に FORCE を付けると補助関数が所属を引けず、正規の管理者も0件になった |
| A4 | 管理者分岐に「対象が自社の人か」を入れた関数（T0-16） | 成立 | `a4-admin-branch.test.ts`（8件）。会社A の管理者が会社B の作業員に `private.unlock_pin`・`private.revoke_user_sessions` → `TARGET_NOT_FOUND`、B の状態は変わらない。自社の作業員は解除・失効できる。職長は担当現場の作業員だけ。**対照**：自社条件のない素朴な版では会社A の管理者が会社B の PIN を解除できてしまうことを再現。`confirm_ky_sheet` に他社のシート ID → `KY_SHEET_NOT_FOUND`（RLS-09） |
| B5 | Better Auth（1.7.30）を node-postgres のプール（`auth_user` 接続）で動かし、職長のメール＋パスワードのアカウントを作成 | 成立 | `b5-staff-account.test.ts`（7件）。`/sign-up/email` は `EMAIL_PASSWORD_SIGN_UP_DISABLED`（400）。独自エンドポイント `/staff-invite/accept` で `ctx.context.password.hash` のハッシュを DB 関数が保存 → 標準の `/sign-in/email` が 200、誤りは 401。表名・列名の変更（`auth_users` など snake_case）と uuid の ID で動作。レート制限を DB 保存（`auth_rate_limits.last_request`）にすると記録され、4回目から 429 |
| B6 | 独自プラグインで招待トークンによる端末登録（端末の秘密値はハッシュで保存）と登録済み端末＋PIN のログイン、`internalAdapter.createSession` でのセッション発行。PIN は scrypt でハッシュ | 成立 | `b6-worker-device.test.ts`（7件）。`/worker-device/activate` で利用者（ダミーの `w-<uuid>@workers.invalid`）・端末・PIN を1トランザクションで登録し、`createSession` ＋ `setSessionCookie` で Cookie を発行、`/get-session` で読める。DB には `scrypt$16384$16$1$…` と端末の秘密値の SHA-256 だけ。登録されていない端末からは正しい PIN でも 401 `DEVICE_NOT_REGISTERED`（失敗回数は増えない）。再登録で古い端末は 401、古いセッションは失効。Cookie は `HttpOnly; SameSite=Lax; Max-Age=604800`、https では `__Secure-` 接頭辞と `Secure` |
| B7 | PIN 誤りの失敗回数がロールバックされずに記録され、上限でロック | 成立（ロック単位は §3-7） | `b7-pin-lockout.test.ts`（3件）。誤り1〜9回目は 401 `PIN_INCORRECT`（`remaining_attempts` 9→1）、各応答の直後に**別の接続から**読んで `consecutive_failures` が 1→9（コミット済み）。10回目で 423 `PIN_LOCKED`、ロック後は正しい PIN でも 423。`access_attempts` は `pin_incorrect` 9件・`locked` 2件。職長が `unlock_pin` で解除すると正しい PIN で 200。並行12件の誤りでも記録は12件、401 がちょうど9件・423 が3件 |
| B8 | Next.js の Route Handler に載せる形（`toNextJsHandler`） | 一部成立（Next.js 上・ブラウザ・iOS は未検証） | `b8-next-route.test.ts`（4件）。`spikes/auth-rls/src/next/route.ts` が export する `GET`・`POST` を Web 標準の `Request` で呼び、端末登録・`/get-session`・`/sign-out` が動いた。別オリジンからの POST は 403（`INVALID_ORIGIN`）。**Next.js のサーバ上での実行、ブラウザ、iOS ホーム画面アプリでの Cookie の維持（V-2）は未検証** |

実行結果（2026-12-18、PostgreSQL 16.15、Node.js 22.23.5）：`Test Files 8 passed (8) / Tests 54 passed (54)`（約7秒）。あわせて既存の `npm run lint`・`npm run typecheck`・`npm test`・`npm run build` が通ることを確認した（スパイクのテストはルートの `npm test` の対象外）。

---

## 2. 推奨構成（A3：SECURITY DEFINER と FORCE RLS）

### 2.1 組み合わせ表（`a3-definer-force.test.ts` の出力）

表に会社A の行2件・会社B の行1件を入れ、`app.tenant_id` を会社A にして実行。`fn_mine_A`＝関数が「現在のテナントの行」を数えた件数（必要な行）、`fn_all_A`＝関数から見えた全件数、`fn_all_unset`＝テナント未設定で関数から見えた件数、`app_direct_*`＝`app_user` が直接 SELECT した件数。

| 関数・表の所有者 | FORCE | 所有者向けポリシー | fn_mine_A | fn_all_A | fn_all_unset | app_direct_A | app_direct_unset |
|---|---|---|---|---|---|---|---|
| BYPASSRLS なし | なし | なし | 2 | 3 | 3 | 2 | 0 |
| BYPASSRLS なし | あり | なし | **0** | 0 | 0 | 2 | 0 |
| BYPASSRLS あり | なし | なし | 2 | 3 | 3 | 2 | 0 |
| BYPASSRLS あり | あり | なし | 2 | **3**（FORCE が効かない） | 3 | 2 | 0 |
| BYPASSRLS なし | あり | テナント限定 | 2 | 2 | 0 | 2 | 0 |

- `app_user` はどの組み合わせでも自社の2件だけ、文脈なしなら0件。FORCE を外す ALTER も `row_security=off` も 42501 で失敗した。
- FORCE ありで BYPASSRLS のない所有者は、`row_security=off`（pg_dump の既定）での読み取りがエラーになった（pg_dump 自体は実行していない）。
- PostgreSQL の文書どおり、表の所有者は FORCE しない限り RLS の対象外で、BYPASSRLS を持つロールは常に RLS を回避する（出典1）。

### 2.2 推奨（1つに決める）

**表と SECURITY DEFINER 関数は、マイグレーション用の所有者ロールが所有する。業務テーブルは `ENABLE ROW LEVEL SECURITY` だけにし、FORCE は付けない。SECURITY DEFINER 関数は「RLS の外で動く」前提で書き、関数の中で `private.current_tenant_id()`／`private.my_member_id()` による絞り込みと「対象が自社か」の確認を必須にする。`app_user`・`auth_user` は SQL で作った LOGIN・NOBYPASSRLS・NOSUPERUSER・非所有者のロールとし、起動時に接続ロールを確かめる（SEC-06）。**

理由：

1. 関数が必要な行を扱え（上表1・3行目、A4 の確定・解除）、`app_user` は RLS を回避できない（A1・A3）。
2. **所有者の BYPASSRLS の有無に結果が左右されない**。Neon の `neondb_owner` が BYPASSRLS を持つかはこの環境で確かめられない（§6）が、どちらでも同じ動きになる。FORCE を前提にすると、所有者の属性しだいで「関数が0件」と「FORCE が無効」に分かれる。
3. FORCE を付けると、補助関数（`my_member_id` など、所有者権限で memberships を読む）が NULL を返し、正規の利用者も0件になる（`a3` の最後のテスト）。動かすには全表に所有者向けポリシーが要る。
4. 「所有者として誤って接続した場合の保険」という FORCE の目的は、所有者が BYPASSRLS を持つ環境では働かない。この保険は SEC-06（起動時の接続ロール確認）と、所有者の接続文字列を実行環境に置かないこと（T0-17）で担保する。

不採用とした案：「FORCE ＋ 所有者向けのテナント限定ポリシー」（上表5行目）は、関数の中でも他社の行が見えない多層防御になるが、全表へのポリシー追加、テナントが決まらないログイン前の `private.auth_*` 関数の扱い、所有者による運用・バックアップ（`row_security=off`）の失敗があり、MVP には重い。Phase 1 以降で必要になれば再評価する。

---

## 3. スパイクで分かったこと（設計に影響するもの）

1. **関数の EXECUTE は既定で PUBLIC に付き、`ALTER DEFAULT PRIVILEGES IN SCHEMA … REVOKE` では取り消せない**。最初の実行で、`private` の全関数が PUBLIC から実行可能になっていた（`auth_user` が `confirm_ky_sheet` を実行できた）。スキーマ単位の既定権限は全体の既定に追加されるだけ（出典2）。スキーマを指定しない `ALTER DEFAULT PRIVILEGES [FOR ROLE <所有者>] REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` と、念のための `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC` で解消した（A1 に対照テストあり）。
2. **Drizzle の INSERT は、値を指定しない列も `default` として列挙する**（drizzle-orm 0.45.4 の `pg-core/dialect.js` の `buildInsertQuery`）。そのため確定の列に INSERT 権限を与えない設計（DATABASE.md §4.5）では、全列を定義した `kySheets` で INSERT すると、確定の列を指定していなくても `permission denied for table ky_sheets` になる。許可した列だけを持つ書き込み用の定義（`kySheetDraftWrite`）を別に作ると通る。列単位の SELECT 権限を使う `registered_devices` でも、全列を定義した Drizzle の SELECT は同じ理由で失敗すると推測する（**未検証**）。
3. **一度設定した独自の設定値は、トランザクション後に NULL ではなく空文字で残る**。`current_setting('app.user_id', true)` が `''` を返すため、補助関数の `nullif(…, '')`（DATABASE.md §4.3）は必須。
4. **Better Auth の全体の Origin 確認は Cookie 付きの要求だけが対象**。ログイン前の独自エンドポイント（端末登録・PIN ログイン・招待の利用）は Cookie を持たないため、標準の `/sign-in/email` と同じく `use: [formCsrfMiddleware]` を付ける必要がある。付けない独自エンドポイントは別オリジンの POST を通した（B8 の対照テスト）。また Better Auth は `NODE_ENV=test` のとき Origin 確認を省くため、テストでは `advanced.disableOriginCheck: false` を明示した（better-auth 1.7.30 の `context/create-context.mjs`、`api/middlewares/origin-check.mjs`。出典4）。
5. **DB 関数で作る職長のアカウント行**は `provider_id = 'credential'` かつ `account_id = user_id`（文字列）でなければ、標準の `/sign-in/email` が見つけられない（better-auth の `api/routes/sign-in.mjs`）。`auth_accounts.updated_at`・`auth_sessions.updated_at` には既定値がない（Better Auth が書く）ので、DB 関数で INSERT するときは値を入れる。
6. `withTenantTx` の引数：DATABASE.md §4.2・API.md §2.1 は `withTenantTx(userId, fn)`（テナントは所属から引く）、今回の依頼は `(userId, tenantId, fn)`。スパイクは後者にし、`tenantId` を同じトランザクション内で DB の有効な所属と照合して、一致しなければ `MEMBERSHIP_INACTIVE` にした。1人1社（DATABASE.md §0.1）なので、どちらでも安全性は同じ。どちらかにそろえる必要がある。
7. **ロックの単位**：依頼は「端末単位」、DATABASE.md §8.5 は「1人（`pin_credentials`）ごと」。スパイクは設計どおり人単位にした。再登録で古い端末を取り消すため有効な端末は1人1台で、結果は端末単位と同じになる（ロックされた端末は正しい PIN でも入れない）。1人で複数の端末を認める場合は決め直しが必要。
8. Better Auth の DB は、業務用の Drizzle とは別に node-postgres のプール（Better Auth 内蔵の Kysely アダプタ）で動いた。認証の表を業務の Drizzle スキーマに入れずに済み、DATABASE.md §3.20 の「認証のスキーマと接続を分ける」と合う。Drizzle アダプタは使っていない。

---

## 4. 設計書に反映すべき変更点（提案。PM の判断待ち）

| 文書・節 | 変更 |
|---|---|
| SECURITY.md §3.4.2 | 「業務テーブルには FORCE も設定【初期案】」を削除し、§2.2 の推奨構成に置き換える。誤接続への備えは SEC-06 と T0-17 で担保すると明記 |
| DATABASE.md §4.1・§5.2 | SECURITY DEFINER 関数（補助関数・`confirm_ky_sheet`・`unlock_pin`・`revoke_user_sessions`・`private.auth_*`）は所有者が所有し RLS の外で動く、と明記。擬似コードに `ALTER DEFAULT PRIVILEGES [FOR ROLE 所有者] REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`（スキーマ指定なし）と `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC` を追加 |
| TEST_PLAN.md RLS-01 | 「RLS が有効（FORCE も）」を「RLS が有効、FORCE は付けない（意図的）」に変更。「`private` の関数に PUBLIC の EXECUTE がない」を追加 |
| DATABASE.md §4.3（T0-16） | `can_manage_worker` の最初に「対象が `current_tenant_id()` の人であること」を置き、管理者の分岐にも効かせる（`spikes/auth-rls/sql/001_schema.sql`）。`unlock_pin`・`revoke_user_sessions` はこの関数を通す |
| TEST_PLAN.md RLS-09 | `unlock_pin`・`revoke_user_sessions` に他社の `member_id` を渡す → `TARGET_NOT_FOUND` を列挙（A4 のテスト） |
| DATABASE.md §4.5／ARCHITECTURE | 列単位の権限を使う表（`ky_sheets` の INSERT、`registered_devices` の SELECT など）は、Drizzle で許可した列だけの定義を別に持つ規約を追加（§3-2） |
| DATABASE.md §8.3 | `private.auth_accept_staff_invite` は `auth_accounts` に `provider_id='credential'`・`account_id=user_id`・`updated_at` を入れる。パスワードは `ctx.context.password.hash` で計算（§3-5） |
| DATABASE.md §8.4／API.md §3.3〜3.6／SECURITY.md §11 | ログイン前の独自エンドポイントに `formCsrfMiddleware` を付ける。テストでは `advanced.disableOriginCheck: false` で Origin 確認を有効にする（§3-4） |
| DATABASE.md §3.20 | `auth_rate_limits` の列（`id uuid`、`key` UNIQUE、`count integer`、`last_request bigint`）を追記。`rateLimit.modelName`・`fields` での改名が動くことを確認済み |
| DATABASE.md §4.2／API.md §2.1 | `withTenantTx` の引数を1つにそろえる（§3-6） |
| DATABASE.md §8.5 | ロックの単位を「人単位（有効な端末は1人1台）」と明記（§3-7） |

---

## 5. 未検証事項（この環境では確かめていない）

- iOS のホーム画面アプリでの Cookie セッションの維持（V-2）、アプリ内での QR 読み取りと端末登録（V-10）。実機が必要
- Next.js のサーバ上（`next dev`／Vercel Functions）での Route Handler の動作、`export const runtime = 'nodejs'`、Server Action からの呼び出しと `nextCookies`
- Neon のプーラー（PgBouncer のトランザクションモード）経由での `set_config(…, true)` と並行リクエスト（V-5）。今回は node-postgres のプールだけで、PgBouncer は使っていない
- `attachDatabasePool`（Vercel Fluid compute）を使ったプールの扱い
- PIN の IP ごとの試行制限（60秒10回【初期案】、D-050）。`access_attempts` に IP の HMAC を記録するところまで
- 監査ログ（`audit_logs`・`private.write_audit`）、招待の確認（`/worker-device/preview`）、セッション発行だけが失敗したときの 503 `retry_with`、セッションの期限切れと延長
- Better Auth の Drizzle アダプタと CLI でのスキーマ生成（V-3 の Drizzle 部分）。今回は `getMigrations()` の出力をもとに DDL を手で書いた
- RLS ポリシーの性能（V-6）、実際のテーブル数・データ量での動作

## 6. Neon 実環境で要確認

**2026-12-20 追記**：下の表の1〜5行目は Neon 実環境で確かめた（SPIKE_NEON.md の C1〜C4。A1・A2 のテストそのものではなく同じ観点の確認）。6行目（ブランチへの複製）と7行目（Neon Auth の無効化）は未確認。

| 項目 | 確かめ方の例 |
|---|---|
| `neondb_owner` の属性（`rolbypassrls`・`rolsuper`・`neon_superuser` への所属） | `select rolname, rolsuper, rolbypassrls, rolcreaterole from pg_roles where rolname in ('neondb_owner', 'neon_superuser')`。推奨構成はどちらの結果でも成り立つが、記録として残す |
| `neondb_owner` から SQL で `app_user`・`auth_user`（NOBYPASSRLS）を作れ、`neon_superuser` に属さないこと | `select r.rolname, m.roleid::regrole from pg_roles r left join pg_auth_members m on m.member = r.oid where r.rolname in ('app_user', 'auth_user')` |
| スキーマ指定なしの `ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` が Neon でも効くこと | A1 のテストを Neon のブランチで実行 |
| プーラー経由（`-pooler` の接続文字列）で A2 の並行テストが通ること（V-5） | A2 を `DATABASE_URL_APP` をプーラーにして実行 |
| Vercel 連携が入れる `DATABASE_URL` のロール（T0-17） | 連携後に `select current_user` を確認し、アプリが読まない変数であることを確かめる |
| Neon のブランチに `app_user`・`auth_user` と権限が複製されるか（V-4） | ブランチを作って A1 を実行 |
| Neon Auth を無効にできるか（D-041-1） | Vercel・Neon の管理画面 |

---

## 7. 実行方法

```bash
# 1) 使い捨ての PostgreSQL 16 を起動（/tmp/safeflow-spike-pg、ポート 54329。root なら postgres ユーザーで動かす）
bash spikes/auth-rls/scripts/pg-up.sh
# 2) テスト（毎回 DB・ロールを作り直す。パスワードは実行ごとの乱数で、どこにも保存しない）
npx vitest run --config spikes/auth-rls/vitest.config.mts
# 3) 停止とデータ削除
bash spikes/auth-rls/scripts/pg-down.sh
```

- 環境変数 `SPIKE_PG_DIR`・`SPIKE_PG_PORT`・`SPIKE_PG_SOCKET_DIR`・`PG_BIN` で場所を変えられる。
- CI（`.github/workflows`）には入れていない。Phase 1 で Postgres のサービスを使うジョブを足すかは Agent 11 の判断。

## 8. 作成・変更したファイル

| ファイル | 内容 |
|---|---|
| `spikes/auth-rls/sql/001_schema.sql` | ロール・最小スキーマ・RLS・補助関数・SECURITY DEFINER 関数（確定、PIN 解除、セッション失効、`auth_*`） |
| `spikes/auth-rls/src/db/schema.ts`、`pool.ts`、`with-tenant-tx.ts` | Drizzle スキーマ、プールと接続ロールの確認（SEC-06）、`withTenantTx` |
| `spikes/auth-rls/src/auth/auth.ts`、`crypto.ts`、`session.ts`、`worker-device-plugin.ts`、`staff-invite-plugin.ts` | Better Auth の設定、PIN の scrypt・SHA-256・IP の HMAC、セッション発行、独自プラグイン |
| `spikes/auth-rls/src/next/route.ts` | `toNextJsHandler` の Route Handler（本実装の `src/app/api/auth/[...all]/route.ts` 相当） |
| `spikes/auth-rls/test/*.test.ts`（8ファイル）、`global-setup.ts`、`helpers.ts`、`spikes/auth-rls/vitest.config.mts` | 自動テスト（54件） |
| `spikes/auth-rls/scripts/pg-up.sh`、`pg-down.sh` | 使い捨てクラスタの起動・停止 |
| `package.json`、`package-lock.json` | devDependencies に `better-auth@1.7.30`、`drizzle-orm@0.45.4`、`pg@8.23.1`、`@types/pg@8.23.1`、`zod@4.6.7`（版を固定）。Phase 1 で `dependencies` に移す。導入時の `npm audit` は 0 件 |
| `docs/spikes/SPIKE_AUTH_RLS.md` | 本書 |

テストデータはすべて架空（会社名・氏名に「架空」、メールは予約ドメイン `.invalid`）。秘密値（DB のパスワード、`BETTER_AUTH_SECRET`、IP の HMAC 鍵）はテスト実行ごとに乱数で作り、`dummy-` で始まる。

## 9. 出典（2026-12-18 確認）

1. PostgreSQL「Row Security Policies」https://www.postgresql.org/docs/current/ddl-rowsecurity.html （所有者は FORCE しない限り回避、BYPASSRLS は常に回避、ポリシーがなければ既定で拒否、`row_security=off` はエラーにする、参照整合性の確認は RLS を通らない）
2. PostgreSQL「ALTER DEFAULT PRIVILEGES」https://www.postgresql.org/docs/current/sql-alterdefaultprivileges.html （スキーマ単位の既定権限は全体の既定に追加され、全体で付く権限はスキーマ単位では取り消せない）
3. PostgreSQL「pg_dump」https://www.postgresql.org/docs/current/app-pgdump.html （既定で `row_security` を off にし、回避できなければエラー）、「System Administration Functions」https://www.postgresql.org/docs/current/functions-admin.html （`set_config` の `is_local`）
4. Better Auth「Security」https://better-auth.com/docs/reference/security （Origin の確認、初回ログインの Fetch Metadata、`disableOriginCheck`、既定の scrypt）、「Plugins」https://better-auth.com/docs/concepts/plugins 、「Database」https://better-auth.com/docs/concepts/database （`modelName`・`fields`、`generateId: "uuid"`）、「Next.js integration」https://better-auth.com/docs/integrations/next （`toNextJsHandler`、`nextCookies`）。細部は `node_modules/better-auth`（1.7.30）の型定義と実装で確認した
5. Drizzle ORM「Transactions」https://orm.drizzle.team/docs/transactions 。INSERT の列の扱いは `node_modules/drizzle-orm/pg-core/dialect.js`（0.45.4）で確認
