// 端末の確認用ページの、ブラウザで動く処理（使い捨て。本番のコードではない）。
// IndexedDB・Service Worker・fetch を使うので、ブラウザでだけ呼ぶ。

import {
  BASE_PATH,
  CACHE_NAME,
  CACHE_PREFIX,
  ECHO_PATH,
  REPORT_PATH,
  SEND_TIMEOUT_MS,
  SESSION_PATH,
  SW_PATH,
  SW_SCOPE,
  SYNC_TAG,
} from "./constants";
import type { CookieProbeResponse } from "./cookie-probe";
import { createDummyEmergencyCard, isEmergencyCardRecord } from "./emergency-card";
import { describeError } from "./format";
import {
  deleteDb,
  kvGet,
  kvSet,
  kvUpdate,
  outboxGetAll,
  outboxUpdate,
} from "./idb";
import {
  applySendOutcome,
  interpretEchoResponse,
  pendingInOrder,
  type OutboxItem,
  type SendOutcome,
  type SendVia,
} from "./outbox";
import {
  KV_KEYS,
  nextLaunchRecord,
  type CookieProbeRecord,
  type DisplayMode,
  type EmergencyCardRecord,
  type EnvStatus,
  type LaunchRecord,
  type PersistRecord,
  type QrRecord,
  type ReportRecord,
  type SyncRecord,
} from "./records";
import { buildReport, type ReportTrigger } from "./report";

// ---- ブラウザの API（型定義が TypeScript に無いもの） ----

interface DetectedBarcodeLike {
  rawValue: string;
}
export interface BarcodeDetectorLike {
  detect(source: HTMLVideoElement): Promise<DetectedBarcodeLike[]>;
}
interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
  getSupportedFormats?: () => Promise<string[]>;
}
interface SyncManagerLike {
  register(tag: string): Promise<void>;
}

export function getBarcodeDetector(): BarcodeDetectorCtor | null {
  return (
    (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor })
      .BarcodeDetector ?? null
  );
}

// ---- 端末の状態を集める ----

function detectDisplayMode(): DisplayMode {
  for (const mode of ["standalone", "fullscreen", "minimal-ui"] as const) {
    if (window.matchMedia(`(display-mode: ${mode})`).matches) return mode;
  }
  if ((navigator as { standalone?: boolean }).standalone) return "standalone";
  return window.matchMedia("(display-mode: browser)").matches
    ? "browser"
    : "unknown";
}

async function collectEnv(): Promise<EnvStatus> {
  const swSupported = "serviceWorker" in navigator;
  let swRegistered = false;
  if (swSupported) {
    const reg = await navigator.serviceWorker
      .getRegistration(SW_SCOPE)
      .catch(() => undefined);
    swRegistered = Boolean(reg);
  }
  const storage = navigator.storage;
  const persisted = storage?.persisted
    ? await storage.persisted().catch(() => null)
    : null;
  const estimate = storage?.estimate
    ? await storage.estimate().catch(() => null)
    : null;
  const Detector = getBarcodeDetector();
  let barcodeQr: boolean | null = null;
  if (Detector?.getSupportedFormats) {
    barcodeQr = await Detector.getSupportedFormats()
      .then((formats) => formats.includes("qr_code"))
      .catch(() => null);
  }
  let pageCached: boolean | null = null;
  let staticCached: number | null = null;
  if ("caches" in window) {
    try {
      if (await caches.has(CACHE_NAME)) {
        const keys = await (await caches.open(CACHE_NAME)).keys();
        const paths = keys.map((k) => new URL(k.url).pathname);
        pageCached = paths.includes(BASE_PATH);
        staticCached = paths.filter((p) => p.startsWith("/_next/static/")).length;
      } else {
        pageCached = false;
        staticCached = 0;
      }
    } catch {
      // 確かめられない（null のまま）
    }
  }
  return {
    ua: navigator.userAgent,
    display_mode: detectDisplayMode(),
    online: navigator.onLine,
    sw_supported: swSupported,
    sw_registered: swRegistered,
    sw_controlled: swSupported && Boolean(navigator.serviceWorker.controller),
    storage_persisted: persisted,
    storage_usage: estimate?.usage ?? null,
    storage_quota: estimate?.quota ?? null,
    barcode_detector: Detector !== null,
    barcode_qr: Detector ? barcodeQr : false,
    background_sync: swSupported && "SyncManager" in window,
    page_cached: pageCached,
    static_cached: staticCached,
  };
}

export interface Snapshot {
  /** 端末の状態と保存を読み終えた時刻（画面の「確認した時刻」） */
  loaded_at: string;
  env: EnvStatus;
  testId: string;
  launches: LaunchRecord;
  persist: PersistRecord | null;
  outbox: OutboxItem[];
  cookie: CookieProbeRecord | null;
  card: EmergencyCardRecord | null;
  qr: QrRecord | null;
  report: ReportRecord | null;
  sync: SyncRecord | null;
}

export async function loadSnapshot(): Promise<Snapshot> {
  const [env, testId, launches, persist, outbox, cookie, card, qr, report, sync] =
    await Promise.all([
      collectEnv(),
      kvGet<string>(KV_KEYS.testId),
      kvGet<LaunchRecord>(KV_KEYS.launches),
      kvGet<PersistRecord>(KV_KEYS.persist),
      outboxGetAll(),
      kvGet<CookieProbeRecord>(KV_KEYS.cookieProbe),
      kvGet<unknown>(KV_KEYS.emergencyCard),
      kvGet<QrRecord>(KV_KEYS.qr),
      kvGet<ReportRecord>(KV_KEYS.report),
      kvGet<SyncRecord>(KV_KEYS.sync),
    ]);
  if (!testId || !launches) throw new Error("launch record missing");
  return {
    loaded_at: new Date().toISOString(),
    env,
    testId,
    launches,
    persist: persist ?? null,
    outbox,
    cookie: cookie ?? null,
    card: isEmergencyCardRecord(card) ? card : null,
    qr: qr ?? null,
    report: report ?? null,
    sync: sync ?? null,
  };
}

// ---- 通信 ----

export async function fetchWithTimeout(
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
  try {
    // 相対パスだけを使う（Preview の保護のログインはそのホスト名にだけ効くため）
    return await fetch(url, {
      cache: "no-store",
      credentials: "same-origin",
      redirect: "manual",
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function sendEcho(item: OutboxItem): Promise<SendOutcome> {
  if (!navigator.onLine) return { kind: "failed", reason: "offline" };
  try {
    const res = await fetchWithTimeout(ECHO_PATH, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        client_uuid: item.client_uuid,
        created_at: item.created_at,
      }),
    });
    const body: unknown = await res.json().catch(() => null);
    return interpretEchoResponse(res.status, body, item.client_uuid);
  } catch {
    return {
      kind: "failed",
      reason: navigator.onLine ? "network" : "offline",
    };
  }
}

let flushing: Promise<void> | null = null;

/** 未送信を古い順に送る。ページ内で同時に2回走らせない（SW とは同時に走りうるが、サーバの応答は冪等） */
export function flushOutbox(via: SendVia): Promise<void> {
  if (flushing) return flushing;
  flushing = (async () => {
    const pending = pendingInOrder(await outboxGetAll());
    for (const item of pending) {
      const outcome = await sendEcho(item);
      await outboxUpdate(item.client_uuid, (current) =>
        applySendOutcome(current, outcome, new Date(), via),
      );
    }
  })().finally(() => {
    flushing = null;
  });
  return flushing;
}

/** 未送信が残っていれば Background Sync を予約する（対応していれば） */
export async function registerBackgroundSyncIfPending(): Promise<void> {
  const pending = pendingInOrder(await outboxGetAll()).length;
  if (pending === 0) return;
  let registered = false;
  if ("serviceWorker" in navigator && "SyncManager" in window) {
    const reg = (await navigator.serviceWorker
      .getRegistration(SW_SCOPE)
      .catch(() => undefined)) as
      | (ServiceWorkerRegistration & { sync?: SyncManagerLike })
      | undefined;
    if (reg?.active && reg.sync) {
      registered = await reg.sync
        .register(SYNC_TAG)
        .then(() => true)
        .catch(() => false);
    }
  }
  await kvSet(KV_KEYS.sync, {
    at: new Date().toISOString(),
    registered,
  } satisfies SyncRecord);
}

/** offline：ブラウザの表示が圏外。unreachable：ブラウザの表示はつながっているが、送信先に届かない */
export type CookieCheckState =
  | "checking"
  | "present"
  | "absent"
  | "offline"
  | "unreachable"
  | "failed";

export interface CookieCheck {
  state: CookieCheckState;
  /** 確かめた時刻（確認中は null） */
  at: string | null;
  /** サーバの応答（present・absent のときだけ） */
  probe: CookieProbeResponse | null;
  /** サーバには確かめられたが、結果を端末に保存できなかった（通信の失敗とは分ける） */
  save_error: string | null;
}

export const COOKIE_CHECKING: CookieCheck = {
  state: "checking",
  at: null,
  probe: null,
  save_error: null,
};

function isCookieProbeResponse(v: unknown): v is CookieProbeResponse {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as CookieProbeResponse).present === "boolean"
  );
}

export async function checkCookie(): Promise<CookieCheck> {
  const notChecked = (state: CookieCheckState): CookieCheck => ({
    state,
    at: new Date().toISOString(),
    probe: null,
    save_error: null,
  });
  if (!navigator.onLine) return notChecked("offline");
  let probe: CookieProbeResponse;
  try {
    const res = await fetchWithTimeout(SESSION_PATH);
    const body: unknown = await res.json().catch(() => null);
    if (!res.ok || !isCookieProbeResponse(body)) return notChecked("failed");
    probe = body;
  } catch {
    return notChecked(navigator.onLine ? "unreachable" : "offline");
  }
  const at = new Date().toISOString();
  const state = probe.present ? "present" : "absent";
  // 保存の失敗は通信の失敗（つながりません）にしない。サーバには確かめられている
  let saveError: string | null = null;
  try {
    await kvSet(KV_KEYS.cookieProbe, {
      checked_at: at,
      state,
      issued_at: probe.issued_at,
      age_ms: probe.age_ms,
      id_prefix: probe.id_prefix,
    } satisfies CookieProbeRecord);
  } catch (e) {
    saveError = describeError(e);
  }
  return { state, at, probe, save_error: saveError };
}

export async function sendReport(
  trigger: ReportTrigger,
  snap: Snapshot,
): Promise<ReportRecord> {
  const nowIso = new Date().toISOString();
  const previousSentAt = snap.report?.last_sent_at ?? null;
  let record: ReportRecord;
  if (!navigator.onLine) {
    record = { last_attempt_at: nowIso, last_result: "offline", last_sent_at: previousSentAt };
  } else {
    const report = buildReport({
      testId: snap.testId,
      trigger,
      now: new Date(),
      env: snap.env,
      persist: snap.persist,
      launches: snap.launches,
      outbox: snap.outbox,
      cookie: snap.cookie,
      card: snap.card,
      qr: snap.qr,
    });
    let sent = false;
    try {
      const res = await fetchWithTimeout(REPORT_PATH, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(report),
      });
      const body: unknown = await res.json().catch(() => null);
      sent =
        res.ok &&
        typeof body === "object" &&
        body !== null &&
        (body as { result?: unknown }).result === "received";
    } catch {
      sent = false;
    }
    record = {
      last_attempt_at: nowIso,
      last_result: sent ? "sent" : navigator.onLine ? "failed" : "offline",
      last_sent_at: sent ? nowIso : previousSentAt,
    };
  }
  await kvSet(KV_KEYS.report, record);
  return record;
}

// ---- Service Worker ----

/** 読み込み済みの /_next/static/ の URL（初回は SW がまだこのページを制御していないので、SW に保存を頼む） */
function collectStaticUrls(): string[] {
  const urls = new Set<string>();
  const add = (raw: string | null) => {
    if (!raw) return;
    try {
      const u = new URL(raw, window.location.href);
      if (
        u.origin === window.location.origin &&
        u.pathname.startsWith("/_next/static/")
      ) {
        urls.add(u.pathname + u.search);
      }
    } catch {
      // 読めない URL は無視
    }
  };
  for (const entry of performance.getEntriesByType("resource")) add(entry.name);
  document
    .querySelectorAll<HTMLScriptElement>("script[src]")
    .forEach((el) => add(el.getAttribute("src")));
  document
    .querySelectorAll<HTMLLinkElement>("link[href]")
    .forEach((el) => add(el.getAttribute("href")));
  return [...urls];
}

async function registerServiceWorker(): Promise<void> {
  if (!("serviceWorker" in navigator)) return;
  try {
    await navigator.serviceWorker.register(SW_PATH, {
      scope: SW_SCOPE,
      updateViaCache: "none",
    });
    const ready = await navigator.serviceWorker.ready;
    ready.active?.postMessage({ type: "precache", urls: collectStaticUrls() });
  } catch {
    // 登録できなかったことは「1. 端末と表示」に出る
  }
}

// ---- 起動時の処理（React の開発モードで2回呼ばれても1回だけ行う） ----

let launchPromise: Promise<CookieCheck> | null = null;

export function launchOnce(): Promise<CookieCheck> {
  if (!launchPromise) launchPromise = launch();
  return launchPromise;
}

async function launch(): Promise<CookieCheck> {
  void registerServiceWorker();
  await kvUpdate<string>(KV_KEYS.testId, (current) =>
    typeof current === "string" && current.length > 0
      ? current
      : crypto.randomUUID(),
  );
  const launchedOnline = navigator.onLine;
  const launchRecord = await kvUpdate<LaunchRecord>(KV_KEYS.launches, (prev) =>
    nextLaunchRecord(prev, new Date(), launchedOnline),
  );
  await kvUpdate<EmergencyCardRecord>(KV_KEYS.emergencyCard, (current) =>
    isEmergencyCardRecord(current) ? current : createDummyEmergencyCard(new Date()),
  );
  const cookieCheck = await checkCookie();
  if (cookieCheck.state === "unreachable" && launchedOnline) {
    // ブラウザの表示はつながっているが、実際には届かなかった起動も「圏外での起動」に数える
    await kvUpdate<LaunchRecord>(KV_KEYS.launches, (current) => {
      const base = current ?? launchRecord;
      return { ...base, offline_count: base.offline_count + 1 };
    });
  }
  if (launchRecord.count === 1 && cookieCheck.state === "present") {
    // 端末内の記録は初回なのに、前に発行したテスト用 Cookie が残っている
    await kvUpdate<LaunchRecord>(KV_KEYS.launches, (current) => ({
      ...(current ?? launchRecord),
      reset_suspected: true,
    }));
  }
  await flushOutbox("launch");
  await registerBackgroundSyncIfPending();
  return cookieCheck;
}

// ---- 後片付け（この確認用アプリのデータを消す） ----

export interface ClearResult {
  at: string;
  service_worker: "unregistered" | "not_registered" | "unsupported" | "failed";
  caches: "deleted" | "unsupported" | "failed";
  /** 消したキャッシュの数 */
  caches_deleted: number;
  indexed_db: "deleted" | "blocked" | "failed";
  cookie: "deleted" | "offline" | "unreachable" | "failed";
}

/**
 * Service Worker の登録解除・キャッシュ・IndexedDB・テスト用 Cookie を消す。
 * 1つが失敗しても残りは続け、それぞれの結果を返す。
 * Service Worker を先に止める（Background Sync で DB・キャッシュを作り直させないため）。
 */
export async function clearDeviceCheckData(): Promise<ClearResult> {
  let serviceWorker: ClearResult["service_worker"] = "unsupported";
  if ("serviceWorker" in navigator) {
    try {
      const reg = await navigator.serviceWorker.getRegistration(SW_SCOPE);
      // このページ用の登録だけを外す（ほかの scope の登録には触らない）
      if (!reg || new URL(reg.scope).pathname !== SW_SCOPE) {
        serviceWorker = "not_registered";
      } else {
        serviceWorker = (await reg.unregister()) ? "unregistered" : "failed";
      }
    } catch {
      serviceWorker = "failed";
    }
  }

  let cachesState: ClearResult["caches"] = "unsupported";
  let cachesDeleted = 0;
  if ("caches" in window) {
    try {
      const names = (await caches.keys()).filter((n) => n.startsWith(CACHE_PREFIX));
      for (const name of names) {
        if (await caches.delete(name)) cachesDeleted += 1;
      }
      cachesState = "deleted";
    } catch {
      cachesState = "failed";
    }
  }

  const indexedDb: ClearResult["indexed_db"] = await deleteDb().catch(
    () => "failed" as const,
  );

  let cookie: ClearResult["cookie"];
  if (!navigator.onLine) {
    cookie = "offline";
  } else {
    try {
      const res = await fetchWithTimeout(SESSION_PATH, { method: "DELETE" });
      const body: unknown = await res.json().catch(() => null);
      cookie =
        res.ok &&
        typeof body === "object" &&
        body !== null &&
        (body as { result?: unknown }).result === "deleted"
          ? "deleted"
          : "failed";
    } catch {
      cookie = navigator.onLine ? "unreachable" : "offline";
    }
  }

  return {
    at: new Date().toISOString(),
    service_worker: serviceWorker,
    caches: cachesState,
    caches_deleted: cachesDeleted,
    indexed_db: indexedDb,
    cookie,
  };
}
