// B6：独自プラグイン worker-device（招待トークンで端末登録、登録済み端末＋PIN でログイン）
// セッションは ctx.context.internalAdapter.createSession ＋ setSessionCookie で発行（DATABASE.md §8.4、V-1）
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { SpikeAuth } from "../src/auth/auth";
import { randomToken, sha256Hex } from "../src/auth/crypto";
import { authPool, call, createInvite, createTenantFixture, makeAuth, ownerClient, type TenantFixture } from "./helpers";

let owner: Client;
let pool: Pool;
let auth: SpikeAuth;
let f: TenantFixture;
const PIN = "284913"; // テスト用のダミー PIN
const device1Secret = randomToken();
let device1Id: string;
let firstCookie: string;

beforeAll(async () => {
  owner = await ownerClient();
  pool = authPool();
  auth = makeAuth(pool);
  f = await createTenantFixture(owner, "B6", { workerWithLogin: false });
});
afterAll(async () => {
  await owner.end();
  await pool.end();
});

describe("B6 端末登録（/worker-device/activate）", () => {
  it("弱い PIN（連番・同じ数字・桁不足）は 422 PIN_WEAK、招待は使われない", async () => {
    const token = await createInvite(owner, f, f.worker.memberId, "worker_device");
    for (const pin of ["123456", "000000", "98765", "654321"]) {
      const r = await call(auth.handler, "/worker-device/activate", {
        body: { token, pin, device_secret: device1Secret },
      });
      expect(r.status, pin).toBe(422);
      expect(r.json).toMatchObject({ code: "PIN_WEAK" });
    }
    const inv = await owner.query("select used_at from invites where token_hash = $1", [sha256Hex(token)]);
    expect(inv.rows[0].used_at).toBeNull();
    await owner.query("update invites set revoked_at = now() where token_hash = $1", [sha256Hex(token)]);
  });

  it("招待トークンで端末を登録すると、利用者が作られセッション Cookie が発行される", async () => {
    const token = await createInvite(owner, f, f.worker.memberId, "worker_device");
    const r = await call(auth.handler, "/worker-device/activate", {
      body: { token, pin: PIN, device_secret: device1Secret, device_label: "iPhone / Safari" },
    });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: "succeeded", member_id: f.worker.memberId });
    device1Id = (r.json as { device_id: string }).device_id;
    firstCookie = r.cookie;
    expect(r.setCookie.find((c) => c.startsWith("better-auth.session_token="))).toMatch(/HttpOnly.*SameSite=Lax|SameSite=Lax.*HttpOnly/i);

    const s = await call(auth.handler, "/get-session", { cookie: r.cookie });
    const user = (s.json as { user: { id: string; email: string } }).user;
    expect(user.email).toMatch(/^w-[0-9a-f-]{36}@workers\.invalid$/);
    const m = await owner.query("select user_id from memberships where id = $1", [f.worker.memberId]);
    expect(m.rows[0].user_id).toBe(user.id);
    // 作業員はパスワードのアカウント行を持たない（メール＋パスワードではログインできない）
    const acc = await owner.query("select count(*)::int as n from auth_accounts where user_id = $1", [user.id]);
    expect(acc.rows[0].n).toBe(0);

    // 再利用不可
    const again = await call(auth.handler, "/worker-device/activate", {
      body: { token, pin: PIN, device_secret: randomToken() },
    });
    expect(again.status).toBe(404);
    expect(again.json).toMatchObject({ code: "INVITE_INVALID" });
  });

  it("DB には PIN・端末の秘密値の平文を保存しない（scrypt ハッシュと SHA-256 だけ）", async () => {
    const pin = await owner.query("select pin_hash from pin_credentials where member_id = $1", [f.worker.memberId]);
    expect(pin.rows[0].pin_hash).toMatch(/^scrypt\$16384\$16\$1\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/);
    expect(pin.rows[0].pin_hash).not.toContain(PIN);
    const dev = await owner.query("select device_secret_hash from registered_devices where id = $1", [device1Id]);
    expect(dev.rows[0].device_secret_hash).toBe(sha256Hex(device1Secret));
    const ip = await owner.query("select ip_hash from access_attempts where device_id = $1 limit 1", [device1Id]);
    expect(ip.rows[0].ip_hash).toMatch(/^[0-9a-f]{64}$/); // IP は HMAC
  });
});

describe("B6 PIN ログイン（/worker-device/pin-login）", () => {
  it("登録済み端末＋正しい PIN でセッションが発行される", async () => {
    const r = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: device1Id, device_secret: device1Secret, pin: PIN },
    });
    expect(r.status).toBe(200);
    const s = await call(auth.handler, "/get-session", { cookie: r.cookie });
    expect(s.json).toMatchObject({ user: { email: expect.stringMatching(/@workers\.invalid$/) } });
  });

  it("登録されていない端末（秘密値が違う）からは、正しい PIN でも照合せず 401 DEVICE_NOT_REGISTERED", async () => {
    const r = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: device1Id, device_secret: randomToken(), pin: PIN },
    });
    expect(r.status).toBe(401);
    expect(r.json).toMatchObject({ code: "DEVICE_NOT_REGISTERED" });
    expect(r.cookie).toBe("");
    // 失敗回数（人単位）は増えない：端末の秘密値を持たない人はロックを起こせない
    const p = await owner.query("select consecutive_failures from pin_credentials where member_id = $1", [
      f.worker.memberId,
    ]);
    expect(p.rows[0].consecutive_failures).toBe(0);
  });

  it("再登録（機種変更）すると古い端末は使えなくなり、古いセッションも失効する", async () => {
    const token = await createInvite(owner, f, f.worker.memberId, "worker_device");
    const device2Secret = randomToken();
    const r = await call(auth.handler, "/worker-device/activate", {
      body: { token, pin: "583920", device_secret: device2Secret },
    });
    expect(r.status).toBe(200);
    const old = await call(auth.handler, "/worker-device/pin-login", {
      body: { device_id: device1Id, device_secret: device1Secret, pin: PIN },
    });
    expect(old.status).toBe(401);
    const oldSession = await call(auth.handler, "/get-session", { cookie: firstCookie });
    expect(oldSession.json).toBeNull();
    const newSession = await call(auth.handler, "/get-session", { cookie: r.cookie });
    expect(newSession.json).not.toBeNull();
  });

  it("https の baseURL では Cookie に __Secure- 接頭辞と Secure 属性が付く", async () => {
    const httpsBase = "https://safeflow.example.invalid";
    const httpsAuth = makeAuth(pool, httpsBase);
    const token = await createInvite(owner, f, f.worker.memberId, "worker_device");
    const r = await call(httpsAuth.handler, "/worker-device/activate", {
      baseURL: httpsBase,
      body: { token, pin: "583920", device_secret: randomToken() },
    });
    expect(r.status).toBe(200);
    const c = r.setCookie.find((x) => x.startsWith("__Secure-better-auth.session_token="));
    console.log("session cookie attributes:", c?.split(";").slice(1).join(";"));
    expect(c).toMatch(/;\s*Secure/i);
    expect(c).toMatch(/HttpOnly/i);
  });
});
