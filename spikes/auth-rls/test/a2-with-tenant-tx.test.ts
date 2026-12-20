// A2：Drizzle ＋ node-postgres のプールでの withTenantTx（T0-14、RLS-02・07・15、WRAP-02、V-5 のローカル版）
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { kySheetDraftWrite, kySheets, memberships, siteMembers, sites, tenants } from "../src/db/schema";
import { createTenantDb, TenantContextError } from "../src/db/with-tenant-tx";
import { appPool, createTenantFixture, errorMessage, ownerClient, pgErrorCode, type TenantFixture } from "./helpers";

let owner: Client;
let pool: Pool;
let A: TenantFixture;
let B: TenantFixture;

beforeAll(async () => {
  owner = await ownerClient();
  A = await createTenantFixture(owner, "A2-A");
  B = await createTenantFixture(owner, "A2-B");
  pool = appPool(3);
});
afterAll(async () => {
  await owner.end();
  await pool.end();
});

const uid = (p: { userId: string | null }) => p.userId as string;

describe("A2 テナント分離（withTenantTx 経由）", () => {
  it("会社A の管理者は自社の行だけ読める。会社B の行は ID 指定でも0件", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const r = await withTenantTx(uid(A.admin), A.tenantId, async (tx) => ({
      tenants: await tx.select().from(tenants),
      sheets: await tx.select({ id: kySheets.id, tenantId: kySheets.tenantId }).from(kySheets),
      members: await tx.select({ tenantId: memberships.tenantId }).from(memberships),
      bSheet: await tx.select().from(kySheets).where(eq(kySheets.id, B.confirmedSheetId)),
      bSites: await tx.select().from(sites).where(eq(sites.tenantId, B.tenantId)),
    }));
    expect(r.tenants.map((t) => t.id)).toEqual([A.tenantId]);
    expect(r.sheets.length).toBeGreaterThanOrEqual(3);
    expect(new Set(r.sheets.map((s) => s.tenantId))).toEqual(new Set([A.tenantId]));
    expect(new Set(r.members.map((m) => m.tenantId))).toEqual(new Set([A.tenantId]));
    expect(r.bSheet).toHaveLength(0);
    expect(r.bSites).toHaveLength(0);
  });

  it("作業員は担当現場の確定済みシートだけ読め、他人の名簿は読めない", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const r = await withTenantTx(uid(A.worker), A.tenantId, async (tx) => ({
      sheets: await tx.select({ id: kySheets.id }).from(kySheets),
      members: await tx.select({ id: memberships.id }).from(memberships),
      siteMembers: await tx.select().from(siteMembers),
    }));
    expect(r.sheets.map((s) => s.id)).toEqual([A.confirmedSheetId]); // 下書き・担当外の現場は見えない
    expect(r.members.map((m) => m.id)).toEqual([A.worker.memberId]); // 自分の行だけ
    expect(r.siteMembers.map((m) => m.memberId)).toEqual([A.worker.memberId]);
  });

  it("他社への書き込みは失敗する（INSERT は WITH CHECK 違反、UPDATE は0件）", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const insertMsg = await errorMessage(
      withTenantTx(uid(A.foreman), A.tenantId, (tx) =>
        tx.insert(kySheetDraftWrite).values({
          id: randomUUID(),
          tenantId: B.tenantId,
          siteId: B.site1Id,
          workDate: "2026-12-18",
          createdByMemberId: A.foreman.memberId,
          createdByUserId: uid(A.foreman),
        }),
      ),
    );
    expect(insertMsg).toMatch(/row-level security/);

    const updated = await withTenantTx(uid(A.admin), A.tenantId, (tx) =>
      tx.update(sites).set({ name: "書き換え" }).where(eq(sites.id, B.site1Id)).returning(),
    );
    expect(updated).toHaveLength(0);
    const still = await owner.query("select name from sites where id = $1", [B.site1Id]);
    expect(still.rows[0].name).not.toBe("書き換え");
  });

  it("自社の正当な書き込みは通る（拒否しすぎていない。RLS-15）", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const id = randomUUID();
    await withTenantTx(uid(A.foreman), A.tenantId, (tx) =>
      tx.insert(kySheetDraftWrite).values({
        id,
        tenantId: A.tenantId,
        siteId: A.site1Id,
        workDate: "2026-12-18",
        createdByMemberId: A.foreman.memberId,
        createdByUserId: uid(A.foreman),
      }),
    );
    const r = await owner.query("select tenant_id from ky_sheets where id = $1", [id]);
    expect(r.rows[0].tenant_id).toBe(A.tenantId);
  });

  it("Drizzle の全列定義（kySheets）で INSERT すると、確定の列を指定しなくても列権限で拒否される", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const msg = await errorMessage(
      withTenantTx(uid(A.foreman), A.tenantId, (tx) =>
        tx.insert(kySheets).values({
          id: randomUUID(),
          tenantId: A.tenantId,
          siteId: A.site1Id,
          workDate: "2026-12-18",
          createdByMemberId: A.foreman.memberId,
          createdByUserId: uid(A.foreman),
        }),
      ),
    );
    expect(msg).toBe("permission denied for table ky_sheets");
  });

  it("確定の列は app_user が直接書けない（列権限）", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const msg = await errorMessage(
      withTenantTx(uid(A.foreman), A.tenantId, (tx) =>
        tx.update(kySheets).set({ status: "confirmed" }).where(eq(kySheets.id, A.draftSheetId)),
      ),
    );
    expect(msg).toMatch(/permission denied/);
  });
});

describe("A2 文脈が未設定・不正なとき（D-047：どちらも閉じる側）", () => {
  it("利用者 ID が空ならラッパーは fn を呼ばずに AUTH_REQUIRED", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const fn = vi.fn(async () => 1);
    await expect(withTenantTx("", A.tenantId, fn)).rejects.toMatchObject({ code: "AUTH_REQUIRED" });
    await expect(withTenantTx(null, A.tenantId, fn)).rejects.toBeInstanceOf(TenantContextError);
    expect(fn).not.toHaveBeenCalled();
  });

  it("所属のないテナント・停止中の利用者は fn を呼ばずに MEMBERSHIP_INACTIVE", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const fn = vi.fn(async () => 1);
    await expect(withTenantTx(uid(A.admin), B.tenantId, fn)).rejects.toMatchObject({ code: "MEMBERSHIP_INACTIVE" });
    await owner.query("update memberships set status = 'suspended' where id = $1", [A.workerOffSite.memberId]);
    await expect(withTenantTx(uid(A.workerOffSite), A.tenantId, fn)).rejects.toMatchObject({
      code: "MEMBERSHIP_INACTIVE",
    });
    expect(fn).not.toHaveBeenCalled();
  });

  it("ラッパーを通さない app_user の問い合わせは全表0件、書き込みは失敗", async () => {
    for (const t of ["tenants", "memberships", "sites", "site_members", "ky_sheets"]) {
      const r = await pool.query(`select count(*)::int as n from ${t}`);
      expect(r.rows[0].n, t).toBe(0);
    }
    expect(
      await pgErrorCode(pool.query("insert into sites (tenant_id, name) values ($1, 'x')", [A.tenantId])),
    ).toBe("42501");
  });

  it("app.tenant_id を所属のないテナントに直接設定しても0件（補助関数が所属を確かめる）", async () => {
    const c = await pool.connect();
    try {
      await c.query("begin");
      await c.query("select set_config('app.user_id', $1, true), set_config('app.tenant_id', $2, true)", [
        uid(A.admin),
        B.tenantId,
      ]);
      const r = await c.query("select (select count(*) from sites)::int as s, (select count(*) from ky_sheets)::int as k");
      expect(r.rows[0]).toEqual({ s: 0, k: 0 });
      await c.query("rollback");
    } finally {
      c.release();
    }
  });
});

describe("A2 プールで接続を使い回しても値が持ち越されない", () => {
  it("max=1 のプール：同じ接続で、トランザクション後は app.* が空に戻る（成功・失敗とも）", async () => {
    const one = appPool(1);
    const { withTenantTx } = createTenantDb(one);
    try {
      const inside = await withTenantTx(uid(A.admin), A.tenantId, async (tx) => {
        const r = await tx.execute(
          sql`select pg_backend_pid() as pid, current_setting('app.user_id', true) as u, current_setting('app.tenant_id', true) as t`,
        );
        return r.rows[0] as { pid: number; u: string; t: string };
      });
      expect(inside.u).toBe(uid(A.admin));
      expect(inside.t).toBe(A.tenantId);

      const after = await one.query(
        "select pg_backend_pid() as pid, current_setting('app.user_id', true) as u, current_setting('app.tenant_id', true) as t, (select count(*) from ky_sheets)::int as n",
      );
      // 一度使った独自設定は「空文字」で残る（NULL ではない）ため、補助関数は nullif(…, '') が必須
      expect(after.rows[0]).toEqual({ pid: inside.pid, u: "", t: "", n: 0 });

      await expect(
        withTenantTx(uid(B.admin), B.tenantId, async () => {
          throw new Error("業務エラー");
        }),
      ).rejects.toThrow("業務エラー");
      const afterError = await one.query(
        "select pg_backend_pid() as pid, current_setting('app.user_id', true) as u, current_setting('app.tenant_id', true) as t",
      );
      expect(afterError.rows[0]).toEqual({ pid: inside.pid, u: "", t: "" });
    } finally {
      await one.end();
    }
  });

  it("並行40件（会社A・B交互、max=3）：各トランザクションは自社のデータと自分の設定値だけを見る", async () => {
    const { withTenantTx } = createTenantDb(pool);
    const jobs = Array.from({ length: 40 }, (_, i) => {
      const f = i % 2 === 0 ? A : B;
      const user = i % 4 < 2 ? f.admin : f.foreman;
      return withTenantTx(uid(user), f.tenantId, async (tx) => {
        await tx.execute(sql`select pg_sleep(${Math.random() * 0.02})`);
        const s = await tx.execute(
          sql`select current_setting('app.user_id', true) as u, current_setting('app.tenant_id', true) as t, pg_backend_pid() as pid`,
        );
        const rows = await tx.select({ tenantId: kySheets.tenantId }).from(kySheets);
        return { expectTenant: f.tenantId, expectUser: uid(user), s: s.rows[0] as { u: string; t: string; pid: number }, rows };
      });
    });
    const results = await Promise.all(jobs);
    const pids = new Set(results.map((r) => r.s.pid));
    expect(pids.size).toBeLessThanOrEqual(3); // 接続は使い回されている
    for (const r of results) {
      expect(r.s.u).toBe(r.expectUser);
      expect(r.s.t).toBe(r.expectTenant);
      expect(r.rows.length).toBeGreaterThan(0);
      expect(r.rows.every((x) => x.tenantId === r.expectTenant)).toBe(true);
    }
  });
});
