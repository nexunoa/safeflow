// Service Worker の本文（GET /spike/device-check/sw.js で配信する）。
// - ページ本体（/spike/device-check）：ネットワーク優先。失敗・時間切れなら端末に保存した版
// - /_next/static/：キャッシュ優先（初回はページの HTML から拾って先に保存しておく）
// - sync イベント（Background Sync。Chrome 系のみ）：IndexedDB の送信キューを送る
// - API（/spike/device-check/api/...）には手を出さない
//
// 注意：SW_PURE_SOURCE の2つの関数は _lib/outbox.ts の applySendOutcome・interpretEchoResponse の
// JavaScript 版。片方を直したらもう片方も直す（sw-source.test.ts で同じ結果になることを確かめている）。

import {
  BASE_PATH,
  CACHE_NAME,
  CACHE_PREFIX,
  DB_NAME,
  DB_VERSION,
  ECHO_PATH,
  NAV_TIMEOUT_MS,
  SEND_TIMEOUT_MS,
  STORE_KV,
  STORE_OUTBOX,
  SYNC_TAG,
} from "./constants";

export const SW_PURE_SOURCE = `
var ISO_RE = /^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(\\.\\d{1,3})?Z$/;

function isIsoTimestamp(v) {
  return typeof v === "string" && ISO_RE.test(v) && !isNaN(Date.parse(v));
}

function interpretEchoResponse(httpStatus, body, expectedUuid) {
  if (httpStatus < 200 || httpStatus > 299) {
    return { kind: "failed", reason: "http_error", http_status: httpStatus };
  }
  if (
    body && typeof body === "object" && !Array.isArray(body) &&
    body.result === "received" &&
    body.client_uuid === expectedUuid &&
    isIsoTimestamp(body.received_at)
  ) {
    return { kind: "acknowledged", received_at: body.received_at };
  }
  return { kind: "failed", reason: "bad_response", http_status: httpStatus };
}

function applySendOutcome(item, outcome, now, via, windowOpen) {
  if (item.status === "sent") return item;
  var nowIso = now.toISOString();
  if (outcome.kind === "failed" && outcome.reason === "offline") {
    return Object.assign({}, item, { last_failure: "offline", last_http_status: null });
  }
  var attempted = Object.assign({}, item, {
    attempts: item.attempts + 1,
    last_attempt_at: nowIso
  });
  if (outcome.kind === "acknowledged") {
    return Object.assign({}, attempted, {
      status: "sent",
      last_failure: null,
      last_http_status: null,
      sent_at: nowIso,
      server_received_at: outcome.received_at,
      sent_via: via,
      sent_window_open: windowOpen === undefined ? null : windowOpen
    });
  }
  return Object.assign({}, attempted, {
    last_failure: outcome.reason,
    last_http_status: outcome.http_status === undefined ? null : outcome.http_status
  });
}
`;

const SW_MAIN_SOURCE = `
var STATIC_PREFIX = "/_next/static/";

self.addEventListener("install", function (event) {
  self.skipWaiting();
  event.waitUntil(precachePage().catch(function () {}));
});

self.addEventListener("activate", function (event) {
  event.waitUntil((async function () {
    var keys = await caches.keys();
    await Promise.all(keys.filter(function (k) {
      return k.indexOf(CONFIG.cachePrefix) === 0 && k !== CONFIG.cacheName;
    }).map(function (k) { return caches.delete(k); }));
    await self.clients.claim();
  })());
});

self.addEventListener("fetch", function (event) {
  var request = event.request;
  if (request.method !== "GET") return;
  var url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate" && url.pathname === CONFIG.basePath) {
    event.respondWith(networkFirstPage(event));
    return;
  }
  if (url.pathname.indexOf(STATIC_PREFIX) === 0) {
    event.respondWith(cacheFirstStatic(request));
  }
});

self.addEventListener("message", function (event) {
  var data = event.data;
  if (data && data.type === "precache" && Array.isArray(data.urls)) {
    event.waitUntil(caches.open(CONFIG.cacheName).then(function (cache) {
      return cacheStaticUrls(cache, data.urls);
    }));
  }
});

self.addEventListener("sync", function (event) {
  if (event.tag !== CONFIG.syncTag) return;
  // 送れなかった分が残れば失敗として返し、ブラウザに後で再試行させる
  event.waitUntil(flushOutbox("background_sync").then(function (left) {
    return notifyClients().then(function () {
      if (left > 0) throw new Error("outbox still has pending items");
    });
  }));
});

function isCacheableHtml(res) {
  var type = res.headers.get("content-type") || "";
  return res.ok && res.type === "basic" && !res.redirected && type.indexOf("text/html") === 0;
}

async function precachePage() {
  var cache = await caches.open(CONFIG.cacheName);
  var res = await fetch(CONFIG.basePath, { cache: "no-store", redirect: "manual", credentials: "same-origin" });
  if (!isCacheableHtml(res)) return;
  var html = await res.clone().text();
  await cache.put(CONFIG.basePath, res);
  await cacheStaticUrls(cache, extractStaticUrls(html));
}

function extractStaticUrls(text) {
  var found = {};
  var re = /(?:\\/_next\\/)?static\\/[A-Za-z0-9_\\-.~\\/%]+?\\.(?:js|css|woff2?)/g;
  var m;
  while ((m = re.exec(text)) !== null) {
    var path = m[0].indexOf("/_next/") === 0 ? m[0] : "/_next/" + m[0];
    found[path] = true;
  }
  return Object.keys(found);
}

async function cacheStaticUrls(cache, urls) {
  await Promise.all(urls.map(async function (raw) {
    try {
      var url = new URL(raw, self.location.origin);
      if (url.origin !== self.location.origin || url.pathname.indexOf(STATIC_PREFIX) !== 0) return;
      var hit = await cache.match(url.href, { ignoreSearch: true, ignoreVary: true });
      if (hit) return;
      var res = await fetch(url.href, { credentials: "same-origin" });
      if (res.ok && res.type === "basic") await cache.put(url.href, res);
    } catch (e) {}
  }));
}

function networkFirstPage(event) {
  var network = fetch(event.request);
  // 時間切れで保存版を出した後に届いた応答でも、保存版を新しくしておく
  event.waitUntil(network.then(function (res) {
    if (!isCacheableHtml(res)) return;
    var copy = res.clone();
    return caches.open(CONFIG.cacheName).then(function (cache) {
      return cache.put(CONFIG.basePath, copy);
    });
  }).catch(function () {}));
  return Promise.race([
    network.then(function (res) { return res.clone(); }),
    new Promise(function (_, reject) {
      setTimeout(function () { reject(new Error("timeout")); }, CONFIG.navTimeoutMs);
    })
  ]).catch(function () { return cachedPageOrFallback(); });
}

async function cachedPageOrFallback() {
  var cache = await caches.open(CONFIG.cacheName);
  var cached = await cache.match(CONFIG.basePath, { ignoreVary: true });
  if (cached) return cached;
  return new Response(
    "<!doctype html><html lang=\\"ja\\"><meta charset=\\"utf-8\\">" +
    "<meta name=\\"viewport\\" content=\\"width=device-width,initial-scale=1\\">" +
    "<title>圏外です</title><body style=\\"font-family:system-ui;font-size:20px;padding:16px\\">" +
    "<p><b>圏外です。このページはまだ端末に保存されていません。</b></p>" +
    "<p>電波のある所で一度開いてください。</p></body></html>",
    { status: 503, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );
}

async function cacheFirstStatic(request) {
  var cache = await caches.open(CONFIG.cacheName);
  var hit = await cache.match(request, { ignoreSearch: true, ignoreVary: true });
  if (hit) return hit;
  var res = await fetch(request);
  if (res.ok && res.type === "basic") {
    cache.put(request, res.clone()).catch(function () {});
  }
  return res;
}

function openDb() {
  return new Promise(function (resolve, reject) {
    var req = indexedDB.open(CONFIG.dbName, CONFIG.dbVersion);
    req.onupgradeneeded = function () {
      var db = req.result;
      if (!db.objectStoreNames.contains(CONFIG.storeKv)) db.createObjectStore(CONFIG.storeKv);
      if (!db.objectStoreNames.contains(CONFIG.storeOutbox)) {
        db.createObjectStore(CONFIG.storeOutbox, { keyPath: "client_uuid" });
      }
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
}

function getAllOutbox(db) {
  return new Promise(function (resolve, reject) {
    var req = db.transaction(CONFIG.storeOutbox, "readonly").objectStore(CONFIG.storeOutbox).getAll();
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
}

// 読み出しと書き込みを1つのトランザクションで行う（ページと同時に送っても上書きし合わない）
function updateOutboxItem(db, clientUuid, update) {
  return new Promise(function (resolve, reject) {
    var tx = db.transaction(CONFIG.storeOutbox, "readwrite");
    var store = tx.objectStore(CONFIG.storeOutbox);
    var req = store.get(clientUuid);
    req.onsuccess = function () {
      if (req.result) store.put(update(req.result));
    };
    tx.oncomplete = function () { resolve(); };
    tx.onerror = function () { reject(tx.error); };
    tx.onabort = function () { reject(tx.error); };
  });
}

async function sendEcho(item) {
  var controller = new AbortController();
  var timer = setTimeout(function () { controller.abort(); }, CONFIG.sendTimeoutMs);
  try {
    var res = await fetch(CONFIG.echoPath, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_uuid: item.client_uuid, created_at: item.created_at }),
      cache: "no-store",
      redirect: "manual",
      credentials: "same-origin",
      signal: controller.signal
    });
    var body = null;
    try { body = await res.json(); } catch (e) {}
    return interpretEchoResponse(res.status, body, item.client_uuid);
  } catch (e) {
    return { kind: "failed", reason: "network" };
  } finally {
    clearTimeout(timer);
  }
}

async function flushOutbox(via) {
  var db = await openDb();
  try {
    var items = (await getAllOutbox(db))
      .filter(function (i) { return i.status === "pending"; })
      .sort(function (a, b) { return a.created_at < b.created_at ? -1 : 1; });
    var left = 0;
    for (var i = 0; i < items.length; i++) {
      var outcome = await sendEcho(items[i]);
      if (outcome.kind !== "acknowledged") left++;
      // 送れたときに画面が開いていたか（閉じていたのに送れた件数で、Background Sync が働いたかを見る）
      var windowOpen = outcome.kind === "acknowledged" ? await isPageWindowOpen() : null;
      await updateOutboxItem(db, items[i].client_uuid, function (current) {
        return applySendOutcome(current, outcome, new Date(), via, windowOpen);
      });
    }
    return left;
  } finally {
    db.close();
  }
}

// このページ（basePath）の画面（window クライアント）があるか。裏に回っている画面も「ある」。
// 確かめられなければ null
async function isPageWindowOpen() {
  try {
    var list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    return list.some(function (c) {
      try { return new URL(c.url).pathname === CONFIG.basePath; } catch (e) { return false; }
    });
  } catch (e) {
    return null;
  }
}

async function notifyClients() {
  var list = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  list.forEach(function (c) { c.postMessage({ type: "outbox-updated" }); });
}
`;

export function buildServiceWorkerSource(): string {
  const config = {
    basePath: BASE_PATH,
    cacheName: CACHE_NAME,
    cachePrefix: CACHE_PREFIX,
    dbName: DB_NAME,
    dbVersion: DB_VERSION,
    storeKv: STORE_KV,
    storeOutbox: STORE_OUTBOX,
    syncTag: SYNC_TAG,
    echoPath: ECHO_PATH,
    navTimeoutMs: NAV_TIMEOUT_MS,
    sendTimeoutMs: SEND_TIMEOUT_MS,
  };
  return [
    "// SafeFlow 端末確認ページ用（使い捨て。本番のコードではない）",
    '"use strict";',
    `var CONFIG = ${JSON.stringify(config)};`,
    SW_PURE_SOURCE,
    SW_MAIN_SOURCE,
  ].join("\n");
}
