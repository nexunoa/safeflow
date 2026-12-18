// B5：Better Auth（auth_user 接続）で職長のメール＋パスワードのアカウントを作り、標準のログインが通ること
// アカウントは個人招待からだけ作る（disableSignUp）。DB 関数で作ったパスワードハッシュで /sign-in/email が通るか（V-1）
import type { Client, Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { assertConnectionRole } from "../src/db/pool";
import type { SpikeAuth } from "../src/auth/auth";
import { authPool, call, createInvite, createTenantFixture, makeAuth, ownerClient, type TenantFixture } from "./helpers";

let owner: Client;
let pool: Pool;
let auth: SpikeAuth;
let f: TenantFixture;
let foremanMemberId: string;
let email: string;
let token: string;
const PASSWORD = "dummy-password-for-spike-only";

beforeAll(async () => {
  owner = await ownerClient();
  pool = authPool();
  auth = makeAuth(pool);
  f = await createTenantFixture(owner, "B5");
  // ログインをまだ持たない職長（招待前）
  foremanMemberId = (
    await owner.query(
      "insert into memberships (tenant_id, role, display_name) values ($1, 'foreman', '架空 新任職長') returning id",
      [f.tenantId],
    )
  ).rows[0].id;
  email = `new-foreman-${foremanMemberId}@example.invalid`;
  token = await createInvite(owner, f, foremanMemberId, "staff_account", email);
});
afterAll(async () => {
  await owner.end();
  await pool.end();
});

describe("B5 職長のメール＋パスワード（auth_user 接続）", () => {
  it("Better Auth のプールは auth_user で接続している", async () => {
    await expect(assertConnectionRole(pool, "auth_user")).resolves.toBeUndefined();
  });

  it("公開の新規登録（/sign-up/email）は拒否される", async () => {
    const r = await call(auth.handler, "/sign-up/email", {
      body: { email: `self-${foremanMemberId}@example.invalid`, password: PASSWORD, name: "x" },
    });
    expect(r.status).toBe(400);
    console.log("sign-up response:", JSON.stringify(r.json));
    const n = await owner.query("select count(*)::int as n from auth_users where email like 'self-%'");
    expect(n.rows[0].n).toBe(0);
  });

  it("短いパスワードは拒否（minPasswordLength=12）", async () => {
    const r = await call(auth.handler, "/staff-invite/accept", { body: { token, password: "short-pw" } });
    expect(r.status).toBe(422);
    expect(r.json).toMatchObject({ code: "PASSWORD_WEAK" });
  });

  it("招待の利用でアカウントが作られ、セッション Cookie が発行される", async () => {
    const r = await call(auth.handler, "/staff-invite/accept", { body: { token, password: PASSWORD } });
    expect(r.status).toBe(200);
    expect(r.json).toMatchObject({ status: "succeeded", member_id: foremanMemberId });
    const sessionCookie = r.setCookie.find((c) => c.startsWith("better-auth.session_token="));
    expect(sessionCookie).toMatch(/HttpOnly/i);
    expect(sessionCookie).toMatch(/SameSite=Lax/i);

    const user = (
      await owner.query(
        `select u.id, u.email, a.provider_id, a.account_id, a.password like '%:%' as hashed
           from memberships m join auth_users u on u.id = m.user_id
           join auth_accounts a on a.user_id = u.id where m.id = $1`,
        [foremanMemberId],
      )
    ).rows[0];
    expect(user).toMatchObject({ email, provider_id: "credential", account_id: user.id, hashed: true });
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);

    const s = await call(auth.handler, "/get-session", { cookie: r.cookie });
    expect(s.json).toMatchObject({ user: { id: user.id, email } });
  });

  it("同じ招待はもう使えず、失敗は access_attempts に残る", async () => {
    const r = await call(auth.handler, "/staff-invite/accept", { body: { token, password: PASSWORD } });
    expect(r.status).toBe(404);
    expect(r.json).toMatchObject({ code: "INVITE_INVALID" });
    const n = await owner.query(
      "select count(*)::int as n from access_attempts where kind = 'staff_invite_accept' and failure_reason = 'invalid_token'",
    );
    expect(n.rows[0].n).toBeGreaterThanOrEqual(1);
  });

  it("標準の /sign-in/email でログインできる（DB 関数で保存したハッシュが Better Auth の照合と互換）", async () => {
    const ok = await call(auth.handler, "/sign-in/email", { body: { email, password: PASSWORD } });
    expect(ok.status).toBe(200);
    const s = await call(auth.handler, "/get-session", { cookie: ok.cookie });
    expect(s.json).toMatchObject({ user: { email } });

    const ng = await call(auth.handler, "/sign-in/email", { body: { email, password: "dummy-wrong-password" } });
    expect(ng.status).toBe(401);
  });

  it("レート制限を DB 保存（auth_rate_limits、列名 last_request）にすると記録され、超過で 429", async () => {
    const limited = makeAuth(pool, undefined, true);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      statuses.push(
        (await call(limited.handler, "/sign-in/email", { body: { email, password: "dummy-wrong-password" } })).status,
      );
    }
    console.log("sign-in statuses with rate limit:", statuses.join(","));
    expect(statuses).toContain(429);
    const rl = await owner.query("select key, count, last_request from auth_rate_limits");
    expect(rl.rows.length).toBeGreaterThanOrEqual(1);
    expect(Number(rl.rows[0].last_request)).toBeGreaterThan(0);
  });
});
