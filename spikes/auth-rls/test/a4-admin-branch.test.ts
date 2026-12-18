// A4：SECURITY DEFINER 関数の管理者分岐に「対象が自社の人か」を入れる（T0-16、RLS-09）
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTenantDb } from "../src/db/with-tenant-tx";
import { appPool, createTenantFixture, errorMessage, ownerClient, type TenantFixture } from "./helpers";

let owner: Client;
let pool: Pool;
let A: TenantFixture;
let B: TenantFixture;

const lock = (memberId: string, tenantId: string) =>
  owner.query(
    `insert into pin_credentials (member_id, tenant_id, pin_hash, consecutive_failures, locked_at)
     values ($1, $2, 'scrypt$dummy-hash-for-test', 10, now())
     on conflict (member_id) do update set consecutive_failures = 10, locked_at = now()`,
    [memberId, tenantId],
  );
const isLocked = async (memberId: string) =>
  (await owner.query("select locked_at is not null as l from pin_credentials where member_id = $1", [memberId])).rows[0]
    .l as boolean;
const addSession = (userId: string) =>
  owner.query(
    "insert into auth_sessions (expires_at, token, updated_at, user_id) values (now() + interval '1 day', $1, now(), $2)",
    [`dummy-session-token-${randomUUID()}`, userId],
  );
const sessionCount = async (userId: string) =>
  (await owner.query("select count(*)::int as n from auth_sessions where user_id = $1", [userId])).rows[0].n as number;

beforeAll(async () => {
  owner = await ownerClient();
  A = await createTenantFixture(owner, "A4-A");
  B = await createTenantFixture(owner, "A4-B");
  pool = appPool(2);
});
afterAll(async () => {
  await owner.end();
  await pool.end();
});

const callAs = (userId: string | null, tenantId: string, q: ReturnType<typeof sql>) =>
  createTenantDb(pool).withTenantTx(userId, tenantId, async (tx) => (await tx.execute(q)).rows[0]);

describe("A4 unlock_pin（管理者分岐に自社条件あり）", () => {
  it("会社A の管理者は会社B の作業員の PIN を解除できない（存在を漏らさず TARGET_NOT_FOUND）", async () => {
    await lock(B.worker.memberId, B.tenantId);
    const msg = await errorMessage(
      callAs(A.admin.userId, A.tenantId, sql`select private.unlock_pin(${B.worker.memberId}) as r`),
    );
    expect(msg).toBe("TARGET_NOT_FOUND");
    expect(await isLocked(B.worker.memberId)).toBe(true);
  });

  it("会社A の管理者は自社の作業員（担当外を含む）を解除できる", async () => {
    await lock(A.workerOffSite.memberId, A.tenantId);
    const r = await callAs(A.admin.userId, A.tenantId, sql`select private.unlock_pin(${A.workerOffSite.memberId}) as r`);
    expect(r).toEqual({ r: { result: "succeeded" } });
    expect(await isLocked(A.workerOffSite.memberId)).toBe(false);
  });

  it("職長は担当現場の作業員だけ解除できる（担当外の作業員・他社は不可）", async () => {
    await lock(A.worker.memberId, A.tenantId);
    await lock(A.workerOffSite.memberId, A.tenantId);
    const ok = await callAs(A.foreman.userId, A.tenantId, sql`select private.unlock_pin(${A.worker.memberId}) as r`);
    expect(ok).toEqual({ r: { result: "succeeded" } });
    expect(
      await errorMessage(
        callAs(A.foreman.userId, A.tenantId, sql`select private.unlock_pin(${A.workerOffSite.memberId}) as r`),
      ),
    ).toBe("TARGET_NOT_FOUND");
    expect(
      await errorMessage(callAs(A.foreman.userId, A.tenantId, sql`select private.unlock_pin(${B.worker.memberId}) as r`)),
    ).toBe("TARGET_NOT_FOUND");
    expect(await isLocked(A.workerOffSite.memberId)).toBe(true);
  });

  it("対照：自社条件のない素朴な版では、会社A の管理者が会社B の PIN を解除できてしまう", async () => {
    await lock(B.worker.memberId, B.tenantId);
    await owner.query(`
      create function private.unlock_pin_naive(p_member_id uuid) returns jsonb
      language plpgsql security definer set search_path = '' as $$
      begin
        if not (private.is_tenant_admin() or private.can_manage_worker(p_member_id)) then
          raise exception using errcode = 'P0001', message = 'TARGET_NOT_FOUND';
        end if;
        update public.pin_credentials set consecutive_failures = 0, locked_at = null where member_id = p_member_id;
        return jsonb_build_object('result', 'succeeded');
      end $$`);
    await owner.query("grant execute on function private.unlock_pin_naive(uuid) to app_user");
    try {
      const r = await callAs(A.admin.userId, A.tenantId, sql`select private.unlock_pin_naive(${B.worker.memberId}) as r`);
      expect(r).toEqual({ r: { result: "succeeded" } });
      expect(await isLocked(B.worker.memberId)).toBe(false); // 他社の PIN が解除された（不具合の再現）
    } finally {
      await owner.query("drop function private.unlock_pin_naive(uuid)");
    }
  });
});

describe("A4 revoke_user_sessions（app_user から auth_sessions を消せる唯一の経路）", () => {
  it("会社A の管理者は会社B の作業員のセッションを消せない。自社の作業員のは消せる", async () => {
    await addSession(B.worker.userId!);
    await addSession(A.worker.userId!);
    expect(
      await errorMessage(
        callAs(A.admin.userId, A.tenantId, sql`select private.revoke_user_sessions(${B.worker.memberId}) as r`),
      ),
    ).toBe("TARGET_NOT_FOUND");
    expect(await sessionCount(B.worker.userId!)).toBe(1);
    const r = await callAs(A.admin.userId, A.tenantId, sql`select private.revoke_user_sessions(${A.worker.memberId}) as r`);
    expect(r).toEqual({ r: { result: "succeeded", revoked: 1 } });
    expect(await sessionCount(A.worker.userId!)).toBe(0);
  });
});

describe("A4 confirm_ky_sheet（RLS-09：他社のシート ID を渡す）", () => {
  it("会社A の職長が会社B のシートを確定しようとすると KY_SHEET_NOT_FOUND、B は下書きのまま", async () => {
    const msg = await errorMessage(
      callAs(A.foreman.userId, A.tenantId, sql`select private.confirm_ky_sheet(${B.draftSheetId}, 0) as r`),
    );
    expect(msg).toBe("KY_SHEET_NOT_FOUND");
    const st = await owner.query("select status from ky_sheets where id = $1", [B.draftSheetId]);
    expect(st.rows[0].status).toBe("draft");
  });

  it("自社の下書きは確定できる（関数は必要な行を扱える）。確定済みは再確定できない", async () => {
    const r = await callAs(A.foreman.userId, A.tenantId, sql`select private.confirm_ky_sheet(${A.draftSheetId}, 0) as r`);
    expect(r).toEqual({ r: { result: "succeeded", sheet_id: A.draftSheetId } });
    const row = (await owner.query("select status, confirmed_by_name from ky_sheets where id = $1", [A.draftSheetId]))
      .rows[0];
    expect(row).toEqual({ status: "confirmed", confirmed_by_name: A.foreman.name });
    expect(
      await errorMessage(
        callAs(A.foreman.userId, A.tenantId, sql`select private.confirm_ky_sheet(${A.draftSheetId}, 0) as r`),
      ),
    ).toBe("KY_SHEET_IMMUTABLE");
  });

  it("作業員は確定できない（FORBIDDEN）", async () => {
    expect(
      await errorMessage(
        callAs(A.worker.userId, A.tenantId, sql`select private.confirm_ky_sheet(${A.confirmedSheetId}, 0) as r`),
      ),
    ).toBe("FORBIDDEN");
  });
});
