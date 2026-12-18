# DATABASE.md — データベース設計（Supabase / Postgres）

- 版：v0.1（Phase 0 ドラフト）、作成：Agent 04、2026-12-18
- 状態：**設計のみ。未実装・環境未構築・未テスト**。本文中の SQL は説明用の擬似コードで、マイグレーションとして実行・検証していない
- 前提資料：REQUIREMENTS.md v0.2、SAFETY.md v0.1、ARCHITECTURE.md v0.1、DECISIONS.md（D-001〜D-008）
- 関連：API.md（RPC・Route Handler・同期の約束）
- 表記
  - 【要検証】技術的な挙動を、スパイクや自動テストで確かめる必要がある点
  - 【要確認】仕様・規約・数値など、資料や関係者に確認する必要がある点
  - 【PM判断】PM またはユーザーの判断が必要な点

---

## 0. 設計方針（要約）

1. **テナント分離**：業務テーブルは原則すべて `tenant_id NOT NULL`。全テーブルで RLS を有効にし、ポリシーは `private` スキーマの SECURITY DEFINER 関数を経由して判定する（§4）。
2. **書き込み経路を絞る**：KY シート・KY 項目・参加確認は **RPC 経由でのみ**書き込む（クライアントからの直接 INSERT/UPDATE は権限ごと外す）。ヒヤリハットや写真メタデータなどの単純な追記と、管理用マスタは RLS 付きの直接アクセスとする。
3. **確定は不変**：確定済みシート・その項目・参加確認記録は、トリガーで更新と削除を拒否する。修正は新しい版を作る（§5）。
4. **監査ログは追記専用**：トリガーと RPC からのみ書き込み、UPDATE・DELETE・TRUNCATE をトリガーで拒否する（§6）。
5. **オフライン**：端末で作る行は端末で UUID を発行し、それを主キーにする。再送は主キーの重複で無視し、RPC は `op_id` と `sync_receipts` で冪等にする（§7）。
6. **表示の正直さ**：サーバの受信時刻（`created_at`・`confirmed_at`）と端末の操作時刻（`client_*_at`）を分けて保存する。ダッシュボードは端末からの未送信申告も表示する。
7. **安全表示**：DB にも API にも「安全」「OK」「作業可」を意味する状態値を持たせない。KY の確定は「実施の記録」であり、状態名は `confirmed` とする（作業開始の許可を意味しない。SAFETY.md §1-3、D-007）。

### 0.1 ARCHITECTURE.md §5 からの変更点

| 変更 | 理由 |
|---|---|
| `profiles` を `memberships` に統合 | スマホを持たない作業員（ログインなし）も名簿に載せる必要がある。「テナントに所属する人物」を membership 1行で表し、`user_id` は NULL 可にした |
| `ky_sheets.client_uuid` を `id` に統合 | 端末発行の UUID をそのまま主キーにすれば、冪等性のための列と一意制約を別に持たずに済む |
| 追加：`site_members`, `ky_template_items`, `invites`, `pin_credentials`, `registered_devices`, `auth_login_attempts`, `ky_participant_voids`, `device_sync_status`, `ai_suggestion_requests` | 担当現場の判定、テンプレートの項目、招待QR、PIN 認証・登録済み端末・総当たり対策、確認の取消（追記で記録）、ダッシュボードの未同期表示、AI 呼び出しの記録に必要 |
| `ai_*` テーブルは Phase 4 のマイグレーションで作成 | F-10 は Phase 4 で実装（承認時のみ） |

### 0.2 同時期に作成された他の設計書との対応

| 資料 | 本書での扱い |
|---|---|
| SECURITY.md v0.1（Agent 09/10） | 招待QR（128ビット以上・ハッシュ保存・期限・取消）、PIN（6桁以上・低速ハッシュ・連続10回でロック・職長か管理者が解除）、登録済み端末からだけ PIN を受け付ける推奨方式、service_role（secret key）の使用箇所の限定に合わせた。SECURITY.md の `memberships.is_active` は本書の `status = 'active'` に当たる。相違が残る点は §12 に記載 |
| SCREENS.md v0.1（Agent 05） | 参加コードは数字6桁（QR の下に表示し手入力も可）、確認の取消は「取消の記録を追加」する方式、共有端末モードは職長のみ、iOS ではホーム画面のアプリ内で招待を読む流れ、に合わせた |

### 0.3 フェーズ別の作成順（目安）

| フェーズ | テーブル |
|---|---|
| Phase 1 | tenants, memberships, sites, site_members, ky_templates, ky_template_items, ky_sheets, ky_items, ky_participants, ky_participant_voids, invites, pin_credentials, registered_devices, auth_login_attempts, audit_logs, sync_receipts, attachments（署名用） |
| Phase 2 | device_sync_status、Storage バケット、写真の attachments |
| Phase 3 | near_miss_reports, site_emergency_info, ダッシュボード用関数 |
| Phase 4 | ai_suggestion_requests, ai_suggestions |

---

## 1. 共通規約

| 項目 | 規約 |
|---|---|
| 命名 | snake_case。テーブル名は複数形。識別子は英語 |
| スキーマ | `public`：Data API に公開するテーブルと RPC の入口。`private`：公開しない。RLS 補助関数と RPC の実装本体を置く |
| 主キー | `uuid`。端末で作られうる行（ky_sheets, ky_items, ky_participants, ky_participant_voids, near_miss_reports, attachments）は**端末が UUIDv4 を発行**（`crypto.randomUUID()`）。それ以外は `default gen_random_uuid()` |
| テナント内の参照 | 子テーブルは `(tenant_id, 親_id)` の複合外部キーで親の `UNIQUE (tenant_id, id)` を参照する。別テナントの行を指す参照を DB レベルで作れなくするため（service_role のバグに対する防御も兼ねる） |
| 時刻 | `timestamptz`。サーバ時刻は `created_at`・`updated_at`（`default now()`）。端末の操作時刻は `client_*_at`（端末の時計なので信用せず、参考値として表示する） |
| 日付 | `work_date` などは `date`。会社のタイムゾーン（`tenants.timezone`、既定 `Asia/Tokyo`）で解釈する |
| 列挙値 | `text` ＋ `CHECK` 制約（enum 型は値の追加・変更が重いため）。値は英語、画面表示は日本語に変換 |
| `updated_at` | 共通トリガー `private.set_updated_at()` で更新 |
| 文字数 | `CHECK (char_length(x) BETWEEN a AND b)` で上限を持つ |
| auth.users への参照 | FK を張るのは `memberships.user_id`（`ON DELETE SET NULL`）のみ。履歴系の `*_user_id` は FK なしの uuid とし、ユーザー削除後も記録を残す。人物の表示は `member_id` 経由で行う |
| 削除 | 業務データは物理削除しない（状態列で無効化）。例外は下書きの破棄も含め設けない |

---

## 2. ER 図

```mermaid
erDiagram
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
  ky_templates |o--o{ near_miss_reports : "work_type"
  near_miss_reports ||--o{ attachments : "photos"
  sites ||--o| site_emergency_info : "has"
  ky_participants ||--o| ky_participant_voids : "voided_by"
  memberships |o--o{ invites : "invited"
  sites |o--o{ invites : "site_invite"
  memberships ||--o| pin_credentials : "pin"
  memberships ||--o{ registered_devices : "devices"
  memberships ||--o{ device_sync_status : "reports"
  ky_sheets ||--o{ ai_suggestion_requests : "requests"
  ai_suggestion_requests ||--o{ ai_suggestions : "returns"
  ai_suggestions |o--o| ky_items : "adopted_as"
  tenants ||--o{ audit_logs : "has"
  tenants ||--o{ sync_receipts : "has"
```

補足：`ky_sheets.template_ids`（uuid 配列）と `ky_templates` の関係は配列のため FK を張らず、RPC で検証する。`auth_login_attempts` はテナント不明の試行も記録するため、どのテーブルにも属さない。

---

## 3. テーブル定義

列の表記：型 / NULL 可否（N＝NOT NULL、Y＝NULL 可）/ 既定値 / 制約・説明。全テーブル共通の `created_at timestamptz N now()` と `updated_at timestamptz N now()` は、不変テーブル以外では省略して書く。

### 3.1 tenants（会社）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK |
| name | text | N | | 1〜100文字 |
| login_code | text | N | | 会社コード。英大文字と数字 6〜8 文字（紛らわしい 0/O/1/I を除く）。UNIQUE。問い合わせ時の会社の識別に使う。§8.3 の案 B を採用した場合は再ログインにも使う |
| timezone | text | N | 'Asia/Tokyo' | IANA 名 |
| ai_suggestions_enabled | boolean | N | false | F-10。**既定 OFF**（D-003） |
| ai_monthly_request_limit | integer | N | 100 | 0〜10000。【要確認】既定値は Phase 4 の費用評価で決める |

- 作成は運用者が service_role で行う（パイロット期間は会社の自己登録を作らない）。
- 作成時に、システム提供の危険テンプレートをこのテナントの `ky_templates` に複製する（§3.5）。

### 3.2 memberships（会社に所属する人物とロール）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | FK tenants |
| user_id | uuid | Y | | FK auth.users ON DELETE SET NULL。ログインを持たない人（共有端末でのみ確認する人）は NULL |
| role | text | N | | `worker` / `foreman` / `admin` |
| display_name | text | N | | 1〜50文字 |
| display_name_kana | text | Y | | 共有端末の名簿の並べ替え用。0〜50文字 |
| employee_code | text | Y | | 社員ID。名簿と本人を結びつける識別子（招待時の本人確認、現場招待での入力）。案 B では再ログインにも使う。1〜20文字、英数字とハイフン |
| status | text | N | 'active' | `active` / `suspended` |
| created_by_user_id | uuid | Y | | |

- 制約：`UNIQUE (tenant_id, user_id) WHERE user_id IS NOT NULL`、`UNIQUE (tenant_id, employee_code) WHERE employee_code IS NOT NULL`
- インデックス：`(user_id) WHERE status = 'active'`（RLS 補助関数が毎回引くため必須）、`(tenant_id, role)`
- トリガー：`tenant_id` の変更を常に拒否。`user_id` の変更は service_role（作業員の有効化処理）以外は拒否。テナント内の最後の有効な admin を降格・停止する更新を拒否。
- `status = 'suspended'` にすると、RLS 補助関数がその人を対象外にするため、有効なセッションが残っていても**即座に**データへアクセスできなくなる。

### 3.3 sites（現場）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | FK tenants |
| name | text | N | | 1〜100文字 |
| address | text | Y | | 0〜200文字。**AI には送らない** |
| status | text | N | 'active' | `active` / `archived` |

- インデックス：`(tenant_id, status)`

### 3.4 site_members（現場の担当者）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| site_id | uuid | N | | 複合FK (tenant_id, site_id) → sites |
| member_id | uuid | N | | 複合FK (tenant_id, member_id) → memberships |
| tenant_id | uuid | N | | |
| role_in_site | text | N | | `foreman` / `worker` |
| added_via | text | N | | `admin` / `foreman` / `join_code`（KY 参加コードで自動追加） |
| added_by_user_id | uuid | Y | | |
| created_at | timestamptz | N | now() | |

- PK：`(site_id, member_id)`。インデックス：`(member_id)`、`(tenant_id)`
- トリガー：`role_in_site = 'foreman'` は membership の role が `foreman` または `admin` の人に限る。
- 「担当現場」の判定（職長が KY を作れる現場、作業員が緊急連絡先を見られる現場）はこの表で行う。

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
| template_ids | uuid[] | N | '{}' | 選んだ作業種別。要素が同じテナントの有効なテンプレートであることを RPC で検証 |
| status | text | N | 'draft' | `draft` / `confirmed` / `discarded` |
| draft_revision | integer | N | 0 | 下書きを保存するたびに +1。確定時に「職長が見ていた内容」と一致するかの照合に使う |
| created_by_member_id | uuid | N | | 複合FK → memberships |
| created_by_user_id | uuid | N | | |
| confirmed_by_member_id | uuid | Y | | |
| confirmed_at | timestamptz | Y | | **サーバが確定を受け付けた時刻** |
| client_confirmed_at | timestamptz | Y | | 端末で確定操作をした時刻（オフライン確定のとき受付時刻と差が出る） |
| content_snapshot | jsonb | Y | | 確定時点の内容（§5.4） |
| content_hash | text | Y | | `content_snapshot` の SHA-256（16進64文字） |
| hash_algorithm | text | Y | | `sha256:jsonb_text:v1` |
| join_code | text | Y | | 参加コード（数字6桁）。確定時に発行。QR の下にも表示し、手入力でも参加できる（SCREENS.md CM-06）。有効期限は作業日の終わり（会社のタイムゾーン） |
| client_created_at | timestamptz | Y | | |
| client_updated_at | timestamptz | Y | | 下書きの後勝ち判定に使う（§7.4） |

制約：
- `UNIQUE (series_id, version)`
- `UNIQUE (series_id) WHERE status = 'draft'`（1つの KY に同時に存在する下書きは1つ）
- `UNIQUE (tenant_id, work_date, join_code) WHERE join_code IS NOT NULL`
- `CHECK (status <> 'confirmed' OR (confirmed_at, confirmed_by_member_id, content_snapshot, content_hash, hash_algorithm, join_code) IS NOT NULL)`（行値の IS NOT NULL はすべての要素が非 NULL のとき真）
- `CHECK ((version = 1 AND supersedes_sheet_id IS NULL AND series_id = id) OR (version > 1 AND supersedes_sheet_id IS NOT NULL AND revision_reason IS NOT NULL))`

インデックス：`(tenant_id, site_id, work_date)`、`(series_id, version DESC)`、`(created_by_user_id, status)`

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
- `CHECK (NOT is_today_specific OR source = 'human')`：「今日固有の危険」は職長が自分で入力した項目に限る。【PM判断】ヒヤリハット由来の項目を今日固有として数えてよいか
- 1シートあたり最大30項目（RPC で検証）

### 3.8 ky_participants（参加者の確認記録。1行＝1人の1回の確認）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| sheet_id | uuid | N | | 複合FK → ky_sheets。**確認した版**（確定済みであること） |
| member_id | uuid | Y | | 複合FK → memberships。名簿にいる人 |
| guest_name | text | Y | | 名簿にいない応援者の氏名。共有端末のときのみ、1〜50文字。【PM判断】この扱いを認めるか |
| confirmation_method | text | N | | `own_device`（本人のスマホ）/ `shared_device`（共有端末） |
| selected_item_id | uuid | N | | FK ky_items。「自分が気をつける危険」。同じシートの項目であることを RPC で検証 |
| signature_attachment_id | uuid | Y | | FK attachments。共有端末のとき必須（手書きサイン画像） |
| recorded_by_user_id | uuid | N | | 操作したログインユーザー。本人端末なら本人、共有端末なら職長 |
| recorded_by_member_id | uuid | N | | |
| device_id | text | Y | | アプリが初回起動時に作るランダムな端末識別子（ハードウェア ID ではない） |
| client_confirmed_at | timestamptz | N | | 端末で確認した時刻 |
| confirmed_at | timestamptz | N | now() | サーバが受け付けた時刻 |

制約：
- `CHECK ((member_id IS NOT NULL) <> (guest_name IS NOT NULL))`
- `CHECK (confirmation_method = 'shared_device' OR (member_id IS NOT NULL AND signature_attachment_id IS NULL))`
- `CHECK (confirmation_method = 'own_device' OR signature_attachment_id IS NOT NULL)`
- `CHECK (guest_name IS NULL OR confirmation_method = 'shared_device')`
- 「同じ人・同じ版で有効な確認は1件」は、取消が別テーブルのため部分一意インデックスでは表せない。RPC の中で `pg_advisory_xact_lock`（シート ID と member_id から作るキー）を取ってから重複を確認する

インデックス：`(sheet_id)`、`(tenant_id, member_id)`

この表は**完全に追記のみ**（UPDATE・DELETE をトリガーで拒否）。共有端末での扱いは §9。

### 3.8a ky_participant_voids（確認の取消。追記のみ）

共有端末で名前を選び間違えたときなどに、元の確認記録を消さずに「取消の記録」を追加する（SCREENS.md FM-07 の案）。

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| participant_id | uuid | N | | 複合FK → ky_participants。UNIQUE（取消は1回だけ） |
| reason | text | N | | 1〜200文字 |
| voided_by_user_id / voided_by_member_id | uuid | N | | 取り消した職長 |
| client_voided_at | timestamptz | N | | |
| created_at | timestamptz | N | now() | |

- 取り消せるのはその現場の職長（`is_site_foreman`）と管理者。UPDATE・DELETE はトリガーで拒否。
- 「有効な確認」＝ ky_participants のうち、この表に対応する行がないもの。

### 3.9 near_miss_reports（ヒヤリハット。送信後は不変）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK。`UNIQUE (tenant_id, id)` |
| tenant_id | uuid | N | | |
| site_id | uuid | N | | 複合FK → sites |
| ky_template_id | uuid | Y | | 作業種別。F-05 の照合キー |
| category | text | N | | `fall`（墜落・転落）/ `electric_shock`（感電）/ `caught_in`（挟まれ・巻き込まれ）/ `struck_by`（飛来・落下）/ `trip`（転倒）/ `cut`（切れ・こすれ）/ `heat_illness`（熱中症）/ `traffic`（交通）/ `other`。【要確認】区分はヒアリングで見直す |
| description | text | N | | 1〜500文字 |
| occurred_at | timestamptz | Y | | 発生日時（本人入力） |
| reported_by_member_id | uuid | N | | |
| reported_by_user_id | uuid | N | | |
| client_created_at | timestamptz | N | | 端末で作成した時刻 |
| created_at | timestamptz | N | now() | サーバ受信時刻 |

- `updated_at` なし（不変）。インデックス：`(tenant_id, site_id, ky_template_id, created_at DESC)`（F-05）、`(tenant_id, created_at DESC)`（一覧）、`(reported_by_user_id)`
- 位置情報の列は持たない（D-004）。
- 【PM判断】匿名報告（SAFETY.md R-09）。現設計は報告者を記録する（RLS と本人の閲覧に必要）。管理者に報告者名を見せない選択肢を作る場合は、表示用の関数かビューを別途設計する。
- 【PM判断】不適切な投稿（顔が写った写真など）の非表示・削除の手順。MVP では UI を作らず、運用者が手順書に沿って対応する想定（Phase 3 で判断）。

### 3.10 attachments（写真・署名のメタデータ。不変）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | （端末発行） | PK |
| tenant_id | uuid | N | | |
| kind | text | N | | `near_miss_photo` / `signature` |
| near_miss_report_id | uuid | Y | | 複合FK → near_miss_reports |
| ky_sheet_id | uuid | Y | | 複合FK → ky_sheets（署名のとき） |
| storage_bucket | text | N | | §10 |
| storage_path | text | N | | `UNIQUE (storage_bucket, storage_path)` |
| mime_type | text | N | | `image/jpeg` / `image/webp` / `image/png` |
| byte_size | integer | N | | 1以上 |
| width / height | integer | Y | | |
| exif_stripped | boolean | N | | 端末が EXIF を除去したという**申告値**（§10.4） |
| created_by_user_id | uuid | N | | |
| created_at | timestamptz | N | now() | |

- `CHECK ((kind = 'near_miss_photo' AND near_miss_report_id IS NOT NULL AND ky_sheet_id IS NULL) OR (kind = 'signature' AND ky_sheet_id IS NOT NULL AND near_miss_report_id IS NULL))`
- `CHECK (kind <> 'near_miss_photo' OR exif_stripped)`：除去済みと申告されない写真は登録させない
- 1レポートあたり写真3枚まで（トリガーで検証）【要確認】枚数
- INSERT 時トリガー（SECURITY DEFINER）：`storage.objects` に同じバケット・パスのオブジェクトが存在し、パスの規約（§10.2）と `tenant_id`・親 ID が一致することを確認する

### 3.11 site_emergency_info（現場ごとの緊急連絡先・熱中症時の手順）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| site_id | uuid | N | | PK。複合FK → sites |
| tenant_id | uuid | N | | |
| contacts | jsonb | N | '[]' | `[{label, name, phone}]`、最大10件。`CHECK (jsonb_typeof(contacts) = 'array')`。要素の形はトリガーで検証 |
| hospital_name / hospital_address / hospital_phone | text | Y | | 搬送先 |
| heatstroke_procedure | text | N | '' | 熱中症時の対応手順。0〜2000文字 |
| notes | text | Y | | |
| revision | integer | N | 1 | 更新ごとに +1。楽観ロック（古い版からの上書きを拒否） |
| updated_by_member_id | uuid | N | | 表示用（R-05：更新日時と更新者を表示） |

- 「119番と現場の連絡体制を優先」の文言は**データではなくアプリの固定表示**（F-07）。データが空でも消えない。
- 変更前後の内容は audit_logs に残す。
- 担当者の電話番号は個人情報。表示は担当現場のメンバーに限る（§4）。

### 3.12 invites（招待QR）

招待には2種類ある。どちらを初回登録に使うかは【PM判断】（§8.2、§12 P-11）。端末の再登録（機種変更・iOS でデータが消えた場合）には必ず個人招待を使う。

| 種類 | 対象 | 使える回数 | 参加時にすること |
|---|---|---|---|
| `personal`（個人招待） | 名簿に登録済みの1人（`member_id`） | 1回 | その人の端末を登録し、PIN を設定 |
| `site`（現場招待。SECURITY.md §3.2 の案） | 1つの現場（`site_id`）、作業員ロール固定 | `max_uses` 回まで | 本人が氏名・社員IDを入力して名簿に追加され（role = worker）、その現場の担当になり、端末を登録して PIN を設定 |

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | uuid | N | gen_random_uuid() | PK |
| tenant_id | uuid | N | | |
| kind | text | N | | `personal` / `site` |
| member_id | uuid | Y | | 複合FK → memberships。`personal` のとき必須 |
| site_id | uuid | Y | | 複合FK → sites。`site` のとき必須 |
| token_hash | text | N | | トークン（128ビット以上の乱数）の SHA-256（16進）。UNIQUE。**トークン本体は保存しない** |
| max_uses | integer | N | 1 | `personal` は 1 固定。`site` は 1〜100 |
| use_count | integer | N | 0 | |
| expires_at | timestamptz | N | | 既定は発行から24時間（SECURITY.md の初期案）、最大7日。【要確認】期限 |
| revoked_at | timestamptz | Y | | |
| created_by_user_id | uuid | N | | |
| created_at | timestamptz | N | now() | |

- `CHECK ((kind = 'personal' AND member_id IS NOT NULL AND max_uses = 1) OR (kind = 'site' AND site_id IS NOT NULL AND member_id IS NULL))`
- `CHECK (use_count <= max_uses)`
- `UNIQUE (member_id) WHERE kind = 'personal' AND use_count = 0 AND revoked_at IS NULL`：有効な個人招待は1人1つ。再発行すると古い招待を取り消す
- 誰がどの招待で参加したかは `registered_devices.registered_via_invite_id` と監査ログで追える。現場招待で参加した人は職長の画面に一覧表示し、身に覚えのない人を現場から外せる（SECURITY.md §3.2）
- 発行できるのは管理者と、その現場の職長（個人招待は担当現場のメンバーに限る）

### 3.13 pin_credentials（PIN。クライアントからは一切アクセス不可）

作業員と、PIN を使う職長（§8.6）の PIN を保存する。

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| member_id | uuid | N | | PK。複合FK → memberships |
| tenant_id | uuid | N | | |
| pin_hash | text | N | | bcrypt（pgcrypto の `crypt(pin, gen_salt('bf', 10))`）。【要確認】pgcrypto が有効か。無効なら Route Handler 側で Node.js 標準の scrypt を使う |
| pin_set_at | timestamptz | N | now() | |
| consecutive_failures | integer | N | 0 | 連続失敗回数 |
| locked_at | timestamptz | Y | | ロックされた時刻。NULL でなければロック中。解除は職長か管理者（`unlock_pin` RPC） |
| last_login_at | timestamptz | Y | | |

- RLS 有効・ポリシーなし。`REVOKE ALL ... FROM anon, authenticated`。読み書きは service_role 専用の DB 関数と、解除用 RPC の実装（SECURITY DEFINER）のみ（§8）。

### 3.13a registered_devices（登録済み端末）

招待QR で登録した端末。SECURITY.md §3.3 の推奨方式（PIN は登録済み端末からだけ受け付ける）を実現するための表。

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
- RLS：SELECT は本人と管理者（端末一覧の表示用。`device_secret_hash` は列権限で authenticated から隠す）。書き込みは service_role（有効化処理）と取消用 RPC のみ。

### 3.14 auth_login_attempts（ログイン試行。総当たり対策）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | bigint | N | identity | PK |
| attempted_at | timestamptz | N | now() | |
| kind | text | N | | `invite_preview` / `activate` / `pin_login` |
| device_id | uuid | Y | | PIN ログイン時の端末（推奨案 A） |
| tenant_login_code | text | Y | | 入力された会社コード（案 B を採用した場合） |
| employee_code | text | Y | | 入力された社員ID（現場招待・案 B） |
| ip_hash | text | N | | IP アドレスをサーバ秘密鍵で HMAC-SHA256 したもの（IP を生で保存しない） |
| succeeded | boolean | N | | |
| failure_reason | text | Y | | |

- テナント不明の試行も記録するため、`tenant_id` を持たない例外テーブル。RLS 有効・ポリシーなし（service_role のみ）。
- インデックス：`(ip_hash, attempted_at DESC)`、`(device_id, attempted_at DESC)`
- 保存期間 90日（定期削除）。【要確認】削除の仕組み（pg_cron の利用可否）

### 3.15 audit_logs（監査ログ。追記専用）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| id | bigint | N | generated always as identity | PK |
| tenant_id | uuid | N | | |
| occurred_at | timestamptz | N | now() | サーバ時刻 |
| actor_user_id | uuid | Y | | NULL はシステム処理 |
| actor_member_id | uuid | Y | | |
| action | text | N | | 例 `ky_sheet.confirmed`（§6.3） |
| entity_type | text | N | | 例 `ky_sheet` |
| entity_id | uuid | Y | | |
| op_id | uuid | Y | | 同期操作の ID（§7） |
| client_occurred_at | timestamptz | Y | | 端末の操作時刻 |
| details | jsonb | N | '{}' | 変更前後、ハッシュなど。個人情報は最小限（PIN・トークンは絶対に入れない） |

- インデックス：`(tenant_id, occurred_at DESC)`、`(tenant_id, entity_type, entity_id)`
- 追記専用の実現方法は §6。

### 3.16 sync_receipts（同期操作の受領記録）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| op_id | uuid | N | | PK。端末が操作ごとに発行 |
| tenant_id | uuid | N | | |
| user_id | uuid | N | | 送信したユーザー |
| op_type | text | N | | 例 `ky_sheet.confirm` |
| entity_id | uuid | Y | | |
| result | jsonb | N | | RPC の戻り値。再送されたらこれをそのまま返す |
| received_at | timestamptz | N | now() | |

- インデックス：`(user_id, received_at DESC)`。保存期間 90日以上（§7.3）。

### 3.17 device_sync_status（端末からの同期状態の申告）

| 列 | 型 | NULL | 既定 | 制約・説明 |
|---|---|---|---|---|
| user_id | uuid | N | | PK の一部 |
| device_id | text | N | | PK の一部 |
| tenant_id | uuid | N | | |
| member_id | uuid | N | | |
| last_synced_at | timestamptz | Y | | 端末が最後に送信を完了した時刻（端末申告） |
| pending_count | integer | N | 0 | 申告時点の未送信件数 |
| oldest_pending_at | timestamptz | Y | | 最も古い未送信操作の作成時刻 |
| app_version | text | Y | | |
| reported_at | timestamptz | N | now() | サーバ受信時刻 |

- 目的：管理者ダッシュボードで「この現場の端末に未送信データがある（○時○分時点の申告）」と表示するため（F-06）。サーバに届いていないデータは原理的にサーバから見えないので、端末の申告で補う。申告が古い場合はその時刻を必ず併記する。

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
- 書き込みは Route Handler（service_role）のみ。【PM判断】`input_payload` の保存期間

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

- 採否は1件ずつ記録する（SAFETY.md §2）。`pending` が残っているシートは確定できない（§5.5）。

---

## 4. RLS（行レベルセキュリティ）

### 4.1 基本ルール

1. **全テーブルで RLS を有効化**する。ポリシーのないテーブルは service_role 以外アクセスできない。
2. ポリシーには必ず `TO authenticated` を付ける。`anon`（未ログイン）には何も許可しない。`TO` を省略すると anon を含む public に適用されるため（出典：https://supabase.com/docs/guides/database/postgres/row-level-security ）。
3. `auth.uid()` などは `(select auth.uid())` の形で書き、行ごとの再評価を避ける。ポリシーで絞り込む列にはインデックスを張る（出典：同上、https://supabase.com/docs/guides/database/postgres/row-level-security-performance.md ）。
4. 直接書き込みを許可しないテーブルは、ポリシーを作らないだけでなく `REVOKE INSERT, UPDATE, DELETE ON ... FROM anon, authenticated` で権限も外す（二重の防御）。
5. RLS 補助関数は `private` スキーマ（Data API に公開しない）に置き、`SECURITY DEFINER`、`STABLE`、`SET search_path = ''`、名前はすべてスキーマ修飾する。公開スキーマに SECURITY DEFINER 関数を置くと作成者権限で API から呼べてしまうため（出典：同上）。
6. ビューは `WITH (security_invoker = true)` で作る。既定ではビューが RLS をバイパスするため（出典：同上。Supabase の Postgres 15 以降）。
7. service_role キーは RLS をバイパスする。使う場所は API.md §5.7 の一覧に限定し、クライアントには絶対に渡さない。
8. 補助関数は `memberships.status = 'active'` の行だけを見る。**停止された人は有効なセッションが残っていても即座にアクセスできない**。

### 4.2 SECURITY DEFINER 補助関数の仕様

| 関数 | 戻り値 | 仕様 |
|---|---|---|
| `private.my_member_ids()` | setof uuid | `memberships` のうち `user_id = auth.uid()` かつ `status = 'active'` の `id` |
| `private.my_tenant_ids()` | setof uuid | 同じ条件の `tenant_id`（重複なし） |
| `private.my_member_id(p_tenant uuid)` | uuid | 指定テナントでの自分の membership.id。なければ NULL |
| `private.has_tenant_role(p_tenant uuid, p_roles text[])` | boolean | 自分のロールが `p_roles` に含まれるか |
| `private.is_tenant_admin(p_tenant uuid)` | boolean | `has_tenant_role(p_tenant, '{admin}')` |
| `private.is_site_member(p_site uuid)` | boolean | `site_members` に自分がいる（役割を問わない） |
| `private.is_site_foreman(p_site uuid)` | boolean | `site_members.role_in_site = 'foreman'` に自分がいる |
| `private.can_manage_site(p_site uuid)` | boolean | `is_site_foreman(p_site)` または、その現場のテナントの admin |
| `private.can_read_site(p_site uuid)` | boolean | `is_site_member(p_site)` または、その現場のテナントの admin |
| `private.try_uuid(p_text text)` | uuid | uuid に変換できなければ NULL。Storage のパス解析用（IMMUTABLE、SECURITY INVOKER で可） |

擬似コード（未検証）：

```sql
create function private.my_tenant_ids()
returns setof uuid
language sql stable security definer
set search_path = ''
as $$
  select distinct m.tenant_id
  from public.memberships m
  where m.user_id = (select auth.uid())
    and m.status = 'active'
$$;

revoke all on function private.my_tenant_ids() from public;
grant usage on schema private to authenticated;
grant execute on function private.my_tenant_ids() to authenticated;

-- ポリシーでの使い方
create policy sites_select on public.sites
  for select to authenticated
  using (
    tenant_id in (select private.my_tenant_ids())
    and (select private.can_read_site(id))
  );
```

注：`private` スキーマへの USAGE を authenticated に与えても、Data API に公開していなければ HTTP から直接呼べない。ポリシー評価のために EXECUTE 権限は必要。【要検証】Supabase の既定権限（新規関数に anon・authenticated への EXECUTE が自動付与されるか）を確認し、マイグレーションで明示的に REVOKE / GRANT する。

### 4.3 ポリシー一覧（テーブル × 操作 × 条件）

前提：すべての条件に「`tenant_id in (select private.my_tenant_ids())`」が暗黙に付く。W＝worker、F＝foreman、A＝admin。「RPC のみ」は直接の書き込み権限を REVOKE し、SECURITY DEFINER の RPC 実装だけが書く。

| テーブル | SELECT | INSERT | UPDATE | DELETE |
|---|---|---|---|---|
| tenants | 自分の所属テナント（`id in my_tenant_ids()`） | なし（運用者が service_role で作成） | A のみ。列権限で `name`, `ai_suggestions_enabled`, `ai_monthly_request_limit` に限定 | なし |
| memberships | W：自分の行のみ。F・A：同テナント全員 | A のみ、かつ `user_id IS NULL` の行（ログイン付きの人は Route Handler が作る） | A のみ。`display_name(_kana)`, `role`, `status`, `employee_code` に限定。トリガーで `tenant_id`・`user_id` の変更と最後の admin の降格・停止を拒否 | なし（`suspended` にする） |
| sites | `can_read_site(id)` | A | A | なし（`archived`） |
| site_members | 自分の行、または `can_manage_site(site_id)` | A：すべて。F：`is_site_foreman(site_id)` かつ `role_in_site = 'worker'` | なし | INSERT と同じ条件（F は worker 行のみ） |
| ky_templates / ky_template_items | F・A（同テナント） | A | A | なし（`is_active = false`） |
| ky_sheets | `status = 'confirmed'` かつ `can_read_site(site_id)`／`status = 'draft'` かつ（作成者本人、または `can_manage_site(site_id)`）／`status = 'discarded'` は作成者と A | RPC のみ | RPC のみ | なし |
| ky_items | 親シートが読めること（`exists (select 1 from ky_sheets s where s.id = sheet_id)`。ky_sheets の RLS が効く） | RPC のみ | RPC のみ | RPC のみ（下書きのみ） |
| ky_participants | 親シートが読めること（同じ現場のメンバーは誰が確認したか見られる） | RPC のみ（本人端末：本人。共有端末：その現場の職長＝`is_site_foreman` のみ。管理者は不可、SECURITY.md §3.5） | なし | なし |
| ky_participant_voids | 親シートが読めること | RPC のみ（その現場の職長、管理者） | なし | なし |
| near_miss_reports | 報告者本人（`reported_by_user_id = auth.uid()`）、または `can_manage_site(site_id)` | 本人として：`reported_by_user_id = auth.uid()`、`reported_by_member_id = my_member_id(tenant_id)`、`can_read_site(site_id)` | なし | なし |
| attachments | 写真：親レポートが読めること。署名：親シートが読めること | 写真のみ：`created_by_user_id = auth.uid()` かつ親レポートが自分のもの（存在確認はトリガー）。署名は RPC のみ | なし | なし |
| site_emergency_info | `can_read_site(site_id)` | `can_manage_site(site_id)` | `can_manage_site(site_id)`（`revision` 一致をトリガーで確認） | なし |
| invites | A：全件。F：自分が発行した招待と担当現場の招待 | RPC のみ（A、または担当現場の F） | RPC のみ（取消） | なし |
| pin_credentials | なし | なし | なし | なし |
| registered_devices | 本人の端末、A（`device_secret_hash` 列は列権限で除外） | service_role のみ | RPC のみ（取消：本人、A） | なし |
| auth_login_attempts | なし | なし | なし | なし |
| audit_logs | A | なし（SECURITY DEFINER 関数のみ） | なし（トリガーで拒否） | なし（トリガーで拒否） |
| sync_receipts | 自分の行（`user_id = auth.uid()`） | RPC のみ | なし | なし |
| device_sync_status | 自分の行、A | RPC のみ | RPC のみ | なし |
| ai_suggestion_requests | 依頼者本人、A | service_role のみ | service_role のみ | なし |
| ai_suggestions | 親シートの作成者、A | service_role のみ | RPC のみ（採否） | なし |

補足：
- 作業員（W）は、担当現場の確定済み KY・自分の確認記録・自分のヒヤリハット・担当現場の緊急連絡先だけが見える。
- 職長（F）は、担当現場の KY（下書き含む）・確認記録・ヒヤリハット・緊急連絡先と、同テナントの名簿が見える。
- 管理者（A）は、自テナントのすべてと監査ログが見える。
- 他テナントのデータは、どのロールでも SELECT 結果に出ず、書き込みは WITH CHECK で失敗する。

### 4.4 RLS の自動テスト観点（CI で実行。詳細は TEST_PLAN で）

1. 会社A の各ロールで、会社B の全テーブルの行が 0 件であること、INSERT が失敗すること（F-01 の受け入れ基準）
2. 作業員が担当外の現場の KY・緊急連絡先を読めないこと
3. 作業員が他人のヒヤリハットを読めないこと
4. 停止（suspended）した人のセッションで全テーブルが 0 件になること
5. authenticated で ky_sheets・ky_items・audit_logs に直接 INSERT/UPDATE/DELETE できないこと
6. Storage：他テナントのパスへのアップロードと読み取りが失敗すること
7. anon キーだけで何も読めないこと
8. Supabase の Security Advisor で警告がないこと

---

## 5. 確定・版管理・ハッシュ・不変性

### 5.1 状態遷移

```
draft ──(confirm_ky_sheet)──▶ confirmed   ※以後、行も項目も変更不可
  │
  └──(discard_ky_draft)────▶ discarded   ※以後、変更不可

confirmed（第n版）──(新しい版の下書きを保存)──▶ 第n+1版 draft ──▶ confirmed
                     第n版は confirmed のまま残る（上書きしない）
```

- 最新版は「同じ `series_id` で `status = 'confirmed'` のうち `version` が最大の行」と定義する。旧版に「置き換え済み」の印を書き込むと旧版を更新することになるため、印は持たず、問い合わせで求める。
- 参加者の確認は**版ごと**に記録する。新しい版が確定したら、画面に「新しい版があります。もう一度確認してください」と表示する。旧版への確認記録は残る。

### 5.2 確定は RPC でのみ行う

- `confirm_ky_sheet`（API.md §4.3）だけが `draft → confirmed` に変えられる。
- RPC は `set_config('safeflow.confirming', 'on', true)`（トランザクション内だけ有効）を設定してから更新する。トリガーはこの設定がないときの `confirmed` への変更を拒否する。service_role や管理画面から直接書き換えて、ハッシュなしで確定扱いにすることを防ぐ。

### 5.3 不変性トリガー

| 対象 | タイミング | 拒否する条件 |
|---|---|---|
| ky_sheets | BEFORE UPDATE | `OLD.status IN ('confirmed', 'discarded')` のすべての更新。`id`, `tenant_id`, `series_id`, `version`, `site_id`, `created_by_*` の変更。`safeflow.confirming` なしの `confirmed` への変更 |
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
  if new.status = 'confirmed'
     and coalesce(current_setting('safeflow.confirming', true), '') <> 'on' then
    raise exception using errcode = 'P0001', message = 'KY_CONFIRM_VIA_RPC_ONLY';
  end if;
  if new.id <> old.id or new.tenant_id <> old.tenant_id or new.series_id <> old.series_id
     or new.version <> old.version or new.site_id <> old.site_id then
    raise exception using errcode = 'P0001', message = 'KY_SHEET_KEY_IMMUTABLE';
  end if;
  return new;
end $$;
```

**限界（正直に書く）**：テーブル所有者やスーパーユーザーはトリガーを無効化できる。これは DB 内の仕組みだけでは防げない。対策は (1) 本番 DB を管理画面から直接編集しない運用ルール、(2) 確定時のハッシュを PDF に印字して DB の外にも残すこと、(3) 会社がデータを定期的に持ち出せること（Phase 5 で設計）。

### 5.4 確定時のハッシュ保存

確定 RPC の中で、確定時点の内容を `content_snapshot`（jsonb）に固め、その SHA-256 を `content_hash` に保存する。Postgres 11 以降の組み込み関数 `sha256(bytea)` を使い、拡張は不要。

スナップショットの内容（`schema = "safeflow.ky_sheet_snapshot.v1"`）：

| キー | 内容 |
|---|---|
| sheet_id, tenant_id, site_id, series_id, version, supersedes_sheet_id, revision_reason | シートの識別と版 |
| site_name | 確定時点の現場名 |
| work_date | `YYYY-MM-DD` 文字列 |
| work_description | 作業内容 |
| templates | `[{id, name, review_status}]`（id 順）。監修前テンプレートを使ったかが分かる |
| items | `[{id, position, hazard, countermeasure, is_today_specific, source}]`（position 順） |
| confirmed_by_member_id, confirmed_by_name | 確定した職長 |
| confirmed_at, client_confirmed_at | **UTC の ISO 8601 文字列**（`YYYY-MM-DDTHH:MM:SS.ffffffZ`） |

計算（擬似コード）：

```sql
v_hash := encode(sha256(convert_to(v_snapshot::text, 'UTF8')), 'hex');
```

注意点：
- `jsonb` はキーの順序と空白を正規化して保存するため、同じ内容なら `::text` の結果は同じになる。ただし **timestamptz をそのまま jsonb に入れると、セッションのタイムゾーン設定で文字列が変わる**。必ず `to_char(... at time zone 'UTC', ...)` で文字列にしてから入れる。日付も `to_char(work_date, 'YYYY-MM-DD')` で入れる。
- 【要検証】`jsonb::text` の出力が Postgres のメジャーバージョンアップ後も同じになるか。変わる可能性に備え、`hash_algorithm` に方式名を保存し、検証は「保存済みスナップショットから再計算」で行う。

検証関数 `verify_ky_sheet_integrity(sheet_id)`（API.md §4.10）は次の2つを確かめる：

1. `sha256(content_snapshot::text) = content_hash`（スナップショット自体が書き換えられていないか）
2. 現在の `ky_sheets`・`ky_items` の行から作り直した内容が、スナップショットの該当部分（シートと項目。現場名・テンプレート名・氏名は後で変わりうるので比較しない）と一致するか（行が書き換えられていないか）

PDF（F-09）にはハッシュ値（先頭16文字と全体）を印字する。DB 管理者がスナップショットとハッシュの両方を書き換えた場合は DB 内では検知できないため、印字・持ち出したハッシュとの照合が最終手段になる。

### 5.5 確定の条件（confirm_ky_sheet の検証）

すべて満たさなければ確定しない（エラーコードは API.md §4.12）：

1. 呼び出した人がシートの作成者本人で、その現場の職長（`is_site_foreman`）である
2. `status = 'draft'`
3. `draft_revision` が、職長が確定ボタンを押したときに見ていた値と一致する（別端末で内容が変わっていない）
4. 項目が1件以上あり、すべての項目で `hazard` と `countermeasure` が空でない
5. `is_today_specific = true` かつ `source = 'human'` の項目が1件以上ある（F-02）
6. このシートに `decision = 'pending'` の AI 提案が残っていない（F-10、SAFETY.md §2）
7. 端末での確定時刻（会社のタイムゾーンでの日付）が `work_date` と同じ日である。【PM判断】事後記入を拒否するか、受け付けて「事後」と表示するか（現案は拒否）
8. `template_ids` がすべて同テナントの有効なテンプレート

確定の成功は「KY を実施した記録をサーバが受け付けた」ことだけを意味する。API も画面も「作業開始可」「安全」を返さない・表示しない（D-007）。

---

## 6. 監査ログ（追記専用）

### 6.1 追記専用にする方法

1. **権限**：`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.audit_logs FROM anon, authenticated, service_role`。SELECT は authenticated に与え、RLS で admin に限定する。
2. **書き込み口を1つにする**：`private.write_audit(p_tenant_id, p_action, p_entity_type, p_entity_id, p_details, p_op_id, p_client_occurred_at)` を SECURITY DEFINER で作り、テーブル所有者の権限で INSERT する。この関数は authenticated には EXECUTE を与えない（RPC 実装とトリガー関数の内部からだけ呼ぶ）。`actor_user_id` は関数内で `auth.uid()` から取り、呼び出し側に渡させない。
3. **トリガー**：BEFORE UPDATE OR DELETE（行単位）と BEFORE TRUNCATE（文単位）で常に例外を出す。service_role でも更新・削除できない。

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

### 6.2 書き込みのタイミング

- RPC（確定、参加確認、招待など）は、本体の処理と**同じトランザクション**で `write_audit` を呼ぶ。本体が失敗すればログも残らず、ログだけ残ることもない。
- 直接アクセスのテーブル（near_miss_reports、site_emergency_info、memberships、site_members、tenants の設定）は AFTER トリガーから `write_audit` を呼ぶ。
- Route Handler（作業員の有効化・ログイン、AI 呼び出し）は service_role 用の DB 関数経由で書く。

### 6.3 記録する操作

| action | タイミング | details の主な内容 |
|---|---|---|
| `ky_sheet.created` | 下書きの初回保存 | site_id, work_date, version |
| `ky_sheet.confirmed` | 確定 | version, content_hash, client_confirmed_at, 受付との時間差 |
| `ky_sheet.discarded` | 下書き破棄 | |
| `ky_participant.confirmed` | 参加確認 | method, member_id または guest, selected_item_id, 端末時刻との差 |
| `ky_participant.voided` | 確認の取消 | reason |
| `ky_join.succeeded` / `ky_join.failed` | 参加コード | site_member を自動追加したか（失敗はレート制限の集計にも使う） |
| `near_miss.created` | ヒヤリハット受信 | category, 写真枚数（本文は入れない） |
| `site_emergency_info.updated` | 緊急連絡先の更新 | 変更前後 |
| `membership.created` / `.updated` / `.suspended` | 名簿の変更 | 変更前後（ロール・状態） |
| `site_member.added` / `.removed` | 担当現場の変更 | added_via |
| `invite.created` / `.revoked` / `.used` | 招待 | kind, expires_at, max_uses（トークンは入れない） |
| `device.registered` / `device.revoked` | 端末の登録・取消 | device_id, label, invite_id |
| `auth.pin_login_succeeded` / `auth.pin_locked` / `auth.pin_unlocked` | PIN 認証 | device_id（失敗の詳細は auth_login_attempts） |
| `tenant.settings_updated` | AI の ON/OFF など | 変更前後 |
| `ai.requested` / `ai_suggestion.decided` | AI 提案（Phase 4） | request_id, 件数, 採否 |
| `ky_sheet.pdf_exported` | PDF 出力 | version, content_hash |

### 6.4 MVP で採用しないもの

- 監査ログのハッシュチェーン（前の行のハッシュを次の行に含める方式）は MVP では採用しない。Phase 5 のセキュリティレビューで必要性を判断する。

---

## 7. オフライン同期（DB 側の仕組み）

送信側（outbox）の約束は API.md §7。ここでは DB 側の仕組みだけを書く。

### 7.1 ID の発行

- 端末で作る行（ky_sheets, ky_items, ky_participants, ky_participant_voids, near_miss_reports, attachments）は、端末が `crypto.randomUUID()` で ID を発行し、それを主キーにする。オフラインでも行同士の参照（項目→シート、写真→レポート）を組み立てられる。
- 送信操作ごとに `op_id`（UUID）も発行する。op_id は送信キューに入れたときに決め、再送でも変えない。

### 7.2 操作ごとの冪等性

| 操作 | 経路 | 重複受信時の挙動 |
|---|---|---|
| ヒヤリハット作成 | 直接 INSERT（`ON CONFLICT (id) DO NOTHING`、戻り値なし） | 同じ id の行があれば何もしない（成功扱い） |
| 写真メタデータ作成 | 直接 INSERT（同上） | 同上 |
| 写真・署名ファイル | Storage アップロード（上書きなし） | 同じパスがあれば「既に存在」エラー → 成功扱い（パスは端末発行の ID を含み、衝突は自分の再送しかありえない） |
| KY 下書き保存・確定・破棄、参加確認・取消 | RPC（`p_op_id` 付き） | `sync_receipts` に op_id があれば、処理せず前回の結果を返す |

注：Postgres では、`ON CONFLICT DO NOTHING` で衝突判定の制約を指定すると、挿入しようとした行が **SELECT ポリシーも満たす必要がある**（満たさないとエラー）（出典：https://www.postgresql.org/docs/current/sql-createpolicy.html ）。ヒヤリハットと写真は「本人が読める」ポリシーがあるので満たす。【要検証】supabase-js の `upsert(..., { onConflict: 'id', ignoreDuplicates: true })` と RLS の組み合わせを Phase 2 の自動テストで確認する。

### 7.3 sync_receipts の扱い

- RPC の実装は最初に `select result from sync_receipts where op_id = p_op_id and user_id = auth.uid()` を引き、あれば即座にそれを返す。
- なければ本体を処理し、**同じトランザクションで** `sync_receipts` に結果を保存する。応答が端末に届かず再送されても、二重に処理しない。
- 業務ルール違反（確定条件を満たさないなど）は例外として返し、トランザクションごと巻き戻すので受領記録は残らない。同じ内容で再送しても同じエラーになる（決定的）。端末は再送をやめ、利用者に理由を表示する（API.md §7.4）。
- 同じ op_id が別ユーザーから届いた場合は `SYNC_OP_ID_CONFLICT` で拒否する。
- 保存期間は 90日以上とし、それより古い受領記録は定期削除してよい（監査ログではないため）。端末は 90日を超えて未送信の操作を自動再送せず、利用者に確認する。

### 7.4 競合の扱い

| 対象 | 方針 |
|---|---|
| KY 下書き | 編集できるのは作成者本人だけ（ARCHITECTURE.md §8）。同じ人が2台で編集した場合は、`client_updated_at` が新しい方を採用（後勝ち）。古い保存は `KY_DRAFT_STALE` で拒否し、端末は自分の内容を「競合」として残して利用者に選ばせる |
| KY 確定 | `p_expected_draft_revision` が一致しなければ `KY_DRAFT_CHANGED`。見ていない内容を確定させない |
| 確定済みシート | 変更不可。修正は新しい版 |
| 参加確認 | 追記のみ。同じ人・同じ版で有効な確認が既にあれば2件目は `PARTICIPANT_ALREADY_CONFIRMED`（端末は「確認済み」と表示）。取消後の再確認は可 |
| 緊急連絡先 | `revision` による楽観ロック。古い版からの更新は拒否し、最新を読み直させる |

### 7.5 端末から見えないものを表示するための device_sync_status

- 端末は同期処理のたびに `report_sync_status` RPC で、未送信件数・最も古い未送信の時刻・最終送信完了時刻を申告する（オンライン時のみ届く）。
- ダッシュボードは「この現場のメンバーの端末で、最後の申告時点に未送信 n 件（○月○日 ○:○○ 時点）」と表示する。申告が一度もない、または古い場合も、その事実を表示する。

---

## 8. 作業員認証（招待QR＋社員ID／PIN）の実現案

### 8.1 要件と前提

- 作業員はメールアドレスを持たない前提。SMS は次フェーズ（D-006）。
- 初回は**招待QR**で端末を登録し、本人が PIN を設定する。社員ID は名簿と本人を結びつける識別子として使う。
- 現場でのログインし直しを極力減らす。
- PIN は短いので総当たり対策が必須。SECURITY.md §3.3 は「PIN は招待QRで登録済みの端末からだけ受け付ける」方式を推奨している（NIST SP 800-63B-4 の考え方。端末に結びつけると、総当たりと「わざと失敗させて他人をロックする妨害」の両方を防ぎやすい）。本書もこれを推奨案とする。
- iOS では、ホーム画面に追加したアプリと Safari は保存データを共有しない（SCREENS.md §3.4 の注記）。端末の登録は**ホーム画面のアプリの中で**行う必要がある。

### 8.2 推奨案 A：Auth ユーザー＋サーバでのセッション発行＋登録済み端末

**考え方**：Supabase Auth はメールか電話番号を持つユーザーを前提にしている。作業員には、受信しないダミーのメールアドレス（自社管理ドメインのサブドメイン、例 `<ランダムUUID>@workers.<自社ドメイン>`）を持つ Auth ユーザーを作る。PIN は Supabase Auth のパスワードにはせず、`pin_credentials` で検証する。検証に成功したら、サーバ（Route Handler、secret key＝service_role）が管理 API でそのユーザーのセッションを発行して端末に渡す。端末には登録時に作った秘密値（`device_secret`）を保存し、PIN はこの秘密値と一緒でなければ受け付けない。

**初回登録（有効化）の流れ**：

1. **招待の準備**
   - 個人招待：管理者（または担当現場の職長）が名簿に作業員を追加し（`memberships`：氏名、社員ID、role = worker、user_id = NULL）、`create_invite(kind = 'personal')` で招待を発行する。
   - 現場招待【PM判断】：管理者または職長が `create_invite(kind = 'site', max_uses)` で現場ごとの招待を発行する。
   - QR の中身は `https://<アプリ>/join#t=<トークン>`。トークンを URL のフラグメント（`#` 以降）に入れるのは、サーバのアクセスログや Referer に残さないため。トークン本体は発行時に一度だけ画面に出し、DB にはハッシュだけを保存する。
2. **QR を読む**：作業員はホーム画面に追加したアプリを開き、アプリ内の QR 読み取り（SCREENS.md CM-06）で招待QR を読む。端末のカメラで読んで Safari で開いた場合は、ホーム画面への追加を案内し、アプリから読み直してもらう。
3. **確認**：`POST /api/auth/invite-preview` で会社名と（個人招待なら）本人の氏名を表示し、本人に確かめてもらう。
4. **入力**：PIN を2回入力する。現場招待のときは氏名と社員ID も入力する。端末は256ビットの乱数 `device_secret` を作って IndexedDB に保存する。
5. **登録**：`POST /api/auth/worker-activate` が次を1つの処理として行う。
   - 招待を検証（存在、未取消、期限内、使用回数、対象者が有効）
   - 現場招待なら、名簿（role = worker）と現場の担当（site_members）を作る。社員ID が既存の人と重複すれば拒否する（他人になりすませない）
   - `auth.admin.createUser({ email: ダミー, email_confirm: true })` で Auth ユーザーを作る（パスワードなし、メール送信なし）。**再登録（個人招待で既に Auth ユーザーがある人）のときも新しい Auth ユーザーを作り**、`memberships.user_id` を付け替え、古い Auth ユーザーは削除し、古い端末は `registered_devices.revoked_at` で取り消す。RLS は `memberships.user_id` で判定するので、紛失した端末に残ったセッションは付け替えた時点でデータにアクセスできなくなる
   - PIN のハッシュを `pin_credentials` に、`device_secret` のハッシュを `registered_devices` に保存。招待の `use_count` を増やし、監査ログを書く
   - セッション発行：`auth.admin.generateLink({ type: 'magiclink', email: ダミー })` の戻り値に含まれるハッシュ化トークンを、サーバ側で `auth.verifyOtp({ token_hash, type })` に渡してセッション（access_token、refresh_token）を得る。メールは送信しない
   - 端末にセッションと `device_id` を返す（`Cache-Control: no-store`）。端末は `supabase.auth.setSession()` で保存する

**通常の利用**：Supabase の既定では、セッションはサインアウトするまで無期限で、リフレッシュトークンに期限はない（出典：https://supabase.com/docs/guides/auth/sessions ）。毎朝ログインする必要はない。画面ロック（SECURITY.md §4）は端末内の処理。期限付きセッションや無操作タイムアウトをサーバで強制するのは Pro プラン以上の機能（同出典）。

**PIN でのログインし直し（登録済み端末のみ）**：セッションが失われたとき（リフレッシュの失敗、管理者による失効など）は、`POST /api/auth/pin-login` に `device_id`・`device_secret`・PIN を送る。secret key 専用の DB 関数 `private.verify_pin_login()` が、端末の有効性（秘密値のハッシュ一致・未取消）、ロック状態、PIN の照合、失敗回数の更新を**1トランザクションで**行う。成功したら有効化と同じ方法でセッションを発行する。端末の秘密値を持たない人は PIN を試せない。

**端末の変更・データ消失・紛失**：職長か管理者が個人招待を再発行し、新しい端末で登録し直す（上記5の再登録）。紛失時は、端末の取消に加えて、必要なら管理者が利用者を停止（`status = 'suspended'`）する。停止は RLS により即座に効く。

**参考にした公式情報**：
- 管理 API の generateLink は「独自のメール送信のためにリンクと OTP を生成する」機能（https://supabase.com/docs/reference/javascript/auth-admin-generatelink ）
- token_hash を verifyOtp に渡すとセッションが応答本文で返り、サーバ側で受け取れる（https://supabase.com/docs/guides/auth/auth-email-templates 、https://supabase.com/docs/reference/javascript/auth-verifyotp ）

**【要検証】（Phase 0 のスパイクで確認する）**：
1. `generateLink` の戻り値に `properties.hashed_token` が含まれ、それを `verifyOtp` に渡したときの `type` の値（`magiclink` か `email` か）。公式リファレンスに戻り値の項目が明記されていない
2. ダミーメールのドメインで createUser・generateLink がエラーにならず、メールも送信されないこと（自社ドメインのサブドメインで MX なしを想定）
3. **レート制限**：Supabase Auth の `/auth/v1/verify` は IP ごとに5分あたり30リクエスト（出典：https://supabase.com/docs/guides/auth/rate-limits ）。サーバから verifyOtp を呼ぶと、全員分がサーバの IP から来たものとして数えられる可能性がある。朝礼前に30人が一斉に登録すると制限にかかる恐れがある。制限値はダッシュボードで変更できる（同出典）が、サーバからの呼び出しの数え方と適切な値を確認する
4. Route Handler から返したセッションを PWA の supabase-js（localStorage 保存）に `setSession` で渡し、その後の自動リフレッシュが続くこと（iOS のホーム画面アプリを含む）
5. 「新規サインアップを無効化」した設定でも、管理 API の createUser・generateLink が使えること（公開のサインアップ口は閉じる）
6. 古い Auth ユーザーを削除したとき、その端末の既存セッションがどうなるか（RLS で遮断されることは設計上確実だが、Auth 側の挙動も確認）
7. pgcrypto が有効で `crypt()`・`gen_salt('bf')`・`gen_random_bytes()` が使えること（使えなければ Node.js 標準の `crypto.scrypt`・`crypto.randomBytes` で代替。追加パッケージは不要）
8. iOS のホーム画面アプリ内で、カメラを使った QR 読み取りが動くこと（SCREENS.md §3.4。JavaScript のライブラリが必要）

### 8.3 案 B：会社コード＋社員ID＋PIN で、どの端末からでもログイン

- REQUIREMENTS.md の「ID/PIN」の文言に最も近いが、短い PIN をどこからでも試せるため SECURITY.md §3.3 は推奨していない。
- 採用する場合は、IP ごとの制限を厳しくし、エラー表示で社員ID の存在を明かさず、ロック妨害への対策（例：一定時間で自動解除）を別途設計する。残り試行回数の表示（SCREENS.md CM-03）は、社員ID の存在を明かすので見直しが必要。
- DB は同じ表のまま対応できる（登録済み端末の確認を省き、`tenants.login_code` と `memberships.employee_code` で本人を特定する）。

### 8.4 代替案 C：匿名サインイン＋端末の紐づけ

- 端末が `signInAnonymously()` で匿名ユーザーになり、PIN 検証後にサーバがその匿名ユーザーを作業員に紐づける。
- 利点：セッション発行は標準の流れで、サーバでのセッション発行の工夫が要らない。
- 欠点：匿名サインインは IP ごとに1時間あたり30回の制限があり、悪用防止に CAPTCHA が推奨されている。サインアウトやデータ消去で同じ匿名ユーザーには戻れない（出典：https://supabase.com/docs/guides/auth/auth-anonymous ）。現場の同じ回線から朝に一斉に参加すると制限にかかりうる。端末ごとに Auth ユーザーが増え、`memberships.user_id` 1列では表せなくなる。
- 位置づけ：案 A のスパイクで致命的な問題が出た場合の代替。

### 8.5 PIN とロックのルール（SECURITY.md §3.3・§5 の初期案に合わせる）

| 項目 | 案 |
|---|---|
| PIN | 数字6桁以上。【PM判断】桁数（4桁は推奨しない） |
| 弱い PIN の拒否 | 同じ数字の繰り返し（000000）、連番（123456、654321）、社員ID と同じ並び |
| 連続失敗 | 10回でロック。解除は担当現場の職長か管理者（`unlock_pin` RPC）。監査ログに残す |
| 残り試行回数 | 表示する（SCREENS.md CM-03）。登録済み端末からしか試せないため、表示しても総当たりの助けにならない |
| IP ごと | 5分あたり30回程度の失敗で一時拒否（モバイル回線は IP を共有することがあるため緩め）。`auth_login_attempts` で集計 |
| 保存 | PIN は低速ハッシュのみ。ログ・監査ログ・エラーメッセージに PIN を出さない |
| 端末内の PIN 照合 | 画面ロックの解除・共有端末モードの終了はオフラインでも必要なため、端末内に照合用のハッシュを置く（WebCrypto の PBKDF2 など）。盗まれた端末からの総当たりには弱く、強い防御ではない。サーバの `pin_credentials` とは別物。【要確認】Agent 09 と方式を調整 |

### 8.6 管理者・職長の認証

- **管理者**：メールアドレス＋パスワード（Supabase Auth の標準機能）。
- **職長**：【PM判断】
  - (a) SECURITY.md §3.1 の案：メール＋パスワードでログインし、現場では登録済み端末の PIN で画面ロックを解除する。
  - (b) 作業員と同じ招待QR＋PIN。名簿で管理者が role = foreman を付けた人に個人招待を出す（招待で職長になるわけではないので、SECURITY.md §3.2「招待で職長・管理者にはなれない」と矛盾しない）。
  - 小規模の協力会社では職長が業務用メールを持たないことも想定される。DB はどちらにも対応する。
- **メール送信の制約**：Supabase の標準のメール送信機能は、プロジェクトのチームメンバーのアドレスにしか送らず、送信数の制限も厳しく、本番用ではない（出典：https://supabase.com/docs/guides/auth/auth-smtp ）。招待メールやパスワード再設定メールを本番で使うには、外部のメール送信サービスを契約して設定する必要がある。これは外部サービスの利用（有料の可能性あり）なので**ユーザー承認事項**（CLAUDE.md 第9章）。
  - 契約しない場合のパイロット運用案：運用者が管理 API で管理者（と (a) の場合は職長）のアカウントを作り（`email_confirm: true`、メール送信なし）、仮パスワードを別経路で伝える。パスワード忘れも運用者が対応する。

---

## 9. 共有端末での確認（ky_participants.confirmation_method）

### 9.1 流れ

1. その現場の職長（`is_site_foreman`）が自分の端末で、確定済みの KY を開き共有端末モード（SCREENS.md FM-07）に入る。管理者は共有端末モードを使えない（SECURITY.md §3.5）。
2. 画面上部に常に「**共有端末での確認は本人認証ではありません**」と表示する（F-03）。
3. 確認する人が名簿（その現場のメンバー、必要なら会社の作業員一覧から検索）から自分の名前を選ぶ。【PM判断】名簿にいない応援者は氏名を手入力（`guest_name`）。
4. その人が KY の項目から「自分が気をつける危険」を1つ選ぶ。
5. 画面に手書きでサインする。サインは PNG 画像として端末に保存する。
6. 端末は「署名画像のアップロード → `record_participant_confirmation` RPC」の順で送信キューに入れる。オフラインでも記録できる。
7. 名前を選び間違えたときは、職長が `void_participant_confirmation` で取消の記録を追加する（元の記録は消えない。§3.8a）。
8. 共有端末モードの終了には職長の PIN（端末内で照合。§8.5）を求める（SECURITY.md §4、SCREENS.md FM-07）。

### 9.2 記録する内容

| 列 | 共有端末での値 |
|---|---|
| confirmation_method | `shared_device` |
| member_id / guest_name | 選ばれた人（どちらか一方） |
| recorded_by_user_id / recorded_by_member_id | 端末を操作していた職長 |
| signature_attachment_id | 署名画像（必須） |
| device_id | 職長の端末 |
| client_confirmed_at / confirmed_at | 端末での確認時刻 / サーバ受信時刻 |

### 9.3 表示のルール

- 参加者一覧、ダッシュボード、PDF のすべてで、確認方法を文字とアイコンで区別する（色だけにしない）。
  - 本人端末：「本人の端末で確認」
  - 共有端末：「共有端末で確認（本人認証ではありません）」
- 件数は「本人端末 n 人／共有端末 m 人」と分けて表示する。
- 取消された確認は消さずに「取消（理由）」と表示する。
- 【要確認】共有端末での確認記録・手書きサインが現場ルール上の記録として認められるか（REQUIREMENTS.md §6、SAFETY.md §6-5）。

### 9.4 本人端末での確認とオフラインの制約

- 本人端末で確認するには、その KY の内容が本人の端末にある必要がある。参加コード（`join_ky_sheet_by_code`）はオンラインでしか使えないので、**参加の時点で一度は通信が必要**になる。参加後に圏外になった場合の確認操作は、送信キューに入るので問題ない。
- 職長がオフラインで確定したシートはサーバにまだ無いため、作業員は参加できない。このときは「KYシートを読み込めません」と表示し、共有端末モードへ案内する（SCREENS.md §3.4 の3と同じ扱い）。
- 朝礼の場所が圏外なら、共有端末での確認を使う。【PM判断】ヒアリング（電波状況）の結果次第で、本人端末の事前参加（前日や事務所での参加）を検討する。

---

## 10. Storage

### 10.1 バケット

| バケット | 公開 | 用途 | 容量上限（バケット設定） | 許可する形式 |
|---|---|---|---|---|
| `near-miss-photos` | 非公開 | ヒヤリハットの写真 | 1ファイル 5MB【要確認】 | image/jpeg, image/webp |
| `ky-signatures` | 非公開 | 共有端末での手書きサイン | 1ファイル 1MB | image/png |

- バケットごとに容量上限と許可する形式を設定できる（出典：https://supabase.com/docs/guides/storage/uploads/file-limits ）。無料プランの全体上限は 50MB。
- 写真は端末で長辺 1920px 程度に縮小し、再エンコードしてから送る（§10.4）。

### 10.2 パスの規約

| バケット | パス |
|---|---|
| near-miss-photos | `{tenant_id}/{near_miss_report_id}/{attachment_id}.jpg`（webp なら .webp） |
| ky-signatures | `{tenant_id}/{ky_sheet_id}/{participant_id}.png` |

- 先頭は必ず `tenant_id`。ID はすべて端末発行の UUID で、ファイル名に個人名や日付を入れない。
- アップロードは上書きなし（upsert しない）。上書きには SELECT と UPDATE の権限も必要になるため、与えない（出典：https://supabase.com/docs/guides/storage/security/access-control ）。

### 10.3 Storage の RLS（storage.objects）

擬似コード（未検証）：

```sql
-- 写真のアップロード：自分が報告したヒヤリハットのフォルダだけ
create policy near_miss_photos_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'near-miss-photos'
    and exists (
      select 1 from public.near_miss_reports r
      where r.id = private.try_uuid((storage.foldername(objects.name))[2])
        and r.tenant_id = private.try_uuid((storage.foldername(objects.name))[1])
        and r.reported_by_user_id = (select auth.uid())
    )
  );

-- 写真の閲覧：対応する attachments 行が見える人だけ（attachments の RLS が効く）
create policy near_miss_photos_select on storage.objects
  for select to authenticated
  using (
    bucket_id = 'near-miss-photos'
    and exists (
      select 1 from public.attachments a
      where a.storage_bucket = objects.bucket_id
        and a.storage_path = objects.name
    )
  );

-- 署名のアップロード：その現場の職長（共有端末モードを操作する人）が、確定済みシートのフォルダにだけ
create policy ky_signatures_insert on storage.objects
  for insert to authenticated
  with check (
    bucket_id = 'ky-signatures'
    and exists (
      select 1 from public.ky_sheets s
      where s.id = private.try_uuid((storage.foldername(objects.name))[2])
        and s.tenant_id = private.try_uuid((storage.foldername(objects.name))[1])
        and s.status = 'confirmed'
        and private.is_site_foreman(s.site_id)
    )
  );
-- 署名の閲覧は写真と同様に attachments 経由。UPDATE・DELETE のポリシーは作らない。
```

- `storage.foldername()` は Storage の補助関数（出典：上記 access-control のページ）。
- 不正な UUID 文字列でエラーにならないよう `private.try_uuid()` を通す。
- 写真のアップロードは「ヒヤリハットの行がサーバに届いた後」でないと通らない。送信キューの順序で保証する（API.md §7.2）。
- 【要検証】Storage の一覧表示（list）を SELECT ポリシーでどこまで許すか。公式は操作別に制御する補助関数（`storage.allow_only_operation()` など）を案内している（同出典）。MVP では一覧表示を使わず、表示は attachments から得たパスで署名付き URL を作る。

### 10.4 EXIF（位置情報）の除去

- 端末で画像を canvas に描き直して JPEG/WebP に再エンコードし、EXIF を含まない画像を作る（F-04）。`attachments.exif_stripped` は**端末の申告**で、サーバは画像の中身を検査しない。
- 【要検証】iOS Safari・Android Chrome で、描き直した画像に位置情報が残らないこと（Phase 2 の実機テストで、送信後のファイルを取り出して確認）。
- 【PM判断】サーバ側でも検査するか（Route Handler 経由のアップロードにする必要があり、オフライン送信の作りが複雑になる。MVP では端末処理＋テストで担保する案）。

### 10.5 表示と保存期間

- 表示は短時間（60〜300秒）の署名付き URL で行う。URL を他人に渡すと期限まで見られる点は許容する。
- 写真・署名は削除しない（不変）。保存期間と削除手順は【要確認】（記録の保存期間の法令確認、SAFETY.md §6-3 と合わせて）。

---

## 11. ダッシュボードと F-05 のための読み取り

### 11.1 dashboard_site_status(p_work_date date)

- `SECURITY INVOKER` の SQL 関数（RLS がそのまま効く）。admin が呼ぶと自テナントの全現場、foreman が呼ぶと担当現場だけが返る。
- 1行＝1現場。返す列：

| 列 | 内容 |
|---|---|
| site_id, site_name | |
| ky_status | `none`（未作成）/ `draft`（作成中）/ `confirmed`（確定）。複数シートがあれば、確定が1つでもあれば confirmed |
| latest_confirmed_at | 最新の確定受付時刻 |
| participants_own_device / participants_shared_device | 最新版への確認人数（取消を除く） |
| last_server_update_at | その現場の KY・確認・ヒヤリハットのうち、サーバが最後に受け付けた時刻 |
| devices_with_pending | 現場メンバーの端末のうち、最後の申告で未送信が1件以上あった台数 |
| oldest_pending_report_at | それらの申告のうち最も古い申告時刻 |

- 画面は「未作成」を「危険なし」や「問題なし」と表示しない。`devices_with_pending > 0` なら「未同期のデータがある可能性があります（○:○○ 時点の申告）」と表示する。

### 11.2 F-05：KY 作成時の直近ヒヤリハット

- 直接 SELECT（RLS が効く）：同じ `site_id`、`ky_template_id` がシートの `template_ids` のいずれか、直近30日、新しい順に最大5件。インデックス `(tenant_id, site_id, ky_template_id, created_at DESC)` を使う。【要確認】期間と件数
- 該当なしのときは「該当するヒヤリハットはありません（危険がないという意味ではありません）」と表示する。
- 職長の端末はオフラインに備えて、担当現場の直近ヒヤリハットをキャッシュし、取得時刻を表示する。

---

## 12. 未検証・判断事項のまとめ

### 【要検証】（スパイク・自動テストで確認）

| # | 内容 | 時期 |
|---|---|---|
| V-1 | 作業員認証案 A：generateLink の戻り値（hashed_token）と verifyOtp の type、ダミーメールの扱い、setSession 後のリフレッシュ（§8.2） | Phase 0 スパイク |
| V-2 | Auth の verify エンドポイントのレート制限（IP ごと5分30回）がサーバからの呼び出しにどう効くか、朝の一斉有効化に耐えるか（§8.2） | Phase 0 スパイク |
| V-3 | サインアップ無効化の設定で管理 API が使えること | Phase 0 スパイク |
| V-4 | pgcrypto の有無（PIN ハッシュ・乱数） | Phase 1 開始時 |
| V-5 | 新規関数の既定 EXECUTE 権限と、private スキーマ関数のポリシー内利用（§4.2） | Phase 1 |
| V-6 | `ON CONFLICT DO NOTHING`（ignoreDuplicates）と RLS の組み合わせ（§7.2） | Phase 2 |
| V-7 | Storage の重複アップロード時のエラー形式（成功扱いにする判定） | Phase 2 |
| V-8 | 端末での EXIF 除去（iOS・Android 実機）（§10.4） | Phase 2 |
| V-9 | `jsonb::text` によるハッシュの安定性（§5.4） | Phase 1（テスト）、メジャーバージョンアップ時 |
| V-10 | iOS のホーム画面アプリ内での QR 読み取りと、そこからの端末登録（§8.2） | Phase 0 スパイク |

### 【PM判断】

| # | 内容 |
|---|---|
| P-1 | 職長の認証方式（SECURITY.md 案のメール＋パスワード＋端末 PIN／作業員と同じ招待QR＋PIN）（§8.6） |
| P-2 | 本番のメール送信サービス（外部契約・ユーザー承認事項）。契約しない場合は運用者対応（§8.6） |
| P-3 | PIN の桁数（6桁以上を推奨）（§8.5） |
| P-4 | 名簿にいない応援者の共有端末での確認（guest_name）を認めるか（§3.8、§9） |
| P-5 | 事後記入（確定時刻の日付が作業日と違う）を拒否するか、受け付けて表示するか（§5.5） |
| P-6 | 「今日固有の危険」にヒヤリハット由来の項目を数えてよいか（§3.7） |
| P-7 | ヒヤリハットの匿名報告（R-09）と、不適切投稿の削除手順（§3.9） |
| P-8 | 招待QR を職長も発行できるか（現案は SECURITY.md に合わせて「担当現場は可」） |
| P-9 | AI 送信本文（input_payload）の保存期間（§3.18） |
| P-10 | 写真の EXIF をサーバでも検査するか（§10.4） |
| P-11 | 初回登録の招待方式：個人招待（名簿に事前登録、1人1回）／現場招待（SECURITY.md 案、複数回・本人が氏名と社員ID を入力し職長が事後に確認）。両方を持つことも可能（§3.12） |
| P-12 | PIN を登録済み端末からだけ受け付ける（推奨案 A、SECURITY.md 推奨）か、会社コード＋社員ID＋PIN でどこからでも受け付ける（案 B）か（§8.2、§8.3）。A では端末を替えるたびに職長の再招待が必要 |

### 【要確認】（数値・規約・現場ルール）

- 招待の有効期限（24時間案。SECURITY.md の初期案）と現場招待の使用回数上限、写真の枚数・容量、ヒヤリハット区分、F-05 の期間・件数、AI の月間上限の既定値
- 記録（KY・写真・署名・監査ログ）の保存期間（法令・会社ルール）
- 共有端末での確認記録・手書きサインの記録としての有効性（現場・法務）
