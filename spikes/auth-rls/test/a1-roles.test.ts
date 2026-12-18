// A1：ロールの属性・所有・RLS の有効化・ロール間の権限分離（T0-14、RLS-01・RLS-16 の一部）
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertConnectionRole, createPool } from "../src/db/pool";
import { adminClient, appPool, authPool, ownerClient, pgErrorCode } from "./helpers";
import { inject } from "vitest";

const BUSINESS_TABLES = [
  "tenants",
  "memberships",
  "sites",
  "site_members",
  "ky_sheets",
  "invites",
  "pin_credentials",
  "registered_devices",
  "access_attempts",
];

let owner: Client;
let app: Pool;
let auth: Pool;

beforeAll(async () => {
  owner = await ownerClient();
  app = appPool();
  auth = authPool();
});
afterAll(async () => {
  await owner.end();
  await app.end();
  await auth.end();
});

describe("A1 ロールと RLS の基本", () => {
  it("app_user・auth_user は LOGIN 可、SUPERUSER・BYPASSRLS・CREATEROLE なし", async () => {
    const { rows } = await owner.query(
      `select rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreaterole, rolinherit
         from pg_roles where rolname in ('app_user', 'auth_user', 'sf_owner') order by rolname`,
    );
    console.table(rows);
    for (const r of rows.filter((r) => r.rolname !== "sf_owner")) {
      expect(r).toMatchObject({ rolcanlogin: true, rolsuper: false, rolbypassrls: false, rolcreaterole: false });
    }
    // ローカルの所有者ロールも BYPASSRLS なし（Neon の neondb_owner の属性は要確認）
    expect(rows.find((r) => r.rolname === "sf_owner")).toMatchObject({ rolsuper: false, rolbypassrls: false });
  });

  it("全テーブル・private の関数の所有者は sf_owner（app_user・auth_user は何も所有しない）", async () => {
    const { rows } = await owner.query(
      `select c.relname, pg_get_userbyid(c.relowner) as owner from pg_class c
         join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r'`,
    );
    expect(rows.length).toBeGreaterThanOrEqual(BUSINESS_TABLES.length + 5);
    expect(new Set(rows.map((r) => r.owner))).toEqual(new Set(["sf_owner"]));
    const fn = await owner.query(
      `select count(*)::int as n from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where pg_get_userbyid(p.proowner) in ('app_user', 'auth_user')`,
    );
    expect(fn.rows[0].n).toBe(0);
  });

  it("業務テーブルはすべて RLS 有効。推奨構成では FORCE は付けない", async () => {
    const { rows } = await owner.query(
      `select relname, relrowsecurity, relforcerowsecurity from pg_class
        where relnamespace = 'public'::regnamespace and relname = any($1)`,
      [BUSINESS_TABLES],
    );
    expect(rows).toHaveLength(BUSINESS_TABLES.length);
    for (const r of rows) expect(r).toMatchObject({ relrowsecurity: true, relforcerowsecurity: false });
  });

  it("SECURITY DEFINER 関数はすべて search_path を固定し、PUBLIC に EXECUTE がない", async () => {
    const { rows } = await owner.query(
      `select p.proname, p.prosecdef, p.proconfig,
              has_function_privilege('public', p.oid, 'execute') as public_exec
         from pg_proc p where p.pronamespace = 'private'::regnamespace`,
    );
    for (const r of rows) {
      expect(r.public_exec, r.proname).toBe(false);
      if (r.prosecdef) expect(r.proconfig, r.proname).toContain("search_path=\"\"");
    }
  });

  it("関数の EXECUTE 既定権限：IN SCHEMA 付きの REVOKE は効かず、スキーマ指定なしの REVOKE が効く", async () => {
    // 所有者が後から作る関数にも PUBLIC の EXECUTE が付かないこと（スキーマ指定なしの既定権限）
    await owner.query("create function private.tmp_probe() returns int language sql as 'select 1'");
    const after = await owner.query(
      "select has_function_privilege('public', 'private.tmp_probe()', 'execute') as e",
    );
    await owner.query("drop function private.tmp_probe()");
    expect(after.rows[0].e).toBe(false);

    // 対照：IN SCHEMA だけで取り消した場合は PUBLIC に EXECUTE が残る（PostgreSQL の仕様）
    const admin = await adminClient();
    try {
      await admin.query("begin");
      await admin.query("create role a1_probe_owner nologin");
      await admin.query("create schema a1_probe authorization a1_probe_owner");
      await admin.query("set local role a1_probe_owner");
      await admin.query("alter default privileges in schema a1_probe revoke execute on functions from public");
      await admin.query("create function a1_probe.f() returns int language sql as 'select 1'");
      const r = await admin.query("select has_function_privilege('public', 'a1_probe.f()', 'execute') as e");
      expect(r.rows[0].e).toBe(true);
    } finally {
      await admin.query("rollback");
      await admin.end();
    }
  });

  it("app_user は Better Auth の表と private.auth_* に触れない（RLS-16）", async () => {
    expect(await pgErrorCode(app.query("select * from auth_users"))).toBe("42501");
    expect(await pgErrorCode(app.query("select * from auth_sessions"))).toBe("42501");
    expect(await pgErrorCode(app.query("delete from auth_sessions"))).toBe("42501");
    expect(await pgErrorCode(app.query("select private.auth_pin_challenge(gen_random_uuid(), 'x', 'x')"))).toBe(
      "42501",
    );
    expect(await pgErrorCode(app.query("select * from pin_credentials"))).toBe("42501");
    expect(await pgErrorCode(app.query("select * from access_attempts"))).toBe("42501");
  });

  it("auth_user は業務テーブルと業務の関数に触れない（RLS-16）", async () => {
    for (const t of ["memberships", "ky_sheets", "tenants", "pin_credentials", "registered_devices", "invites"]) {
      expect(await pgErrorCode(auth.query(`select * from ${t}`)), t).toBe("42501");
    }
    expect(await pgErrorCode(auth.query("select private.confirm_ky_sheet(gen_random_uuid(), 0)"))).toBe("42501");
    // Better Auth の表は読める
    await expect(auth.query("select count(*) from auth_users")).resolves.toBeTruthy();
  });

  it("app_user は RLS を外せない（row_security=off はエラー、ALTER TABLE は所有者でないため不可）", async () => {
    const c = await app.connect();
    try {
      await c.query("begin");
      await c.query("set local row_security = off");
      // RLS の対象になる問い合わせは「回避できない」エラーになる（0件ではなく明示的に失敗）
      expect(await pgErrorCode(c.query("select * from ky_sheets"))).toBe("42501");
      await c.query("rollback");
      expect(await pgErrorCode(c.query("alter table ky_sheets disable row level security"))).toBe("42501");
      expect(await pgErrorCode(c.query("set role sf_owner"))).toBe("42501");
    } finally {
      c.release();
    }
  });

  it("起動時の接続ロール確認（SEC-06）：期待どおりなら通り、所有者で接続していれば拒否", async () => {
    await expect(assertConnectionRole(app, "app_user")).resolves.toBeUndefined();
    await expect(assertConnectionRole(auth, "auth_user")).resolves.toBeUndefined();
    const wrong = createPool(inject("ownerUrl"));
    try {
      await expect(assertConnectionRole(wrong, "app_user")).rejects.toThrow(/DB_ROLE_MISMATCH/);
    } finally {
      await wrong.end();
    }
  });
});
