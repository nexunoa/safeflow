# ARCHITECTURE.md — 技術設計（概略）

- 版：**v0.3（2026-12-18、スパイク反映）**。技術スパイク②③の結果（docs/spikes/SPIKE_AUTH_RLS.md）と PM 判断 D-052〜D-056 を反映した（§4.1、§4.2、§8）。v0.2 は v0.1 の Supabase 構成を、D-041（ユーザー承認）により **Neon ＋ Better Auth ＋ Vercel Blob** に変更したもの
- 作成：Agent 04（アーキテクト）。状態：**設計のみ。本実装なし・Neon 環境未構築**。ロール・RLS・認証の成立性はスパイクの使い捨てのコードで、ローカルの PostgreSQL 16 に対して確かめた（Neon・Next.js のサーバ上・iOS 実機では未確認）
- 料金は USD・税別、2026-12 時点の公開情報。確認できない点は【要確認】、試して確かめる点は【要検証】、推定は【試算】【推測】
- 詳細：DATABASE.md v0.3（テーブル・RLS・認証）、API.md v0.3（Route Handler・同期 API）、DB_PLATFORM_EVALUATION.md（比較）、docs/spikes/SPIKE_AUTH_RLS.md（スパイク②③）

---

## 1. 結論

- 構成：Next.js / TypeScript、Tailwind CSS、shadcn/ui、**Neon Postgres**（Vercel Marketplace 経由）、**Drizzle ORM ＋ node-postgres**、**Better Auth**、**Vercel Blob（非公開ストア）**、Vercel（Pro。Functions は sin1）、Vitest / Playwright。
- **ブラウザは DB に直接触れない**。すべて Next.js の Route Handler / Server Action を通る（D-041-2）。テナント分離は「アプリのラッパー ＋ DB の RLS」の二重にする（D-041-3）。
- **ネイティブアプリではなく PWA で足りる**（D-005）。ただし iOS では「Background Sync が使えない」「保存データが消える可能性がある」「ホーム画面のアプリと Safari でデータが共有されない」を前提に作る。
- 最大の技術リスクは iOS でのオフライン動作と、iOS のホーム画面アプリで Cookie のセッションが保たれるか。Phase 0 で試作（スパイク）して早めに検証する。スパイク②③（作業員ログイン・テナント分離）はローカルで成立したが、**iOS 実機と Neon 実環境での確認は未実施**で、Phase 1 着手の条件とする（TASKS.md）。

### 1.1 Supabase から変更した理由（D-041）

CLAUDE.md 第7章は Supabase を候補に挙げているが、アーキテクトが要件に基づいて評価し（DB_PLATFORM_EVALUATION.md）、ユーザーの承認を得て変更した。

| 理由 | 内容 |
|---|---|
| 作業員の認証 | 作業員の「招待QR で登録した端末＋PIN」（D-011、D-040）は Supabase Auth の標準外で、ダミーのメールアドレス、管理 API でのセッション発行、IP ごとのレート制限への対処など、検証が必要な工夫が重なっていた。Better Auth は独自プラグインが公式の拡張点で、素直に実装できる（出典：https://better-auth.com/docs/concepts/plugins ） |
| テナント分離 | ブラウザから DB に直結せず、サーバだけが DB に接続する構成にできる。RLS は二重目の防御になる |
| バックアップ | Neon の有料プランは最大7日以内の任意の時点に戻せる（$0.20/GB月）。無料プランでも1週間未使用での一時停止がない（出典：https://neon.com/pricing ） |
| 契約 | ユーザーは Vercel Pro を契約済みで、Neon・Blob の請求が Vercel にまとまる |

引き換えに受け入れたこと：

- Neon に東京リージョンがなく、DB はシンガポールに置く（§2.1、§8）。
- 認証を自社のコードで持つ（Better Auth の組み込み）。セキュリティ担当（Agent 09）のレビューを必須にする。
- 読み取りもサーバの API を書く必要があり、工数が増える（+3〜5日【推測】）。

---

## 2. 構成

```
[PWA（Next.js のクライアント。ホーム画面に追加して使う）]
  ├ IndexedDB：下書き・送信キュー（outbox）・写真と署名の画像・保存した読み取りデータ
  ├ Service Worker：アプリ本体のキャッシュ
  │
  │ HTTPS（Better Auth の Cookie セッション）
  ▼
[Vercel Functions（sin1）：Next.js Route Handler / Server Action]
  ├ Better Auth（/api/auth/*）… 職長・管理者：メール＋パスワード
  │                              作業員：独自プラグイン（招待QR で端末登録＋PIN）
  │     └ 認証専用の node-postgres プール（auth_user ロール。Better Auth 内蔵のアダプタ。
  │        Better Auth の表と認証関数だけ。D-045、D-055）
  ├ 同期 API（POST /api/sync）・読み取り API・管理 API
  │     └ サービス層 → withTenantTx(userId, fn)（トランザクションごとに app.user_id / app.tenant_id を設定。D-054）
  │            └ Drizzle ＋ node-postgres プール（app_user ロール、プーラー経由）
  │                   ▼
  │            [Neon Postgres（aws-ap-southeast-1・シンガポール）] … 全業務テーブルで RLS
  ├ アップロード URL の発行（権限を確認してから）
  │            ─→ [Vercel Blob 非公開ストア（hnd1・東京）] ← 端末が署名付き URL で直接 PUT
  │                   写真・署名の表示はサーバ経由（権限を確認してから取り出す）
  └ AI 提案（F-10。法務確認の記録後、会社設定が ON のときだけ）
               ─→ LLM API（APIキーはサーバの環境変数だけ）

マイグレーション：所有者ロールで直接接続（CI・開発者の端末から実行。アプリの実行環境には置かない）
```

### 2.1 リージョン

| 要素 | 置き場所 | 理由・出典 |
|---|---|---|
| Neon Postgres | `aws-ap-southeast-1`（シンガポール） | Neon に東京リージョンはなく、アジアではシンガポールが最寄り。**リージョンは作成時に決まり、後から変えられない**（出典：https://neon.com/docs/introduction/regions ） |
| Vercel Functions | `sin1`（シンガポール） | DB と同じ場所に置き、1回の API で何度も DB と往復しても遅くならないようにする。新しいプロジェクトの既定は `iad1`（米国東部）なので、`vercel.json` の `regions` かプロジェクト設定で `sin1` を指定する（出典：https://vercel.com/docs/functions/configuring-functions/region ） |
| Vercel Blob | `hnd1`（東京）（D-041-5） | 写真は端末から直接アップロードするため、利用者に近い東京に置く。リージョンはストアの作成時に選ぶ（出典：https://vercel.com/changelog/vercel-blob-now-available-in-all-vercel-regions ） |
| 静的ファイル | Vercel の CDN | 利用者に近い拠点から配信される |

- 日本の端末から見ると、API は1往復ごとにシンガポールまで届く。数十ミリ秒程度の遅れは許容できる見込み【推測】。Phase 0 のスパイクで実測する。
- 写真・署名の表示はサーバ（sin1）が Blob（hnd1）から取り出して返すため、往復が増える。画像は小さく件数も少ないため MVP では許容する【推測】。

### 2.2 接続と秘密情報

| 環境変数（例） | 中身 | 置く場所 |
|---|---|---|
| `DATABASE_URL_APP` | `app_user` のプーラー経由の接続文字列 | Vercel（本番・プレビュー）、開発 |
| `DATABASE_URL_AUTH` | `auth_user`（Better Auth 専用。D-045）のプーラー経由の接続文字列 | Vercel（本番・プレビュー）、開発 |
| `DATABASE_URL_UNPOOLED`（所有者） | マイグレーション用の直接接続 | CI と開発者の端末だけ。**アプリの実行環境に置かない**（RLS に FORCE を付けないため、所有者での誤接続への備えの一つ。D-052）。Vercel 連携が自動で入れる変数を外す手順は D-057（T0-17） |
| `BETTER_AUTH_SECRET` | Better Auth の署名鍵 | Vercel、開発 |
| Blob の認証 | Vercel の OIDC（既定）。必要な場合だけ読み書き用トークン | Vercel |
| AI の APIキー | Phase 4 で F-10 を ON にする場合だけ | Vercel |
| IP の HMAC 鍵 | 試行記録で IP を生で保存しないため（DATABASE.md §3.14） | Vercel |

- `NEXT_PUBLIC_` を付けない。秘密を読むモジュールは `server-only` を import する。詳細は SECURITY.md（Agent 09）と Agent 11。
- Vercel のネイティブ連携は `DATABASE_URL`（プーラー経由）・`DATABASE_URL_UNPOOLED`（直接）などを自動で設定する（出典：https://neon.com/docs/guides/vercel-native-integration ）。これらは所有者ロール `neondb_owner`（BYPASSRLS あり）のものだと確認した（2026-12-20、SPIKE_NEON.md C1）。アプリのコードは `app_user`・`auth_user` 用の変数だけを使い、連携の接続は Phase 1 で外す（D-057）。Neon は PostgreSQL 18（D-058）。

---

## 3. オフライン設計（PWA）

| 事実 | 出典 |
|---|---|
| Background Sync は Chrome 系のみ。iOS Safari・Firefox は非対応 | https://caniuse.com/background-sync |
| iOS の Service Worker・IndexedDB は対応済み。Web Push はホーム画面追加時のみ（iOS 16.4〜） | https://firt.dev/notes/pwa-ios/ |
| Safari 17 以降、保存データはベストエフォートで、容量逼迫や未使用時に削除されうる。`navigator.storage.persist()` で永続化を要求できる | https://webkit.org/?p=14403 |
| iOS ではホーム画面に追加したアプリと Safari は保存データを共有しない | https://bugs.webkit.org/show_bug.cgi?id=181849 （SCREENS.md §3.5） |

設計方針：

- **送信キュー（outbox）方式**。ID は端末で UUID を発行し、操作ごとの `op_id` と合わせて、サーバは重複して受け取っても1回分だけ反映する。送信先は `POST /api/sync`（複数の操作をまとめて送り、操作ごとに結果を返す。API.md §8）。依存する操作の順序は端末が守り、サーバも確認する（D-041-6）。
- **写真・署名**：端末がサーバに「アップロード URL の発行」を求め、サーバが権限を確認してから、そのパスだけに書ける短期の署名付き URL を返す。端末は Blob に直接 PUT し、送信キューの次の操作で登録する。署名のアップロードはシートの確定がサーバに届いた後に行う（API.md §8.2）。
- 送信タイミング：起動時、画面が前面に戻ったとき、オンライン復帰時、手動の「今すぐ送信」、送信が1件成功した直後。
- 「未送信 n件」「最終同期時刻」を常時表示し、未送信が30分続いたら警告する（D-039）。
- 恒久エラーで送れない操作は、確認のうえ破棄でき、破棄はサーバの監査ログに残る（D-039）。未送信があるとログアウトできない（D-012）。
- 読み取りデータは端末に保存し、取得時刻を表示する。緊急連絡先の住所・搬送先・手順・現場の代表番号はログアウトしても消さない（個人の携帯番号だけ消す。D-029）。
- セッションは Cookie。オフラインでは最後に確認できた利用者情報で画面を出し、サーバでの判定は送信時に行う。送信時に 401 なら送信キューを消さずにログインし直しを促す（DATABASE.md §8.7）。
- 導入時にホーム画面への追加を必須手順にする。招待の利用（端末登録・パスワード設定）もホーム画面のアプリの中で行う。
- 実機で問題が出た場合の代替：Capacitor でネイティブアプリ化（コードの再利用が可能）。

---

## 4. テナント分離と認証

### 4.1 テナント分離（D-041-3）

- 業務テーブルはすべて `tenant_id NOT NULL`、全業務テーブルで RLS を有効化する。
- **二重化**：
  1. アプリ：すべての DB アクセスを `withTenantTx` に通す。リクエストごとのトランザクションで `set_config('app.user_id', …, true)` と `set_config('app.tenant_id', …, true)` を設定する。利用者 ID は Better Auth のセッションから、テナント ID は所属から決め、クライアントからは受け取らない。設定できないときは業務クエリを実行せずエラーにする（D-047）。
  2. DB：アプリは所有者でないロール `app_user`（SQL で作成、BYPASSRLS なし）で接続し、RLS は `current_setting('app.user_id')` などで判定する。値が未設定なら0件・書き込み拒否（D-047）。Better Auth は別のロール `auth_user` で接続し、`app_user` は認証の表に触れない（D-045）。マイグレーションは別の所有者ロールで行う。
- **`withTenantTx(userId, fn)`**：引数は利用者 ID と処理だけで、テナントは同じトランザクション内で有効な所属から引く（D-054）。スパイクは `tenantId` も受け取る3引数で検証した（本実装は D-054）。
- **RLS の構成（D-052）**：業務テーブルと SECURITY DEFINER 関数はマイグレーション用の所有者ロールが所有し、RLS は `ENABLE` のみで **FORCE は付けない**。SECURITY DEFINER 関数（確定、PIN のロック解除、セッションの失効、認証関数など）は RLS の外で動く前提で、関数の中でテナントと対象（自社の人・自社の行か）を必ず絞り込む。理由：FORCE の効果は所有者の BYPASSRLS の有無で「関数から必要な行が0件」か「無効」に分かれ、Neon の `neondb_owner` の属性に結果が左右されるため（スパイク A3）。所有者での誤接続は、起動時の接続ロールの確認（SECURITY.md §3.4.2、SEC-06）と、所有者の接続文字列を実行環境に置かないこと（§2.2、T0-17）で防ぐ。
- **関数の EXECUTE（D-053）**：既定で PUBLIC に付くため、スキーマを指定しない `ALTER DEFAULT PRIVILEGES … REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC` と `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA private FROM PUBLIC` で取り消す（DATABASE.md §4.1）。
- **Drizzle の定義の規約（D-056）**：Drizzle の INSERT は指定しない列も `default` として列挙するため、列単位の権限を使う表（`ky_sheets` の INSERT、`registered_devices` の SELECT など）は、許可した列だけの書き込み用・読み取り用の定義を別に持つ（DATABASE.md §4.5）。
- 権限の要点：管理者は全現場で職長の権限を兼ねる（D-046）。職長は担当現場の作業員の端末登録の解除・招待の再発行ができる（D-049）。詳細は DATABASE.md §4.4、SECURITY.md §3.5。
- Neon のプーラーはトランザクションモードの PgBouncer のため、セッション単位の `SET` は使わず、**トランザクション内だけ有効な設定**だけを使う（出典：https://neon.com/docs/connect/connection-pooling ）。
- KY の確定は DB 関数 `private.confirm_ky_sheet` だけが行える（`app_user` は確定の列を書けない）。確定済みシートの更新はトリガーで拒否する。
- Blob のパスは `{tenant_id}/` で始め、パスはサーバが決める。DB にもパスと ID の一致を確かめる制約を置く。
- CI で「会社Aの利用者が会社Bのデータを読めない・書けない」ことを、Neon のブランチ上で自動テストする（DATABASE.md §4.6）。
- スパイク③の結果：上の構成（`app_user`・`auth_user` のロール、ENABLE のみの RLS、`withTenantTx`、自社の確認を入れた SECURITY DEFINER 関数）は、ローカルの PostgreSQL 16 と node-postgres のプールで成立した。**Neon 固有の点（`neondb_owner` の属性、プーラー経由の `set_config`、連携の `DATABASE_URL` のロール）は未検証**（TASKS.md の Phase 1 着手の条件）。

### 4.2 認証（D-041-4）

| 利用者 | 方式 |
|---|---|
| 管理者・職長 | メール＋パスワード（Better Auth 標準）。アカウントは**管理者の個人招待**で本人がパスワードを設定して作る（D-023、D-040）。パスワードを忘れたら管理者が招待を再発行する |
| 作業員 | 招待QR で端末を登録し、その端末から PIN でログイン（独自プラグイン。D-011、D-040）。PIN は数字6桁以上で、登録済み端末からだけ受け付け、10回の連続失敗でロック（SECURITY.md §3.3.1）。機種変更・紛失時の端末登録の解除と招待の再発行は、担当現場の職長か管理者（D-049） |
| 職長の PIN | 端末内だけの解除用 PIN（画面ロックの解除、共有端末モードの終了）。サーバには保存しない（D-031）。共有端末モードを使う管理者も設定する（D-046） |
| 共有端末で確認する人 | ログインしない。職長（または管理者）のセッションの中で名前を選び手書きサイン。本人認証ではないと画面と記録に明示（F-03） |

- Better Auth のテーブルは Neon に置く。Neon Auth（Vercel 連携で既定で有効になる「Managed Better Auth」。出典：https://neon.com/docs/guides/vercel-native-integration ）は独自プラグインが使えないため使わない。無効化できるかは【要確認】（D-041-1）。
- **接続（D-055）**：Better Auth には `auth_user` の node-postgres プールを渡し、Better Auth 内蔵のアダプタ（Kysely）で動かす。Drizzle アダプタは使わず、認証の表は業務の Drizzle スキーマに入れない。
- **ログイン前の独自エンドポイントの CSRF 対策（D-055）**：Better Auth 全体の Origin の確認は Cookie 付きの要求だけが対象のため、端末登録・PIN ログイン・招待の確認と利用には `formCsrfMiddleware` を付ける（API.md §3、SECURITY.md §11）。
- スパイク②の結果：職長のアカウント作成と標準のログイン、作業員の端末登録・PIN ログイン・ロック、Cookie の発行は、Next.js を使わずにローカルで成立した。**iOS のホーム画面アプリでの Cookie の維持と、Next.js のサーバ上での動作は未検証**（T0-13 の残り）。
- 招待・パスワード再設定のメール送信サービスはユーザー判断待ち（D-041-4）。MVP はメールを送らず、招待 URL・QR を画面に出して本人に直接渡す運用で回せる設計にした。
- SMS 認証は有料の SMS 事業者契約が必要なため次フェーズ（D-006）。

---

## 5. 主要テーブル（すべて tenant_id を持つ。詳細は DATABASE.md）

- 業務：`tenants`, `memberships`, `sites`, `site_members`, `ky_templates`, `ky_template_items`, `ky_sheets`（status: draft/confirmed/discarded、version、事後記入 `is_late_entry`・作業日前に確定 `is_early_entry`）, `ky_items`（source: human/template/near_miss/previous_sheet/ai）, `ky_participants`（確認方法: own_device/shared_device）, `ky_participant_voids`, `near_miss_reports`, `attachments`（Blob のパス、EXIF 除去済みの申告）, `site_emergency_info`
- 認証・端末：`invites`（個人招待のみ）, `pin_credentials`, `registered_devices`, `access_attempts`
- 記録・同期：`audit_logs`（追記のみ）, `sync_receipts`, `device_sync_status`
- AI（Phase 4）：`ai_suggestion_requests`, `ai_suggestions`
- Better Auth（テナントに属さない）：`auth_users`, `auth_sessions`, `auth_accounts`, `auth_verifications`, `auth_rate_limits`

---

## 6. AI（F-10 を採用する場合）

- 職長がボタンを押したときだけ、サーバの Route Handler から呼ぶ（D-019）。AI 提案を保存するのはこの API だけで、クライアントは「AI提案」の項目を作れない（D-041-7。D-027 は廃止）。
- 送るのは作業種別名・作業内容と、**人が入力した項目とテンプレートの項目だけ**。ヒヤリハット由来の項目、前回のシートから再利用した項目、氏名、写真、現場名・住所は送らない（D-035。API.md §9.4）。
- 運用者が「法務確認済み」を記録するまで、会社設定で ON にする操作自体を表示しない（D-015、D-035）。未判断の AI 提案が残っていると確定できない。採用後も「AI提案」のラベルを残す（D-035）。
- 構造化出力（JSON スキーマ）で `{hazards:[{hazard, countermeasure, rationale}]}` を返させ、サーバで形式・重複・禁止表現（DESIGN_SYSTEM.md §7.1 を唯一の正とする。D-037）・法令引用を検査する。
- まず低価格モデル（例：Claude Haiku 5.5 は入力 $0.10／出力 $0.50 per 1M トークン https://platform.claude.com/docs/en/about-claude/pricing ）で評価データを作り、品質を比較してから選ぶ。
- 試算：1回あたり入力2,000・出力800トークンとして、Haiku で約 $0.0006/回。月1,000シートで約 $1【試算。実測で要確認】
- タイムアウト15秒（10〜20秒の範囲）。失敗時・オフライン時は「AI提案は利用できません」と表示し、テンプレートで代替する。
- 学習利用・データ保持の条件は各社の規約で【要確認】。無料枠の API は使わない。

---

## 7. 費用の概算（D-041-8）

| 段階 | 構成 | 月額目安（増分） |
|---|---|---|
| 開発 | Neon Free（1プロジェクトあたり月100 CU 時間・1GB、復元できるのは6時間前まで、5分の無操作で計算資源が休止し無効にできない）＋ Vercel Pro（契約済み）＋ Blob（Pro の月額クレジットの範囲で従量）＋ Better Auth（オープンソースのライブラリ。費用なし） | **$0** |
| パイロット（本番相当） | Neon Launch（$0.106/CU 時間、$0.35/GB月、最大7日前まで復元・$0.20/GB月、月額の最低料金なし）＋ Blob 従量 ＋ AI（ON にした場合のみ）$1〜20 | **約 $10〜20**【試算】（AI を除く） |

出典：Neon https://neon.com/pricing 、Blob https://vercel.com/docs/vercel-blob/usage-and-pricing

パイロットの試算の内訳【試算】：
- Neon の計算資源 0.25 CU：平日10時間×22日だけ動くなら 55 CU 時間 ≒ $6。休止させず常時動かすなら約 182 CU 時間 ≒ $19。
- Neon の保存 1GB 程度 ≒ $0.35、7日分の復元 ≒ $0.2。
- Blob：写真が月1GB 程度でも保存・操作は数十セント程度（米国東部の単価 $0.023/GB月の例。東京の地域料金は【要確認】）。
- Vercel Pro（$20/人・月）は契約済みのため増分に含めない。D-008 の「Supabase Pro $25」はこの表で置き換える（D-041-8）。

注意：
- 有料プラン（Neon Launch への切り替えなど）の契約はユーザー承認事項（CLAUDE.md 第9章、D-008）。
- Vercel 経由の Neon は請求が Vercel にまとまる一方、Neon 側の組織に移すことはできず、離れるにはデータのコピーが必要（出典：https://neon.com/docs/guides/vercel-native-integration ）。Marketplace 経由の料金が Neon の公開価格と同じかは【要確認】。
- Vercel Hobby は規約上「個人的・非商用」に限られる（https://vercel.com/legal/terms ）。本プロジェクトは Pro で進める。

---

## 8. 技術リスク

| リスク | 緩和策 |
|---|---|
| **データの国外保存**：作業員の氏名などがシンガポールに保存される | パイロット前に法務確認（プライバシーポリシーでの国名の明示など。D-041-9）。顧客が国内保管を求める場合は構成を見直す（Neon はリージョンを後から変えられないため、移行が必要） |
| **認証を自社で持つ**：Better Auth の設定ミス、独自プラグインの不具合 | Agent 09 のレビューを必須にする。PIN・招待・参加コードの失敗回数はコミットしてから返す（DATABASE.md §4.2）。自動テスト |
| **iOS のホーム画面アプリで Cookie のセッションが保たれない** | Phase 0 のスパイクで実機検証（D-041-9）。保たれなくても、作業員は登録済み端末の PIN でログインし直せる。送信キューは消さない |
| iOS で未送信データが消える | 永続化要求、ホーム画面追加、未送信表示と30分の警告、実機検証、必要ならネイティブ化 |
| **RLS が効いていない**（所有者や BYPASSRLS のロールで接続してしまう） | `app_user`・`auth_user` は SQL で作る（Neon のコンソールで作ったロールは BYPASSRLS を持つ。出典：https://neon.com/docs/manage/roles ）。FORCE には頼らず（D-052）、起動時に接続ロールを確かめて所有者・BYPASSRLS のロールなら DB 操作を拒否し（SEC-06）、所有者の接続文字列を実行環境に置かない（T0-17）。CI のメタテストで「RLS が有効・FORCE なし・`app_user` が BYPASSRLS なし・所有者でない・`private` の関数に PUBLIC の EXECUTE なし」を確認（D-053）。アプリ側の `withTenantTx` と二重化 |
| **SECURITY DEFINER 関数の絞り込み漏れ**（関数は RLS の外で動く） | 関数の中で `current_tenant_id()` と「対象が自社か」を必ず確かめる（D-052）。一覧で管理し Agent 09 がレビュー（SECURITY.md §9.2）。他社の ID を渡すテスト（TEST_PLAN RLS-09）。スパイク A4 で、自社の確認がない版では他社の PIN を解除できてしまうことを再現した |
| **文脈の漏れ**：プールした接続に別の利用者の設定が残る | トランザクション内だけ有効な `set_config` だけを使い、セッション単位の `SET` を禁止。並行リクエストの自動テスト |
| 接続数の上限 | プールはモジュールの最上位で作り、`attachDatabasePool` を使う。最大接続数を小さく（出典：https://vercel.com/kb/guide/efficiently-manage-database-connection-pools-with-fluid-compute ） |
| Neon Free の自動休止からの復帰の遅れ | 開発時は許容。パイロットでは必要なら休止を無効にする（Launch では可能。費用は §7） |
| Neon Auth が既定で有効になる | 無効化を確認【要確認】。使わない場合も、その設定・環境変数をアプリで参照しない |
| 同期の競合 | 作成者のみ編集可、版番号、確定後は更新不可、`op_id` で冪等 |
| Blob に登録されないファイルが残る | パスはサーバが決め、登録時に実物を確認。件数を Phase 5 で確認して後始末を決める |
| AI の費用・障害・規約変更 | 会社ごとの上限、テンプレート代替、モデルを切り替えられる抽象化 |
| ベンダーの料金・規約変更、移行 | 標準的な Postgres と Next.js、Drizzle（ORM）、Better Auth（ライブラリ）を使い、移行可能にしておく。データは pg_dump で持ち出せる |
