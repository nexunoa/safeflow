// B7：PIN 誤りの失敗回数がロールバックされずに記録され、上限（10回【初期案】）でロックされる
// ロックの単位は DATABASE.md §8.5 どおり pin_credentials（人単位）。有効な端末は1人1台（再登録で古い端末を取消）。
import { sql } from "drizzle-orm";
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SpikeAuth } from "../src/auth/auth";
import { randomToken } from "../src/auth/crypto";
import { createTenantDb } from "../src/db/with-tenant-tx";
import {
  appPool,
  authPool,
  call,
  createInvite,
  createTenantFixture,
  makeAuth,
  ownerClient,
  type TenantFixture,
} from "./helpers";

let owner: Client;
let pool: Pool;
let app: Pool;
let auth: SpikeAuth;
let f: TenantFixture;
const PIN = "284913";
const WRONG = "739104";

async function activate(memberId: string) {
  const token = await createInvite(owner, f, memberId, "worker_device");
  const secret = randomToken();
  const r = await call(auth.handler, "/worker-device/activate", { body: { token, pin: PIN, device_secret: secret } });
  expect(r.status).toBe(200);
  return { deviceId: (r.json as { device_id: string }).device_id, secret };
}
// 別の接続（所有者）から読む＝コミット済みの値だけが見える
const pinState = async (memberId: string) =>
  (
    await owner.query("select consecutive_failures as n, locked_at is not null as locked from pin_credentials where member_id = $1", [
      memberId,
    ])
  ).rows[0] as { n: number; locked: boolean };

beforeAll(async () => {
  owner = await ownerClient();
  pool = authPool();
  app = appPool(2);
  auth = makeAuth(pool);
  f = await createTenantFixture(owner, "B7", { workerWithLogin: false });
});
afterAll(async () => {
  await owner.end();
  await pool.end();
  await app.end();
});

describe("B7 PIN の連続失敗とロック", () => {
  it("誤り1〜9回目：401 PIN_INCORRECT（残り回数付き）。応答の時点で失敗回数はコミット済み", async () => {
    const d = await activate(f.worker.memberId);
    for (let i = 1; i <= 9; i++) {
      const r = await call(auth.handler, "/worker-device/pin-login", {
        body: { device_id: d.deviceId, device_secret: d.secret, pin: WRONG },
      });
      expect(r.status).toBe(401);
      expect(r.json).toMatchObject({ code: "PIN_INCORRECT", remaining_attempts: 10 - i });
      expect(r.cookie).toBe("");
      expect(await pinState(f.worker.memberId)).toEqual({ n: i, locked: false });
    }

    // 10回目でロック（423）
    const tenth = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: d.deviceId, device_secret: d.secret, pin: WRONG },
    });
    expect(tenth.status).toBe(423);
    expect(tenth.json).toMatchObject({ code: "PIN_LOCKED" });
    expect(await pinState(f.worker.memberId)).toEqual({ n: 10, locked: true });

    // ロック後は正しい PIN でもセッションを出さない
    const correct = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: d.deviceId, device_secret: d.secret, pin: PIN },
    });
    expect(correct.status).toBe(423);
    expect(correct.cookie).toBe("");

    const attempts = await owner.query(
      `select failure_reason, count(*)::int as n from access_attempts
        where device_id = $1 and kind = 'pin_login' group by failure_reason order by failure_reason`,
      [d.deviceId],
    );
    console.table(attempts.rows);
    expect(attempts.rows).toEqual([
      { failure_reason: "locked", n: 2 }, // 10回目（記録時にロック）＋ロック後の試行
      { failure_reason: "pin_incorrect", n: 9 },
    ]);

    // 担当現場の職長が解除（app_user ＋ withTenantTx → private.unlock_pin）すると、正しい PIN で入れる
    const { withTenantTx } = createTenantDb(app);
    await withTenantTx(f.foreman.userId, f.tenantId, (tx) =>
      tx.execute(sql`select private.unlock_pin(${f.worker.memberId})`),
    );
    expect(await pinState(f.worker.memberId)).toEqual({ n: 0, locked: false });
    const after = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: d.deviceId, device_secret: d.secret, pin: PIN },
    });
    expect(after.status).toBe(200);
  });

  it("成功すると連続失敗は0に戻る", async () => {
    const d = await activate(f.workerOffSite.memberId);
    for (let i = 0; i < 3; i++) {
      await call(auth.handler, "/worker-device/pin-login", {
        body: { device_id: d.deviceId, device_secret: d.secret, pin: WRONG },
      });
    }
    expect(await pinState(f.workerOffSite.memberId)).toEqual({ n: 3, locked: false });
    const ok = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: d.deviceId, device_secret: d.secret, pin: PIN },
    });
    expect(ok.status).toBe(200);
    expect(await pinState(f.workerOffSite.memberId)).toEqual({ n: 0, locked: false });
  });

  it("並行12件の誤り：失敗の記録を取りこぼさず、ちょうど9件が 401・残り3件が 423（ロック）", async () => {
    const memberId = (
      await owner.query(
        "insert into memberships (tenant_id, role, display_name) values ($1, 'worker', '架空 並行試験') returning id",
        [f.tenantId],
      )
    ).rows[0].id as string;
    const d = await activate(memberId);
    const results = await Promise.all(
      Array.from({ length: 12 }, () =>
        call(auth.handler, "/worker-device/pin-login", {
          body: { device_id: d.deviceId, device_secret: d.secret, pin: WRONG },
        }),
      ),
    );
    const statuses = results.map((r) => r.status).sort();
    console.log("parallel wrong-PIN statuses:", statuses.join(","));
    const st = await pinState(memberId);
    expect(st.locked).toBe(true);
    // 照合まで進んだ試行の数だけ増える（ロック確認より前に読んだ試行は記録時に +1 される）
    const recorded = await owner.query(
      "select count(*)::int as n from access_attempts where device_id = $1 and failure_reason in ('pin_incorrect', 'locked')",
      [d.deviceId],
    );
    expect(recorded.rows[0].n).toBe(12);
    expect(st.n).toBeGreaterThanOrEqual(10);
    expect(st.n).toBeLessThanOrEqual(12);
    expect(statuses.filter((s) => s === 401)).toHaveLength(9);
  });
});
