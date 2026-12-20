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
  test.each<[string, OutboxItem, SendOutcome, SendVia]>([
    ["受信確認", pending, { kind: "acknowledged", received_at: T1.toISOString() }, "background_sync"],
    ["圏外", pending, { kind: "failed", reason: "offline" }, "background_sync"],
    ["通信失敗", pending, { kind: "failed", reason: "network" }, "background_sync"],
    ["HTTP エラー", pending, { kind: "failed", reason: "http_error", http_status: 500 }, "background_sync"],
    ["送信済みは変えない", sent, { kind: "failed", reason: "network" }, "background_sync"],
  ])("状態遷移：%s", (_name, item, outcome, via) => {
    expect(sw.applySendOutcome(item, outcome, T1, via)).toEqual(
      applySendOutcome(item, outcome, T1, via),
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
});
