import { describe, expect, test } from "vitest";
import {
  applySendOutcome,
  createOutboxItem,
  interpretEchoResponse,
  type OutboxItem,
  type SendOutcome,
  type SendVia,
} from "./outbox";
import { SW_PURE_SOURCE, buildServiceWorkerSource } from "./sw-source";

// Service Worker 内の JavaScript 版が、outbox.ts と同じ結果を返すことを確かめる
const sw = new Function(
  `${SW_PURE_SOURCE}\nreturn { interpretEchoResponse, applySendOutcome };`,
)() as {
  interpretEchoResponse: typeof interpretEchoResponse;
  applySendOutcome: typeof applySendOutcome;
};

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const T0 = new Date("2026-12-20T01:00:00.000Z");
const T1 = new Date("2026-12-20T01:05:00.000Z");
const ACK = { result: "received", client_uuid: UUID, received_at: T1.toISOString() };

describe("Service Worker の送信キュー処理が outbox.ts と同じ", () => {
  test.each<[number, unknown]>([
    [200, ACK],
    [200, { ...ACK, client_uuid: "1b4e28ba-2fa1-41d2-883f-0016d3cca427" }],
    [200, { ...ACK, received_at: "x" }],
    [200, null],
    [200, []],
    [0, null],
    [401, ACK],
    [503, null],
  ])("応答の判定 %d %j", (status, body) => {
    expect(sw.interpretEchoResponse(status, body, UUID)).toEqual(
      interpretEchoResponse(status, body, UUID),
    );
  });

  const pending = createOutboxItem(UUID, T0);
  const sent = applySendOutcome(
    pending,
    { kind: "acknowledged", received_at: T1.toISOString() },
    T1,
    "immediate",
  );
  const ack: SendOutcome = { kind: "acknowledged", received_at: T1.toISOString() };
  test.each<[string, OutboxItem, SendOutcome, SendVia, boolean | null | undefined]>([
    ["受信確認・画面なし", pending, ack, "background_sync", false],
    ["受信確認・画面あり", pending, ack, "background_sync", true],
    ["受信確認・画面の有無不明", pending, ack, "background_sync", null],
    ["受信確認・画面の有無を渡さない", pending, ack, "background_sync", undefined],
    ["圏外", pending, { kind: "failed", reason: "offline" }, "background_sync", false],
    ["通信失敗", pending, { kind: "failed", reason: "network" }, "background_sync", false],
    ["HTTP エラー", pending, { kind: "failed", reason: "http_error", http_status: 500 }, "background_sync", true],
    ["送信済みは変えない", sent, ack, "background_sync", false],
  ])("状態遷移：%s", (_name, item, outcome, via, windowOpen) => {
    expect(sw.applySendOutcome(item, outcome, T1, via, windowOpen)).toEqual(
      applySendOutcome(item, outcome, T1, via, windowOpen),
    );
  });
});

describe("Service Worker の本文", () => {
  const source = buildServiceWorkerSource();

  test("JavaScript として読める", () => {
    expect(() => new Function(source)).not.toThrow();
  });

  test("設定（scope・DB 名・送信先）が定数と一致し、絶対 URL を含まない", () => {
    expect(source).toContain('"basePath":"/spike/device-check"');
    expect(source).toContain('"echoPath":"/spike/device-check/api/echo"');
    expect(source).toContain('"dbName":"sf-device-check"');
    expect(source).not.toMatch(/https?:\/\//);
  });

  test("送れたときに、このページの画面（window）があるかを確かめて記録する", () => {
    expect(source).toContain('matchAll({ type: "window", includeUncontrolled: true })');
    expect(source).toContain("pathname === CONFIG.basePath");
    expect(source).toContain("applySendOutcome(current, outcome, new Date(), via, windowOpen)");
  });
});
