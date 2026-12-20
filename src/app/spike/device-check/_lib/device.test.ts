import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { KV_KEYS, type LaunchRecord } from "./records";

// IndexedDB は jsdom に無いので、メモリ上の置き換えにする（失敗させるキーを選べる）
const store = new Map<string, unknown>();
const failingKeys = new Set<string>();
const idbFailure = () => new DOMException("backing store", "UnknownError");

vi.mock("./idb", () => ({
  kvGet: vi.fn(async (key: string) => {
    if (failingKeys.has(key)) throw idbFailure();
    return store.get(key);
  }),
  kvSet: vi.fn(async (key: string, value: unknown) => {
    if (failingKeys.has(key)) throw idbFailure();
    store.set(key, value);
  }),
  kvUpdate: vi.fn(async (key: string, update: (current: unknown) => unknown) => {
    const next = update(store.get(key));
    store.set(key, next);
    return next;
  }),
  outboxGetAll: vi.fn(async () => []),
  outboxUpdate: vi.fn(async () => undefined),
  deleteDb: vi.fn(async () => "deleted"),
}));

const PROBE_PRESENT = {
  present: true,
  issued_at: "2026-12-20T00:00:00.000Z",
  age_ms: 60_000,
  id_prefix: "abcdef01",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

let online = true;

beforeEach(() => {
  store.clear();
  failingKeys.clear();
  online = true;
  vi.spyOn(window.navigator, "onLine", "get").mockImplementation(() => online);
  // jsdom に無い matchMedia（表示モードの判定に使う）
  vi.stubGlobal(
    "matchMedia",
    vi.fn(() => ({ matches: false })),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function loadDevice() {
  return import("./device");
}

describe("Cookie の確認", () => {
  test("サーバに確かめられたら保存して present", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(PROBE_PRESENT)));
    const { checkCookie } = await loadDevice();
    const check = await checkCookie();
    expect(check).toMatchObject({ state: "present", probe: PROBE_PRESENT, save_error: null });
    expect(check.at).not.toBeNull();
    expect(store.get(KV_KEYS.cookieProbe)).toMatchObject({ state: "present", checked_at: check.at });
  });

  test("保存に失敗しても「つながりません」にしない（保存の失敗として返す）", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(PROBE_PRESENT)));
    failingKeys.add(KV_KEYS.cookieProbe);
    const { checkCookie } = await loadDevice();
    const check = await checkCookie();
    expect(check.state).toBe("present");
    expect(check.probe).toEqual(PROBE_PRESENT);
    expect(check.save_error).toBe("UnknownError: backing store");
  });

  test("届かないときは unreachable、圏外の表示なら送らずに offline、送信先のエラーは failed", async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError("Failed to fetch");
    });
    vi.stubGlobal("fetch", fetchMock);
    const { checkCookie } = await loadDevice();
    expect((await checkCookie()).state).toBe("unreachable");

    online = false;
    fetchMock.mockClear();
    expect((await checkCookie()).state).toBe("offline");
    expect(fetchMock).not.toHaveBeenCalled();

    online = true;
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: "x" }, 500)));
    expect((await checkCookie()).state).toBe("failed");
  });
});

describe("起動", () => {
  test("Cookie の確認結果を保存できなくても、圏外での起動に数えない", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse(PROBE_PRESENT)));
    failingKeys.add(KV_KEYS.cookieProbe);
    const { launchOnce } = await loadDevice();
    const check = await launchOnce();
    expect(check.state).toBe("present");
    expect(check.save_error).not.toBeNull();
    const launches = store.get(KV_KEYS.launches) as LaunchRecord;
    expect(launches.count).toBe(1);
    expect(launches.offline_count).toBe(0);
  });

  test("ブラウザの表示はつながっているのに届かなかった起動は、圏外での起動に数える", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      }),
    );
    const { launchOnce } = await loadDevice();
    expect((await launchOnce()).state).toBe("unreachable");
    expect((store.get(KV_KEYS.launches) as LaunchRecord).offline_count).toBe(1);
  });
});

describe("状態の読み込み", () => {
  test("読み終えた時刻を持つ", async () => {
    store.set(KV_KEYS.testId, "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b");
    store.set(KV_KEYS.launches, { count: 1 });
    const { loadSnapshot } = await loadDevice();
    const before = Date.now();
    const snap = await loadSnapshot();
    const loadedAt = Date.parse(snap.loaded_at);
    expect(loadedAt).toBeGreaterThanOrEqual(before);
    expect(loadedAt).toBeLessThanOrEqual(Date.now());
  });

  test("端末内の保存を読めなければ例外を返す（古い表示に新しい時刻を付けない）", async () => {
    store.set(KV_KEYS.testId, "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b");
    failingKeys.add(KV_KEYS.launches);
    const { loadSnapshot } = await loadDevice();
    await expect(loadSnapshot()).rejects.toThrow("backing store");
  });
});

describe("データを消す", () => {
  function stubServiceWorker(scope: string | null) {
    const unregister = vi.fn(async () => true);
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => (scope ? { scope, unregister } : undefined)),
      },
    });
    return unregister;
  }

  function stubCaches(names: string[]) {
    const deleted: string[] = [];
    vi.stubGlobal("caches", {
      keys: vi.fn(async () => names),
      delete: vi.fn(async (name: string) => {
        deleted.push(name);
        return true;
      }),
    });
    return deleted;
  }

  afterEach(() => {
    delete (window.navigator as { serviceWorker?: unknown }).serviceWorker;
  });

  test("SW の登録解除・このページのキャッシュ・IndexedDB・Cookie を消す", async () => {
    const unregister = stubServiceWorker("http://localhost:3000/spike/device-check");
    const deleted = stubCaches(["sf-device-check-v1", "other-app-cache"]);
    const fetchMock = vi.fn(async () => jsonResponse({ result: "deleted" }));
    vi.stubGlobal("fetch", fetchMock);
    const { clearDeviceCheckData } = await loadDevice();
    const idb = await import("./idb");

    const result = await clearDeviceCheckData();
    expect(result).toMatchObject({
      service_worker: "unregistered",
      caches: "deleted",
      caches_deleted: 1,
      indexed_db: "deleted",
      cookie: "deleted",
    });
    expect(unregister).toHaveBeenCalledOnce();
    expect(deleted).toEqual(["sf-device-check-v1"]);
    expect(idb.deleteDb).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith(
      "/spike/device-check/api/session",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  test("ほかの scope の登録には触らない。圏外なら Cookie は消せない。DB が消せなければそう返す", async () => {
    const unregister = stubServiceWorker("http://localhost:3000/");
    stubCaches([]);
    const fetchMock = vi.fn(async () => jsonResponse({ result: "deleted" }));
    vi.stubGlobal("fetch", fetchMock);
    online = false;
    const { clearDeviceCheckData } = await loadDevice();
    const idb = await import("./idb");
    vi.mocked(idb.deleteDb).mockResolvedValueOnce("blocked");

    const result = await clearDeviceCheckData();
    expect(result).toMatchObject({
      service_worker: "not_registered",
      caches_deleted: 0,
      indexed_db: "blocked",
      cookie: "offline",
    });
    expect(unregister).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("1つが失敗しても残りは続ける", async () => {
    Object.defineProperty(window.navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: vi.fn(async () => {
          throw new Error("sw");
        }),
      },
    });
    stubCaches(["sf-device-check-v1"]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({}, 500)));
    const { clearDeviceCheckData } = await loadDevice();
    const idb = await import("./idb");
    vi.mocked(idb.deleteDb).mockRejectedValueOnce(new Error("idb"));

    const result = await clearDeviceCheckData();
    expect(result).toMatchObject({
      service_worker: "failed",
      caches: "deleted",
      caches_deleted: 1,
      indexed_db: "failed",
      cookie: "failed",
    });
  });
});
