// Neon 実環境の確認（使い捨て。docs/spikes/SPIKE_NEON.md）。
// - 接続文字列・ホスト名・パスワードは結果に出さない（redact）
// - RLS と権限の確認は1つのトランザクションの中で行い、最後に ROLLBACK する（DB に何も残さない）
// - LOGIN ロールのプーラー接続確認だけは COMMIT が必要なため、一時ロールを作って最後に DROP する
import { randomBytes } from "node:crypto";
import { Client, Pool, type ClientConfig, type PoolClient } from "pg";

export type CheckStatus = "pass" | "fail" | "info";

export interface CheckResult {
  id: string;
  title: string;
  status: CheckStatus;
  detail: Record<string, unknown>;
}

export interface NeonCheckInput {
  pooledUrl: string;
  unpooledUrl: string;
}

const QUERY_TIMEOUT_MS = 20_000;
const CONNECT_TIMEOUT_MS = 15_000;

/** 結果に出してはいけない文字列（ホスト名・パスワード）を集めて伏せる。 */
export class Redactor {
  private readonly secrets = new Set<string>();

  addUrl(url: string): void {
    try {
      const parsed = new URL(url);
      if (parsed.hostname) {
        this.secrets.add(parsed.hostname);
        // 先頭ラベル（エンドポイント ID）も伏せる。-pooler の有無の両方
        const label = parsed.hostname.split(".")[0] ?? "";
        this.secrets.add(label);
        this.secrets.add(label.replace(/-pooler$/, ""));
      }
      if (parsed.password) {
        this.secrets.add(parsed.password);
        this.secrets.add(decodeURIComponent(parsed.password));
      }
    } catch {
      // 解析できない文字列はそのものを伏せる
      this.secrets.add(url);
    }
    this.secrets.add(url);
  }

  addSecret(value: string): void {
    if (value) this.secrets.add(value);
  }

  redact(text: string): string {
    let out = text;
    // 長い文字列から先に置き換える（URL 全体 → ホスト名の順）
    for (const secret of [...this.secrets].sort((a, b) => b.length - a.length)) {
      if (secret.length >= 4) out = out.split(secret).join("[redacted]");
    }
    return out;
  }

  error(err: unknown): string {
    if (err instanceof Error) {
      const code = (err as { code?: unknown }).code;
      return this.redact(`${typeof code === "string" ? `${code} ` : ""}${err.message}`);
    }
    return this.redact(String(err));
  }
}

/** ホスト名から AWS リージョンとプーラーかどうかだけを取り出す（ホスト名自体は出さない）。 */
export function describeHost(url: string): { region: string | null; isPooler: boolean } {
  try {
    const host = new URL(url).hostname;
    const match = /\.([a-z]{2}-[a-z]+-\d+)\.aws\.neon\.tech$/.exec(host);
    return { region: match?.[1] ?? null, isPooler: host.split(".")[0]?.endsWith("-pooler") ?? false };
  } catch {
    return { region: null, isPooler: false };
  }
}

interface Timeouts {
  connectMs?: number;
  queryMs?: number;
}

function clientConfig(connectionString: string, t: Timeouts = {}): ClientConfig {
  return {
    connectionString,
    connectionTimeoutMillis: t.connectMs ?? CONNECT_TIMEOUT_MS,
    query_timeout: t.queryMs ?? QUERY_TIMEOUT_MS,
  };
}

/** 接続の非同期エラーでプロセスが落ちないよう、error リスナーを付けたクライアントを作る。 */
function newClient(connectionString: string, t?: Timeouts): Client {
  const client = new Client(clientConfig(connectionString, t));
  client.on("error", () => undefined);
  return client;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function randomSuffix(): string {
  return randomBytes(4).toString("hex");
}

/** C0：接続時間と往復時間（1回目はコンピュートの起動を含みうる）。 */
async function checkLatency(input: NeonCheckInput, r: Redactor): Promise<CheckResult> {
  const detail: Record<string, unknown> = {};
  for (const [label, url] of [
    ["pooled", input.pooledUrl],
    ["unpooled", input.unpooledUrl],
  ] as const) {
    const client = newClient(url);
    const t0 = performance.now();
    try {
      await client.connect();
      const connectMs = Math.round(performance.now() - t0);
      const rtts: number[] = [];
      for (let i = 0; i < 5; i++) {
        const t = performance.now();
        await client.query("select 1");
        rtts.push(performance.now() - t);
      }
      detail[label] = {
        connectMs,
        selectOneMedianMs: Math.round(median(rtts) * 10) / 10,
        selectOneMaxMs: Math.round(Math.max(...rtts) * 10) / 10,
      };
    } catch (err) {
      detail[label] = { error: r.error(err) };
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  const ok = !("error" in (detail.pooled as object)) && !("error" in (detail.unpooled as object));
  return { id: "C0", title: "接続時間と往復時間（関数 sin1 → Neon）", status: ok ? "info" : "fail", detail };
}

/** C1：連携が入れた接続文字列のロールと属性（T0-17、SPIKE_AUTH_RLS §6）。 */
async function checkIntegrationRole(input: NeonCheckInput, r: Redactor): Promise<CheckResult> {
  const detail: Record<string, unknown> = {};
  for (const [label, url] of [
    ["pooled", input.pooledUrl],
    ["unpooled", input.unpooledUrl],
  ] as const) {
    const client = newClient(url);
    try {
      await client.connect();
      const { rows } = await client.query<{
        current_user: string;
        rolsuper: boolean;
        rolbypassrls: boolean;
        rolcreaterole: boolean;
        rolcreatedb: boolean;
        member_of: string[];
        server_version: string;
        timezone: string;
      }>(
        `select current_user as current_user, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb,
                coalesce((select array_agg(m.roleid::regrole::text order by m.roleid::regrole::text)
                          from pg_catalog.pg_auth_members m where m.member = r.oid), '{}') as member_of,
                current_setting('server_version') as server_version,
                current_setting('TimeZone') as timezone
           from pg_catalog.pg_roles r where r.rolname = current_user`,
      );
      detail[label] = rows[0] ?? null;
    } catch (err) {
      detail[label] = { error: r.error(err) };
    } finally {
      await client.end().catch(() => undefined);
    }
  }
  const client = newClient(input.unpooledUrl);
  try {
    await client.connect();
    const { rows } = await client.query(
      `select rolname, rolsuper, rolbypassrls, rolcreaterole, rolcanlogin
         from pg_catalog.pg_roles where rolname in ('neon_superuser', 'neondb_owner') order by rolname`,
    );
    detail.knownRoles = rows;
  } catch (err) {
    detail.knownRoles = { error: r.error(err) };
  } finally {
    await client.end().catch(() => undefined);
  }
  return {
    id: "C1",
    title: "Vercel 連携の DATABASE_URL のロールと属性（アプリが使ってはいけない所有者ロールか）",
    status: "info",
    detail,
  };
}

/** C2：プーラー経由で、NOBYPASSRLS ロールの作成・RLS・関数の既定権限を確かめる（全部 ROLLBACK）。 */
async function checkRlsInRolledBackTx(input: NeonCheckInput, r: Redactor): Promise<CheckResult> {
  const sfx = randomSuffix();
  const role = `sf_chk_app_${sfx}`;
  const schema = `sf_chk_${sfx}`;
  const steps: Record<string, unknown> = {};
  const client = newClient(input.pooledUrl);
  let pass = true;

  interface ExpectedError {
    code: string;
    messageIncludes: string;
  }
  const step = async (name: string, fn: () => Promise<unknown>, expected?: ExpectedError): Promise<void> => {
    await client.query(`savepoint s_${name}`);
    try {
      const value = await fn();
      if (expected) {
        pass = false;
        steps[name] = { ok: false, expectedError: expected, got: value ?? "no error" };
      } else {
        steps[name] = { ok: true, value: value ?? null };
      }
      await client.query(`release savepoint s_${name}`);
    } catch (err) {
      const code = (err as { code?: unknown }).code;
      const message = err instanceof Error ? err.message : String(err);
      await client.query(`rollback to savepoint s_${name}`);
      if (expected && code === expected.code && message.includes(expected.messageIncludes)) {
        steps[name] = { ok: true, expectedError: expected };
      } else {
        pass = false;
        steps[name] = { ok: false, expectedError: expected ?? null, error: r.error(err) };
      }
    }
  };

  try {
    await client.connect();
    await client.query("begin");
    // 関数が途中で止まってもサーバー側でトランザクションが閉じるようにする（いずれも COMMIT はされない）
    await client.query("set local statement_timeout = '15s'");
    await client.query("set local lock_timeout = '5s'");
    await client.query("set local idle_in_transaction_session_timeout = '30s'");

    await step("create_role", () =>
      client.query(`create role ${role} nologin nosuperuser nobypassrls nocreaterole nocreatedb`).then(() => undefined),
    );
    await step("role_attributes", async () => {
      const { rows } = await client.query(
        `select r.rolsuper, r.rolbypassrls, r.rolcreaterole,
                coalesce((select array_agg(m.roleid::regrole::text) from pg_catalog.pg_auth_members m
                           where m.member = r.oid), '{}') as member_of
           from pg_catalog.pg_roles r where r.rolname = $1`,
        [role],
      );
      const row = rows[0] as { rolsuper: boolean; rolbypassrls: boolean; member_of: string[] } | undefined;
      if (!row || row.rolsuper || row.rolbypassrls || row.member_of.includes("neon_superuser")) {
        throw new Error(`unexpected attributes: ${JSON.stringify(row)}`);
      }
      return row;
    });
    // PostgreSQL 16 以降は CREATEROLE で作ったロールへの SET 権限が既定で無いため付ける
    await step("grant_set_to_self", async () => {
      try {
        await client.query("savepoint s_grant_inner");
        await client.query(`grant ${role} to current_user with set true, inherit false`);
        await client.query("release savepoint s_grant_inner");
        return "with set true, inherit false";
      } catch {
        await client.query("rollback to savepoint s_grant_inner");
        await client.query(`grant ${role} to current_user`);
        return "plain grant (fallback)";
      }
    });
    await step("default_privileges_revoke_public", () =>
      client.query("alter default privileges revoke execute on functions from public").then(() => undefined),
    );
    await step("setup_table_and_policy", async () => {
      await client.query(`create schema ${schema}`);
      await client.query(`create table ${schema}.items (tenant_id text not null, label text not null)`);
      await client.query(`alter table ${schema}.items enable row level security`);
      await client.query(
        `create policy tenant_isolation on ${schema}.items using (tenant_id = current_setting('app.tenant_id', true))`,
      );
      await client.query(`insert into ${schema}.items values ('t1', 'a'), ('t2', 'b')`);
      await client.query(`grant usage on schema ${schema} to ${role}`);
      await client.query(`grant select on ${schema}.items to ${role}`);
      await client.query(`create function ${schema}.f() returns int language sql as 'select 1'`);
    });
    await step("function_not_executable_by_public", async () => {
      const { rows } = await client.query<{ app_can_execute: boolean; proacl: string | null }>(
        `select has_function_privilege($1, '${schema}.f()', 'execute') as app_can_execute,
                (select proacl::text from pg_catalog.pg_proc where oid = '${schema}.f()'::regprocedure) as proacl`,
        [role],
      );
      const row = rows[0];
      if (!row || row.app_can_execute) throw new Error(`PUBLIC still has EXECUTE: ${JSON.stringify(row)}`);
      return row;
    });
    await step("set_role_and_rls", async () => {
      await client.query(`set local role ${role}`);
      const seen: Record<string, string[]> = {};
      for (const tenant of ["t1", "t2", ""]) {
        await client.query("select set_config('app.tenant_id', $1, true)", [tenant]);
        const { rows } = await client.query<{ label: string }>(`select label from ${schema}.items order by label`);
        seen[tenant || "(empty)"] = rows.map((row) => row.label);
      }
      const ok = seen.t1?.join() === "a" && seen.t2?.join() === "b" && seen["(empty)"]?.length === 0;
      if (!ok) throw new Error(`RLS mismatch: ${JSON.stringify(seen)}`);
      return seen;
    });
    // app ロールのまま row_security を切って読もうとすると、RLS による 42501 になること
    await step(
      "row_security_off_rejected",
      async () => {
        const who = await client.query<{ u: string }>("select current_user as u");
        if (who.rows[0]?.u !== role) throw new Error(`not running as the app role: ${who.rows[0]?.u}`);
        await client.query("set local row_security = off");
        await client.query(`select count(*) from ${schema}.items`);
        return "no error";
      },
      { code: "42501", messageIncludes: "row-level security" },
    );
    await client.query("reset role");
  } catch (err) {
    pass = false;
    steps.fatal = r.error(err);
  } finally {
    await client.query("rollback").catch(() => undefined);
    await client.end().catch(() => undefined);
  }

  // ROLLBACK 後に何も残っていないこと
  const verify = newClient(input.unpooledUrl);
  try {
    await verify.connect();
    const { rows } = await verify.query<{ role_left: boolean; schema_left: boolean }>(
      `select exists(select 1 from pg_catalog.pg_roles where rolname = $1) as role_left,
              exists(select 1 from pg_catalog.pg_namespace where nspname = $2) as schema_left`,
      [role, schema],
    );
    steps.nothing_left_after_rollback = rows[0];
    if (rows[0]?.role_left || rows[0]?.schema_left) pass = false;
  } catch (err) {
    pass = false;
    steps.nothing_left_after_rollback = { error: r.error(err) };
  } finally {
    await verify.end().catch(() => undefined);
  }

  return {
    id: "C2",
    title: "プーラー経由：NOBYPASSRLS ロール・RLS・関数の既定権限（すべて ROLLBACK）",
    status: pass ? "pass" : "fail",
    detail: steps,
  };
}

/** C3：プーラー（PgBouncer トランザクションモード）経由の set_config(…, true) と並行リクエスト（V-5）。 */
async function checkPoolerSetConfig(input: NeonCheckInput, r: Redactor): Promise<CheckResult> {
  const pool = new Pool({ ...clientConfig(input.pooledUrl), max: 10 });
  pool.on("error", () => undefined);
  const total = 40;
  let mismatches = 0;
  let leaks = 0;
  let switchedAfterCommit = 0;
  let sessionValueSeenByOtherClients = 0;
  const errors: string[] = [];
  // サーバー接続（pg_backend_pid）ごとに、どの pg クライアントが使ったか
  const clientIds = new WeakMap<PoolClient, number>();
  let nextClientId = 0;
  const clientsByBackend = new Map<number, Set<number>>();
  const idOf = (client: PoolClient): number => {
    let id = clientIds.get(client);
    if (id === undefined) {
      id = nextClientId++;
      clientIds.set(client, id);
    }
    return id;
  };
  const noteBackend = (pid: number | undefined, clientId: number): void => {
    if (pid === undefined) return;
    const set = clientsByBackend.get(pid) ?? new Set<number>();
    set.add(clientId);
    clientsByBackend.set(pid, set);
  };

  // 陽性対照：セッション単位（false）で設定した値は、プーラーではほかのクライアントから見えうる。
  // 一意な名前で意味のない値を入れる（このサーバー接続が閉じるまで残るが、アプリは読まない）
  const sessionGuc = `app.chk_session_${randomSuffix()}`;
  let controlClientId = -1;
  try {
    const control = await pool.connect();
    controlClientId = idOf(control);
    try {
      const { rows } = await control.query<{ pid: number }>(
        "select set_config($1, 'session-value', false), pg_backend_pid() as pid",
        [sessionGuc],
      );
      noteBackend(rows[0]?.pid, controlClientId);
    } finally {
      control.release();
    }
  } catch (err) {
    errors.push(r.error(err));
  }

  const one = async (i: number): Promise<void> => {
    const tenant = `tenant-${i}`;
    let client: PoolClient | undefined;
    try {
      client = await pool.connect();
      const clientId = idOf(client);
      await client.query("begin");
      await client.query("select set_config('app.tenant_id', $1, true)", [tenant]);
      await client.query("select pg_sleep($1)", [(i % 5) * 0.01]);
      const { rows } = await client.query<{ v: string | null; pid: number }>(
        "select current_setting('app.tenant_id', true) as v, pg_backend_pid() as pid",
      );
      await client.query("commit");
      if (rows[0]?.v !== tenant) mismatches++;
      noteBackend(rows[0]?.pid, clientId);
      // トランザクションの外（別のサーバー接続かもしれない）で値が残っていないこと
      const after = await client.query<{ v: string | null; s: string | null; pid: number }>(
        "select current_setting('app.tenant_id', true) as v, current_setting($1, true) as s, pg_backend_pid() as pid",
        [sessionGuc],
      );
      const a = after.rows[0];
      noteBackend(a?.pid, clientId);
      if (a && a.pid !== rows[0]?.pid) switchedAfterCommit++;
      if (a?.v !== null && a?.v !== undefined && a.v !== "") leaks++;
      if (a?.s === "session-value" && clientId !== controlClientId) sessionValueSeenByOtherClients++;
    } catch (err) {
      errors.push(r.error(err));
      await client?.query("rollback").catch(() => undefined);
    } finally {
      client?.release();
    }
  };

  try {
    await Promise.all(Array.from({ length: total }, (_, i) => one(i)));
  } finally {
    await pool.end().catch(() => undefined);
  }
  const sharedBackends = [...clientsByBackend.values()].filter((set) => set.size >= 2).length;
  const multiplexingObserved = sharedBackends > 0 || switchedAfterCommit > 0;
  const failed = mismatches > 0 || leaks > 0 || errors.length > 0;
  return {
    id: "C3",
    title: "プーラー経由の set_config(…, true)：並行40トランザクションで取り違え・持ち越しがないこと",
    status: failed ? "fail" : multiplexingObserved ? "pass" : "info",
    detail: {
      total,
      mismatches,
      leaks,
      errors: errors.slice(0, 5),
      pgClients: nextClientId,
      distinctServerBackends: clientsByBackend.size,
      // 2つ以上の pg クライアントに使われたサーバー接続の数（0 ならプーラーの使い回しを観測できていない）
      sharedBackends,
      // COMMIT 後の問い合わせが、トランザクション中と別のサーバー接続で動いた件数
      switchedAfterCommit,
      // 陽性対照：セッション単位の値が別の pg クライアントから見えた件数（>0 ならプーラーで共有されている証拠）
      sessionValueSeenByOtherClients,
      note: multiplexingObserved ? null : "サーバー接続の使い回しを観測できず判定不能",
    },
  };
}

/**
 * 一時ロールを新しい接続から削除し、pg_roles から消えたことを確かめる。
 * CREATE の接続がまだ処理中かもしれないので、その文が終わるまで最大5秒待ってから DROP する。
 */
async function dropTempRole(
  unpooledUrl: string,
  role: string,
  r: Redactor,
  detail: Record<string, unknown>,
): Promise<boolean> {
  const dropper = newClient(unpooledUrl, { connectMs: 5_000, queryMs: 10_000 });
  try {
    await dropper.connect();
    await dropper.query("set statement_timeout = '10s'");
    await dropper.query("set lock_timeout = '5s'");
    for (let i = 0; i < 10; i++) {
      const { rows } = await dropper.query<{ busy: boolean }>(
        `select exists(select 1 from pg_catalog.pg_stat_activity
                        where pid <> pg_backend_pid() and state = 'active' and query ilike $1) as busy`,
        [`create role ${role} %`],
      );
      if (!rows[0]?.busy) break;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    await dropper.query(`drop role if exists ${role}`);
    const { rows } = await dropper.query<{ left: boolean }>(
      "select exists(select 1 from pg_catalog.pg_roles where rolname = $1) as left",
      [role],
    );
    return rows[0]?.left === false;
  } catch (err) {
    detail.dropError = r.error(err);
    return false;
  } finally {
    await dropper.end().catch(() => undefined);
  }
}

/** C4：SQL で作った LOGIN・NOBYPASSRLS ロールでプーラーに接続できること（一時ロールを作って最後に削除）。 */
async function checkLoginRoleViaPooler(input: NeonCheckInput, r: Redactor, deadline: number): Promise<CheckResult> {
  const role = `sf_chk_login_${randomSuffix()}`;
  // base64url（英数字と - _）だけなので SQL の文字列リテラルに安全に入る。約192ビット
  const password = randomBytes(24).toString("base64url");
  r.addSecret(password);
  // 万一 DROP できなかったときの多層防御（10分でパスワードが無効になる）
  const validUntil = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  const detail: Record<string, unknown> = { role, validUntil };
  const timeouts: Timeouts = { connectMs: 5_000, queryMs: 10_000 };
  const admin = newClient(input.unpooledUrl, timeouts);
  let pass = false;
  // CREATE を送った時点で立てる（応答を受け取れなくてもサーバーでは作られている可能性がある）
  let createAttempted = false;
  try {
    await admin.connect();
    await admin.query("set statement_timeout = '10s'");
    await admin.query("set lock_timeout = '5s'");
    createAttempted = true;
    await admin.query(
      `create role ${role} login nosuperuser nobypassrls nocreaterole nocreatedb password '${password}' valid until '${validUntil}'`,
    );
    const url = new URL(input.pooledUrl);
    url.username = role;
    url.password = password;
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2 && !pass; attempt++) {
      // DROP のための時間（15秒）を残す
      if (Date.now() > deadline - 15_000) {
        detail.stoppedForDeadline = true;
        break;
      }
      if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 1000));
      const client = newClient(url.toString(), timeouts);
      try {
        await client.connect();
        const { rows } = await client.query<{ current_user: string; rolbypassrls: boolean; rolsuper: boolean }>(
          `select current_user as current_user, r.rolbypassrls, r.rolsuper
             from pg_catalog.pg_roles r where r.rolname = current_user`,
        );
        detail.connectedAs = rows[0];
        detail.attempts = attempt;
        pass = rows[0]?.current_user === role && rows[0]?.rolbypassrls === false && rows[0]?.rolsuper === false;
      } catch (err) {
        lastError = err;
      } finally {
        await client.end().catch(() => undefined);
      }
    }
    if (!pass && lastError) detail.error = r.error(lastError);
  } catch (err) {
    detail.error = r.error(err);
  } finally {
    await admin.end().catch(() => undefined);
    if (createAttempted) {
      detail.dropped = await dropTempRole(input.unpooledUrl, role, r, detail);
    } else {
      detail.dropped = "not attempted";
    }
  }
  return {
    id: "C4",
    title: "SQL で作った LOGIN・NOBYPASSRLS ロールでプーラーに接続できること（一時ロールは削除）",
    status: pass && detail.dropped === true ? "pass" : "fail",
    detail,
  };
}

/** C5：既存のスキーマ・拡張（Neon Auth が DB に何か作っているか、空の DB か）。 */
async function checkSchemas(input: NeonCheckInput, r: Redactor): Promise<CheckResult> {
  const client = newClient(input.unpooledUrl, { connectMs: 5_000, queryMs: 10_000 });
  try {
    await client.connect();
    const schemas = await client.query<{ nspname: string; tables: string }>(
      `select n.nspname, (select count(*) from pg_catalog.pg_class c where c.relnamespace = n.oid and c.relkind = 'r') as tables
         from pg_catalog.pg_namespace n
        where n.nspname not like 'pg\\_%' and n.nspname <> 'information_schema'
        order by n.nspname`,
    );
    const extensions = await client.query<{ extname: string; extversion: string }>(
      "select extname, extversion from pg_catalog.pg_extension order by extname",
    );
    const roles = await client.query<{ rolname: string }>(
      "select rolname from pg_catalog.pg_roles where rolname not like 'pg\\_%' order by rolname",
    );
    return {
      id: "C5",
      title: "DB の現状（スキーマ・拡張・ロール。Neon Auth が作ったものの有無）",
      status: "info",
      detail: {
        schemas: schemas.rows.map((row) => ({ name: row.nspname, tables: Number(row.tables) })),
        extensions: extensions.rows,
        roles: roles.rows.map((row) => row.rolname),
      },
    };
  } catch (err) {
    return { id: "C5", title: "DB の現状", status: "fail", detail: { error: r.error(err) } };
  } finally {
    await client.end().catch(() => undefined);
  }
}

/** 全体の締切。route.ts の maxDuration（120秒）より十分前に終える。 */
const TOTAL_BUDGET_MS = 90_000;
/** C4（一時 LOGIN ロールの作成と削除）を始めてよい最後の時点。 */
const C4_START_LIMIT_MS = 50_000;

export async function runNeonChecks(input: NeonCheckInput): Promise<CheckResult[]> {
  const startedAt = Date.now();
  const deadline = startedAt + TOTAL_BUDGET_MS;
  const r = new Redactor();
  r.addUrl(input.pooledUrl);
  r.addUrl(input.unpooledUrl);
  const viaPooler = describeHost(input.pooledUrl).isPooler;
  // 順番に実行する（C0 の1回目の接続でコンピュートの起動時間を測るため、最初に置く）
  const results: CheckResult[] = [];
  results.push(await checkLatency(input, r));
  results.push(await checkIntegrationRole(input, r));
  results.push(await checkRlsInRolledBackTx(input, r));
  results.push(await checkPoolerSetConfig(input, r));
  if (Date.now() - startedAt < C4_START_LIMIT_MS) {
    results.push(await checkLoginRoleViaPooler(input, r, deadline));
  } else {
    results.push({
      id: "C4",
      title: "SQL で作った LOGIN・NOBYPASSRLS ロールでプーラーに接続できること",
      status: "info",
      detail: { skipped: `C0〜C3 に ${Math.round((Date.now() - startedAt) / 1000)} 秒かかったため、ロールを残さないよう実行しなかった` },
    });
  }
  results.push(await checkSchemas(input, r));
  // C2〜C4 はプーラー経由であることが前提。接続文字列がプーラーでなければ合格にしない
  if (!viaPooler) {
    for (const result of results) {
      if (["C2", "C3", "C4"].includes(result.id) && result.status === "pass") {
        result.status = "fail";
        result.detail = { ...result.detail, notViaPooler: "DATABASE_URL がプーラー（-pooler）ではない" };
      }
    }
  }
  // 念のため、結果全体からも伏せ字漏れを除く
  return JSON.parse(r.redact(JSON.stringify(results))) as CheckResult[];
}
