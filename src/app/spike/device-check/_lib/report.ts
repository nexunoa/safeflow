// 結果の送信（端末 → POST /spike/device-check/api/report → サーバのログ）。
// 個人情報・位置情報・IP は含めない。サーバは既知のキーだけを取り出してログに出す
// （受け取った JSON をそのまま出さない）。

import {
  COOKIE_PROBE_STATES,
  DISPLAY_MODES,
  QR_RESULTS,
  type CookieProbeRecord,
  type CookieProbeState,
  type DisplayMode,
  type EmergencyCardRecord,
  type EnvStatus,
  type LaunchRecord,
  type PersistRecord,
  type QrRecord,
  type QrResult,
  msSincePrevious,
} from "./records";
import {
  SEND_VIAS,
  summarizeOutbox,
  type OutboxItem,
  type SendVia,
} from "./outbox";
import { isIsoTimestamp, isPlainObject, isUuid } from "./validate";

export const REPORT_MAX_BYTES = 16 * 1024;
export const UA_MAX_LENGTH = 512;
const MAX_COUNT = 1_000_000;
const MAX_BYTES_VALUE = 1e15;
const MAX_DURATION_MS = 10 * 365 * 24 * 60 * 60 * 1000;

export const REPORT_TRIGGERS = [
  "launch",
  "resume",
  "persist",
  "outbox_add",
  "outbox_flush",
  "online",
  "cookie_set",
  "qr",
  "sw_message",
] as const;
export type ReportTrigger = (typeof REPORT_TRIGGERS)[number];

export interface DeviceReport {
  v: 1;
  test_id: string;
  trigger: ReportTrigger;
  client_time: string;
  env: {
    ua: string;
    display_mode: DisplayMode;
    online: boolean;
    sw_supported: boolean;
    sw_registered: boolean;
    sw_controlled: boolean;
    storage_persisted: boolean | null;
    storage_usage: number | null;
    storage_quota: number | null;
    barcode_detector: boolean;
    barcode_qr: boolean | null;
    background_sync: boolean;
    page_cached: boolean | null;
    static_cached: number | null;
  };
  persist: { requested_at: string | null; granted: boolean | null };
  launches: {
    first_at: string;
    count: number;
    previous_at: string | null;
    since_previous_ms: number | null;
    offline_count: number;
    reset_suspected: boolean;
  };
  outbox: {
    pending: number;
    sent: number;
    last_sent_at: string | null;
    oldest_pending_at: string | null;
    sent_via: Record<SendVia, number>;
    /** Background Sync で送れた件数のうち、画面を閉じていたとき・開いていたとき */
    background_sync_window_closed: number;
    background_sync_window_open: number;
  };
  cookie_probe: {
    state: CookieProbeState;
    checked_at: string | null;
    issued_at: string | null;
    age_ms: number | null;
  };
  emergency_card: { stored: boolean; stored_at: string | null };
  qr: { result: QrResult | null; length: number | null; at: string | null };
}

export interface ReportSource {
  testId: string;
  trigger: ReportTrigger;
  now: Date;
  env: EnvStatus;
  persist: PersistRecord | null;
  launches: LaunchRecord;
  outbox: readonly OutboxItem[];
  cookie: CookieProbeRecord | null;
  card: EmergencyCardRecord | null;
  qr: QrRecord | null;
}

export function buildReport(src: ReportSource): DeviceReport {
  const summary = summarizeOutbox(src.outbox);
  return {
    v: 1,
    test_id: src.testId,
    trigger: src.trigger,
    client_time: src.now.toISOString(),
    env: {
      ua: src.env.ua.slice(0, UA_MAX_LENGTH),
      display_mode: src.env.display_mode,
      online: src.env.online,
      sw_supported: src.env.sw_supported,
      sw_registered: src.env.sw_registered,
      sw_controlled: src.env.sw_controlled,
      storage_persisted: src.env.storage_persisted,
      storage_usage: roundOrNull(src.env.storage_usage),
      storage_quota: roundOrNull(src.env.storage_quota),
      barcode_detector: src.env.barcode_detector,
      barcode_qr: src.env.barcode_qr,
      background_sync: src.env.background_sync,
      page_cached: src.env.page_cached,
      static_cached: src.env.static_cached,
    },
    persist: {
      requested_at: src.persist?.requested_at ?? null,
      granted: src.persist?.granted ?? null,
    },
    launches: {
      first_at: src.launches.first_at,
      count: src.launches.count,
      previous_at: src.launches.previous_at,
      // 端末の時計が戻った場合は負になるので送らない（null）
      since_previous_ms: nonNegativeOrNull(msSincePrevious(src.launches)),
      offline_count: src.launches.offline_count,
      reset_suspected: src.launches.reset_suspected,
    },
    outbox: summary,
    cookie_probe: {
      state: src.cookie?.state ?? "unknown",
      checked_at: src.cookie?.checked_at ?? null,
      issued_at: src.cookie?.issued_at ?? null,
      age_ms: nonNegativeOrNull(src.cookie?.age_ms ?? null),
    },
    emergency_card: {
      stored: src.card !== null,
      stored_at: src.card?.stored_at ?? null,
    },
    qr: {
      result: src.qr?.result ?? null,
      length: src.qr?.length ?? null,
      at: src.qr?.at ?? null,
    },
  };
}

function roundOrNull(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value);
}

function nonNegativeOrNull(value: number | null): number | null {
  const rounded = roundOrNull(value);
  return rounded === null || rounded < 0 ? null : rounded;
}

// ---- サーバ側の検証（手書き） ----

class ReportInvalid extends Error {}

function fail(path: string, rule: string): never {
  // 値そのものはメッセージに入れない（ログ・応答に受け取った値を流さないため）
  throw new ReportInvalid(`${path}: ${rule}`);
}

function readObject(value: unknown, path: string): Record<string, unknown> {
  if (!isPlainObject(value)) fail(path, "object");
  return value;
}

function readBool(value: unknown, path: string): boolean {
  if (typeof value !== "boolean") fail(path, "boolean");
  return value;
}

function readInt(value: unknown, path: string, max: number): number {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 0 ||
    value > max
  ) {
    fail(path, `integer 0..${max}`);
  }
  return value;
}

function readIso(value: unknown, path: string): string {
  if (!isIsoTimestamp(value)) fail(path, "ISO timestamp");
  return value;
}

function readOneOf<T extends string>(
  value: unknown,
  path: string,
  allowed: readonly T[],
): T {
  if (typeof value !== "string" || !(allowed as readonly string[]).includes(value)) {
    fail(path, "enum");
  }
  return value as T;
}

function nullable<T>(
  value: unknown,
  path: string,
  read: (v: unknown, p: string) => T,
): T | null {
  return value === null ? null : read(value, path);
}

/** UA は表示できる ASCII だけにして長さを切る（改行などをログに流さない） */
function readUa(value: unknown, path: string): string {
  if (typeof value !== "string") fail(path, "string");
  return value.slice(0, UA_MAX_LENGTH).replace(/[^\x20-\x7E]/g, "?");
}

export type ReportValidation =
  | { ok: true; value: DeviceReport }
  | { ok: false; error: string };

export function validateReport(input: unknown): ReportValidation {
  try {
    return { ok: true, value: readReport(input) };
  } catch (e) {
    if (e instanceof ReportInvalid) return { ok: false, error: e.message };
    throw e;
  }
}

function readReport(input: unknown): DeviceReport {
  const r = readObject(input, "$");
  if (r.v !== 1) fail("v", "must be 1");
  if (!isUuid(r.test_id)) fail("test_id", "uuid");

  const env = readObject(r.env, "env");
  const persist = readObject(r.persist, "persist");
  const launches = readObject(r.launches, "launches");
  const outbox = readObject(r.outbox, "outbox");
  const sentVia = readObject(outbox.sent_via, "outbox.sent_via");
  const cookie = readObject(r.cookie_probe, "cookie_probe");
  const card = readObject(r.emergency_card, "emergency_card");
  const qr = readObject(r.qr, "qr");

  return {
    v: 1,
    test_id: r.test_id.toLowerCase(),
    trigger: readOneOf(r.trigger, "trigger", REPORT_TRIGGERS),
    client_time: readIso(r.client_time, "client_time"),
    env: {
      ua: readUa(env.ua, "env.ua"),
      display_mode: readOneOf(env.display_mode, "env.display_mode", DISPLAY_MODES),
      online: readBool(env.online, "env.online"),
      sw_supported: readBool(env.sw_supported, "env.sw_supported"),
      sw_registered: readBool(env.sw_registered, "env.sw_registered"),
      sw_controlled: readBool(env.sw_controlled, "env.sw_controlled"),
      storage_persisted: nullable(env.storage_persisted, "env.storage_persisted", readBool),
      storage_usage: nullable(env.storage_usage, "env.storage_usage", (v, p) =>
        readInt(v, p, MAX_BYTES_VALUE),
      ),
      storage_quota: nullable(env.storage_quota, "env.storage_quota", (v, p) =>
        readInt(v, p, MAX_BYTES_VALUE),
      ),
      barcode_detector: readBool(env.barcode_detector, "env.barcode_detector"),
      barcode_qr: nullable(env.barcode_qr, "env.barcode_qr", readBool),
      background_sync: readBool(env.background_sync, "env.background_sync"),
      page_cached: nullable(env.page_cached, "env.page_cached", readBool),
      static_cached: nullable(env.static_cached, "env.static_cached", (v, p) =>
        readInt(v, p, MAX_COUNT),
      ),
    },
    persist: {
      requested_at: nullable(persist.requested_at, "persist.requested_at", readIso),
      granted: nullable(persist.granted, "persist.granted", readBool),
    },
    launches: {
      first_at: readIso(launches.first_at, "launches.first_at"),
      count: readInt(launches.count, "launches.count", MAX_COUNT),
      previous_at: nullable(launches.previous_at, "launches.previous_at", readIso),
      since_previous_ms: nullable(
        launches.since_previous_ms,
        "launches.since_previous_ms",
        (v, p) => readInt(v, p, MAX_DURATION_MS),
      ),
      offline_count: readInt(launches.offline_count, "launches.offline_count", MAX_COUNT),
      reset_suspected: readBool(launches.reset_suspected, "launches.reset_suspected"),
    },
    outbox: {
      pending: readInt(outbox.pending, "outbox.pending", MAX_COUNT),
      sent: readInt(outbox.sent, "outbox.sent", MAX_COUNT),
      last_sent_at: nullable(outbox.last_sent_at, "outbox.last_sent_at", readIso),
      oldest_pending_at: nullable(
        outbox.oldest_pending_at,
        "outbox.oldest_pending_at",
        readIso,
      ),
      sent_via: Object.fromEntries(
        SEND_VIAS.map((via) => [
          via,
          readInt(sentVia[via], `outbox.sent_via.${via}`, MAX_COUNT),
        ]),
      ) as Record<SendVia, number>,
      background_sync_window_closed: readInt(
        outbox.background_sync_window_closed,
        "outbox.background_sync_window_closed",
        MAX_COUNT,
      ),
      background_sync_window_open: readInt(
        outbox.background_sync_window_open,
        "outbox.background_sync_window_open",
        MAX_COUNT,
      ),
    },
    cookie_probe: {
      state: readOneOf(cookie.state, "cookie_probe.state", COOKIE_PROBE_STATES),
      checked_at: nullable(cookie.checked_at, "cookie_probe.checked_at", readIso),
      issued_at: nullable(cookie.issued_at, "cookie_probe.issued_at", readIso),
      age_ms: nullable(cookie.age_ms, "cookie_probe.age_ms", (v, p) =>
        readInt(v, p, MAX_DURATION_MS),
      ),
    },
    emergency_card: {
      stored: readBool(card.stored, "emergency_card.stored"),
      stored_at: nullable(card.stored_at, "emergency_card.stored_at", readIso),
    },
    qr: {
      result: nullable(qr.result, "qr.result", (v, p) => readOneOf(v, p, QR_RESULTS)),
      length: nullable(qr.length, "qr.length", (v, p) => readInt(v, p, 100_000)),
      at: nullable(qr.at, "qr.at", readIso),
    },
  };
}
