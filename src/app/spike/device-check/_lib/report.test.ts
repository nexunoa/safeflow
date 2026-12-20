import { describe, expect, test } from "vitest";
import { applySendOutcome, createOutboxItem } from "./outbox";
import type { EnvStatus } from "./records";
import { nextLaunchRecord } from "./records";
import { buildReport, validateReport, type ReportSource } from "./report";

const NOW = new Date("2026-12-20T03:00:00.000Z");
const TEST_ID = "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b";

const env: EnvStatus = {
  ua: "Mozilla/5.0 (Linux; Android 14) Chrome/131.0",
  display_mode: "standalone",
  online: true,
  sw_supported: true,
  sw_registered: true,
  sw_controlled: true,
  storage_persisted: false,
  storage_usage: 12345.6,
  storage_quota: 2_000_000_000,
  barcode_detector: true,
  barcode_qr: true,
  background_sync: true,
  page_cached: true,
  static_cached: 8,
};

function source(overrides: Partial<ReportSource> = {}): ReportSource {
  const first = nextLaunchRecord(undefined, new Date("2026-12-19T00:00:00.000Z"), true);
  return {
    testId: TEST_ID,
    trigger: "launch",
    now: NOW,
    env,
    persist: { requested_at: "2026-12-19T00:01:00.000Z", granted: true },
    launches: nextLaunchRecord(first, NOW, false),
    outbox: [
      createOutboxItem("00000000-0000-4000-8000-000000000001", NOW),
      applySendOutcome(
        createOutboxItem("00000000-0000-4000-8000-000000000002", NOW),
        { kind: "acknowledged", received_at: NOW.toISOString() },
        NOW,
        "launch",
      ),
    ],
    cookie: {
      checked_at: NOW.toISOString(),
      state: "present",
      issued_at: "2026-12-19T00:00:00.000Z",
      age_ms: 97_200_000,
      id_prefix: "abcdef01",
    },
    card: {
      stored_at: "2026-12-19T00:00:00.000Z",
      title: "x",
      lines: [{ label: "a", value: "b" }],
    },
    qr: { at: NOW.toISOString(), result: "read", length: 42 },
    ...overrides,
  };
}

describe("結果の組み立て", () => {
  test("画面の状態から送る内容を作り、サーバの検証を通る", () => {
    const report = buildReport(source());
    expect(report.launches).toMatchObject({
      count: 2,
      since_previous_ms: 97_200_000,
      offline_count: 1,
    });
    expect(report.outbox).toMatchObject({ pending: 1, sent: 1 });
    expect(report.outbox.sent_via.launch).toBe(1);
    expect(report.outbox).toMatchObject({
      background_sync_window_closed: 0,
      background_sync_window_open: 0,
    });
    expect(report.env.storage_usage).toBe(12346);
    // 緊急連絡先・QR は中身を送らない
    expect(report.emergency_card).toEqual({
      stored: true,
      stored_at: "2026-12-19T00:00:00.000Z",
    });
    expect(report.qr).toEqual({ result: "read", length: 42, at: NOW.toISOString() });
    expect(JSON.stringify(report)).not.toContain("abcdef01");

    const validated = validateReport(JSON.parse(JSON.stringify(report)));
    expect(validated).toEqual({ ok: true, value: report });
  });

  test("Background Sync で送れた件数を、画面を閉じていたか・開いていたかで分けて送る", () => {
    const ack = { kind: "acknowledged", received_at: NOW.toISOString() } as const;
    const report = buildReport(
      source({
        outbox: [
          applySendOutcome(createOutboxItem("00000000-0000-4000-8000-000000000011", NOW), ack, NOW, "background_sync", false),
          applySendOutcome(createOutboxItem("00000000-0000-4000-8000-000000000012", NOW), ack, NOW, "background_sync", false),
          applySendOutcome(createOutboxItem("00000000-0000-4000-8000-000000000013", NOW), ack, NOW, "background_sync", true),
        ],
      }),
    );
    expect(report.outbox).toMatchObject({
      background_sync_window_closed: 2,
      background_sync_window_open: 1,
    });
    const validated = validateReport(JSON.parse(JSON.stringify(report)));
    expect(validated).toEqual({ ok: true, value: report });
  });

  test("未取得の項目は null で送れる", () => {
    const report = buildReport(
      source({ persist: null, cookie: null, card: null, qr: null, outbox: [] }),
    );
    expect(report.cookie_probe.state).toBe("unknown");
    expect(validateReport(report).ok).toBe(true);
  });

  test("端末の時計が戻ったときの経過時間（負）は送らない", () => {
    const first = nextLaunchRecord(undefined, NOW, true);
    const report = buildReport(
      source({ launches: nextLaunchRecord(first, new Date(NOW.getTime() - 60_000), true) }),
    );
    expect(report.launches.since_previous_ms).toBeNull();
    expect(validateReport(report).ok).toBe(true);
  });
});

// JSON.parse の戻り値（型なし）のまま、わざと壊して検証を試す
const valid = () => JSON.parse(JSON.stringify(buildReport(source())));
type RawReport = ReturnType<typeof valid>;

describe("サーバの検証", () => {

  test("知らないキーは捨てる（ログに流さない）", () => {
    const input = valid();
    input.ip = "203.0.113.1";
    input.env.location = { lat: 35, lng: 139 };
    input.qr.content = "secret";
    const result = validateReport(input);
    expect(result.ok).toBe(true);
    const text = JSON.stringify(result.ok ? result.value : null);
    expect(text).not.toContain("203.0.113.1");
    expect(text).not.toContain("lat");
    expect(text).not.toContain("secret");
  });

  test("UA の改行・ASCII 以外を置き換え、長さを切る", () => {
    const input = valid();
    input.env.ua = "Mozilla\n[device-check] fake\u3042" + "x".repeat(1000);
    const result = validateReport(input);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.value.env.ua).not.toMatch(/[\n\u3042]/);
      expect(result.value.env.ua.length).toBe(512);
    }
  });

  test.each([
    ["v", (r: RawReport) => (r.v = 2)],
    ["test_id", (r: RawReport) => (r.test_id = "not-a-uuid")],
    ["trigger", (r: RawReport) => (r.trigger = "delete_all")],
    ["client_time", (r: RawReport) => (r.client_time = "now")],
    ["env", (r: RawReport) => (r.env = null)],
    ["env.display_mode", (r: RawReport) => (r.env.display_mode = "window")],
    ["env.online", (r: RawReport) => (r.env.online = "true")],
    ["env.storage_usage", (r: RawReport) => (r.env.storage_usage = -1)],
    ["launches.count", (r: RawReport) => (r.launches.count = 1.5)],
    ["outbox.sent_via.background_sync", (r: RawReport) => delete r.outbox.sent_via.background_sync],
    ["outbox.background_sync_window_closed", (r: RawReport) => delete r.outbox.background_sync_window_closed],
    ["outbox.background_sync_window_open", (r: RawReport) => (r.outbox.background_sync_window_open = -1)],
    ["cookie_probe.state", (r: RawReport) => (r.cookie_probe.state = "logged_in")],
    ["qr.result", (r: RawReport) => (r.qr.result = "https://example.com")],
    ["qr.length", (r: RawReport) => (r.qr.length = "42")],
  ])("%s が不正なら受け付けない（値はエラーに含めない）", (path, mutate) => {
    const input = valid();
    mutate(input);
    const result = validateReport(input);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error.startsWith(`${path}:`)).toBe(true);
      expect(result.error).not.toContain("example.com");
      expect(result.error).not.toContain("delete_all");
    }
  });

  test("オブジェクトでなければ受け付けない", () => {
    for (const input of [null, "x", 1, []]) {
      expect(validateReport(input).ok).toBe(false);
    }
  });
});
