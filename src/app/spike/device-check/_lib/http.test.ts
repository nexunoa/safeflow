// @vitest-environment node
import { afterEach, describe, expect, test, vi } from "vitest";
import { environmentLabel, isDeviceCheckEnabled, readJsonBody } from "./http";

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

describe("動かす環境（許可する環境だけを挙げる）", () => {
  test.each<[string | undefined, boolean, "preview" | "local"]>([
    // ローカル（next dev・next start）は VERCEL_ENV が未設定
    [undefined, true, "local"],
    ["preview", true, "preview"],
    // Vercel 上のほかの環境は 404
    ["production", false, "local"],
    ["development", false, "local"],
    // 知らない値・空文字・大文字違いも動かさない
    ["staging", false, "local"],
    ["", false, "local"],
    ["Preview", false, "local"],
  ])("VERCEL_ENV=%j → 動かす %s", (value, enabled, label) => {
    vi.stubEnv("VERCEL_ENV", value);
    expect(isDeviceCheckEnabled()).toBe(enabled);
    expect(environmentLabel()).toBe(label);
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
