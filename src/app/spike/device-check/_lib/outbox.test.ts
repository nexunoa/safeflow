import { describe, expect, test } from "vitest";
import {
  applySendOutcome,
  createOutboxItem,
  interpretEchoResponse,
  parseEchoRequest,
  pendingInOrder,
  summarizeOutbox,
  type OutboxItem,
} from "./outbox";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";
const T0 = new Date("2026-12-20T01:00:00.000Z");
const T1 = new Date("2026-12-20T01:05:00.000Z");
const T2 = new Date("2026-12-20T01:10:00.000Z");

describe("送信キューの状態遷移", () => {
  test("作成直後は未送信・試行0回", () => {
    const item = createOutboxItem(UUID, T0);
    expect(item).toMatchObject({
      client_uuid: UUID,
      created_at: T0.toISOString(),
      status: "pending",
      attempts: 0,
      sent_at: null,
      server_received_at: null,
    });
  });

  test("圏外は送っていないので試行回数を増やさず、理由だけ残す", () => {
    const item = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "failed", reason: "offline" },
      T1,
      "immediate",
    );
    expect(item.status).toBe("pending");
    expect(item.attempts).toBe(0);
    expect(item.last_failure).toBe("offline");
    expect(item.last_attempt_at).toBeNull();
  });

  test("通信の失敗・送信先のエラーは未送信のまま、試行回数を増やす", () => {
    let item = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "failed", reason: "network" },
      T1,
      "immediate",
    );
    item = applySendOutcome(
      item,
      { kind: "failed", reason: "http_error", http_status: 503 },
      T2,
      "manual",
    );
    expect(item.status).toBe("pending");
    expect(item.attempts).toBe(2);
    expect(item.last_failure).toBe("http_error");
    expect(item.last_http_status).toBe(503);
    expect(item.sent_via).toBeNull();
  });

  test("サーバの受信を確認できたときだけ送信済みにする", () => {
    const item = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "acknowledged", received_at: "2026-12-20T01:05:01.000Z" },
      T1,
      "online_event",
    );
    expect(item).toMatchObject({
      status: "sent",
      attempts: 1,
      sent_at: T1.toISOString(),
      server_received_at: "2026-12-20T01:05:01.000Z",
      sent_via: "online_event",
      last_failure: null,
    });
  });

  test("送信済みの項目は後から届いた結果で変わらない（同時に送っても1回分）", () => {
    const sent = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "acknowledged", received_at: T1.toISOString() },
      T1,
      "background_sync",
    );
    expect(
      applySendOutcome(sent, { kind: "acknowledged", received_at: T2.toISOString() }, T2, "online_event"),
    ).toBe(sent);
    expect(
      applySendOutcome(sent, { kind: "failed", reason: "network" }, T2, "manual"),
    ).toBe(sent);
  });
});

describe("Background Sync で送れたときの画面の有無", () => {
  test("Service Worker が送れたときだけ、画面が開いていたかを残す", () => {
    const closed = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "acknowledged", received_at: T1.toISOString() },
      T1,
      "background_sync",
      false,
    );
    expect(closed.sent_window_open).toBe(false);
    // ページが送ったときは null
    const byPage = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "acknowledged", received_at: T1.toISOString() },
      T1,
      "immediate",
    );
    expect(byPage.sent_window_open).toBeNull();
    // 送れなかったときは残さない
    const failed = applySendOutcome(
      createOutboxItem(UUID, T0),
      { kind: "failed", reason: "network" },
      T1,
      "background_sync",
      false,
    );
    expect(failed.sent_window_open).toBeNull();
  });

  test("画面を閉じていた件数と開いていた件数を分けて数え、確かめられなかったものは数えない", () => {
    const ack = { kind: "acknowledged", received_at: T1.toISOString() } as const;
    const ids = [1, 2, 3, 4, 5, 6].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const closedA = applySendOutcome(createOutboxItem(ids[0], T0), ack, T1, "background_sync", false);
    const closedB = applySendOutcome(createOutboxItem(ids[1], T0), ack, T1, "background_sync", false);
    const open = applySendOutcome(createOutboxItem(ids[2], T0), ack, T1, "background_sync", true);
    const unknown = applySendOutcome(createOutboxItem(ids[3], T0), ack, T1, "background_sync", null);
    // この項目が無い古い記録
    const legacy: OutboxItem = { ...applySendOutcome(createOutboxItem(ids[4], T0), ack, T1, "background_sync") };
    delete legacy.sent_window_open;
    const byPage = applySendOutcome(createOutboxItem(ids[5], T0), ack, T1, "online_event", null);
    const summary = summarizeOutbox([closedA, closedB, open, unknown, legacy, byPage]);
    expect(summary.sent_via.background_sync).toBe(5);
    expect(summary.background_sync_window_closed).toBe(2);
    expect(summary.background_sync_window_open).toBe(1);
  });
});

describe("サーバの応答の判定", () => {
  const ok = { result: "received", client_uuid: UUID, received_at: T1.toISOString() };

  test("同じ ID と受信時刻が返れば受信を確認できた", () => {
    expect(interpretEchoResponse(200, ok, UUID)).toEqual({
      kind: "acknowledged",
      received_at: T1.toISOString(),
    });
  });

  test("HTTP のエラー・転送（opaqueredirect は 0）は送信先のエラー", () => {
    expect(interpretEchoResponse(500, ok, UUID)).toEqual({
      kind: "failed",
      reason: "http_error",
      http_status: 500,
    });
    expect(interpretEchoResponse(0, null, UUID)).toMatchObject({
      reason: "http_error",
      http_status: 0,
    });
  });

  test("200 でも中身が合わなければ受信を確認できない", () => {
    const other = "1b4e28ba-2fa1-41d2-883f-0016d3cca427";
    for (const body of [
      null,
      "received",
      [],
      { ...ok, client_uuid: other },
      { ...ok, result: "ok" },
      { ...ok, received_at: "yesterday" },
      { client_uuid: UUID, received_at: T1.toISOString() },
    ]) {
      expect(interpretEchoResponse(200, body, UUID)).toMatchObject({
        kind: "failed",
        reason: "bad_response",
      });
    }
  });
});

describe("サーバ側の受け取り", () => {
  test("既知のキーだけを取り出す", () => {
    expect(
      parseEchoRequest({ client_uuid: UUID.toUpperCase(), created_at: T0.toISOString(), extra: "x" }),
    ).toEqual({ client_uuid: UUID, created_at: T0.toISOString() });
  });

  test("形が違うものは受け付けない", () => {
    for (const body of [
      null,
      [],
      { client_uuid: "abc", created_at: T0.toISOString() },
      { client_uuid: UUID, created_at: "2026-12-20" },
      { client_uuid: UUID },
    ]) {
      expect(parseEchoRequest(body)).toBeNull();
    }
  });
});

describe("件数のまとめ", () => {
  test("未送信・送信済み・最後に送れた時刻・送れたきっかけ", () => {
    const a = createOutboxItem("00000000-0000-4000-8000-000000000001", T0);
    const b = applySendOutcome(
      createOutboxItem("00000000-0000-4000-8000-000000000002", T0),
      { kind: "acknowledged", received_at: T1.toISOString() },
      T1,
      "immediate",
    );
    const c = applySendOutcome(
      createOutboxItem("00000000-0000-4000-8000-000000000003", T1),
      { kind: "acknowledged", received_at: T2.toISOString() },
      T2,
      "background_sync",
    );
    const d = createOutboxItem("00000000-0000-4000-8000-000000000004", T2);
    const summary = summarizeOutbox([d, c, b, a]);
    expect(summary).toMatchObject({
      pending: 2,
      sent: 2,
      last_sent_at: T2.toISOString(),
      oldest_pending_at: T0.toISOString(),
    });
    expect(summary.sent_via).toEqual({
      immediate: 1,
      online_event: 0,
      launch: 0,
      resume: 0,
      manual: 0,
      background_sync: 1,
    });
    // 画面の有無を確かめていない（null）ので、どちらにも数えない
    expect(summary.background_sync_window_closed).toBe(0);
    expect(summary.background_sync_window_open).toBe(0);
    expect(pendingInOrder([d, c, b, a]).map((i) => i.client_uuid)).toEqual([
      a.client_uuid,
      d.client_uuid,
    ]);
  });

  test("空なら0件・時刻なし", () => {
    expect(summarizeOutbox([])).toMatchObject({
      pending: 0,
      sent: 0,
      last_sent_at: null,
      oldest_pending_at: null,
    });
  });
});
