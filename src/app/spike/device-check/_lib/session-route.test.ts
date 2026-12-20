// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, describe, expect, test, vi } from "vitest";
import { DELETE, GET, POST } from "../api/session/route";
import { COOKIE_PROBE_NAME } from "./cookie-probe";

afterEach(() => {
  vi.unstubAllEnvs();
});

const URL_BASE = "http://localhost:3000/spike/device-check/api/session";

describe("テスト用 Cookie の Route", () => {
  test("DELETE は、設定したときと同じ名前・path の Cookie を期限切れにする", async () => {
    vi.stubEnv("VERCEL_ENV", undefined);
    const set = await POST(
      new NextRequest(URL_BASE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    const setCookie = set.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain(`${COOKIE_PROBE_NAME}=`);
    expect(setCookie).toContain("Path=/spike/device-check");

    const res = DELETE(new NextRequest(URL_BASE, { method: "DELETE" }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ result: "deleted" });
    const cleared = res.headers.get("set-cookie") ?? "";
    expect(cleared).toContain(`${COOKIE_PROBE_NAME}=;`);
    expect(cleared).toContain("Path=/spike/device-check");
    expect(cleared).toContain("Max-Age=0");
    expect(cleared.toLowerCase()).toContain("httponly");
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test.each(["production", "development"])("VERCEL_ENV=%s では GET・POST・DELETE とも 404", async (env) => {
    vi.stubEnv("VERCEL_ENV", env);
    expect(GET(new NextRequest(URL_BASE)).status).toBe(404);
    expect(DELETE(new NextRequest(URL_BASE, { method: "DELETE" })).status).toBe(404);
    const post = await POST(
      new NextRequest(URL_BASE, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      }),
    );
    expect(post.status).toBe(404);
  });
});
