// 端末確認ページ（使い捨てのスパイク。TEST_PLAN §5.16 SPIKE-01〜07、TASKS T0-12・T0-13）の共通定数。
// 本番のコードではない。Phase 1 の実装にそのまま流用しない。
//
// パスについて：Next.js は末尾の「/」を外す（/spike/device-check/ → /spike/device-check へ 308）。
// Service Worker とマニフェストの scope を「/spike/device-check/」にすると、ページ本体の
// 「/spike/device-check」が scope の外になってしまうため、scope は末尾の「/」なしにしている
// （sw.js は Service-Worker-Allowed ヘッダーで、この scope を許可する）。

export const BASE_PATH = "/spike/device-check";
export const SW_PATH = `${BASE_PATH}/sw.js`;
export const SW_SCOPE = BASE_PATH;
export const MANIFEST_PATH = `${BASE_PATH}/manifest.webmanifest`;
export const ICON_PATH = (size: 192 | 512) => `${BASE_PATH}/icon/${size}`;
export const ECHO_PATH = `${BASE_PATH}/api/echo`;
export const REPORT_PATH = `${BASE_PATH}/api/report`;
export const SESSION_PATH = `${BASE_PATH}/api/session`;

export const DB_NAME = "sf-device-check";
export const DB_VERSION = 1;
export const STORE_KV = "kv";
export const STORE_OUTBOX = "outbox";

export const SYNC_TAG = "sf-device-check-outbox";
export const CACHE_PREFIX = "sf-device-check-";
export const CACHE_NAME = `${CACHE_PREFIX}v1`;

/** ページ本体の取得をあきらめて、端末に保存した版を出すまでの時間（電波が弱いとき用） */
export const NAV_TIMEOUT_MS = 5_000;
/** 送信キュー・結果の送信の待ち時間 */
export const SEND_TIMEOUT_MS = 10_000;
