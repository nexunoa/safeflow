import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { DeviceCheck } from "../device-check";
import type { ClearResult, CookieCheck, Snapshot } from "./device";
import * as device from "./device";
import { formatTimestamp } from "./format";
import { nextLaunchRecord } from "./records";

// 画面の処理（IndexedDB・fetch）は置き換え、表示と状態の扱いだけを見る
vi.mock("./device", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./device")>();
  return {
    ...actual,
    launchOnce: vi.fn(),
    loadSnapshot: vi.fn(),
    sendReport: vi.fn(),
    checkCookie: vi.fn(),
    flushOutbox: vi.fn(async () => undefined),
    registerBackgroundSyncIfPending: vi.fn(async () => undefined),
    clearDeviceCheckData: vi.fn(),
  };
});

const mocked = vi.mocked(device);

const PRESENT: CookieCheck = {
  state: "present",
  at: new Date().toISOString(),
  probe: { present: true, issued_at: new Date().toISOString(), age_ms: 1000, id_prefix: "abcdef01" },
  save_error: null,
};

function snapshot(loadedAt: Date): Snapshot {
  return {
    loaded_at: loadedAt.toISOString(),
    env: {
      ua: "test",
      display_mode: "browser",
      online: true,
      sw_supported: true,
      sw_registered: true,
      sw_controlled: true,
      storage_persisted: null,
      storage_usage: null,
      storage_quota: null,
      barcode_detector: false,
      barcode_qr: false,
      background_sync: true,
      page_cached: true,
      static_cached: 3,
    },
    testId: "6ec0bd7f-11c0-43da-975e-2a8ad9ebae0b",
    launches: nextLaunchRecord(undefined, loadedAt, true),
    persist: null,
    outbox: [],
    cookie: null,
    card: null,
    qr: null,
    report: null,
    sync: null,
  };
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000);

beforeEach(() => {
  mocked.launchOnce.mockResolvedValue(PRESENT);
  mocked.checkCookie.mockResolvedValue(PRESENT);
  mocked.sendReport.mockImplementation(async () => ({
    last_attempt_at: new Date().toISOString(),
    last_result: "sent",
    last_sent_at: new Date().toISOString(),
  }));
});

afterEach(() => {
  vi.clearAllMocks();
});

async function renderLoaded(first: Snapshot) {
  mocked.loadSnapshot.mockResolvedValueOnce(first);
  render(<DeviceCheck />);
  await screen.findByText(/テスト ID/);
}

describe("確認した時刻と、最新にできなかったとき", () => {
  test("確認した時刻は状態を読んだ時刻。読み直しに失敗したら目立つように出し、時刻は進めない", async () => {
    const first = snapshot(minutesAgo(3));
    await renderLoaded(first);
    const loadedText = `確認した時刻：${formatTimestamp(first.loaded_at, new Date())}`;
    expect(screen.getByTestId("loaded-at").textContent).toContain(loadedText);

    mocked.loadSnapshot.mockRejectedValueOnce(new DOMException("backing store", "UnknownError"));
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });

    const alert = await screen.findByTestId("update-failure");
    expect(alert.getAttribute("role")).toBe("alert");
    expect(alert.textContent).toContain("最新にできませんでした");
    expect(alert.textContent).toContain(
      `表示は ${formatTimestamp(first.loaded_at, new Date())} の時点のものです`,
    );
    expect(alert.textContent).toContain("UnknownError: backing store");
    // 古い表示に新しい時刻を付けない
    expect(screen.getByTestId("loaded-at").textContent).toContain(loadedText);
  });

  test("電波が戻ったときの送信が失敗しても捨てずに出し、次に読めたら消す", async () => {
    await renderLoaded(snapshot(minutesAgo(3)));
    mocked.flushOutbox.mockRejectedValueOnce(new DOMException("write", "QuotaExceededError"));
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    expect((await screen.findByTestId("update-failure")).textContent).toContain(
      "QuotaExceededError: write",
    );

    const fresh = snapshot(new Date());
    mocked.loadSnapshot.mockResolvedValueOnce(fresh);
    act(() => {
      window.dispatchEvent(new Event("offline"));
    });
    await waitFor(() => expect(screen.queryByTestId("update-failure")).toBeNull());
    expect(screen.getByTestId("loaded-at").textContent).toContain(
      formatTimestamp(fresh.loaded_at, new Date()),
    );
  });

  test("電波が戻ったら Cookie を確かめ直す", async () => {
    await renderLoaded(snapshot(minutesAgo(1)));
    mocked.checkCookie.mockResolvedValueOnce({ ...PRESENT, state: "absent", probe: null });
    mocked.loadSnapshot.mockResolvedValueOnce(snapshot(new Date()));
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await screen.findByText(/^ありません（確認/);
    expect(mocked.checkCookie).toHaveBeenCalledOnce();
  });
});

describe("通信の表示", () => {
  test("ブラウザの表示がつながっていても ✓ にせず、最後にサーバーに届いた時刻を並べる", async () => {
    await renderLoaded(snapshot(minutesAgo(1)));
    const label = screen.getByText("通信", { selector: "div" });
    const row = label.parentElement!.parentElement!;
    expect(row.textContent).toContain("ブラウザの表示：つながっている");
    expect(row.textContent).toContain("最後にサーバーに届いた時刻：");
    expect(row.textContent).not.toContain("✓");
    expect(row.textContent).toContain("―");
  });
});

describe("後片付け", () => {
  test("2段階で消し、表示を空に戻して結果を出す", async () => {
    await renderLoaded(snapshot(minutesAgo(1)));
    const result: ClearResult = {
      at: new Date().toISOString(),
      service_worker: "unregistered",
      caches: "deleted",
      caches_deleted: 1,
      indexed_db: "deleted",
      cookie: "offline",
    };
    mocked.clearDeviceCheckData.mockResolvedValueOnce(result);
    expect(screen.getByText(/^テスト ID：/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "この確認用アプリのデータを消す" }));
    expect(mocked.clearDeviceCheckData).not.toHaveBeenCalled();
    // やめれば何もしない
    fireEvent.click(screen.getByRole("button", { name: "やめる" }));
    expect(screen.queryByRole("button", { name: "消す" })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "この確認用アプリのデータを消す" }));
    fireEvent.click(screen.getByRole("button", { name: "消す" }));

    const shown = await screen.findByTestId("clear-result");
    expect(mocked.clearDeviceCheckData).toHaveBeenCalledOnce();
    expect(shown.textContent).toContain("登録を解除しました");
    expect(shown.textContent).toContain("消しました（1件）");
    expect(shown.textContent).toContain("消せませんでした（圏外）");
    expect(screen.queryByText(/^テスト ID：/)).toBeNull();
    expect(screen.queryByTestId("loaded-at")).toBeNull();

    // 消した後は、外からのきっかけでも端末内の保存を読み直さない（消した DB を作り直さない）
    const calls = mocked.loadSnapshot.mock.calls.length;
    act(() => {
      window.dispatchEvent(new Event("online"));
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(mocked.loadSnapshot.mock.calls.length).toBe(calls);
    expect(mocked.flushOutbox).not.toHaveBeenCalledWith("online_event");
  });
});
