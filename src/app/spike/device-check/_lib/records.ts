// 端末の IndexedDB（kv ストア）に保存する記録の形と、起動の記録の更新。

export const DISPLAY_MODES = [
  "standalone",
  "fullscreen",
  "minimal-ui",
  "browser",
  "unknown",
] as const;
export type DisplayMode = (typeof DISPLAY_MODES)[number];

export interface EnvStatus {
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
  /** BarcodeDetector が QR に対応しているか（確かめられなければ null） */
  barcode_qr: boolean | null;
  background_sync: boolean;
  /** Service Worker のキャッシュにページ本体があるか（確かめられなければ null） */
  page_cached: boolean | null;
  /** Service Worker のキャッシュにある /_next/static/ のファイル数 */
  static_cached: number | null;
}

/** kv のキー */
export const KV_KEYS = {
  testId: "test_id",
  launches: "launches",
  persist: "persist",
  cookieProbe: "cookie_probe",
  emergencyCard: "emergency_card",
  qr: "qr",
  report: "report",
  sync: "sync",
} as const;

export interface LaunchRecord {
  first_at: string;
  count: number;
  /** 今回の起動 */
  last_at: string;
  /** 前回の起動（初回は null） */
  previous_at: string | null;
  /** 圏外（ブラウザの表示がオフライン）で起動した回数 */
  offline_count: number;
  /** 端末内の保存が消えた可能性（初回の記録なのにテスト用 Cookie が残っていた） */
  reset_suspected: boolean;
}

export function nextLaunchRecord(
  prev: LaunchRecord | undefined,
  now: Date,
  online: boolean,
): LaunchRecord {
  const nowIso = now.toISOString();
  if (!prev) {
    return {
      first_at: nowIso,
      count: 1,
      last_at: nowIso,
      previous_at: null,
      offline_count: online ? 0 : 1,
      reset_suspected: false,
    };
  }
  return {
    ...prev,
    count: prev.count + 1,
    last_at: nowIso,
    previous_at: prev.last_at,
    offline_count: prev.offline_count + (online ? 0 : 1),
  };
}

export function msSincePrevious(launch: LaunchRecord): number | null {
  if (!launch.previous_at) return null;
  return Date.parse(launch.last_at) - Date.parse(launch.previous_at);
}

export interface PersistRecord {
  requested_at: string;
  granted: boolean | null;
}

export const COOKIE_PROBE_STATES = ["present", "absent", "unknown"] as const;
export type CookieProbeState = (typeof COOKIE_PROBE_STATES)[number];

/** テスト用 Cookie の最後の確認結果（確認できたときだけ保存する） */
export interface CookieProbeRecord {
  checked_at: string;
  state: "present" | "absent";
  issued_at: string | null;
  /** サーバが計算した、発行からの経過時間 */
  age_ms: number | null;
  /** Cookie の乱数 ID の先頭（Cookie が入れ替わったかを見るため） */
  id_prefix: string | null;
}

export interface EmergencyCardRecord {
  stored_at: string;
  title: string;
  lines: { label: string; value: string }[];
}

export const QR_RESULTS = [
  "read",
  "not_read",
  "camera_denied",
  "camera_unavailable",
  "unsupported",
  "error",
] as const;
export type QrResult = (typeof QR_RESULTS)[number];

/** QR の読み取り結果。読んだ中身は保存しない（文字数だけ） */
export interface QrRecord {
  at: string;
  result: QrResult;
  length: number | null;
}

export interface ReportRecord {
  last_attempt_at: string;
  last_result: "sent" | "failed" | "offline";
  last_sent_at: string | null;
}

export interface SyncRecord {
  at: string;
  registered: boolean;
}

/** 時刻（ISO）のうち最も新しいもの。null・読めない値は無視する。1つも無ければ null */
export function latestTimestamp(
  values: readonly (string | null | undefined)[],
): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const ms = Date.parse(value);
    if (Number.isNaN(ms) || ms <= latestMs) continue;
    latest = value;
    latestMs = ms;
  }
  return latest;
}
