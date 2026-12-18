// B8：Next.js の Route Handler（toNextJsHandler）に載せた形の最小確認。
// ここでは route.ts が export する GET/POST を Web 標準の Request で直接呼ぶだけ。
// Next.js のサーバ上での動作・ブラウザ・iOS ホーム画面アプリでの Cookie 維持は未検証（この環境では不可）。
import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, inject } from "vitest";
import type { BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint } from "better-auth/api";
import { createSpikeAuth } from "../src/auth/auth";
import { randomToken } from "../src/auth/crypto";
import {
  authPool,
  BASE_URL,
  call,
  createInvite,
  createTenantFixture,
  dummySecret,
  ownerClient,
  type TenantFixture,
} from "./helpers";

let owner: Client;
let f: TenantFixture;
let route: { GET: (req: Request) => Promise<Response>; POST: (req: Request) => Promise<Response> };

beforeAll(async () => {
  owner = await ownerClient();
  f = await createTenantFixture(owner, "B8", { workerWithLogin: false });
  process.env.DATABASE_URL_AUTH = inject("authUrl");
  process.env.BETTER_AUTH_SECRET = dummySecret("better-auth-secret");
  process.env.BETTER_AUTH_URL = BASE_URL;
  process.env.IP_HASH_KEY = dummySecret("ip-hash-key");
  route = await import("../src/next/route");
});
afterAll(async () => {
  await owner.end();
});

describe("B8 Route Handler（app/api/auth/[...all]/route.ts 相当）", () => {
  it("POST で端末登録し、GET /get-session でセッションを読める", async () => {
    const token = await createInvite(owner, f, f.worker.memberId, "worker_device");
    const activated = await call(route.POST, "/worker-device/activate", {
      body: { token, pin: "284913", device_secret: randomToken() },
    });
    expect(activated.status).toBe(200);
    const s = await call(route.GET, "/get-session", { cookie: activated.cookie });
    expect(s.status).toBe(200);
    expect(s.json).toMatchObject({ user: { email: expect.stringMatching(/@workers\.invalid$/) } });
  });

  it("ログアウト（/sign-out）でセッションが消える", async () => {
    const token = await createInvite(owner, f, f.worker.memberId, "worker_device");
    const activated = await call(route.POST, "/worker-device/activate", {
      body: { token, pin: "284913", device_secret: randomToken() },
    });
    const out = await call(route.POST, "/sign-out", { cookie: activated.cookie, body: {} });
    expect(out.status).toBe(200);
    const s = await call(route.GET, "/get-session", { cookie: activated.cookie });
    expect(s.json).toBeNull();
  });

  it("別オリジンからの POST：ログイン前（Cookie なし）の独自エンドポイントも、Cookie 付きの要求も 403", async () => {
    const evil = "https://attacker.example.invalid";
    const preLogin = await route.POST(
      new Request(`${BASE_URL}/api/auth/worker-device/pin-login`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: evil },
        body: JSON.stringify({ device_id: crypto.randomUUID(), device_secret: randomToken(), pin: "284913" }),
      }),
    );
    expect(preLogin.status).toBe(403);
    expect(await preLogin.json()).toMatchObject({ code: "INVALID_ORIGIN" });

    const withCookie = await route.POST(
      new Request(`${BASE_URL}/api/auth/sign-out`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: evil, cookie: "better-auth.session_token=dummy" },
        body: "{}",
      }),
    );
    expect(withCookie.status).toBe(403);
  });

  it("対照：formCsrfMiddleware を付けない独自エンドポイントは、Cookie なしの別オリジン POST を通してしまう", async () => {
    const probe = {
      id: "csrf-probe",
      endpoints: {
        csrfProbe: createAuthEndpoint("/csrf-probe/no-guard", { method: "POST" }, async (ctx) => ctx.json({ reached: true })),
      },
    } satisfies BetterAuthPlugin;
    const pool = authPool(1);
    try {
      const auth = createSpikeAuth({
        pool,
        secret: dummySecret("better-auth-secret"),
        baseURL: BASE_URL,
        ipHashKey: dummySecret("ip-hash-key"),
        extraPlugins: [probe],
      });
      const res = await auth.handler(
        new Request(`${BASE_URL}/api/auth/csrf-probe/no-guard`, {
          method: "POST",
          headers: { "content-type": "application/json", origin: "https://attacker.example.invalid" },
          body: "{}",
        }),
      );
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ reached: true });
    } finally {
      await pool.end();
    }
  });
});
