// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import { environmentLabel, isProductionDeployment, readJsonBody } from "./http";

afterEach(() => {
  vi.unstubAllEnvs();
});

function post(body: BodyInit | null, headers: Record<string, string> = {}) {
  return new Request("http://localhost/spike/device-check/api/report", {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body,
  });
}

describe("本番では動かさない", () => {
  test("VERCEL_ENV=production のときだけ本番とみなす", () => {
    vi.stubEnv("VERCEL_ENV", "production");
    expect(isProductionDeployment()).toBe(true);
    vi.stubEnv("VERCEL_ENV", "preview");
    expect(isProductionDeployment()).toBe(false);
    expect(environmentLabel()).toBe("preview");
    vi.stubEnv("VERCEL_ENV", undefined);
    expect(isProductionDeployment()).toBe(false);
    expect(environmentLabel()).toBe("local");
  });
});

describe("本文の読み取り（上限つき）", () => {
  test("JSON を読む", async () => {
    expect(await readJsonBody(post('{"a":1}'), 100)).toEqual({ ok: true, value: { a: 1 } });
  });

  test("上限を超えたら 413（Content-Length が無くても途中でやめる）", async () => {
    expect(await readJsonBody(post(JSON.stringify({ a: "x".repeat(200) })), 100)).toMatchObject({
      ok: false,
      status: 413,
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 10; i += 1) controller.enqueue(new TextEncoder().encode("x".repeat(50)));
        controller.close();
      },
    });
    const req = new Request("http://localhost/x", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: stream,
      duplex: "half",
    } as RequestInit);
    expect(await readJsonBody(req, 100)).toMatchObject({ ok: false, status: 413 });
  });

  test("JSON でない Content-Type は 415、壊れた JSON は 400", async () => {
    expect(
      await readJsonBody(post("a=1", { "Content-Type": "application/x-www-form-urlencoded" }), 100),
    ).toMatchObject({ ok: false, status: 415 });
    expect(await readJsonBody(post("{"), 100)).toMatchObject({ ok: false, status: 400 });
  });
});
