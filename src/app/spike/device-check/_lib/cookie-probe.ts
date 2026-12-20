// ログイン維持の確認用 Cookie（認証ではない）。
// 中身は乱数 ID と発行時刻だけ。サーバは何も保存しない。
// 本物のセッション（Better Auth）と同じ HttpOnly・SameSite=Lax・Max-Age 7日にして、
// ホーム画面のアプリでサーバが設定した Cookie が何日残るかだけを見る。
// 使うたびの延長（Better Auth の updateAge）はしない：発行から7日で切れる想定。

export const COOKIE_PROBE_NAME = "sf_device_check_probe";
export const COOKIE_PROBE_MAX_AGE_SECONDS = 7 * 24 * 60 * 60;

const VALUE_RE = /^([0-9a-f]{32})\.(\d{13})$/;

export function encodeProbeValue(id: string, issuedAtMs: number): string {
  return `${id}.${issuedAtMs}`;
}

export function parseProbeValue(
  raw: string | undefined,
): { id: string; issuedAtMs: number } | null {
  if (!raw) return null;
  const m = VALUE_RE.exec(raw);
  if (!m) return null;
  return { id: m[1], issuedAtMs: Number(m[2]) };
}

export interface CookieProbeResponse {
  present: boolean;
  issued_at: string | null;
  age_ms: number | null;
  id_prefix: string | null;
}

export function describeProbe(
  raw: string | undefined,
  nowMs: number,
): CookieProbeResponse {
  const parsed = parseProbeValue(raw);
  if (!parsed) {
    return { present: false, issued_at: null, age_ms: null, id_prefix: null };
  }
  return {
    present: true,
    issued_at: new Date(parsed.issuedAtMs).toISOString(),
    age_ms: Math.max(0, nowMs - parsed.issuedAtMs),
    id_prefix: parsed.id.slice(0, 8),
  };
}
