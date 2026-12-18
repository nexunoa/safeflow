// A3：SECURITY DEFINER 関数の所有者 × BYPASSRLS × FORCE ROW LEVEL SECURITY（T0-15）
// 関数は「現在のテナントの行（mine）」と「表の全行（all）」を数える。
// - 期待：関数は必要な行（mine=2）を扱えること。app_user は RLS を回避できないこと
import { randomUUID } from "node:crypto";
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTenantDb } from "../src/db/with-tenant-tx";
import { sites } from "../src/db/schema";
import { adminClient, appPool, createTenantFixture, ownerClient, pgErrorCode } from "./helpers";

type Variant = { key: string; owner: "a3_owner_plain" | "a3_owner_bypass"; force: boolean; ownerPolicy: boolean };
const VARIANTS: Variant[] = [
  { key: "plain_noforce", owner: "a3_owner_plain", force: false, ownerPolicy: false },
  { key: "plain_force", owner: "a3_owner_plain", force: true, ownerPolicy: false },
  { key: "bypass_noforce", owner: "a3_owner_bypass", force: false, ownerPolicy: false },
  { key: "bypass_force", owner: "a3_owner_bypass", force: true, ownerPolicy: false },
  { key: "plain_force_ownerpolicy", owner: "a3_owner_plain", force: true, ownerPolicy: true },
];
const TENANT_EXPR = "nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid";
const tA = randomUUID();
const tB = randomUUID();

let admin: Client;
let app: Pool;

beforeAll(async () => {
  admin = await adminClient(); // スーパーユーザー（BYPASSRLS を持つロールを作るため）
  app = appPool(2);
  await admin.query("create role a3_owner_plain nologin nosuperuser nobypassrls");
  await admin.query("create role a3_owner_bypass nologin nosuperuser bypassrls");
  await admin.query("create schema a3");
  await admin.query("grant usage, create on schema a3 to a3_owner_plain, a3_owner_bypass");
  await admin.query("grant usage on schema a3 to app_user");
  for (const v of VARIANTS) {
    const t = `a3.t_${v.key}`;
    await admin.query(`set role ${v.owner}`);
    await admin.query(`create table ${t} (tenant_id uuid not null, label text not null)`);
    await admin.query(`insert into ${t} values ($1, 'A-1'), ($1, 'A-2'), ($2, 'B-1')`, [tA, tB]);
    await admin.query(`alter table ${t} enable row level security`);
    if (v.force) await admin.query(`alter table ${t} force row level security`);
    await admin.query(`create policy p_app on ${t} for select to app_user using (tenant_id = ${TENANT_EXPR})`);
    if (v.ownerPolicy) {
      // 所有者（＝関数の実行者）にもテナント限定のポリシーを付ける案
      await admin.query(`create policy p_owner on ${t} for select to ${v.owner} using (tenant_id = ${TENANT_EXPR})`);
    }
    await admin.query(`grant select on ${t} to app_user`);
    await admin.query(
      `create function a3.f_${v.key}() returns jsonb language sql stable security definer set search_path = '' as $$
         select jsonb_build_object(
           'mine', (select count(*) from ${t} where tenant_id = ${TENANT_EXPR}),
           'all',  (select count(*) from ${t}))
       $$`,
    );
    await admin.query(`revoke execute on function a3.f_${v.key}() from public`);
    await admin.query(`grant execute on function a3.f_${v.key}() to app_user`);
    await admin.query("reset role");
  }
});

afterAll(async () => {
  await app.end();
  await admin.end();
});

async function asApp(tenant: string | null, q: string) {
  const c = await app.connect();
  try {
    await c.query("begin");
    if (tenant) await c.query("select set_config('app.tenant_id', $1, true)", [tenant]);
    const r = await c.query(q);
    await c.query("commit");
    return r.rows[0];
  } catch (e) {
    await c.query("rollback");
    throw e;
  } finally {
    c.release();
  }
}

describe("A3 SECURITY DEFINER × 所有者の BYPASSRLS × FORCE", () => {
  it("組み合わせ表（関数の mine/all、app_user の直接 SELECT）", async () => {
    const table: Record<string, unknown>[] = [];
    for (const v of VARIANTS) {
      const fnA = (await asApp(tA, `select a3.f_${v.key}() as r`)).r;
      const fnNone = (await asApp(null, `select a3.f_${v.key}() as r`)).r;
      const directA = (await asApp(tA, `select count(*)::int as n from a3.t_${v.key}`)).n;
      const directNone = (await asApp(null, `select count(*)::int as n from a3.t_${v.key}`)).n;
      table.push({
        variant: v.key,
        fn_mine_A: fnA.mine,
        fn_all_A: fnA.all,
        fn_all_unset: fnNone.all,
        app_direct_A: directA,
        app_direct_unset: directNone,
      });
    }
    console.table(table);
    const row = (k: string) => table.find((r) => r.variant === k);
    // 所有者に BYPASSRLS なし・FORCE なし：関数は表の所有者として RLS の対象外 → 必要な行を扱える
    expect(row("plain_noforce")).toMatchObject({ fn_mine_A: 2, fn_all_A: 3 });
    // 所有者に BYPASSRLS なし・FORCE あり：所有者にも RLS がかかり、所有者向けポリシーがないので0件
    expect(row("plain_force")).toMatchObject({ fn_mine_A: 0, fn_all_A: 0 });
    // 所有者に BYPASSRLS あり：FORCE の有無にかかわらず関数は全行を見る（FORCE は効かない）
    expect(row("bypass_noforce")).toMatchObject({ fn_mine_A: 2, fn_all_A: 3 });
    expect(row("bypass_force")).toMatchObject({ fn_mine_A: 2, fn_all_A: 3 });
    // FORCE ＋ 所有者向けのテナント限定ポリシー：関数も現在のテナントの行しか見えない（文脈なしなら0件）
    expect(row("plain_force_ownerpolicy")).toMatchObject({ fn_mine_A: 2, fn_all_A: 2, fn_all_unset: 0 });
    // app_user はどの組み合わせでも自テナントの行だけ、文脈なしなら0件
    for (const r of table) expect(r).toMatchObject({ app_direct_A: 2, app_direct_unset: 0 });
  });

  it("app_user は FORCE を外せない・row_security=off で回避できない", async () => {
    expect(await pgErrorCode(app.query("alter table a3.t_plain_force no force row level security"))).toBe("42501");
    const c = await app.connect();
    try {
      await c.query("begin");
      await c.query("set local row_security = off");
      expect(await pgErrorCode(c.query("select * from a3.t_plain_noforce"))).toBe("42501");
      await c.query("rollback");
    } finally {
      c.release();
    }
  });

  it("FORCE ありで BYPASSRLS のない所有者は row_security=off（pg_dump の既定）で読めない", async () => {
    await admin.query("begin");
    try {
      await admin.query("set local role a3_owner_plain");
      await admin.query("set local row_security = off");
      expect(await pgErrorCode(admin.query("select count(*) from a3.t_plain_noforce"))).toBeUndefined();
      expect(await pgErrorCode(admin.query("select count(*) from a3.t_plain_force"))).toBe("42501");
    } finally {
      await admin.query("rollback");
    }
  });
});

describe("A3 本スキーマで FORCE を付けた場合の影響（補助関数）", () => {
  let owner: Client;
  beforeAll(async () => {
    owner = await ownerClient();
  });
  afterAll(async () => {
    await owner.query("alter table public.memberships no force row level security");
    await owner.end();
  });

  it("memberships に FORCE を付けると、補助関数（所有者権限）が所属を引けず正規の利用者も0件になる", async () => {
    const f = await createTenantFixture(owner, "A3");
    const { withTenantTx } = createTenantDb(app);
    const count = () => withTenantTx(f.admin.userId, f.tenantId, async (tx) => (await tx.select().from(sites)).length);
    expect(await count()).toBe(2);
    await owner.query("alter table public.memberships force row level security");
    // withTenantTx の所属確認は app_user のポリシー（自分の行）で通るが、
    // ポリシー内の my_member_id() は所有者として memberships を読み、所有者向けポリシーがないので NULL
    expect(await count()).toBe(0);
    await owner.query("alter table public.memberships no force row level security");
    expect(await count()).toBe(2);
  });
});
