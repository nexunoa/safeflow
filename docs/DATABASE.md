# DATABASE.md — データベース設計（Neon Postgres ＋ Better Auth ＋ Vercel Blob）

- 版：**v0.3（2026-12-18、スパイク反映）**。技術スパイク②③の結果（docs/spikes/SPIKE_AUTH_RLS.md）と PM 判断 D-052〜D-056 を反映した（変更点は §0.3）。v0.2（Neon 構成）は v0.1（Supabase 前提）を D-041 に合わせて書き直し、D-028〜D-040・D-042〜D-049 を反映したもの。作成：Agent 04
- 状態：**設計のみ。本実装なし・Neon 環境未構築**。本文中の SQL・TypeScript は説明用の擬似コード。ただし一部（ロール・RLS・`withTenantTx`・SECURITY DEFINER 関数・認証関数）は、スパイクの使い捨てのコード（`spikes/auth-rls/`）で**手元の PostgreSQL 16 に対して**確かめた。Neon では確かめていない
- 前提資料：REQUIREMENTS.md v0.2、SAFETY.md、ARCHITECTURE.md v0.3、DECISIONS.md（D-001〜D-056。D-028〜D-056 は他の文書より優先。D-027 は D-041 により廃止）、DB_PLATFORM_EVALUATION.md、docs/spikes/SPIKE_AUTH_RLS.md
- 関連：API.md v0.3（Route Handler・同期 API の約束）。**テーブル名・列名・ロール名・列挙値は本書を、エンドポイント名・エラーコードは API.md を正とする**（他の設計書はこれに合わせる）
- 表記
  - 【要検証】技術的な挙動を、スパイクや自動テストで確かめる必要がある点
  - 【要確認】仕様・規約・数値など、資料や関係者に確認する必要がある点
  - 【初期案】根拠のある仮の値。後で調整する
  - 判断済みの事項は DECISIONS の ID（例 D-030）で参照する

---

## 0. 設計方針（要約）

1. **ブラウザは DB に触れない**（D-041-2）。DB に接続するのは Next.js のサーバ側（Route Handler / Server Action）だけ。ORM は Drizzle、接続は node-postgres のプール。
2. **テナント分離の二重化**（D-041-3）。(1) アプリ：すべての DB アクセスをテナント限定ラッパー `withTenantTx` に通し、リクエストごとのトランザクションで `app.user_id`・`app.tenant_id` を設定する。設定できないときは業務クエリを実行せずエラーにする。(2) DB：所有者でないロール `app_user` で接続し、全業務テーブルの RLS がその値で判定する（RLS は ENABLE のみで FORCE は付けず、SECURITY DEFINER 関数は関数内で絞り込む。D-052）。値が未設定なら0件・書き込み拒否になる（どちらも閉じる側。D-047。§4）。Better Auth は `app_user` と別のロール `auth_user` で接続する（D-045）。
3. **状態を変える処理はサーバのサービス層**（TypeScript）で行い、1操作＝1トランザクションにする。DB は最後の防御として、制約・列権限・トリガーで不変条件を守る。DB 関数にするのは、KY の確定（`private.confirm_ky_sheet`）、監査ログの書き込み（`private.write_audit`）、RLS の補助関数、試行の記録（`private.record_access_attempt` など）、PIN のロック解除（`private.unlock_pin`）、セッションの失効（`private.revoke_user_sessions`）、ログイン前の認証処理（`private.auth_*`）だけ（一覧は §4.5。SECURITY.md §9.2 の特権経路の一覧と一致させる）。
4. **確定は不変**：確定済みシート・その項目・参加確認記録は、トリガーで更新と削除を拒否する。修正は新しい版を作る（§5）。
5. **監査ログは追記専用**：`app_user` に書き込み権限を与えず、書き込み口を1つの関数にし、UPDATE・DELETE・TRUNCATE をトリガーで拒否する（§6）。
6. **オフライン**：端末で作る行は端末で UUID を発行して主キーにする。端末の送信キュー（outbox）は `POST /api/sync` にまとめて送り、`op_id` と `sync_receipts` で冪等にする（§7、D-041-6）。
7. **失敗の記録は巻き戻さない**：参加コード・PIN・招待トークンの失敗は、失敗を記録して**コミットしてから**失敗を返す。例外で巻き戻すと失敗回数が残らず、総当たり対策が効かないため（§4.2、§8）。
8. **表示の正直さ**：サーバの受信時刻（`created_at`・`confirmed_at`）と端末の操作時刻（`client_*_at`）を分けて保存する。作業日より後の日の操作は拒否せず「事後記入」（D-030）、作業日より前の日の確定は拒否せず「作業日前に確定」（D-043）として記録する。判定は端末の操作時刻で行い、サーバの受付時刻を必ず併記する（D-048）。作業員は名簿を読めないため、画面に出す人名は表示用のスナップショット列で持つ。
9. **安全表示**：DB にも API にも「安全」「OK」「作業可」を意味する状態値を持たせない。KY の確定は「実施の記録」で、状態名は `confirmed`（作業開始の許可を意味しない。SAFETY.md §1-3、D-007）。API の成功値は `"succeeded"`（D-037）。

### 0.1 v0.1 からの主な変更

| 変更 | 理由 |
|---|---|
| Supabase Auth・Data API（PostgREST）・Storage・service_role を前提とした記述を削除。Better Auth のテーブル（§3.20）、所有者ロールと `app_user` の分離（§4.1）、Vercel Blob（§10）に置き換え | D-041 |
| `auth.uid()` を `private.current_user_id()`（`current_setting('app.user_id', true)`）に、テナントの判定を `private.current_tenant_id()` に置き換え | D-041-3 |
| ブラウザから呼ぶ RPC を廃止。KY の保存・確定・参加確認などは `POST /api/sync` のサービス層で処理し、確定の本体だけ DB 関数 `private.confirm_ky_sheet` にする | D-041-2、D-041-6 |
| `tenants.login_code`、`memberships.employee_code`、現場招待（`invites.kind = 'site'`、`max_uses`）を削除。招待は個人招待のみ（`worker_device` / `staff_account`） | D-040 |
| `site_members.added_via = 'join_code'`（参加コードでの担当への自動追加）を削除。参加コードで参加できるのは担当作業員だけ | D-024、D-028 |
| 作業日と違う日の確定を拒否する条件を削除し、`is_late_entry`（事後記入）を追加。参加コードの期限を「確定から24時間」に変更（`join_code_expires_at`） | D-030 |
| 緊急連絡先の編集を管理者のみに変更。現場の住所を `site_emergency_info.site_address` に移し、連絡先に種別（現場の代表番号／個人の携帯）を追加 | D-029、D-032 |
| `near_miss_reports.category` から `heat_illness` を削除。F-05 の照合キーだった `ky_template_id` を削除 | D-036、D-038 |
| 表示用スナップショット列を追加：`ky_sheets.confirmed_by_name`、`ky_participants.participant_name`、`site_emergency_info.updated_by_name` | 作業員は他人の名簿を読めない |
| `tenants.ai_legal_reviewed_at` を追加し、これが空のときは AI 提案を ON にできない（CHECK） | D-035 |
| `auth_login_attempts` を `access_attempts` に改名し、参加コードの試行も記録する | 失敗回数を確実に残す（§4.2） |
| PIN のハッシュを DB（pgcrypto）ではなくサーバ（Node.js 標準の scrypt）で計算する | PIN の平文を DB に渡さない（SQL のログに残る経路を作らない） |
| `verify_ky_sheet_integrity` を API から外し、自動テスト・運用者用の DB 関数に限定 | 使う画面がない |
| 1人の利用者（ログイン）は1社だけに所属する（`memberships.user_id` を UNIQUE） | MVP の単純化。テナントの切り替えを作らない |
| 「今日固有の危険」は `source = 'human'` の項目だけ（CHECK） | D-042 |
| `ky_sheets.is_early_entry`（作業日前に確定）を追加。事後記入と同じく端末の確定時刻で判定し、受付時刻を併記 | D-043、D-048 |
| Better Auth 用の DB ロール `auth_user` を `app_user` と分ける。認証関数（`private.auth_*`）は `auth_user` だけが実行でき、`app_user` は Better Auth の表に触れない。セッションの失効は `private.revoke_user_sessions` で行う | D-045 |
| 管理者は全現場で職長の権限を兼ねる（KY の作成・確定、共有端末での記録、AI 提案）。RLS は `is_site_foreman` の代わりに `can_manage_site` を使う | D-046 |
| テナントの文脈が未設定のとき、`withTenantTx` は業務クエリを実行せずエラー、RLS は0件 | D-047 |
| 職長は担当現場の作業員の端末登録の解除・招待の再発行・取消ができる（補助関数 `private.can_manage_worker`） | D-049 |
| 参加コードの本人端末での確認は担当作業員（`role_in_site = 'worker'`）に限る（補助関数 `private.is_site_worker`） | D-028 |

### 0.2 フェーズ別の作成順（目安）

| フェーズ | テーブル・設定 |
|---|---|
| Phase 1 | Better Auth のテーブル（auth_users, auth_sessions, auth_accounts, auth_verifications, auth_rate_limits）、tenants, memberships, sites, site_members, ky_templates, ky_template_items, ky_sheets, ky_items, ky_participants, ky_participant_voids, invites, pin_credentials, registered_devices, access_attempts, audit_logs, sync_receipts, attachments（署名用）、`app_user`・`auth_user` ロールと RLS |
| Phase 2 | device_sync_status、Vercel Blob ストア、写真の attachments |
| Phase 3 | near_miss_reports, site_emergency_info、ダッシュボード用の問い合わせ |
| Phase 4 | ai_suggestion_requests, ai_suggestions（F-10 を実装する場合のみ） |

### 0.3 v0.2 からの変更（v0.3：技術スパイク②③の反映）

| 変更 | 根拠 | 該当 |
|---|---|---|
| 業務テーブルの RLS は ENABLE のみで FORCE を付けない。表と SECURITY DEFINER 関数は所有者ロールが所有し、関数は RLS の外で動く前提で関数内の絞り込みを必須にする | D-052（スパイク A3） | §4.1、§4.3、§5.2 |
| 関数の EXECUTE を PUBLIC から取り消す（スキーマを指定しない `ALTER DEFAULT PRIVILEGES` ＋ `REVOKE … ON ALL FUNCTIONS IN SCHEMA private`） | D-053（スパイク §3-1） | §1、§4.1、§4.5 |
| `can_manage_worker` の最初に「対象が自社の人か」を置き、管理者の分岐にも効かせる。`unlock_pin`・`revoke_user_sessions` はこの関数を通す（T0-16） | D-052（関数内の対象の絞り込み）、スパイク A4 | §4.3、§3.13、§8.8 |
| `withTenantTx(userId, fn)` にそろえる（テナントは同じトランザクション内で有効な所属から引く） | D-054（スパイク §3-6） | §4.2 |
| 列単位の権限を使う表は、Drizzle で許可した列だけの書き込み用・読み取り用の定義を別に持つ | D-056（スパイク §3-2） | §4.5 |
| Better Auth は `auth_user` の node-postgres プールを内蔵のアダプタで使い、業務の Drizzle とは分ける。ログイン前の独自エンドポイントに `formCsrfMiddleware` を付ける | D-055（スパイク §3-4、§3-8） | §3.20、§8.2、§8.4 |
| `auth_rate_limits` の列、`auth_accept_staff_invite` が書く `auth_accounts` の値（`provider_id`・`account_id`・`updated_at`）を明記 | スパイク B5、§3-5 | §3.20、§8.3 |
| PIN のロックの単位を「人単位（有効な端末は1人1台）」と明記 | スパイク §3-7 | §8.5 |
| 要検証事項の結果（V-1・V-3・V-5 はローカルで一部確認、V-2・V-4・V-10 は未検証） | スパイク §1、§5 | §8.9、§12.1 |

---

## 1. 共通規約

| 項目 | 規約 |
|---|---|
| 命名 | snake_case。テーブル名は複数形。識別子は英語。Better Auth のテーブルも `modelName`・`fields` で `auth_` で始まる snake_case の名前に変える（§3.20） |
| スキーマ | `public`：テーブル。`private`：RLS 補助関数と SECURITY DEFINER 関数。`app_user` には `private` の USAGE と、使う関数だけの EXECUTE を与える。関数の EXECUTE は既定で PUBLIC に付くため、PUBLIC からは取り消す（D-053。§4.1） |
| 主キー | `uuid`。端末で作られうる行（ky_sheets, ky_items, ky_participants, ky_participant_voids, near_miss_reports, attachments）は**端末が UUIDv4 を発行**（`crypto.randomUUID()`）。それ以外は `default gen_random_uuid()`。Better Auth のテーブルも uuid（`advanced.database.generateId: "uuid"`） |
| テナント内の参照 | 子テーブルは `(tenant_id, 親_id)` の複合外部キーで親の `UNIQUE (tenant_id, id)` を参照する。別テナントの行を指す参照を DB レベルで作れなくするため（サーバのバグに対する防御） |
| 時刻 | `timestamptz`。サーバ時刻は `created_at`・`updated_at`（`default now()`）。端末の操作時刻は `client_*_at`（端末の時計なので信用せず、参考値として表示する） |
| 日付 | `work_date` などは `date`。会社のタイムゾーン（`tenants.timezone`、既定 `Asia/Tokyo`）で解釈する。Neon のサーバーの TimeZone は GMT のため、`current_date` などサーバーの日付を既定値に使わない（SPIKE_NEON.md §2） |
| 列挙値 | `text` ＋ `CHECK` 制約（enum 型は値の追加・変更が重いため）。値は英語、画面表示は日本語に変換 |
| `updated_at` | 共通トリガー `private.set_updated_at()` で更新 |
| 文字数 | `CHECK (char_length(x) BETWEEN a AND b)` で上限を持つ |
| 利用者 ID | `auth_users.id`（uuid）。FK を張るのは `memberships.user_id`（`ON DELETE SET NULL`）だけ。履歴系の `*_user_id` は FK なしの uuid とし、利用者の削除後も記録を残す。人物の表示は `member_id` か表示用スナップショット列で行う |
| 削除 | 業務データは物理削除しない（状態列で無効化）。例外は運用データ（保存期間を過ぎた `access_attempts`・`sync_receipts`、期限切れの `auth_sessions`・`auth_verifications`）だけ |
| マイグレーション | drizzle-kit でテーブルの SQL を作り、RLS・関数・トリガー・権限は手書きの SQL マイグレーションに含める。**所有者ロールで、プーラーを通さない直接接続**（`DATABASE_URL_UNPOOLED`）で実行する。Neon は、スキーマ変更など1つのセッションを必要とする処理には直接接続を使うよう案内している（出典：https://neon.com/docs/connect/connection-pooling ） |

---

## 2. ER 図

```mermaid
erDiagram
  auth_users ||--o{ auth_sessions : "has"
  auth_users ||--o{ auth_accounts : "credential"
  auth_users |o--o| memberships : "login_of"
  tenants ||--o{ memberships : "has"
  tenants ||--o{ sites : "has"
  tenants ||--o{ ky_templates : "has"
  ky_templates ||--o{ ky_template_items : "has"
  sites ||--o{ site_members : "has"
  memberships ||--o{ site_members : "assigned"
  sites ||--o{ ky_sheets : "has"
  ky_sheets |o--o| ky_sheets : "supersedes"
  ky_sheets ||--o{ ky_items : "has"
  ky_sheets ||--o{ ky_participants : "confirmed_by"
  ky_items ||--o{ ky_participants : "selected"
  memberships |o--o{ ky_participants : "participant"
  attachments |o--o| ky_participants : "signature"
  ky_sheets ||--o{ attachments : "signatures"
  sites ||--o{ near_miss_reports : "has"
  near_miss_reports ||--o{ attachments : "photos"
  sites ||--o| site_emergency_info : "has"
  ky_participants ||--o| ky_participant_voids : "voided_by"
  memberships ||--o{ invites : "invited"
  memberships ||--o| pin_credentials : "pin"
  memberships ||--o{ registered_devices : "devices"
  memberships ||--o{ device_sync_status : "reports"
  ky_sheets ||--o{ ai_suggestion_requests : "requests"
  ai_suggestion_requests ||--o{ ai_suggestions : "returns"
  ai_suggestions |o--o| ky_items : "adopted_as"
  tenants ||--o{ audit_logs : "has"
  tenants ||--o{ sync_receipts : "has"
```

補足：`ky_sheets.template_ids`（uuid 配列）と `ky_templates` の関係は配列のため FK を張らず、サービス層と確定関数で検証する。`access_attempts` はテナント不明の試行も記録するため、どのテーブルにも属さない。

---

## 3. テーブル定義

列の表記：型 / NULL 可否（N＝NOT NULL、Y＝NULL 可）/ 既定値 / 制約・説明。全テーブル共通の `created_at timestamptz N now()` と `updated_at timestamptz N now()` は、不変テーブル以外では省略して書く。各表の「`app_user` の権限」は §4.5 にまとめた。

### 3.1 tenants（会社）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK |
| name | text | N | | 1〜100文字 |
| timezone | text | N | 'Asia/Tokyo' | IANA 名 |
| ai_suggestions_enabled | boolean | N | false | F-10。**既定 OFF**（D-003） |
| ai_monthly_request_limit | integer | N | 100 | 0〜10000。【要確認】既定値は Phase 4 の費用評価で決める |
| ai_legal_reviewed_at | timestamptz | Y | | 外部送信の法務確認が済んだことを**運用者**が記録した時刻（D-015、D-035）。アプリからは変更できない（`app_user` に UPDATE 権限なし） |
| ai_legal_review_note | text | Y | | 確認の記録（確認者・資料など）。0〜500文字 |

- `CHECK (NOT ai_suggestions_enabled OR ai_legal_reviewed_at IS NOT NULL)`：法務確認の記録がない会社は AI を ON にできない（D-035）。
- 作成は運用者が所有者ロールのスクリプトで行う（パイロット期間は会社の自己登録を作らない）。同時に最初の管理者の名簿行と招待を作る（§8.3）。
- 作成時に、システム提供の危険テンプレートをこのテナントの `ky_templates` に複製する（§3.5）。

### 3.2 memberships（会社に所属する人物とロール）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | FK tenants |
| user_id | uuid | Y | | FK auth_users ON DELETE SET NULL。**UNIQUE**（1人1社。§0.1）。ログインを持たない人（共有端末でのみ確認する人、招待を使う前の人）は NULL |
| role | text | N | | `worker` / `foreman` / `admin` |
| display_name | text | N | | 1〜50文字 |
| display_name_kana | text | Y | | 共有端末の名簿の並べ替え用。0〜50文字 |
| status | text | N | 'active' | `active` / `suspended` |
| created_by_user_id | uuid | Y | | |

- インデックス：`(user_id) WHERE status = 'active'`（リクエストごとに引くため必須）、`(tenant_id, role)`
- `app_user` に UPDATE を許す列は `display_name`, `display_name_kana`, `role`, `status` だけ（§4.5）。`tenant_id`・`user_id` は列権限がないため、`user_id` を結べるのは認証用の DB 関数（`private.auth_*`。§8）だけ。
- トリガー：テナント内の最後の有効な admin を降格・停止する更新を拒否。
- `status = 'suspended'` にすると、RLS 補助関数がその人を対象外にするため、セッションが残っていても**次のリクエストから**データにアクセスできない。あわせてサービス層が同じトランザクションで `private.revoke_user_sessions` を呼び、その人の `auth_sessions` を削除する（§8.8）。
- 名簿の識別用の番号の列は持たない（ログインに使わず、個人情報を増やさない。D-040）。同姓同名の区別は表示名で行う。

### 3.3 sites（現場）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | FK tenants |
| name | text | N | | 1〜100文字 |
| status | text | N | 'active' | `active` / `archived` |

- インデックス：`(tenant_id, status)`
- 現場の住所は緊急連絡先と一緒に管理する（`site_emergency_info.site_address`。D-029）。

### 3.4 site_members（現場の担当者）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| site_id | uuid | N | | 複合FK (tenant_id, site_id) → sites |
| member_id | uuid | N | | 複合FK (tenant_id, member_id) → memberships |
| tenant_id | uuid | N | | |
| role_in_site | text | N | | `foreman` / `worker` |
| added_via | text | N | | `admin` / `foreman`（参加コードでの自動追加はしない。D-024、D-028） |
| added_by_user_id | uuid | N | | |
| created_at | timestamptz | N | now() | |

- PK：`(site_id, member_id)`。インデックス：`(member_id)`、`(tenant_id)`
- トリガー：`role_in_site = 'foreman'` は membership の role が `foreman` または `admin` の人に限る。
- 「担当現場」の判定（職長が KY を作れる現場、作業員が参加コードで参加できる現場・緊急連絡先を見て端末に保存できる現場。D-028）はこの表で行う。管理者はこの表にいなくても、全現場で職長と同じ操作ができる（D-046。§4.3 の `can_manage_site`）。
- 外すときは行を削除し、監査ログ `site_member.removed` に残す。

### 3.5 ky_templates / ky_template_items（危険テンプレート）

**ky_templates**（1行＝1つの作業種別）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | |
| name | text | N | | 作業種別名（例：分電盤の二次側配線）。1〜60文字 |
| description | text | Y | | 0〜300文字 |
| origin | text | N | 'tenant' | `system_seed`（システム提供の複製）/ `tenant`（会社が作成） |
| review_status | text | N | 'unreviewed' | `unreviewed` / `reviewed`。**監修前は画面と PDF に「監修前」と表示**（SAFETY.md R-10） |
| review_note | text | Y | | 監修者・監修日など |
| is_active | boolean | N | true | |
| sort_order | integer | N | 0 | |

**ky_template_items**（作業種別ごとの危険と対策の候補）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK |
| tenant_id | uuid | N | | |
| template_id | uuid | N | | 複合FK → ky_templates |
| hazard | text | N | | 1〜300文字 |
| countermeasure | text | N | | 1〜300文字 |
| is_active | boolean | N | true | |
| sort_order | integer | N | 0 | |

- システム提供テンプレートはテナント作成時に複製する。`tenant_id NOT NULL` の原則を崩さないため、共有（tenant_id NULL）の行は作らない。
- KY シートにはテンプレートの**文面をコピー**して保存する。テンプレートを後で直しても確定済みシートは変わらない。

### 3.6 ky_sheets（KY シート。1行＝1つの版）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | |
| site_id | uuid | N | | 複合FK → sites |
| series_id | uuid | N | | 同じ KY の版をまとめる ID。初版では `id` と同じ値 |
| version | integer | N | 1 | 1以上 |
| supersedes_sheet_id | uuid | Y | | 直前の版（FK ky_sheets）。初版は NULL |
| revision_reason | text | Y | | 版を改める理由。2版以降は必須、1〜200文字 |
| work_date | date | N | | 作業日（会社のタイムゾーン） |
| work_description | text | N | '' | 作業内容。0〜500文字 |
| template_ids | uuid[] | N | '{}' | 選んだ作業種別。要素が同じテナントの有効なテンプレートであることをサービス層と確定関数で検証 |
| status | text | N | 'draft' | `draft` / `confirmed` / `discarded` |
| draft_revision | integer | N | 0 | 下書きを保存するたびに +1。確定時に「職長が見ていた内容」と一致するかの照合に使う |
| created_by_member_id | uuid | N | | 複合FK → memberships |
| created_by_user_id | uuid | N | | |
| confirmed_by_member_id | uuid | Y | | |
| confirmed_by_name | text | Y | | **表示用スナップショット**：確定した職長の確定時点の表示名。作業員の画面と PDF はこの列を使う |
| confirmed_at | timestamptz | Y | | **サーバが確定を受け付けた時刻** |
| client_confirmed_at | timestamptz | Y | | 端末で確定操作をした時刻（オフライン確定のとき受付時刻と差が出る） |
| is_late_entry | boolean | Y | | **事後記入**：端末での確定時刻の日付（会社のタイムゾーン）が `work_date` より後なら true（D-030、D-048）。確定時に設定 |
| is_early_entry | boolean | Y | | **作業日前に確定**：端末での確定時刻の日付（会社のタイムゾーン）が `work_date` より前なら true（D-043、D-048）。確定時に設定。`is_late_entry` と同時に true にはならない |
| content_snapshot | jsonb | Y | | 確定時点の内容（§5.4） |
| content_hash | text | Y | | `content_snapshot` の SHA-256（16進64文字） |
| hash_algorithm | text | Y | | `sha256:jsonb_text:v1` |
| join_code | text | Y | | 参加コード（数字6桁）。確定時に発行（§5.6） |
| join_code_expires_at | timestamptz | Y | | 参加コードの期限＝`confirmed_at` ＋ 24時間（D-030） |
| client_created_at | timestamptz | Y | | |
| client_updated_at | timestamptz | Y | | 下書きの後勝ち判定に使う（§7.4） |

制約：
- `UNIQUE (series_id, version)`
- `UNIQUE (series_id) WHERE status = 'draft'`（1つの KY に同時に存在する下書きは1つ）
- `CHECK (status <> 'confirmed' OR (confirmed_at, confirmed_by_member_id, confirmed_by_name, client_confirmed_at, is_late_entry, is_early_entry, content_snapshot, content_hash, hash_algorithm, join_code, join_code_expires_at) IS NOT NULL)`（行値の IS NOT NULL はすべての要素が非 NULL のとき真）
- `CHECK (NOT (is_late_entry AND is_early_entry))`
- `CHECK ((version = 1 AND supersedes_sheet_id IS NULL AND series_id = id) OR (version > 1 AND supersedes_sheet_id IS NOT NULL AND revision_reason IS NOT NULL))`
- 確定の列（`confirmed_*`、`is_late_entry`、`is_early_entry`、`content_*`、`hash_algorithm`、`join_code*`）には `app_user` の INSERT・UPDATE 権限を与えない。上の CHECK と合わせて、**確定関数を通さずに確定済みの行を作れない**（§5.2）
- 参加コードの重複は、期限内のコードどうしで重複しないことを確定関数で確認する（期限が時刻で決まるため部分一意インデックスでは表せない。§5.6）

インデックス：`(tenant_id, site_id, work_date)`、`(series_id, version DESC)`、`(created_by_user_id, status)`、`(tenant_id, join_code) WHERE join_code IS NOT NULL`

「前日分の丸ごとコピー不可」（F-02）は、シート単位のコピー機能を**作らない**ことで実現する。項目単位の再利用は `ky_items.source = 'previous_sheet'` として記録する。

### 3.7 ky_items（KY シートの危険と対策）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| sheet_id | uuid | N | | 複合FK → ky_sheets |
| position | integer | N | | 0始まりの並び順。`UNIQUE (sheet_id, position) DEFERRABLE INITIALLY DEFERRED`（下書き保存で並べ替えるため） |
| hazard | text | N | '' | 0〜300文字。確定時は空不可 |
| countermeasure | text | N | '' | 0〜300文字。確定時は空不可 |
| is_today_specific | boolean | N | false | 「今日固有の危険」 |
| source | text | N | 'human' | `human`（職長が入力）/ `template` / `near_miss` / `previous_sheet` / `ai` |
| source_ref_id | uuid | Y | | 元のテンプレート項目・ヒヤリハット・前回項目の ID（参考情報のため FK なし） |
| ai_suggestion_id | uuid | Y | | `source = 'ai'` のとき必須（FK ai_suggestions は Phase 4 で追加） |

- `CHECK (source <> 'ai' OR ai_suggestion_id IS NOT NULL)`
- `CHECK (NOT is_today_specific OR source = 'human')`：「今日固有の危険」は職長（または管理者。D-046）が自分で入力した項目に限る。ヒヤリハット由来・AI 提案・テンプレート・前回の項目は数えない（D-042）
- `source = 'ai'` は**クライアントから指定できない**。下書き保存で `ai_suggestion_id` 付きの項目を受け取ったとき、サーバがそれが AI 用 API の保存した同じシートの提案であることを確かめて `ai` を付ける（D-041-7、API.md §8.3）。採用後に職長が文面を直しても `ai` のまま（D-035）
- 1シートあたり最大30項目（サービス層と確定関数で検証）

### 3.8 ky_participants（参加者の確認記録。1行＝1人の1回の確認）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| sheet_id | uuid | N | | 複合FK → ky_sheets。**確認した版**（確定済みであること） |
| member_id | uuid | Y | | 複合FK → memberships。名簿にいる人 |
| guest_name | text | Y | | 名簿にいない応援者の氏名。共有端末のときのみ、1〜50文字（D-025） |
| participant_name | text | N | | **表示用スナップショット**：確認時点の表示名（名簿の人は `display_name`、応援者は `guest_name`）。1〜50文字。サーバが設定する |
| confirmation_method | text | N | | `own_device`（本人のスマホ）/ `shared_device`（共有端末） |
| selected_item_id | uuid | N | | FK ky_items。「自分が気をつける危険」。同じシートの項目であることをサービス層で検証 |
| signature_attachment_id | uuid | Y | | FK attachments。共有端末のとき必須（手書きサイン画像） |
| recorded_by_user_id | uuid | N | | 操作したログイン利用者。本人端末なら本人、共有端末なら職長（または管理者。D-046） |
| recorded_by_member_id | uuid | N | | |
| device_id | text | Y | | アプリが初回起動時に作るランダムな端末識別子（ハードウェア ID ではない） |
| client_confirmed_at | timestamptz | N | | 端末で確認した時刻 |
| is_late_entry | boolean | N | | 事後記入：端末での確認時刻の日付（会社のタイムゾーン）がシートの `work_date` より後なら true（D-030、D-048）。確認には「作業日前」の印は持たない（D-043 は確定だけが対象。確認時刻と受付時刻は常に表示する） |
| confirmed_at | timestamptz | N | now() | サーバが受け付けた時刻 |

制約：
- `CHECK ((member_id IS NOT NULL) <> (guest_name IS NOT NULL))`
- `CHECK (confirmation_method = 'shared_device' OR (member_id IS NOT NULL AND signature_attachment_id IS NULL))`
- `CHECK (confirmation_method = 'own_device' OR signature_attachment_id IS NOT NULL)`
- `CHECK (guest_name IS NULL OR confirmation_method = 'shared_device')`
- 「同じ人・同じ版で有効な確認は1件」は、取消が別テーブルのため部分一意インデックスでは表せない。サービス層がトランザクション内で `pg_advisory_xact_lock`（シート ID と member_id から作るキー）を取ってから重複を確認する。Neon のプーラー（PgBouncer のトランザクションモード）ではセッション単位のアドバイザリロックは使えないため、**トランザクション単位のロックだけを使う**（出典：https://neon.com/docs/connect/connection-pooling ）

インデックス：`(sheet_id)`、`(tenant_id, member_id)`

この表は**完全に追記のみ**（UPDATE・DELETE をトリガーで拒否）。共有端末での扱いは §9。

### 3.8a ky_participant_voids（確認の取消。追記のみ）

共有端末で名前を選び間違えたときなどに、元の確認記録を消さずに「取消の記録」を追加する（SCREENS.md FM-07）。

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| participant_id | uuid | N | | 複合FK → ky_participants。UNIQUE（取消は1回だけ） |
| reason | text | N | | 1〜200文字 |
| voided_by_user_id / voided_by_member_id | uuid | N | | 取り消した職長・管理者 |
| client_voided_at | timestamptz | N | | |
| created_at | timestamptz | N | now() | |

- 取り消せるのはその現場の職長と管理者。UPDATE・DELETE はトリガーで拒否。
- 「有効な確認」＝ ky_participants のうち、この表に対応する行がないもの。

### 3.9 near_miss_reports（ヒヤリハット。送信後は不変）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | |
| site_id | uuid | N | | 複合FK → sites |
| category | text | N | | `fall`（墜落・転落）/ `electric_shock`（感電）/ `caught_in`（挟まれ・巻き込まれ）/ `struck_by`（飛来・落下）/ `trip`（転倒）/ `cut`（切れ・こすれ）/ `traffic`（交通）/ `other`。**体調・熱中症の区分は持たない**（健康情報を集めない。D-036）。【要確認】区分はパイロットで見直す |
| description | text | N | | 1〜500文字 |
| occurred_at | timestamptz | Y | | 発生日時（本人入力） |
| reported_by_member_id | uuid | N | | |
| reported_by_user_id | uuid | N | | |
| client_created_at | timestamptz | N | | 端末で作成した時刻 |
| created_at | timestamptz | N | now() | サーバ受信時刻 |

- `updated_at` なし（不変）。インデックス：`(tenant_id, site_id, created_at DESC)`（F-05 と一覧）、`(reported_by_user_id)`
- 位置情報の列は持たない（D-004）。作業種別の列も持たない（F-05 は同じ現場の直近5件。D-038）。
- 報告者を記録し、閲覧は職長（担当現場）・管理者に限る。報告者本人はデータ上の閲覧だけ可能で、画面は作らない（D-022、D-032）。匿名報告は MVP に含めない（D-022）。
- 不適切な投稿（顔が写った写真など）の非表示は、MVP では画面を作らず、運用者が手順書に沿って対応する（D-044）。

### 3.10 attachments（写真・署名のメタデータ。不変）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| kind | text | N | | `near_miss_photo` / `signature` |
| near_miss_report_id | uuid | Y | | 複合FK → near_miss_reports |
| ky_sheet_id | uuid | Y | | 複合FK → ky_sheets（署名のとき） |
| blob_pathname | text | N | | Vercel Blob のパス（§10.2）。UNIQUE |
| mime_type | text | N | | `image/jpeg` / `image/webp` / `image/png` |
| byte_size | integer | N | | 1以上。サーバが Blob の実物で確認した値 |
| width / height | integer | Y | | 端末の申告 |
| exif_stripped | boolean | N | | 端末が EXIF を除去したという**申告値**（§10.5） |
| created_by_user_id | uuid | N | | |
| created_at | timestamptz | N | now() | |

- `CHECK ((kind = 'near_miss_photo' AND near_miss_report_id IS NOT NULL AND ky_sheet_id IS NULL) OR (kind = 'signature' AND ky_sheet_id IS NOT NULL AND near_miss_report_id IS NULL))`
- `CHECK (kind <> 'near_miss_photo' OR exif_stripped)`：除去済みと申告されない写真は登録させない
- `CHECK`（パスの規約）：`blob_pathname` が §10.2 の形で、`tenant_id`・親 ID・`id` と一致すること（文字列の連結で比較）。サーバのバグで他のテナントのパスを登録できないようにする
- 1レポートあたり写真3枚まで（トリガーで検証）【要確認】枚数
- 行を作る前に、サーバが Blob に実物があることを `head()` で確かめる（§10.3）。v0.1 の「Storage のオブジェクト表をトリガーで確認する」仕組みは Blob にはないため、**実物の確認はサーバ側の1層だけ**になる。自動テストで確認する

### 3.11 site_emergency_info（現場ごとの緊急連絡先・熱中症時の手順）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| site_id | uuid | N | | PK。複合FK → sites |
| tenant_id | uuid | N | | |
| site_address | text | Y | | 現場の住所（119番で伝える）。0〜200文字。**AI には送らない** |
| contacts | jsonb | N | '[]' | `[{label, name, phone, kind}]`、最大10件。`kind` は `site_main`（現場・事務所・元請などの代表番号）/ `personal_mobile`（個人の携帯番号）。`CHECK (jsonb_typeof(contacts) = 'array')`。要素の形はトリガーで検証 |
| hospital_name / hospital_address / hospital_phone | text | Y | | 搬送先 |
| heatstroke_procedure | text | N | '' | 熱中症時の対応手順（会社が登録した文をそのまま表示）。0〜2000文字 |
| notes | text | Y | | |
| revision | integer | N | 1 | 更新ごとに +1。楽観ロック（古い版からの上書きを拒否） |
| updated_by_member_id | uuid | N | | |
| updated_by_name | text | N | | **表示用スナップショット**：更新した管理者の表示名（R-05：更新日時と更新者を表示。作業員は名簿を読めないため） |
| updated_at | timestamptz | N | now() | 最終更新日時（画面に表示） |

- 編集は**管理者のみ**（D-032）。閲覧は担当現場のメンバー（担当作業員を含む。D-028）と管理者。
- 端末での保存の扱い（D-029）：住所・搬送先・手順・`site_main` の番号は端末に残し、ログアウト・セッション切れ・画面ロックでも消さない。ログアウト時に消すのは `personal_mobile` の番号だけ。この区別のために `kind` を持つ。
- 「119番と現場の連絡体制を優先」の文言は**データではなくアプリの固定表示**（F-07）。データが空でも消えない。
- 変更前後の内容は audit_logs に残す。

### 3.12 invites（個人招待）

招待は**個人招待のみ**（D-040）。名簿に登録済みの1人に対して発行し、1回だけ使える。

| kind | 対象 | 発行できる人 | 使うとき |
|---|---|---|---|
| `worker_device` | role = worker の人 | 管理者、その人の担当現場の職長（D-011、D-049） | 作業員の端末を登録し、PIN を設定する。機種変更・iOS でデータが消えたときの再登録も同じ |
| `staff_account` | role = foreman / admin の人 | **管理者のみ**（D-040） | 職長・管理者が自分のパスワードを設定してアカウントを作る。パスワードを忘れたときの再設定も同じ招待で行う（§8.3） |

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK |
| tenant_id | uuid | N | | |
| kind | text | N | | `worker_device` / `staff_account` |
| member_id | uuid | N | | 複合FK → memberships |
| email | text | Y | | `staff_account` で、まだアカウントがない人のときだけ必須。ログインに使うメールアドレス（管理者が入力）。小文字に正規化 |
| token_hash | text | N | | トークン（128ビット以上の乱数）の SHA-256（16進）。UNIQUE。**トークン本体は保存しない** |
| expires_at | timestamptz | N | | 既定は発行から24時間、最大7日【要確認】期限（SECURITY.md §3.2 の初期案） |
| used_at | timestamptz | Y | | 使われた時刻 |
| revoked_at | timestamptz | Y | | |
| created_by_user_id | uuid | N | | |
| created_at | timestamptz | N | now() | |

- `UNIQUE (member_id) WHERE used_at IS NULL AND revoked_at IS NULL`：有効な招待は1人1つ。再発行すると古い招待を取り消す
- トリガー：`kind` と対象者のロールの組み合わせ（`worker_device` は worker、`staff_account` は foreman/admin）を検証する。招待でロールが変わることはない（ロールは名簿で管理者が決める）
- 誰がどの招待で登録したかは `registered_devices.registered_via_invite_id` と監査ログで追える

### 3.13 pin_credentials（作業員の PIN。`app_user` からは一切アクセス不可）

作業員の PIN だけを保存する。職長の PIN は端末内だけで、サーバには保存しない（D-031、§8.6）。

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| member_id | uuid | N | | PK。複合FK → memberships |
| tenant_id | uuid | N | | |
| pin_hash | text | N | | **サーバ（Node.js の `crypto.scrypt`）で計算した**ソルト付きハッシュ（形式例 `scrypt$N$r$p$salt$hash`）。PIN の平文は DB に渡さない |
| pin_set_at | timestamptz | N | now() | |
| consecutive_failures | integer | N | 0 | 連続失敗回数 |
| locked_at | timestamptz | Y | | ロックされた時刻。NULL でなければロック中。解除は職長か管理者（`private.unlock_pin`） |
| last_login_at | timestamptz | Y | | |

- RLS 有効・ポリシーなし。`app_user`・`auth_user` には表の権限を一切与えない。読み書きは §8.4 の `private.auth_*` 関数（`auth_user` が実行）と `private.unlock_pin`（`app_user` が実行。呼び出し者が `can_manage_worker(p_member_id)` を満たすこと＝対象が自社の人で、管理者か担当現場の職長であることを関数内で確認。満たさなければ `TARGET_NOT_FOUND`。§4.3、D-052）だけ。

### 3.13a registered_devices（登録済み端末）

招待QR で登録した作業員の端末。PIN は登録済み端末からだけ受け付ける（D-011）。

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK。端末に保存する `device_id` |
| tenant_id | uuid | N | | |
| member_id | uuid | N | | 複合FK → memberships |
| device_secret_hash | text | N | | 端末が保存する秘密値（256ビット乱数）の SHA-256。**秘密値そのものは保存しない** |
| label | text | Y | | 端末の種類の目安（例：iPhone / Safari）。User-Agent から粗く作る |
| registered_via_invite_id | uuid | Y | | FK invites |
| registered_at | timestamptz | N | now() | |
| last_used_at | timestamptz | Y | | |
| revoked_at | timestamptz | Y | | 紛失・再登録時に設定 |
| revoked_by_user_id | uuid | Y | | |

- インデックス：`(member_id) WHERE revoked_at IS NULL`
- `app_user` は `device_secret_hash` 以外の列だけ SELECT できる（列権限）。取消は `revoked_at`・`revoked_by_user_id` の UPDATE だけ許可（本人、担当現場の職長（対象が作業員のとき。D-049）、管理者。RLS）。登録は `private.auth_activate_worker` だけ。

### 3.14 access_attempts（認証・参加コードの試行。総当たり対策）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | bigint | N | identity | PK |
| attempted_at | timestamptz | N | now() | |
| kind | text | N | | `invite_preview` / `worker_activate` / `staff_invite_accept` / `pin_login` / `ky_join` |
| user_id | uuid | Y | | ログイン中の試行（`ky_join`）の利用者 |
| device_id | uuid | Y | | PIN ログイン時の端末 |
| ip_hash | text | N | | IP アドレスをサーバの秘密鍵で HMAC-SHA256 したもの（IP を生で保存しない） |
| succeeded | boolean | N | | |
| failure_reason | text | Y | | 例 `invalid_token` / `pin_incorrect` / `locked` / `code_invalid` / `not_site_member` / `rate_limited` |

- テナント不明の試行も記録するため、`tenant_id` を持たない例外テーブル。RLS 有効・ポリシーなし。`app_user`・`auth_user` に表の権限を与えず、記録と集計は `private.record_access_attempt()`・`private.recent_failure_count()`（SECURITY DEFINER。参加コードは `app_user` が呼ぶ）と `private.auth_*` 関数の中だけで行う。
- インデックス：`(ip_hash, attempted_at DESC)`、`(device_id, attempted_at DESC)`、`(user_id, kind, attempted_at DESC)`
- 保存期間 90日【初期案】。定期削除は Vercel の Cron Jobs から保護された削除用の Route Handler を呼ぶ【要確認】（Agent 11）。
- 職長・管理者のパスワードログインの試行回数は Better Auth のレート制限（`auth_rate_limits`。§3.20）で扱い、この表には入れない。

### 3.15 audit_logs（監査ログ。追記専用）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | bigint | N | generated always as identity | PK |
| tenant_id | uuid | N | | |
| occurred_at | timestamptz | N | now() | サーバ時刻 |
| actor_user_id | uuid | Y | | `app.user_id` から関数内で決める。NULL はシステム処理 |
| actor_member_id | uuid | Y | | |
| action | text | N | | 例 `ky_sheet.confirmed`（§6.3） |
| entity_type | text | N | | 例 `ky_sheet` |
| entity_id | uuid | Y | | |
| op_id | uuid | Y | | 同期操作の ID（§7） |
| client_occurred_at | timestamptz | Y | | 端末の操作時刻 |
| details | jsonb | N | '{}' | 変更前後、ハッシュなど。個人情報は最小限（PIN・パスワード・トークンは絶対に入れない） |

- インデックス：`(tenant_id, occurred_at DESC)`、`(tenant_id, entity_type, entity_id)`
- 追記専用の実現方法は §6。

### 3.16 sync_receipts（同期操作の受領記録）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| op_id | uuid | N | | PK。端末が操作ごとに発行 |
| tenant_id | uuid | N | | |
| user_id | uuid | N | | 送信した利用者 |
| op_type | text | N | | 例 `ky_sheet.confirm` |
| entity_id | uuid | Y | | |
| result | jsonb | N | | 成功時の結果。再送されたらこれをそのまま返す |
| received_at | timestamptz | N | now() | |

- 成功した操作だけを記録する（§7.3）。インデックス：`(user_id, received_at DESC)`。保存期間 90日以上。

### 3.17 device_sync_status（端末からの同期状態の申告）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| user_id | uuid | N | | PK の一部 |
| device_id | text | N | | PK の一部 |
| tenant_id | uuid | N | | |
| member_id | uuid | N | | |
| last_synced_at | timestamptz | Y | | 端末が最後に送信を完了した時刻（端末申告） |
| pending_count | integer | N | 0 | 申告時点の未送信件数 |
| failed_count | integer | N | 0 | 申告時点の「送れない操作」（恒久エラー）の件数 |
| oldest_pending_at | timestamptz | Y | | 最も古い未送信操作の作成時刻 |
| app_version | text | Y | | |
| reported_at | timestamptz | N | now() | サーバ受信時刻 |

- 目的：管理者ダッシュボードで「この現場の端末に未送信データがある（○時○分時点の申告）」と表示するため（F-06、D-033）。サーバに届いていないデータは原理的にサーバから見えないので、端末の申告で補う。申告は `POST /api/sync` のたびに更新する（API.md §8.1）。

### 3.18 ai_suggestion_requests（Phase 4。AI 呼び出し1回＝1行）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | | PK。クライアントが発行する request_id（冪等キー） |
| tenant_id | uuid | N | | |
| sheet_id | uuid | N | | 複合FK → ky_sheets（下書き） |
| requested_by_user_id | uuid | N | | |
| status | text | N | 'running' | `running` / `succeeded` / `failed` / `timeout` / `refused` |
| provider / model | text | N | | 例：`anthropic` / モデル ID |
| prompt_version | text | N | | 例 `ky-suggest-v1` |
| input_payload | jsonb | N | | **外部に送った本文そのもの**（送信データの事後確認のため） |
| suggestion_count / filtered_count | integer | Y | | |
| latency_ms / input_tokens / output_tokens | integer | Y | | 費用・性能の監視 |
| error_code | text | Y | | |
| created_at / completed_at | timestamptz | N / Y | now() / | |

- インデックス：`(tenant_id, created_at)`（月間上限の集計）、`(sheet_id)`
- 書き込むのは AI 用の Route Handler だけ（D-041-7）。`input_payload` の保存期間は Phase 4 で決める（D-044）。

### 3.19 ai_suggestions（Phase 4。AI 提案1件＝1行）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK |
| tenant_id | uuid | N | | |
| request_id | uuid | N | | FK ai_suggestion_requests |
| sheet_id | uuid | N | | |
| position | integer | N | | |
| hazard / countermeasure / rationale | text | N | | 各1〜200文字 |
| decision | text | N | 'pending' | `pending` / `adopted` / `rejected` / `filtered`（サーバのフィルタで除外。職長には表示しない） |
| filter_reason | text | Y | | `duplicate` / `prohibited_expression` / `regulation_citation` |
| decided_by_user_id / decided_at | | Y | | |
| adopted_item_id | uuid | Y | | 採用して作られた ky_items.id |

- 行を作るのは AI 用の Route Handler だけ。`decision` の更新は下書き保存（`ky_draft.save`）だけ。採否は1件ずつ記録する（SAFETY.md §2）。`pending` が残っているシートは確定できない（§5.5、D-035）。

### 3.20 Better Auth のテーブル

Better Auth の中核スキーマは `user`・`session`・`account`・`verification` の4つ（出典：https://better-auth.com/docs/concepts/database ）。`modelName` と `fields` で表名・列名を変えられる（同出典）ので、本プロジェクトの命名規約に合わせて次の名前にする。ID は uuid（`advanced.database.generateId: "uuid"`。同出典）。

| 表名（modelName） | Better Auth のモデル | 主な列（Better Auth の項目名 → 列名） | SafeFlow での使い方 |
|---|---|---|---|
| auth_users | user | id, name, email（UNIQUE）, emailVerified → email_verified, image, createdAt → created_at, updatedAt → updated_at | 職長・管理者：本人のメールアドレス。作業員：受信できないダミー `w-<uuid>@workers.invalid`（`.invalid` は RFC 2606 の予約ドメイン）。`name` には表示名を入れず固定値（`-`）にし、表示名は memberships を唯一の正とする |
| auth_sessions | session | id, userId → user_id, token（UNIQUE）, expiresAt → expires_at, ipAddress → ip_address, userAgent → user_agent, created_at, updated_at | Cookie のセッション。停止・端末の再登録・パスワード再設定のときに、その利用者の行を削除して失効させる（§8.8） |
| auth_accounts | account | id, userId → user_id, accountId → account_id, providerId → provider_id, password, ほか OAuth 用の列 | 職長・管理者だけ `provider_id = 'credential'` の行を持ち、パスワードのハッシュ（Better Auth 既定は scrypt。出典：https://better-auth.com/docs/authentication/email-password ）を入れる。**作業員は行を持たない**ので、メール＋パスワードではログインできない |
| auth_verifications | verification | id, identifier, value, expiresAt → expires_at, created_at, updated_at | Better Auth の内部用。メール送信サービスが未契約のため、MVP ではほぼ使わない |
| auth_rate_limits | rateLimit | id（uuid、PK）, key（text、UNIQUE）, count（integer）, lastRequest → last_request（bigint。ミリ秒の時刻） | Better Auth のレート制限の記録（`rateLimit.storage: "database"`、`rateLimit.modelName: "auth_rate_limits"`、`fields: { lastRequest: "last_request" }`）。サーバレスではメモリ保存は不向きとされている（出典：https://better-auth.com/docs/concepts/rate-limit ）。この改名と DB 保存で記録・429 が動くことをスパイク B5 で確認（ローカル） |

- これらの表は**テナントに属さない**ため RLS を使わない。Better Auth は**認証専用のロール `auth_user` で接続する**（D-045。§4.1）。`app_user` にはこれらの表の権限を与えず、`auth_user` には業務テーブルの権限を与えない。両方にまたがる処理（招待の利用・端末登録・PIN 照合・セッションの失効）は §4.5 の SECURITY DEFINER 関数で行う。
- **接続とアダプタ（D-055）**：Better Auth には `auth_user` の node-postgres プールを渡し、**Better Auth 内蔵のアダプタ（Kysely）**で動かす。Drizzle アダプタは使わない。これらの表は業務の Drizzle スキーマに入れず、業務のコードからは読み書きしない（認証モジュールに閉じ、レビューで確認する）。
- `auth_accounts.updated_at`・`auth_sessions.updated_at` には DB の既定値を置かない（Better Auth が値を書く）。DB 関数でこれらの表に INSERT するときは値を入れる（§8.3。スパイク §3-5）。
- `modelName`・`fields` の変更と uuid の ID は、内蔵アダプタで動くことをスパイク B5・B6 で確認した（ローカル）。DDL はスパイクでは `getMigrations()` の出力をもとに手で書いた。本実装でマイグレーション（§1）にどう取り込むか（Better Auth の CLI の出力を手書き SQL に入れるなど）は Phase 1 で決める（V-3）。
- 【要確認】`auth_sessions.ip_address` を保存するか（個人情報の最小化。Agent 09）。

---

## 4. DB ロールと RLS（行レベルセキュリティ）

### 4.1 ロールの分離

| ロール | 用途 | 接続 | 性質 |
|---|---|---|---|
| 所有者ロール（Neon の既定 `neondb_owner` など） | マイグレーション、運用者のスクリプト（会社の作成、AI の法務確認の記録）だけ | プーラーを通さない直接接続（`DATABASE_URL_UNPOOLED`）。アプリの実行環境には渡さない（手順は T0-17。未着手）（Agent 11） | 全テーブル・関数の所有者。業務テーブルに FORCE を付けないため（D-052）、**常に RLS の対象外**として扱う（下記） |
| `app_user` | アプリの実行時の業務の接続（`withTenantTx`） | プーラー経由（`DATABASE_URL` を `app_user` 用に作った値。環境変数名の例 `DATABASE_URL_APP`） | ログイン可。**スーパーユーザーでも所有者でもなく、BYPASSRLS を持たない**。Better Auth の表の権限を持たない |
| `auth_user` | Better Auth（`/api/auth/*` と独自プラグイン）の接続だけ（D-045） | プーラー経由（環境変数名の例 `DATABASE_URL_AUTH`） | `app_user` と同じ属性（SQL で作る・BYPASSRLS なし・所有者でない）。Better Auth の表（§3.20）と `private.auth_*` 関数の権限だけを持ち、業務テーブルの権限を持たない |

- Postgres では、テーブルの所有者（FORCE しない限り）と BYPASSRLS 属性を持つロール（常に）は RLS を回避する（出典：https://www.postgresql.org/docs/current/ddl-rowsecurity.html ）。そのため実行時は所有者でないロールで接続する。Neon も、アプリの接続には権限の小さいロールを使い、所有者はマイグレーション専用にするよう案内している（出典：https://neon.com/guides/rls-multi-tenant-apps ）。
- **所有と FORCE の方針（D-052）**：業務テーブルと SECURITY DEFINER 関数（RLS 補助関数のうち所属を引くもの、`confirm_ky_sheet`、`write_audit`、`record_access_attempt`・`recent_failure_count`、`unlock_pin`、`revoke_user_sessions`、`private.auth_*`）は**マイグレーション用の所有者ロールが所有**する。業務テーブルは `ENABLE ROW LEVEL SECURITY` だけにし、**`FORCE ROW LEVEL SECURITY` は付けない**。
  - したがって SECURITY DEFINER 関数は **RLS の外で動く**。関数の中で `private.current_tenant_id()`・`private.my_member_id()` による絞り込みと「対象が自社か」の確認を必ず行う（§4.3、§5.2、§8.8）。
  - 理由（スパイク A3。ローカルの PostgreSQL 16 で確認）：FORCE を付けると、所有者が BYPASSRLS を持たない場合は関数の中から必要な行が0件になり（memberships に付けると補助関数が所属を引けず、正規の利用者も0件）、持つ場合は FORCE が効かない。Neon の `neondb_owner` が BYPASSRLS を持つかは未確認だが、FORCE を付けなければどちらでも同じ動きになる。
  - 所有者として誤って接続する事故は、FORCE ではなく、起動時の接続ロールの確認（SECURITY.md §3.4.2、SEC-06）と、所有者の接続文字列をアプリの実行環境に置かないこと（T0-17）で防ぐ。
  - 不採用：「FORCE ＋ 所有者向けのテナント限定ポリシー」（関数の中でも他社の行が見えない多層防御）。全表へのポリシー追加、テナントの決まらないログイン前の `private.auth_*` の扱い、所有者による運用・バックアップ（`row_security=off`）の失敗があり MVP には重い。Phase 1 以降で必要なら再評価する（スパイク §2.2）。
- 認証用のロールを分ける理由（D-045）：Better Auth の表は全テナントの利用者のメールアドレス・セッションを持ち、`tenant_id` がなく RLS の外にある。業務のクエリの不具合が認証情報に届かないようにする。
- **`app_user`・`auth_user` は SQL の `CREATE ROLE` で作る**。Neon のコンソール・API で作ったロールは `neon_superuser` の権限を受け継ぎ、2023年8月以降に作られたプロジェクトでは `neon_superuser` に BYPASSRLS が含まれる。SQL で作ったロールは `neon_superuser` に属さない（出典：https://neon.com/docs/manage/roles ）。
- Vercel のネイティブ連携が自動で入れる `DATABASE_URL`・`DATABASE_URL_UNPOOLED` は所有者ロール `neondb_owner`（BYPASSRLS・CREATEROLE あり、`neon_superuser` に所属）の接続文字列である（2026-12-20 に確認。SPIKE_NEON.md C1）ため、**アプリのコードでは使わない**。実行環境から外す手順は D-057。`app_user` 用の接続文字列を別の環境変数に置く（Agent 11）。FORCE に頼らない構成（D-052）なので、この変数をアプリの実行環境から外す手順（T0-17）が誤接続への備えの一つになる。
- Neon のブランチ（Vercel のプレビュー環境用など）にも `app_user`・`auth_user` とその権限が複製されること【要検証】（V-4）。

擬似コード（所有者ロールで実行するマイグレーション。ロールの作成・関数の EXECUTE の取り消し・ENABLE のみの RLS はスパイク A1・A3 でローカルの PostgreSQL 16 に対して確認。Neon では未確認）：

```sql
create role app_user login password :'app_user_password'
  nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
create role auth_user login password :'auth_user_password'
  nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
grant usage on schema public, private to app_user, auth_user;
-- テーブル・列・関数の権限は §4.5 のとおり個別に与える（既定では何も与えない）
alter default privileges in schema public revoke all on tables from public;

-- 関数の EXECUTE は既定で PUBLIC に付く（D-053）。
-- 「… IN SCHEMA private REVOKE …」はスキーマ単位の既定に追加されるだけで、全体の既定（PUBLIC への EXECUTE）を取り消せない。
-- そのためスキーマを指定せずに取り消す（このロール＝所有者が今後作る関数に効く）
alter default privileges for role <所有者ロール> revoke execute on functions from public;

-- （テーブル・関数・ポリシーの作成）

-- 業務テーブルは ENABLE のみ。FORCE は付けない（D-052）
alter table public.sites enable row level security;

-- マイグレーションの最後に毎回：既にある関数からも PUBLIC の EXECUTE を外す（既定権限の設定漏れへの保険。D-053）
revoke execute on all functions in schema private from public;
```

### 4.2 リクエストごとの文脈設定（`withTenantTx`）

アプリのすべての DB アクセスは、このラッパーを通す（D-041-3）。引数は **`withTenantTx(userId, fn)`** とし、テナントは同じトランザクション内で有効な所属から引く。クライアントからテナントを受け取らない（D-054。1人1社：§0.1）。

- スパイク（A2）は `withTenantTx(userId, tenantId, fn)` の3引数で検証した（`tenantId` を同じトランザクション内で有効な所属と照合し、一致しなければ `MEMBERSHIP_INACTIVE`）。本実装は D-054 の2引数とする。1人1社のため安全性は同じ。
- スパイク A2 でローカル（node-postgres のプール）に対して確認したこと：他社の行は ID を指定しても0件・INSERT は RLS 違反・UPDATE は0件。利用者 ID が空なら `AUTH_REQUIRED`、所属がない・停止中なら `MEMBERSHIP_INACTIVE` で `fn` は0回。同じ接続を使い回してもトランザクション後に値が残らない（成功・例外の両方）。並行40件で取り違えなし。**Neon のプーラー（PgBouncer）経由は未確認**（V-5）。

```ts
// lib/db/pool.ts：プールはモジュールの最上位で1回だけ作る
const pool = new Pool({ connectionString: process.env.DATABASE_URL_APP, max: 5 /*【初期案】*/, idleTimeoutMillis: 5000 });
attachDatabasePool(pool); // @vercel/functions。休止前に待機中の接続を閉じる

// lib/db/with-tenant-tx.ts
export async function withTenantTx<T>(userId: string, fn: (tx: Tx, actor: Actor) => Promise<T>): Promise<T> {
  if (!userId) throw new TenantContextError('AUTH_REQUIRED');   // D-047：文脈なしでは何も実行しない
  const client = await pool.connect();
  try {
    await client.query('begin');
    await client.query("select set_config('app.user_id', $1, true)", [userId]);
    // 自分の有効な所属を引く（memberships の「自分の行」のポリシーで読める）
    const actor = await findActiveMembership(client, userId);
    if (!actor) throw new TenantContextError('MEMBERSHIP_INACTIVE'); // D-047：fn を呼ばずにエラー
    await client.query("select set_config('app.tenant_id', $1, true)", [actor.tenantId]);
    const result = await fn(drizzle(client), actor);
    await client.query('commit');           // 業務エラーを「戻り値」で返した場合もコミットする
    return result;
  } catch (e) {
    await client.query('rollback');         // 例外のときだけ巻き戻す
    throw e;
  } finally {
    client.release();
  }
}
```

- `set_config(..., true)` は**トランザクション内だけ有効**（出典：https://www.postgresql.org/docs/current/functions-admin.html ）。Neon のプーラーはトランザクションモードの PgBouncer で、セッション単位の `SET` はサーバ側の接続に残り他の利用者に影響しうるため使えない（出典：https://neon.com/docs/connect/connection-pooling ）。したがって**セッション単位の `SET` は使わない**。Neon で、セッション単位（`set_config(…, false)`）で入れた値が別のクライアントから見えることを再現した（SPIKE_NEON.md C3）。`set_config(…, false)` と `LOCAL` なしの `SET` はコードレビューで必ず指摘する。
- プールはモジュールの最上位で作り、接続は `finally` で必ず返す。Fluid compute では `attachDatabasePool` を使う（出典：https://vercel.com/kb/guide/efficiently-manage-database-connection-pools-with-fluid-compute 、https://neon.com/docs/guides/vercel-connection-methods ）。プールに置くのは接続だけで、利用者ごとの状態は置かない。
- 利用者 ID は Better Auth のセッションから取る（クライアントが送った値を使わない）。テナント ID は所属から決める（クライアントから受け取らない。D-054）。
- **失敗を残す処理の約束**：参加コード・PIN・招待トークンの失敗は、`fn` が例外を投げずに「失敗の結果」を返し、失敗の記録をコミットしてから API がエラー応答を返す。例外で巻き戻すと失敗回数が残らない（v0.1 の不具合）。それ以外の業務ルール違反（確定条件を満たさないなど）は、残すものがないので例外で巻き戻してよい。
- **文脈が未設定のときの扱い（D-047。どちらも閉じる側に倒す）**：
  - アプリ：`withTenantTx` は、`app.user_id` と `app.tenant_id` の両方を設定できた後でなければ `fn`（業務クエリ）を実行しない。利用者 ID がない・有効な所属がないときは `fn` を呼ばずにエラー（API は 401 `AUTH_REQUIRED` / 403 `MEMBERSHIP_INACTIVE`）。プールや Drizzle の接続はラッパーのモジュールの外に出さない（ESLint と CI で検査。SECURITY.md §3.4.4）。
  - DB：ラッパーを通さずに業務テーブルに触れた場合、補助関数が NULL を返し、RLS で **0件・書き込み拒否**になる（エラーにはしない）。ラッパーを通さない呼び出しは、0件で見逃されないよう静的検査（TEST_PLAN.md WRAP-01）で防ぐ。

### 4.3 RLS 補助関数

`private` スキーマに置く。所属を引く関数は `SECURITY DEFINER`・`STABLE`・`SET search_path = ''` とし、名前はすべてスキーマ修飾する（ポリシーの中で memberships の RLS が再帰しないようにするため）。所有者ロールが所有し、**RLS の外で動く**（D-052。§4.1）ので、関数自身が `current_tenant_id()`・`my_member_id()` で絞り込む。`app_user` に EXECUTE を与え、PUBLIC からは取り消す（D-053）。

- 独自の設定値は、一度設定するとトランザクション後に NULL ではなく**空文字**で残る（スパイク §3-3 で確認）。`current_user_id()`・`current_tenant_id()` の `nullif(…, '')` は省略できない。

| 関数 | 戻り値 | 仕様 |
|---|---|---|
| `private.current_user_id()` | uuid | `nullif(current_setting('app.user_id', true), '')::uuid`（SECURITY INVOKER） |
| `private.current_tenant_id()` | uuid | `nullif(current_setting('app.tenant_id', true), '')::uuid`（SECURITY INVOKER） |
| `private.my_member_id()` | uuid | `memberships` のうち `user_id = current_user_id()`、`tenant_id = current_tenant_id()`、`status = 'active'` の `id`。なければ NULL |
| `private.my_role()` | text | 同じ行の `role` |
| `private.is_tenant_admin()` | boolean | `my_role() = 'admin'` |
| `private.is_site_member(p_site uuid)` | boolean | `site_members` に自分がいる（役割を問わない） |
| `private.is_site_worker(p_site uuid)` | boolean | `site_members.role_in_site = 'worker'` に自分がいる（参加コードでの本人端末の確認。D-028） |
| `private.is_site_foreman(p_site uuid)` | boolean | `site_members.role_in_site = 'foreman'` に自分がいる |
| `private.can_manage_site(p_site uuid)` | boolean | `is_site_foreman(p_site)` または管理者。**管理者は全現場で職長の権限を兼ねる**（D-046）。KY の作成・確定、共有端末での記録、署名、AI 提案の判定はこの関数で行う |
| `private.can_read_site(p_site uuid)` | boolean | `is_site_member(p_site)` または管理者 |
| `private.can_manage_worker(p_member uuid)` | boolean | **最初に、対象が自社の人（`memberships.tenant_id = current_tenant_id()`）で、自分に有効な所属があること**を確かめる（T0-16。管理者の分岐にも効かせる。D-052）。そのうえで、管理者、または対象が `role = 'worker'` で、自分が `role_in_site = 'foreman'` の現場の担当であること（D-011、D-049）。作業員の招待・端末の取消・PIN のロック解除・セッションの失効の判定に使う。`unlock_pin`・`revoke_user_sessions` は必ずこの関数を通す |

擬似コード（未検証）：

```sql
create function private.my_member_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select m.id from public.memberships m
  where m.user_id = private.current_user_id()
    and m.tenant_id = private.current_tenant_id()
    and m.status = 'active'
$$;
revoke all on function private.my_member_id() from public;
grant execute on function private.my_member_id() to app_user;

-- ポリシーでの使い方
alter table public.sites enable row level security;   -- ENABLE のみ（D-052）
create policy sites_select on public.sites for select to app_user
  using (tenant_id = (select private.current_tenant_id())
         and (select private.can_read_site(id)));

-- T0-16：対象が自社の人かを、管理者の分岐より先に確かめる。
-- ポリシーの中では行の tenant_id 条件が別にあるが、SECURITY DEFINER 関数（RLS の外）から呼ぶと
-- 対象の行は絞られていないため、この関数自身が対象のテナントを確かめる（スパイク A4 で確認）
create function private.can_manage_worker(p_member uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.memberships t
    where t.id = p_member
      and t.tenant_id = private.current_tenant_id()   -- 自社の人か（管理者の分岐にも効く）
      and private.my_member_id() is not null
      and ( private.is_tenant_admin()
            or ( t.role = 'worker'
                 and exists (select 1
                             from public.site_members me
                             join public.site_members target
                               on target.site_id = me.site_id and target.tenant_id = me.tenant_id
                             where me.member_id = private.my_member_id()
                               and me.role_in_site = 'foreman'
                               and target.member_id = t.id
                               and target.role_in_site = 'worker') ) )
  )
$$;
```

- スパイク A4 の対照テストで、自社の条件のない素朴な版では会社A の管理者が会社B の作業員の PIN を解除できてしまうことを再現した。上の版では `TARGET_NOT_FOUND` になり、会社B の状態は変わらない（RLS-09）。

- 補助関数は `memberships.status = 'active'` の行だけを見る。**停止された人はセッションが残っていても次のリクエストからアクセスできない**。
- 関数呼び出しは `(select ...)` で包み、行ごとの再評価を避ける。ポリシーで絞り込む列にはインデックスを張る【要検証】性能（V-6）。
- ビューを作る場合は `WITH (security_invoker = true)` にする（既定ではビューの所有者の権限で RLS が評価されるため）。

### 4.4 ポリシー一覧（テーブル × 操作 × 条件）

前提：すべての条件に「`tenant_id = current_tenant_id()` かつ `my_member_id() IS NOT NULL`」が暗黙に付く（memberships の「自分の行」を除く）。ポリシーはすべて `TO app_user`。W＝worker、F＝foreman、A＝admin。「関数のみ」は `app_user` に表の権限を与えず、§4.5 の SECURITY DEFINER 関数だけが書く。

| テーブル | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| tenants | `id = current_tenant_id()` | なし（運用者） | A（列は §4.5） | なし |
| memberships | 自分の行（`user_id = current_user_id()`。テナント未設定でも読める）。F・A：同テナント全員。**W は他人の行を読めない** | A（`user_id` は NULL のまま） | A（列は §4.5）。最後の admin の降格・停止はトリガーで拒否 | なし（`suspended` にする） |
| sites | `can_read_site(id)` | A | A | なし（`archived`） |
| site_members | 自分の行、または `can_manage_site(site_id)` | A：すべて。F：`is_site_foreman(site_id)` かつ `role_in_site = 'worker'` | なし | INSERT と同じ条件 |
| ky_templates / ky_template_items | F・A | A | A | なし（`is_active = false`） |
| ky_sheets | `confirmed` かつ `can_read_site(site_id)`／`draft` は作成者本人と `can_manage_site(site_id)`／`discarded` は作成者と A | 作成者が自分（`created_by_user_id = current_user_id()`）で `can_manage_site(site_id)`（F は担当現場、A は全現場。D-046）、`status = 'draft'` | `status = 'draft'` かつ作成者本人（確定の列は権限なし。確定は §5.2 の関数） | なし |
| ky_items | 親シートが読めること（ky_sheets の RLS が効く） | 親シートが `draft` で作成者本人 | 同左 | 同左（下書きのみ） |
| ky_participants | W：自分の記録（`member_id = my_member_id()`）だけ。F・A：`can_manage_site`（親シートの現場） | 本人端末：`member_id = my_member_id()`、`recorded_by_user_id = current_user_id()`、`is_site_worker`（担当作業員だけ。D-028）。共有端末：`can_manage_site`（F は担当現場、A は全現場。D-046） | なし | なし |
| ky_participant_voids | `can_manage_site`（親シートの現場） | `can_manage_site`（その現場の F、A） | なし | なし |
| near_miss_reports | 報告者本人（`reported_by_user_id = current_user_id()`。データ上の閲覧のみ、画面なし。D-032）、または `can_manage_site(site_id)` | 本人として：`reported_by_user_id = current_user_id()`、`reported_by_member_id = my_member_id()`、`can_read_site(site_id)` | なし | なし |
| attachments | 写真：親レポートが読めること。署名：親シートの `can_manage_site` | 写真：自分のレポートで `created_by_user_id = current_user_id()`。署名：親シートの `can_manage_site` | なし | なし |
| site_emergency_info | `can_read_site(site_id)`（担当作業員を含む。D-028） | **A のみ**（D-032） | **A のみ**（`revision` 一致をトリガーで確認） | なし |
| invites | A：全件。F：`kind = 'worker_device'` かつ `can_manage_worker(member_id)`（担当現場の作業員の招待。D-049） | A：両方の kind。F：`worker_device` で `can_manage_worker(member_id)` | 取消（`revoked_at`）のみ：A、F は SELECT と同じ範囲 | なし |
| pin_credentials | 権限なし | 権限なし | 権限なし | 権限なし |
| registered_devices | 本人の端末、`can_manage_worker(member_id)`（F は担当現場の作業員。D-049）、A（`device_secret_hash` は列権限で除外） | 関数のみ | 取消のみ：本人、`can_manage_worker(member_id)` | なし |
| access_attempts | 権限なし | 関数のみ | なし | なし |
| audit_logs | A | 関数のみ（`private.write_audit`） | なし（トリガーで拒否） | なし（トリガーで拒否） |
| sync_receipts | 自分の行 | 自分の行 | なし | なし |
| device_sync_status | 自分の行、A | 自分の行 | 自分の行 | なし |
| ai_suggestion_requests | 依頼者本人、A | 依頼者本人（シートの作成者で `can_manage_site`。D-046） | 依頼者本人 | なし |
| ai_suggestions | 親シートの作成者、A | 親シートの作成者 | 親シートの作成者（`decision` 関係の列だけ） | なし |

補足：
- 作業員（W）が見えるのは、担当現場の確定済み KY（確定者名は `confirmed_by_name`）、自分の確認記録、担当現場の緊急連絡先（更新者名は `updated_by_name`）、自分のヒヤリハット（データ上のみ）だけ。他人の名簿・他人の確認記録は見えない。
- 職長（F）は、担当現場の KY（下書き含む）・確認記録・ヒヤリハット・緊急連絡先と、同テナントの名簿が見える。担当現場の作業員の招待・登録済み端末も見えて、取り消せる（D-049）。
- 管理者（A）は、自テナントのすべてと監査ログが見える。全現場で職長と同じ書き込みができる（D-046）。確定者・記録者の名前は `confirmed_by_name`・`recorded_by_*` に残る。
- AI 提案の行を作れるのは「AI 用 API だけ」という約束（D-041-7）は、RLS では API の経路を区別できないため、**アプリ側の約束**である。DB は `ky_items.source = 'ai'` に同じシートの `ai_suggestions` 行を必須にすることで、提案のない「AI提案」項目を作れないようにする。
- 他テナントのデータは、どのロールでも SELECT 結果に出ず、書き込みは WITH CHECK で失敗する。

### 4.5 `app_user` の権限（表・列・関数）

| 対象 | 与える権限 |
|---|---|
| 業務テーブル | 上の表で「なし」「権限なし」「関数のみ」以外の操作だけ GRANT する |
| tenants | SELECT。UPDATE は `name`, `ai_suggestions_enabled`, `ai_monthly_request_limit` だけ（`ai_legal_reviewed_at`・`ai_legal_review_note` は与えない） |
| memberships | SELECT、INSERT（`user_id` を除く列）。UPDATE は `display_name`, `display_name_kana`, `role`, `status` だけ（`tenant_id`・`user_id` は与えない） |
| ky_sheets | INSERT・UPDATE は下書きの列（`id`, `tenant_id`, `site_id`, `series_id`, `version`, `supersedes_sheet_id`, `revision_reason`, `work_date`, `work_description`, `template_ids`, `status`, `draft_revision`, `created_by_*`, `client_created_at`, `client_updated_at`）だけ。確定の列は与えない |
| registered_devices | SELECT は `device_secret_hash` 以外。UPDATE は `revoked_at`, `revoked_by_user_id` だけ |
| invites | INSERT。UPDATE は `revoked_at` だけ（`used_at` は認証関数が書く） |
| pin_credentials, access_attempts, audit_logs | 表の権限なし |
| Better Auth のテーブル（auth_*） | **権限なし**（D-045。`auth_user` だけが使う） |
| `private` の関数 | 補助関数（§4.3）、`confirm_ky_sheet`、`write_audit`、`record_access_attempt`、`recent_failure_count`、`unlock_pin`、`revoke_user_sessions`（§8.8）の EXECUTE だけ。`auth_*` と `verify_ky_sheet_integrity`（自動テストと運用者用。§5.4）は与えない。**PUBLIC の EXECUTE は取り消す**（D-053。取り消さないと `auth_user` も `confirm_ky_sheet` を実行できた：スパイク §3-1） |
| シーケンス | identity 列のある表の INSERT に必要な USAGE |

**Drizzle の定義の規約（D-056。スパイク §3-2）**

- Drizzle の INSERT は、値を指定しない列も `default` として列挙する（drizzle-orm 0.45.4 で確認）。そのため列単位の権限を使う表を、全列を定義した Drizzle の表で INSERT すると、権限のない列を指定していなくても `permission denied` になる。
- 列単位の権限を使う表は、**許可した列だけを持つ書き込み用・読み取り用の Drizzle の定義を別に持ち**、その操作ではそちらを使う。全列の定義は、権限のある操作と型の参照だけに使う。
  - `ky_sheets` の INSERT：下書きの列だけの定義（スパイクの `kySheetDraftWrite`）。全列の定義では失敗し、下書きの列だけの定義で通ることをスパイクで確認した
  - `memberships` の INSERT（`user_id` を除く）：同じ理由で必要と推測【要検証】
  - `registered_devices` の SELECT（`device_secret_hash` を除く）：全列を定義した SELECT も同じ理由で失敗すると推測【要検証】
  - 列を限った UPDATE（`tenants`・`memberships`・`ky_sheets`・`registered_devices`・`invites`）で Drizzle が余分な列を書かないか【要検証】（`$onUpdate` などを使わない）
- TEST_PLAN の RLS-15（自社のデータは期待どおり読み書きできる）で、本実装の Drizzle の定義を通して確かめる。

**`auth_user` の権限（D-045）**

| 対象 | 与える権限 |
|---|---|
| Better Auth のテーブル（auth_*） | SELECT・INSERT・UPDATE・DELETE（RLS なし。§3.20） |
| `private` の関数 | `auth_*`（§8.3・§8.4。ログイン前の招待の確認・利用、端末登録、PIN 照合）の EXECUTE だけ（PUBLIC の EXECUTE は取り消す。D-053） |
| 業務テーブル・`access_attempts`・`audit_logs` | 権限なし（必要な読み書きは `auth_*` 関数の中で行う） |

### 4.6 RLS の自動テスト観点（CI で実行。詳細は TEST_PLAN で）

テストは Neon のブランチ（本番と切り離したコピー）と CI 内の Postgres で、`app_user` で接続するか、テスト用の接続から `SET ROLE app_user`（トランザクション内なら `SET LOCAL ROLE app_user`）に切り替え、`set_config` で利用者を切り替えて行う（Neon の手順：https://neon.com/guides/test-rls-on-neon-branches ）。テスト ID は TEST_PLAN.md §5.1・§5.2。

1. メタテスト：業務テーブル（`tenant_id` を持つ表）すべてで `relrowsecurity` が真で、`relforcerowsecurity` が偽（意図的。D-052）であること。`app_user`・`auth_user` が BYPASSRLS を持たず、どの表・関数の所有者でもないこと。`private` の関数に PUBLIC の EXECUTE がないこと（D-053）
2. 会社A の各ロールで、会社B の全テーブルの行が 0 件であること、INSERT・UPDATE が失敗すること（F-01 の受け入れ基準）
3. `app.user_id`・`app.tenant_id` を設定しない状態、または所属のないテナントを設定した状態で、全業務テーブルが 0 件・書き込み失敗になること。`withTenantTx` が文脈を設定できないとき業務クエリを実行せずエラーにすること（D-047）
4. 作業員が担当外の現場の KY・緊急連絡先を読めないこと、他人の名簿・他人の確認記録・他人のヒヤリハットを読めないこと。担当外の現場のシートに本人端末の確認を書けないこと（D-028）
5. 停止（suspended）した人の文脈で全テーブルが 0 件になること
6. `app_user` で確定の列を書けないこと、`status = 'confirmed'` の行を直接作れないこと、audit_logs・pin_credentials・access_attempts に直接書けないこと
7. 職長が緊急連絡先を更新できないこと（D-032）
8. 管理者が担当していない現場でも KY の作成・確定、共有端末での記録ができること（D-046）。職長は担当外の現場ではできないこと
9. 職長が担当現場の作業員の端末・招待を取り消せ、担当外の作業員・職長・管理者の端末・招待は取り消せないこと（D-049）。**他社の管理者・職長が `unlock_pin`・`revoke_user_sessions` に自社でない `member_id` を渡すと `TARGET_NOT_FOUND` で、対象の状態が変わらないこと**（T0-16、D-052）
10. `app_user` が Better Auth の表（auth_*）を読み書きできず、`auth_user` が業務テーブルを読み書きできないこと（D-045）
11. テストが本当に失敗しうることの確認（一時的に `using (true)` のポリシーを足すとテストが失敗すること）

---

## 5. 確定・版管理・ハッシュ・不変性

### 5.1 状態遷移

```
draft ──(private.confirm_ky_sheet)──▶ confirmed   ※以後、行も項目も変更不可
  │
  └──(下書きの破棄)──────────────▶ discarded   ※以後、変更不可

confirmed（第n版）──(新しい版の下書きを保存)──▶ 第n+1版 draft ──▶ confirmed
                     第n版は confirmed のまま残る（上書きしない）
```

- 最新版は「同じ `series_id` で `status = 'confirmed'` のうち `version` が最大の行」と定義する。旧版に「置き換え済み」の印を書き込むと旧版を更新することになるため、印は持たず、問い合わせで求める。
- 参加者の確認は**版ごと**に記録する。新しい版が確定しても、作業員には自動では知らされない（D-034。職長が口頭で伝える）。作業員の端末は、次にシートを開いたときに新しい版があれば「新しい版があります。もう一度確認してください」と表示する。旧版への確認記録は残る。

### 5.2 確定は DB 関数 `private.confirm_ky_sheet` でのみ行う

- `private.confirm_ky_sheet(p_sheet_id uuid, p_expected_draft_revision integer, p_client_confirmed_at timestamptz) returns jsonb`。SECURITY DEFINER（所有者ロールが所有）、`SET search_path = ''`。`app_user` に EXECUTE を与える。同期 API の `ky_sheet.confirm`（API.md §8.3）がサービス層から呼ぶ。
- `app_user` は確定の列を書けず、CHECK 制約が「`confirmed` なら確定の列がすべて埋まっている」ことを求めるため、**この関数を通さずに確定済みの行を作る方法はない**（v0.1 の設定値 `safeflow.confirming` による判定は、`app_user` も同じ設定をできてしまうため廃止）。
- この関数は所有者が所有し、業務テーブルに FORCE を付けないため（D-052）**RLS の外で動く**。関数の中で必ず `app.user_id`・`app.tenant_id` から呼び出し者を決め、`tenant_id = current_tenant_id()` で絞り、§5.5 の条件を確かめる。他社のシート ID は「見つからない」として扱う（スパイク A4 で確認。TEST_PLAN RLS-09）。
- EXECUTE は `app_user` だけに与え、PUBLIC からは取り消す（D-053）。
- 確定条件を満たさないときは `raise exception using errcode = 'P0001', message = 'KY_...'` で例外を出し、トランザクションごと巻き戻す（残すべき失敗の記録はない）。サービス層がエラーコードに変換する。
- 関数の中で：§5.5 の確認 → `is_late_entry`・`is_early_entry` の計算 → `confirmed_by_name` の設定 → スナップショットとハッシュ（§5.4）→ 参加コード（§5.6）→ `confirmed` に更新 → 監査ログ `ky_sheet.confirmed`。

### 5.3 不変性トリガー

| 対象 | タイミング | 拒否する条件 |
|---|---|---|
| ky_sheets | BEFORE UPDATE | `OLD.status IN ('confirmed', 'discarded')` のすべての更新。`id`, `tenant_id`, `series_id`, `version`, `site_id`, `created_by_*` の変更。`draft` から `draft`・`discarded`・`confirmed` 以外への変更 |
| ky_sheets | BEFORE DELETE | 常に拒否（下書きも `discarded` にする） |
| ky_items | BEFORE INSERT / UPDATE / DELETE | 親シートの `status <> 'draft'` |
| ky_participants, ky_participant_voids | BEFORE UPDATE / DELETE | 常に拒否（取消は ky_participant_voids への追記で表す） |
| near_miss_reports, attachments | BEFORE UPDATE / DELETE | 常に拒否 |
| audit_logs | BEFORE UPDATE / DELETE（行）、BEFORE TRUNCATE（文） | 常に拒否（§6） |

擬似コード（未検証）：

```sql
create function private.ky_sheets_guard() returns trigger
language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then
    raise exception using errcode = 'P0001', message = 'KY_SHEET_IMMUTABLE',
      detail = 'KYシートは削除できません';
  end if;
  if old.status in ('confirmed', 'discarded') then
    raise exception using errcode = 'P0001', message = 'KY_SHEET_IMMUTABLE',
      detail = '確定済み・破棄済みのKYシートは変更できません。修正は新しい版を作成してください';
  end if;
  if new.id <> old.id or new.tenant_id <> old.tenant_id or new.series_id <> old.series_id
     or new.version <> old.version or new.site_id <> old.site_id then
    raise exception using errcode = 'P0001', message = 'KY_SHEET_KEY_IMMUTABLE';
  end if;
  return new;
end $$;
```

**限界（正直に書く）**：所有者ロールはトリガーを無効化でき、RLS も回避できる。これは DB 内の仕組みだけでは防げない。対策は (1) 所有者ロールの接続文字列をアプリの実行環境に置かず、本番 DB を直接編集しない運用ルール、(2) 確定時のハッシュを PDF に印字して DB の外にも残すこと、(3) 会社がデータを定期的に持ち出せること（Phase 5 で設計）。

### 5.4 確定時のハッシュ保存

確定関数の中で、確定時点の内容を `content_snapshot`（jsonb）に固め、その SHA-256 を `content_hash` に保存する。Postgres 11 以降の組み込み関数 `sha256(bytea)` を使い、拡張は不要。

スナップショットの内容（`schema = "safeflow.ky_sheet_snapshot.v1"`）：

| キー | 内容 |
|---|---|
| sheet_id, tenant_id, site_id, series_id, version, supersedes_sheet_id, revision_reason | シートの識別と版 |
| site_name | 確定時点の現場名 |
| work_date | `YYYY-MM-DD` 文字列 |
| work_description | 作業内容 |
| templates | `[{id, name, review_status}]`（id 順）。監修前テンプレートを使ったかが分かる |
| items | `[{id, position, hazard, countermeasure, is_today_specific, source}]`（position 順） |
| confirmed_by_member_id, confirmed_by_name | 確定した職長（または管理者。D-046） |
| confirmed_at, client_confirmed_at | **UTC の ISO 8601 文字列**（`YYYY-MM-DDTHH:MM:SS.ffffffZ`） |
| is_late_entry, is_early_entry | 事後記入か（D-030）、作業日前に確定か（D-043） |

計算（擬似コード）：

```sql
v_hash := encode(sha256(convert_to(v_snapshot::text, 'UTF8')), 'hex');
```

注意点：
- `jsonb` はキーの順序と空白を正規化して保存するため、同じ内容なら `::text` の結果は同じになる。ただし **timestamptz をそのまま jsonb に入れると、セッションのタイムゾーン設定で文字列が変わる**。必ず `to_char(... at time zone 'UTC', ...)` で文字列にしてから入れる。日付も `to_char(work_date, 'YYYY-MM-DD')` で入れる。
- 【要検証】`jsonb::text` の出力が Postgres のメジャーバージョンアップ後も同じになるか（V-9）。変わる可能性に備え、`hash_algorithm` に方式名を保存し、検証は「保存済みスナップショットから再計算」で行う。

検証関数 `private.verify_ky_sheet_integrity(sheet_id)` は**自動テストと運用者のスクリプト専用**（`app_user` に EXECUTE を与えない。API も画面も作らない）。次の2つを確かめる：

1. `sha256(content_snapshot::text) = content_hash`（スナップショット自体が書き換えられていないか）
2. 現在の `ky_sheets`・`ky_items` の行から作り直した内容が、スナップショットの該当部分（シートと項目。現場名・テンプレート名・氏名は後で変わりうるので比較しない）と一致するか

PDF（F-09）にはハッシュ値（先頭16文字と全体）を印字する。所有者ロールでスナップショットとハッシュの両方を書き換えた場合は DB 内では検知できないため、印字・持ち出したハッシュとの照合が最終手段になる。

### 5.5 確定の条件（confirm_ky_sheet の検証）

すべて満たさなければ確定しない（エラーコードは API.md §10）：

1. 呼び出した人がシートの作成者本人で、`can_manage_site`（その現場の職長、または管理者。D-046）を満たす
2. `status = 'draft'`、現場が `active`
3. `draft_revision` が、職長が確定ボタンを押したときに見ていた値と一致する（別端末で内容が変わっていない）
4. 項目が1件以上30件以下で、すべての項目で `hazard` と `countermeasure` が空でない
5. `is_today_specific = true` かつ `source = 'human'` の項目が1件以上ある（F-02）
6. このシートに `decision = 'pending'` の AI 提案が残っていない（F-10、D-035）
7. `template_ids` がすべて同テナントの有効なテンプレート

**作業日と確定日の関係では拒否しない**（D-030、D-043）。端末での確定時刻（`p_client_confirmed_at`）を会社のタイムゾーンで日付にし、`work_date` より後なら `is_late_entry = true`（画面・PDF に「事後記入」）、`work_date` より前なら `is_early_entry = true`（画面・PDF に「作業日前に確定」）として記録する。判定は端末の確定時刻で行い、端末の時計は信用できないため、サーバの受付時刻（`confirmed_at`）を画面・PDF に必ず併記する（D-048）。端末の時計を操作すれば印を避けられることは残存リスクとして SAFETY.md に記載する（D-048）。

確定の成功は「KY を実施した記録をサーバが受け付けた」ことだけを意味する。API も画面も「作業開始可」「安全」を返さない・表示しない（D-007）。

### 5.6 参加コード

- 確定時に数字6桁を乱数で発行する。期限は `confirmed_at` ＋ 24時間（D-030）。期限後は参加コードでは参加できず、共有端末で確認する。
- 重複の防止：確定関数の中で、テナント単位のトランザクション内アドバイザリロック（`pg_advisory_xact_lock`）を取り、**同じテナントで期限内の他のコードと重ならない**ものを選ぶ。
- 新しい版を確定すると、その版に新しいコードを発行する。古い版のコードで参加した場合も、同じ KY の**最新の確定版**を返す（API.md §5.3）。
- 参加コードで参加できるのは、**その現場の担当作業員だけ**（D-028）。担当への自動追加はしない（D-024）。担当外の応援者・名簿外の人は共有端末で確認する（D-025）。
- 6桁のため総当たり対策が必要：利用者ごとに直近10分の失敗が10回以上なら一時拒否する【初期案】。失敗は `access_attempts` に記録して**コミットしてから**失敗を返す（§4.2）。

---

## 6. 監査ログ（追記専用）

### 6.1 追記専用にする方法

1. **権限**：`app_user` に audit_logs の INSERT・UPDATE・DELETE・TRUNCATE を与えない。SELECT は与え、RLS で admin に限定する。
2. **書き込み口を1つにする**：`private.write_audit(p_action, p_entity_type, p_entity_id, p_details, p_op_id, p_client_occurred_at)` を SECURITY DEFINER で作り、所有者の権限で INSERT する。`tenant_id`・`actor_user_id`・`actor_member_id` は関数内で `app.tenant_id`・`app.user_id` から決め、呼び出し側に渡させない。`app_user` に EXECUTE を与える（サービス層が業務処理と同じトランザクションで呼ぶ）。
3. **トリガー**：BEFORE UPDATE OR DELETE（行単位）と BEFORE TRUNCATE（文単位）で常に例外を出す。

```sql
create function private.reject_modification() returns trigger
language plpgsql set search_path = '' as $$
begin
  raise exception using errcode = 'P0001', message = 'APPEND_ONLY',
    detail = tg_table_name || ' は追記専用です';
end $$;

create trigger audit_logs_no_update_delete
  before update or delete on public.audit_logs
  for each row execute function private.reject_modification();
create trigger audit_logs_no_truncate
  before truncate on public.audit_logs
  for each statement execute function private.reject_modification();
```

- 限界：`app_user` は `write_audit` を呼べるので、サーバのコードに不具合があれば余計な記録を足せる。ただし既存の記録の変更・削除と、操作者の偽装（`app.user_id` 以外の利用者を記録すること）はできない。所有者ロールについては §5.3 の限界と同じ。

### 6.2 書き込みのタイミング

- サービス層（同期 API・管理 API）は、本体の処理と**同じトランザクション**で `write_audit` を呼ぶ。本体が失敗すればログも残らず、ログだけ残ることもない。
- 確定は `confirm_ky_sheet` の中で、認証（端末登録・PIN・招待の利用）は `private.auth_*` の中で書く。ログイン前の処理では、関数の中で `app.user_id`・`app.tenant_id` を対象者の値に設定してから書く。
- 失敗の試行（参加コード・PIN・招待）は監査ログではなく `access_attempts` に記録する。ロック・ロック解除は監査ログにも残す。

### 6.3 記録する操作

| action | タイミング | details の主な内容 |
|---|---|---|
| `ky_sheet.created` | 下書きの初回保存（新しい版を含む） | site_id, work_date, version |
| `ky_sheet.confirmed` | 確定 | version, content_hash, client_confirmed_at, 受付との時間差, is_late_entry, is_early_entry |
| `ky_sheet.discarded` | 下書き破棄 | |
| `ky_participant.confirmed` | 参加確認 | method, member_id または guest, selected_item_id, is_late_entry, 端末時刻との差 |
| `ky_participant.voided` | 確認の取消 | reason |
| `near_miss.created` | ヒヤリハット受信 | category, 写真枚数（本文は入れない） |
| `attachment.registered` | 写真・署名の登録 | kind, byte_size |
| `site_emergency_info.updated` | 緊急連絡先の更新 | 変更前後 |
| `membership.created` / `.updated` / `.suspended` | 名簿の変更 | 変更前後（ロール・状態） |
| `site_member.added` / `.removed` | 担当現場の変更 | added_via |
| `invite.created` / `.revoked` / `.used` | 招待 | kind, expires_at（トークンは入れない） |
| `device.registered` / `device.revoked` | 端末の登録・取消（取消は本人・担当現場の職長・管理者。D-049） | device_id, label, invite_id |
| `auth.staff_password_set` | 職長・管理者のパスワード設定（招待の利用） | 初回か再設定か |
| `auth.pin_login_succeeded` / `auth.pin_locked` / `auth.pin_unlocked` | PIN 認証 | device_id（失敗の詳細は access_attempts） |
| `auth.sessions_revoked` | 停止・端末の取消・再登録・パスワード再設定に伴うセッションの失効 | 理由、件数 |
| `sync_op.discarded` | 送れない操作の破棄（D-039。同期 API の `sync.discard_report` で届く。API.md §8.3） | 破棄した op_id, op_type, entity_id, エラーコード, 操作の作成時刻, 破棄した端末時刻, 一緒に破棄した後続の件数（内容そのものは入れない）。サーバ受信時刻は `occurred_at` |
| `tenant.settings_updated` | AI の ON/OFF など | 変更前後 |
| `tenant.ai_legal_review_recorded` | 運用者による法務確認の記録 | 確認日、メモの有無 |
| `ai.requested` / `ai_suggestion.decided` | AI 提案（Phase 4） | request_id, 件数, 採否 |
| `ky_sheet.pdf_exported` | PDF 出力 | version, content_hash |

### 6.4 MVP で採用しないもの

- 監査ログのハッシュチェーンは MVP に含めない（D-014）。

---

## 7. オフライン同期（DB 側の仕組み）

送信側（outbox）と `POST /api/sync` の約束は API.md §8。ここでは DB 側の仕組みだけを書く。

### 7.1 ID の発行

- 端末で作る行（ky_sheets, ky_items, ky_participants, ky_participant_voids, near_miss_reports, attachments）は、端末が `crypto.randomUUID()` で ID を発行し、それを主キーにする。オフラインでも行同士の参照（項目→シート、写真→レポート）を組み立てられる。
- 送信操作ごとに `op_id`（UUID）も発行する。op_id は送信キューに入れたときに決め、再送でも変えない。

### 7.2 操作ごとの冪等性

`POST /api/sync` は1回の要求で複数の操作を受け取るが、**操作ごとに別のトランザクション**で処理する（1つの失敗が他を巻き戻さない）。

| 操作 | 重複受信時の挙動 |
|---|---|
| 受領記録のある操作（全種類） | `sync_receipts` に同じ op_id（同じ利用者）があれば、処理せず前回の結果を返す |
| ヒヤリハット作成・写真の登録 | 上に加え、`INSERT ... ON CONFLICT (id) DO NOTHING` で同じ id の行を二重に作らない。挿入後に同じ id の行を読み、報告者・親 ID が一致しなければ `SYNC_ID_CONFLICT`（他人の id を指定された場合） |
| Blob へのアップロード（端末から直接） | 上書きを許可しない URL で送る。同じパスが既にあれば失敗するが、パスに端末発行の ID を含むため、既存のものは自分の再送とみなし成功扱いにする（§10.3）【要検証】エラーの形（V-8） |

注：Postgres では、RLS のある表に `ON CONFLICT` 付きで INSERT すると、挿入しようとした行が SELECT ポリシーも満たす必要がある（出典：https://www.postgresql.org/docs/current/sql-createpolicy.html ）。ヒヤリハットと写真は「報告者本人が読める」ポリシーがあるので満たす【要検証】（V-7）。これが、報告者本人に「データ上の閲覧」を許す理由の1つ（D-032）。

### 7.3 sync_receipts の扱い

- サービス層は操作の最初に `select result from sync_receipts where op_id = $1` を引く。同じ利用者の記録があれば、それを返す。別の利用者の記録なら `SYNC_OP_ID_CONFLICT` で拒否する。
- なければ本体を処理し、**同じトランザクションで** `sync_receipts` に結果を保存する。応答が端末に届かず再送されても、二重に処理しない。
- 業務ルール違反（確定条件を満たさないなど）は受領記録を残さない。同じ内容で再送しても同じエラーになる（決定的）。端末は再送をやめ、利用者に理由を表示する。利用者は確認のうえ破棄でき、破棄は監査ログ `sync_op.discarded` に残る（D-039、API.md §8.6）。
- 保存期間は 90日以上とし、それより古い受領記録は定期削除してよい（監査ログではないため）。端末は 90日を超えて未送信の操作を自動再送せず、利用者に確認する。

### 7.4 競合の扱い

| 対象 | 方針 |
|---|---|
| KY 下書き | 編集できるのは作成者本人だけ。同じ人が2台で編集した場合は、`client_updated_at` が新しい方を採用（後勝ち）。古い保存は `KY_DRAFT_STALE` で拒否し、端末は自分の内容を「競合」として残して利用者に選ばせる |
| KY 確定 | `expected_draft_revision` が一致しなければ `KY_DRAFT_CHANGED`。見ていない内容を確定させない |
| 確定済みシート | 変更不可。修正は新しい版 |
| 参加確認 | 追記のみ。同じ人・同じ版で有効な確認が既にあれば2件目は `PARTICIPANT_ALREADY_CONFIRMED`（端末は「確認済み」と表示）。取消後の再確認は可 |
| 緊急連絡先 | `revision` による楽観ロック。古い版からの更新は拒否し、最新を読み直させる |

### 7.5 端末から見えないものを表示するための device_sync_status

- 端末は `POST /api/sync` のたびに、未送信件数・送れない操作の件数・最も古い未送信の時刻・最終送信完了時刻を申告する（オンライン時のみ届く）。
- ダッシュボードは「この現場のメンバーの端末で、最後の申告時点に未送信 n 件（○月○日 ○:○○ 時点）」と表示する。申告が一度もない、または古い場合も、その事実を表示する。

---

## 8. 認証（Better Auth）と作業員の端末登録＋PIN

### 8.1 要件と前提

- 管理者・職長：メール＋パスワード（D-023、D-040）。アカウントは管理者の個人招待で作る（現場単位の招待はなし。D-040）。
- 作業員：招待QR で端末を登録し、その端末から PIN でログインする（D-011、D-040）。メールアドレスは持たない前提。SMS は次フェーズ（D-006）。
- 職長の PIN は端末内だけの解除用（D-031。§8.6）。
- 認証は Better Auth を Next.js に組み込み、テーブルは Neon に置く（D-041-4）。Better Auth と独自プラグインの DB 接続は `auth_user`（D-045）。作業員の方式は Better Auth の独自プラグイン（公式の拡張点。出典：https://better-auth.com/docs/concepts/plugins ）で実装する。Neon Auth（Vercel 連携で既定で有効になる「Managed Better Auth」）は使わない。無効化できるかは【要確認】（D-041-1）。
- 招待・パスワード再設定のメール送信サービスはユーザー判断待ち（D-041-4）。**MVP はメールを送らなくても回る**ように、招待 URL を管理者・職長が画面に出して本人に直接渡す（QR を見せる、既存の連絡手段で送る）。
- iOS では、ホーム画面に追加したアプリと Safari は保存データ（Cookie・IndexedDB）を共有しない（SCREENS.md §3.5）。招待の利用（端末登録・パスワード設定）は**ホーム画面のアプリの中で**行う。

### 8.2 Better Auth の設定（初期案）

| 項目 | 設定 | 理由・出典 |
|---|---|---|
| メール＋パスワード | 有効。`disableSignUp: true`（公開の新規登録を閉じる） | アカウントは招待からだけ作る |
| パスワードの長さ | 最小12文字【初期案】（SECURITY.md §3.1） | Better Auth の既定は8〜128文字（出典：https://better-auth.com/docs/authentication/email-password ） |
| パスワードのハッシュ | 既定の scrypt | 同上 |
| セッション | Cookie（HttpOnly・Secure・SameSite=Lax）。有効期限は Better Auth の既定（7日・使うたびに延長）を出発点にし、iOS スパイクの結果で調整する【初期案】（SECURITY.md §4.1 を正とする） | 既定は7日（出典：https://better-auth.com/docs/concepts/session-management ） |
| Cookie キャッシュ | 使わない | キャッシュが切れるまで失効したセッションが有効に見えるため（同出典） |
| ID | `advanced.database.generateId: "uuid"` | §3.20 |
| レート制限 | `storage: "database"`。`/sign-in/email` は厳しめの個別ルール【初期案】 | 本番では既定で有効。サーバレスではメモリ保存が不向き（出典：https://better-auth.com/docs/concepts/rate-limit ） |
| Server Action からの呼び出し | `nextCookies` プラグイン【要検証】 | Cookie の設定を Server Action から行うため |
| DB 接続・アダプタ | `auth_user` の node-postgres プールを渡し、Better Auth 内蔵のアダプタ（Kysely）で使う。Drizzle アダプタは使わない | D-055。業務の Drizzle とスキーマ・接続を分ける（§3.20）。スパイク B5〜B8 で動作を確認（ローカル） |
| レート制限の表 | `rateLimit.modelName: "auth_rate_limits"`、`fields: { lastRequest: "last_request" }` | §3.20。スパイク B5 で確認 |
| Origin の確認 | 既定のまま有効（`advanced.disableOriginCheck` を true にしない）。ログイン前の独自エンドポイントには `use: [formCsrfMiddleware]` を付ける（§8.4）。**テストでは `disableOriginCheck: false` を明示**する | D-055。Better Auth は `NODE_ENV=test` のとき Origin の確認を省くため、明示しないとテストで確認漏れに気づけない（スパイク §3-4） |

### 8.3 職長・管理者のアカウント（個人招待 `staff_account`）

1. 管理者が名簿に人を追加し（`memberships`：氏名、role = foreman / admin、user_id = NULL）、`staff_account` の招待を発行する（メールアドレスを入力）。会社の最初の管理者は、運用者がスクリプトで名簿行と招待を作る。
2. 招待 URL（`https://<アプリ>/staff-invite#t=<トークン>`）を画面に表示し、本人に直接渡す。トークンは URL のフラグメント（`#` 以降）に入れ、サーバのアクセスログや Referer に残さない。トークン本体は発行時に一度だけ表示し、DB にはハッシュだけを保存する。
3. 本人がホーム画面のアプリで招待を開き、会社名・氏名・メールアドレスを確かめ、パスワードを2回入力する（`POST /api/auth/staff-invite/accept`。API.md §3.3）。
4. サーバはパスワードの強度を確かめ、独自エンドポイントの中で Better Auth の設定どおりのハッシュ関数 **`ctx.context.password.hash`**（既定は scrypt）でハッシュしてから、`auth_user` の接続で DB 関数 `private.auth_accept_staff_invite(p_token_hash, p_password_hash, p_ip_hash)` を呼ぶ。関数は1つのトランザクションで：招待の検証（存在・未使用・未取消・期限内・対象者が有効）→ アカウントがなければ `auth_users` と `auth_accounts` を作り `memberships.user_id` を結ぶ。あればパスワードを置き換え（`updated_at` も更新）、その人の `auth_sessions` をすべて削除する（パスワード再設定）→ 招待を使用済みに → 監査ログ `auth.staff_password_set`。結果は jsonb で返し、失敗（無効なトークン）も例外にせず `access_attempts` に記録してコミットする。
   - **`auth_accounts` に入れる値**（スパイク §3-5）：`provider_id = 'credential'`、`account_id = user_id`（uuid を文字列にした値）、`password`、`updated_at = now()`。標準の `/sign-in/email` はこの組み合わせの行を探すため、違うとログインできない。`auth_accounts.updated_at`・`auth_sessions.updated_at` には DB の既定値がないので、DB 関数で INSERT するときは必ず値を入れる（§3.20）。
5. コミット後にセッションを発行して Cookie に設定する。

- **パスワードを忘れたとき**：管理者が同じ人に `staff_account` の招待を再発行する（メール送信サービスを契約するまでの運用）。管理者が1人だけの会社でその管理者が忘れた場合は、運用者が招待を作る。
- V-1 の結果（スパイク B5。ローカル）：`/sign-up/email` は `disableSignUp` で 400。独自エンドポイント `/staff-invite/accept` で `ctx.context.password.hash` のハッシュを DB 関数が保存し、標準の `/sign-in/email` が 200、誤りは 401 になった。**Next.js のサーバ上・ブラウザでは未確認**。

### 8.4 作業員の端末登録と PIN ログイン（独自プラグイン `worker-device`）

**ログイン前の独自エンドポイントの CSRF 対策（D-055、スパイク §3-4）**：Better Auth 全体の Origin の確認は Cookie 付きの要求だけが対象で、Cookie を持たないログイン前の独自エンドポイント（`/worker-device/preview`・`/worker-device/activate`・`/worker-device/pin-login`、§8.3 の `/staff-invite/preview`・`/staff-invite/accept`）には効かない。標準の `/sign-in/email` と同じく、各エンドポイントに **`use: [formCsrfMiddleware]`** を付ける。付けない独自エンドポイントは別オリジンからの POST を通した（スパイク B8 の対照テスト）。

**スパイクの結果（B6・B7。ローカルの PostgreSQL 16 と Better Auth 1.7.30。Next.js のサーバ上・ブラウザ・iOS は未確認）**：端末登録で利用者・端末・PIN を1トランザクションで登録し、`internalAdapter.createSession` と `setSessionCookie` で Cookie（`HttpOnly; SameSite=Lax`、https では `__Secure-` 接頭辞と `Secure`）を発行できた。DB には PIN の scrypt のハッシュと端末の秘密値の SHA-256 だけが残る。未登録の端末は正しい PIN でも 401 `DEVICE_NOT_REGISTERED`（失敗回数は増えない）。再登録で古い端末とセッションが失効する。PIN の誤りは別の接続から見ても記録がコミット済みで、10回目で 423 `PIN_LOCKED`、並行12件の誤りでも記録の取りこぼしはなかった。

**初回登録・再登録**

1. **招待の準備**：管理者または担当現場の職長（D-049）が、名簿の作業員に `worker_device` の招待を発行する（`POST /api/invites`）。QR の中身は `https://<アプリ>/join#t=<トークン>`。
2. **QR を読む**：作業員はホーム画面に追加したアプリを開き、アプリ内の QR 読み取り（SCREENS.md CM-06）で読む。端末のカメラで読んで Safari で開いた場合は、ホーム画面への追加を案内し、アプリから読み直してもらう。
3. **確認**：`POST /api/auth/worker-device/preview` で会社名と本人の氏名を表示し、本人に確かめてもらう。
4. **入力**：PIN を2回入力する。端末は256ビットの乱数 `device_secret` を作って IndexedDB に保存する。
5. **登録**：`POST /api/auth/worker-device/activate`。サーバは PIN の強度を確かめ（§8.5）、PIN を scrypt でハッシュし、`device_secret` を SHA-256 にしてから、`auth_user` の接続で `private.auth_activate_worker(p_token_hash, p_pin_hash, p_device_secret_hash, p_label, p_ip_hash)` を呼ぶ。関数は1つのトランザクションで次を行い、結果を jsonb で返す（**失敗も例外にせず結果として返し、試行の記録をコミットする**）：
   - 招待を検証（存在、未使用、未取消、期限内、対象者が有効な worker）
   - その人に `auth_users` の行がなければ作る（ダミーのメールアドレス。§3.20）。`memberships.user_id` を結ぶ
   - 再登録のとき：その人の古い端末を `registered_devices.revoked_at` で取り消し、`auth_sessions` を削除する（紛失した端末に残ったセッションを失効させる）
   - PIN のハッシュを `pin_credentials` に（ロックと失敗回数はリセット）、端末を `registered_devices` に保存。招待を使用済みにし、監査ログと `access_attempts` を書く
6. コミット後にセッションを発行し、Cookie に設定する。応答で `device_id` を返す（`Cache-Control: no-store`）。セッションの発行だけが失敗した場合は 503 と `"retry_with": "pin-login"` を返す（端末は登録済みなので PIN ログインでセッションを得られる）。

**PIN でのログイン（登録済み端末のみ）**：セッションが切れたとき（期限切れ、停止の解除後、管理者による失効など）に `POST /api/auth/worker-device/pin-login` に `device_id`・`device_secret`・PIN を送る。

1. `private.auth_pin_challenge(p_device_id, p_device_secret_hash, p_ip_hash)`：端末の有効性（秘密値のハッシュ一致・未取消・本人が有効）、IP ごとの失敗回数、ロック状態を確かめ、問題なければ `member_id` と `pin_hash` を返す。問題があれば試行を記録し、コミットして失敗の結果を返す。
2. サーバ（Node.js）で PIN を scrypt で照合する（時間が一定の比較）。
3. `private.auth_pin_record(p_device_id, p_member_id, p_succeeded, p_ip_hash)`：失敗なら `consecutive_failures` を +1（原子的な UPDATE）し、10回に達したら `locked_at` を設定して監査ログ `auth.pin_locked`。成功なら「`locked_at IS NULL` のときだけ」失敗回数を0にし、`last_login_at` と端末の `last_used_at` を更新する（同時に別の失敗でロックされていたら成功にしない）。どちらも `access_attempts` に記録し、**コミットしてから**結果を返す。
4. 成功ならセッションを発行する。端末の秘密値を持たない人は PIN を試せない。

**端末の変更・データ消失・紛失**：担当現場の職長か管理者が `worker_device` の招待を再発行し、新しい端末で登録し直す（上の5の再登録。D-049）。紛失時は、担当現場の職長か管理者が端末の登録を解除し（`POST /api/devices/{id}/revoke`。D-049）、必要なら管理者が利用停止を行う。

### 8.5 PIN とロックのルール（数値は SECURITY.md §3.3・§5 を正とする）

| 項目 | 案 |
|---|---|
| PIN | 数字6桁以上【初期案】（SECURITY.md §3.3.1） |
| 弱い PIN の拒否 | 同じ数字の繰り返し（000000）、連番（123456、654321）などの禁止リスト。サーバで判定する |
| 連続失敗 | **人単位**：1人（`pin_credentials`）ごとに連続10回でロック【初期案】。有効な端末は1人1台（再登録で古い端末を取り消す。§8.4）なので、結果は端末単位のロックと同じになる（ロックされた端末は正しい PIN でも入れない）。1人で複数の端末を認める場合は、ロックの単位を決め直す（スパイク §3-7）。解除は担当現場の職長か管理者（`private.unlock_pin`。`can_manage_worker` で対象が自社の人であることも確かめる。§4.3）。監査ログに残す |
| 残り試行回数 | 表示する（SCREENS.md CM-03）。登録済み端末からしか試せないため、表示しても総当たりの助けにならない |
| IP ごと | 60秒あたり10回程度【初期案】（SECURITY.md §5。モバイル回線は IP を共有することがあるため緩め）。プラグインのレート制限に加え、`access_attempts` でも集計する |
| 保存 | PIN は scrypt のハッシュのみ。PIN を DB・ログ・監査ログ・エラーメッセージに出さない |

### 8.6 職長の端末内 PIN（D-031）

- 職長が端末で初めてログインしたときに設定する、**その端末の中だけの解除用 PIN**。サーバには保存しない。管理者は、共有端末モードを初めて使うときにその端末で設定する（D-046 で管理者も共有端末モードを使うため）。
- 用途：画面ロックの解除、共有端末モードの終了（D-021）。オフラインでも必要なため端末内で照合する（WebCrypto の PBKDF2 などのハッシュを IndexedDB に保存）。
- 桁数は数字6桁以上、連続5回の失敗で端末内の PIN を無効にしてパスワードでのログインし直しを求める【初期案】（SECURITY.md §3.3.2 を正とする）。
- 忘れたときは、パスワードでログインし直して再設定する。盗まれた端末からの総当たりには弱く、強い防御ではない。

### 8.7 セッションとオフライン

- サーバでの認可は、Cookie のセッションを Better Auth で確かめ（`auth.api.getSession`）、`withTenantTx` で所属を引き直して行う。
- オフラインでは Cookie の有効性を確かめられない。端末は最後に確認できた利用者の情報（member_id、ロール、テナント、担当現場）を IndexedDB に持ち、**画面の表示にだけ**使う。サーバでの判定は常に送信時に行う。
- 送信時に 401 が返ったら、送信キューは消さずに保留し、作業員には PIN、職長・管理者にはパスワードでのログインし直しを促す。同じ利用者でログインし直したら送信を再開する。別の利用者の操作は送らない。
- 【要検証】iOS のホーム画面アプリで、Cookie のセッションがアプリの終了・端末の再起動・数日の未使用の後も保たれるか（D-041-9、V-2）。保たれない場合、作業員は PIN でログインし直すことになり、送信が遅れる。

### 8.8 停止・失効

| 場面 | DB での処理 |
|---|---|
| 利用停止（管理者） | `memberships.status = 'suspended'`（補助関数が次のリクエストから対象外にする）＋ その人の `auth_sessions` を削除 ＋ 監査ログ |
| 端末の登録解除（本人・担当現場の職長・管理者。D-049） | `registered_devices.revoked_at` を設定（その端末から PIN ログインできない）＋ その人の `auth_sessions` を削除 ＋ 監査ログ `device.revoked`。必要なら管理者が利用停止 |
| 作業員の再登録 | 古い端末の取消とセッションの削除（§8.4） |
| 職長・管理者のパスワード再設定 | セッションの削除（§8.3） |

- `app_user` は Better Auth の表に触れないため（D-045）、業務の操作に伴うセッションの削除は SECURITY DEFINER 関数 `private.revoke_user_sessions(p_member_id uuid, p_reason text)` で、業務の更新と**同じトランザクション**で行う。関数は RLS の外で動く（D-052）ので、関数の中で、呼び出し者（`app.user_id`）に有効な所属があり、対象が本人（`p_member_id = my_member_id()`）か `can_manage_worker(p_member_id)`（管理者の分岐を含め、**対象が自社の人であること**を確かめる。§4.3、T0-16）を満たすことを確かめる。満たさなければ `TARGET_NOT_FOUND`（他社・担当外を区別せず、存在を漏らさない）。満たせば対象の `auth_sessions` を削除し、監査ログ `auth.sessions_revoked` を書く。再登録・パスワード再設定のときは `private.auth_*` の中で削除する。
- `private.unlock_pin(p_member_id)` も同じく、`can_manage_worker(p_member_id)` を満たさなければ `TARGET_NOT_FOUND` とし、更新も `tenant_id = current_tenant_id()` で絞る（スパイク A4 で、他社の作業員の解除・失効が `TARGET_NOT_FOUND` になり状態が変わらないことを確認。TEST_PLAN RLS-09）。サービス層は `TARGET_NOT_FOUND` を API の 404 `NOT_FOUND` に変換する（API.md §4.5）。

### 8.9 Phase 0 の認証スパイクで確かめること（2026-12-18 の結果。docs/spikes/SPIKE_AUTH_RLS.md）

| # | 項目 | 結果 |
|---|---|---|
| 1 | Better Auth の独自プラグインからのセッション発行と Cookie の設定、内部関数の使い方（V-1） | **ローカルで成立**（B5・B6・B8）。Next.js のサーバ上（`next dev`／Vercel Functions）、`nextCookies`、ブラウザでは未検証 |
| 2 | iOS のホーム画面アプリでの Cookie セッションの維持（V-2） | **未検証**（実機が必要。T0-13 の残り） |
| 3 | `modelName`・`fields`・uuid の ID（V-3） | **内蔵アダプタでローカル成立**（B5・B6）。Drizzle アダプタは使わない（D-055）。DDL の取り込み方法は Phase 1 で決める（§3.20） |
| 4 | iOS のホーム画面アプリ内での QR 読み取りと、そこからの端末登録（V-10） | **未検証**（実機が必要） |
| 5 | Vercel 連携で Neon Auth を無効にできるか（D-041-1） | **未確認**（Neon 実環境が必要） |

---

## 9. 共有端末での確認（ky_participants.confirmation_method）

### 9.1 流れ

1. その現場の職長（または管理者。D-046）が自分の端末で、確定済みの KY を開き共有端末モード（SCREENS.md FM-07）に入る。
2. 画面上部に常に「**共有端末での記録です。本人認証ではありません。**」を表示する（F-03）。
3. 確認する人が名簿（その現場の担当作業員、必要なら端末に保存した社内の名簿から検索。API.md §8.9）から自分の名前を選ぶ。名簿にいない応援者は氏名を手入力する（`guest_name`。画面と記録で「名簿外」と明示。D-025）。担当外の作業員を選んでも、現場の担当には追加しない（D-024）。
4. その人が KY の項目から「自分が気をつける危険」を1つ選ぶ。
5. 画面に手書きでサインする。サインは PNG 画像として端末に保存する。
6. 端末は送信キューに「署名画像のアップロード → 参加確認」の順で入れる。署名のアップロードは**そのシートの確定がサーバに届いた後**（同じ端末の `ky_sheet.confirm` に依存。D-017 のオフライン確定のとき）に行う（API.md §8.2）。オフラインでも記録できる。
7. 名前を選び間違えたときは、職長（または管理者）が取消の記録を追加する（元の記録は消えない。§3.8a）。
8. 共有端末モードの終了には操作している職長（または管理者）の端末内 PIN を求める（D-021、D-031）。

### 9.2 記録する内容

| 列 | 共有端末での値 |
|---|---|
| confirmation_method | `shared_device` |
| member_id / guest_name | 選ばれた人（どちらか一方） |
| participant_name | 確認時点の表示名（サーバが設定） |
| recorded_by_user_id / recorded_by_member_id | 端末を操作していた職長（または管理者） |
| signature_attachment_id | 署名画像（必須） |
| device_id | 操作していた端末 |
| client_confirmed_at / confirmed_at / is_late_entry | 端末での確認時刻 / サーバ受信時刻 / 事後記入か |

### 9.3 表示のルール

- 参加者一覧、ダッシュボード、PDF のすべてで、確認方法を文字とアイコンで区別する（色だけにしない）。
  - 本人端末：「本人の端末で確認」
  - 共有端末：「共有端末で記録（本人認証ではありません）」
- 件数は「本人端末 n 人／共有端末 m 人」と分けて表示する。
- 取消された確認は消さずに「取消（理由）」と表示する。事後記入は「事後記入」と表示し、端末の確認時刻とサーバの受付時刻を併記する（D-030、D-048）。
- 【要確認】共有端末での確認記録・手書きサインが現場ルール上の記録として認められるか（REQUIREMENTS.md §6、SAFETY.md §6-5）。

### 9.4 本人端末での確認とオフラインの制約

- 本人端末で確認するには、その KY の内容が本人の端末にある必要がある。参加コード（`POST /api/ky-join`）はオンラインでしか使えないので、**参加の時点で一度は通信が必要**になる。参加後に圏外になった場合の確認操作は、送信キューに入るので問題ない。
- 職長がオフラインで確定したシートはサーバにまだ無いため、作業員は参加できない。このときは「KYシートを読み込めません」と表示し、共有端末モードへ案内する（D-017、SCREENS.md §3.5 の3）。
- 参加コードの期限（確定から24時間）を過ぎた場合も共有端末で確認する（D-030）。
- 朝礼の場所が圏外なら、共有端末での確認を使う。本人端末の事前参加（前日や事務所での参加）はパイロットの電波状況を見て再検討する（D-009）。

---

## 10. Vercel Blob（写真・署名）

### 10.1 ストア

| 項目 | 設定 |
|---|---|
| ストア | **非公開（private）ストアを1つ**。リージョンは東京（hnd1）（D-041-5）。リージョンは作成時に選ぶ（出典：https://vercel.com/changelog/vercel-blob-now-available-in-all-vercel-regions ）。作成後に変えられるかは【要確認】 |
| 公開 | しない。非公開ストアのファイルの URL は認証なしでは取得できない（出典：https://vercel.com/docs/vercel-blob/private-storage ） |
| 認証 | サーバは Vercel の OIDC（既定）で SDK を使う。読み書き用の長期トークンは、アップロード URL の発行方式（§10.3）で必要な場合だけ置く【要検証】 |
| 環境 | 本番とプレビュー・開発でストアを分ける【初期案】（Agent 11） |
| 写真 | 端末で長辺 1920px 程度に縮小し、再エンコードしてから送る。1ファイル 5MB まで【要確認】、image/jpeg・image/webp |
| 署名 | 1ファイル 1MB まで、image/png |

### 10.2 パスの規約

| 種類 | パス |
|---|---|
| ヒヤリハットの写真 | `{tenant_id}/near-miss-photos/{near_miss_report_id}/{attachment_id}.jpg`（webp なら `.webp`） |
| 署名 | `{tenant_id}/ky-signatures/{ky_sheet_id}/{attachment_id}.png` |

- 先頭は必ず `tenant_id`（D-041-5）。ID はすべて端末発行の UUID で、ファイル名に個人名や日付を入れない。
- **パスはサーバが決める**（端末が送ったパスを使わない）。ランダムな接尾辞は付けず（`addRandomSuffix: false`）、上書きを許可しない（`allowOverwrite: false`）。同じ ID の再送は同じパスになり、二重に保存されない。
- `attachments.blob_pathname` の CHECK 制約（§3.10）が、パスと `tenant_id`・親 ID・`id` の一致を DB でも確かめる。

### 10.3 アップロードの流れ（権限の確認 → 署名付き URL → 登録）

1. 端末が `POST /api/uploads/presign`（API.md §6.2）に、種類・`attachment_id`・親 ID・形式・サイズを送る。
2. サーバは `withTenantTx` の中で権限を確かめる：
   - 写真：親のヒヤリハットがサーバに届いていて、報告者本人のものであること。写真が3枚未満であること。
   - 署名：親のシートが確定済みで、呼び出した人が `can_manage_site`（その現場の職長、または管理者。D-046）を満たすこと。
3. サーバが**そのパスだけ・PUT だけ・形式とサイズの上限付き・有効期限10分【初期案】**の署名付きアップロード URL を発行して返す。Vercel Blob の `issueSignedToken`（パス・操作・形式・サイズで範囲を限定）と `presignUrl`（`allowOverwrite`・`addRandomSuffix` などを指定）を使う（出典：https://vercel.com/docs/vercel-blob/vercel-signed-urls ）。トークンの発行は Blob の管理 API を呼ぶため、サーバでキャッシュして使い回す案が示されている（同出典）。
4. 端末がその URL に PUT する（ファイルはサーバを通らない）。
5. 端末が送信キューの次の操作で登録する：写真は `attachment.register`、署名は `ky_participant.confirm` の中（API.md §8.3）。サーバは `head()` で Blob に実物があること、サイズ・形式が上限内であることを確かめてから、`attachments` の行を作る。
6. アップロード完了の通知（`onUploadCompleted`）は使わない。登録は端末からの操作で行うので、通知の受け口やローカル開発でのトンネルが要らない。

- 同じパスへの2回目の PUT は上書き不可のため失敗する。パスは端末発行の ID を含むので、既にあるものは自分の再送とみなし成功扱いにする【要検証】エラーの形（V-8）。
- 【要検証】`issueSignedToken`・`presignUrl` を使う方式と、クライアントアップロード（`handleUpload`。`onBeforeGenerateToken` で認証が必須とされる。出典：https://vercel.com/docs/vercel-blob/client-upload ）のどちらが、オフライン後の再送・iOS で扱いやすいか（V-8）。どちらでもパスと権限はサーバが決める。

### 10.4 表示

- サーバの Route Handler（`GET /api/attachments/{id}`）が、`withTenantTx` の中で attachments の行が見えること（RLS）を確かめてから、SDK の `get()` で取り出して返す。応答は `Cache-Control: private, no-store`（個人情報を含みうるため。出典：https://vercel.com/docs/vercel-blob/private-storage ）。
- 短期の署名付き取得 URL（`presignUrl` の GET）でも表示できる（同出典）。URL を他人に渡すと期限まで見られるため、MVP はサーバ経由を基本にする【初期案】。

### 10.5 EXIF（位置情報）の除去

- 端末で画像を canvas に描き直して JPEG/WebP に再エンコードし、EXIF を含まない画像を作る（F-04）。`attachments.exif_stripped` は**端末の申告**で、サーバは画像の中身を検査しない（D-013。サーバでの再検査はパイロット前に再評価）。
- 【要検証】iOS Safari・Android Chrome で、描き直した画像に位置情報が残らないこと（Phase 2 の実機テスト）。

### 10.6 保存期間と後始末

- 写真・署名は削除しない（不変）。保存期間と削除手順は【要確認】（記録の保存期間の法令確認、SAFETY.md §6-3 と合わせて）。
- アップロードしたが登録されなかったファイル（操作の破棄など）が残りうる。MVP では削除せず、件数を Phase 5 で確認して後始末の要否を決める【初期案】。

---

## 11. ダッシュボードと F-05 のための読み取り

### 11.1 管理者ダッシュボード（F-06。管理者のみ。D-032、D-033）

`GET /api/admin/dashboard?work_date=`（API.md §7.1）が、`withTenantTx` の中で RLS の効いた問い合わせで組み立てる。**状態は現場単位でなくシート単位**で返す（D-033）。

| 単位 | 返す内容 |
|---|---|
| 応答全体 | `fetched_at`（サーバが問い合わせた時刻）。画面は取得時刻を表示し、古い場合は警告する（D-033） |
| 現場（有効な現場すべて） | site_id, site_name、`last_received_at`（その現場の KY・確認・ヒヤリハットのうちサーバが最後に受け付けた時刻）、緊急連絡先の登録状況と最終更新日時、端末の未送信申告（現場メンバーの端末のうち、最後の申告で未送信か送れない操作があった台数と、その申告時刻）、`sheets` |
| シート（その現場・その作業日の KY。版ごとではなく KY ごと。破棄されたものを除く） | series_id、最新の版の状態（`draft`＝作成中 / `confirmed`＝確定済み）、そのシートの `last_received_at`（サーバが最後に受け付けた時刻）、最新の確定版の版数・確定の受付時刻と端末時刻・確定者名・事後記入か・作業日前に確定か、その版への有効な確認の人数（担当作業員の人数と、そのうち確認がある人数。本人端末／共有端末を分けた件数。担当外・名簿外の件数）、下書きがあればその版数と作成者名 |

- その作業日のシートが1件も届いていない現場は `sheets: []` で返し、画面は「**記録なし（未受信の可能性あり）**」と表示する（D-018、D-033）。「未作成」「危険なし」「問題なし」とは表示しない。
- 確認の人数には「（受信分）」を付ける。サーバは端末にある未送信データを知ることができないため。

### 11.2 F-05：KY 作成時の直近ヒヤリハット（D-038）

- `GET /api/sites/{siteId}/near-miss/recent`（API.md §5.5）：同じ `site_id` の新しい順に**最大5件**。作業種別での照合はしない。期間で絞らない。インデックス `(tenant_id, site_id, created_at DESC)` を使う。
- 返すのは区分・本文・発生日時・受信時刻・写真の有無。報告者名は返さない（KY 作成の参考には不要）。
- 該当なしのときは「この現場のヒヤリハットの記録はありません。危険がないという意味ではありません。」と表示する（DESIGN_SYSTEM.md `safety.nearMiss.none`）。
- 職長の端末はオフラインに備えて、担当現場ごとの直近5件をキャッシュし、取得時刻を表示する。

---

## 12. 未検証・確認事項・PM への提起

### 12.1 【要検証】（スパイク・自動テストで確認）

| # | 内容 | 時期 |
|---|---|---|
| V-1 | Better Auth の独自プラグイン：内部関数でのユーザー・アカウント・セッションの作成、Cookie の設定、DB の更新とセッション発行の順序（§8.3、§8.4） | Phase 0 スパイク：**ローカルで成立**（B5・B6）。Next.js のサーバ上・ブラウザは未検証（§8.9） |
| V-2 | iOS のホーム画面アプリでの Cookie セッションの維持（§8.7、D-041-9） | Phase 0 スパイク（実機）：**未検証**。Phase 1 着手の条件（TASKS.md） |
| V-3 | Better Auth のテーブル名・列名の変更と uuid の ID（§3.20） | Phase 0 スパイク：**内蔵アダプタでローカル成立**（B5・B6）。Drizzle アダプタは使わない（D-055）。CLI の出力のマイグレーションへの取り込みは Phase 1 |
| V-4 | Neon のブランチ（プレビュー環境・テスト用）での `app_user` と権限の複製（§4.1） | **Phase 1 着手前**（Neon 実環境。スパイク §6）：未検証 |
| V-5 | `withTenantTx`：プーラー経由でトランザクション内の `set_config` が正しく効き、他のリクエストに漏れないこと（並行リクエストの自動テスト）（§4.2） | node-postgres のプールでは**ローカルで成立**（A2）。**Neon のプーラー経由でも成立**（2026-12-20、SPIKE_NEON.md C3：並行40件で取り違え0、サーバー接続の使い回しを観測） |
| V-6 | RLS 補助関数を使ったポリシーの性能（§4.3） | Phase 1 |
| V-7 | `ON CONFLICT (id) DO NOTHING` と RLS の組み合わせ（§7.2） | Phase 2 |
| V-8 | Blob の署名付きアップロード URL の発行方式、上書き不可のパスへの再送のエラーの形、iOS からの PUT（§10.3） | Phase 2 |
| V-9 | `jsonb::text` によるハッシュの安定性（§5.4） | Phase 1（テスト）、メジャーバージョンアップ時 |
| V-10 | iOS のホーム画面アプリ内での QR 読み取りと、そこからの端末登録（§8.4） | Phase 0 スパイク（実機）：**未検証**。Phase 1 着手の条件（TASKS.md） |
| V-11 | 端末での EXIF 除去（iOS・Android 実機）（§10.5） | Phase 2 |

### 12.2 【要確認】（数値・規約・関係者）

- Vercel 連携で Neon Auth を無効にできるか（D-041-1。2026-12-20 時点で有効になっており `neon_auth` スキーマがある）。連携が入れる `DATABASE_URL` のロールは確認済み（`neondb_owner`。§4.1、D-057）
- Neon の `neondb_owner` の属性（`rolbypassrls`・`rolsuper`・`neon_superuser` への所属）、SQL で作った `app_user`・`auth_user` が `neon_superuser` に属さないこと、スキーマを指定しない `ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` が Neon でも効くこと（D-052・D-053 の構成は `neondb_owner` の BYPASSRLS の有無によらず成り立つが、記録として残す。スパイク §6）
- データの国外（シンガポール）保存の法務確認とプライバシーポリシーでの明示（D-041-9。パイロット前）
- Blob ストアのリージョンを作成後に変えられるか（§10.1）
- `auth_sessions.ip_address` を保存するか、セッションの期限（Agent 09。認証用ロールの分離は D-045 で決定）
- 招待の有効期限（24時間案）、写真の枚数・容量、ヒヤリハット区分、AI の月間上限の既定値
- 記録（KY・写真・署名・監査ログ）の保存期間（法令・会社ルール）
- 共有端末での確認記録・手書きサインの記録としての有効性（現場・法務）
- 定期削除（access_attempts・sync_receipts）の仕組み（Vercel Cron Jobs。Agent 11）

### 12.3 PM への提起の結果

v0.2 の初稿で提起した N-1〜N-4 は、PM が判断済み（DECISIONS.md）。本文は判断に合わせて直した。

| 提起 | 判断 | 反映先 |
|---|---|---|
| 「今日固有の危険」にヒヤリハット由来を数えるか | D-042（職長が入力した項目だけ） | §3.7 |
| 作業日より前の日の確定の扱い | D-043（拒否せず「作業日前に確定」）、D-048（端末時刻で判定し受付時刻を併記） | §3.6、§5.5 |
| AI 送信本文の保存期間、不適切なヒヤリハット投稿の非表示 | D-044（保存期間は Phase 4、非表示は運用者の手順書） | §3.9、§3.18 |

現時点で DECISIONS に ID のない PM への提起はない。
