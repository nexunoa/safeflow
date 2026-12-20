import { describe, expect, test } from "vitest";
import {
  describeError,
  formatBytes,
  formatDuration,
  formatTimestamp,
  formatTimestampWithAgo,
} from "./format";

// 端末の時刻帯に依存しないよう、ローカル時刻で日時を作る
const local = (y: number, mo: number, d: number, h: number, mi: number) =>
  new Date(y, mo - 1, d, h, mi);

describe("時刻の表示（DESIGN_SYSTEM §7.4）", () => {
  const now = local(2026, 12, 20, 10, 0);

  test("今日は時:分、今年は月/日、それより前は年から", () => {
    expect(formatTimestamp(local(2026, 12, 20, 8, 5).toISOString(), now)).toBe("08:05");
    expect(formatTimestamp(local(2026, 12, 17, 8, 12).toISOString(), now)).toBe("12/17 08:12");
    expect(formatTimestamp(local(2025, 12, 17, 8, 12).toISOString(), now)).toBe(
      "2025/12/17 08:12",
    );
  });

  test("値が無い・読めないときは ―", () => {
    expect(formatTimestamp(null, now)).toBe("―");
    expect(formatTimestamp("x", now)).toBe("―");
    expect(formatTimestampWithAgo(null, now)).toBe("―");
  });

  test("絶対時刻と経過時間を並べる", () => {
    expect(formatTimestampWithAgo(local(2026, 12, 20, 9, 55).toISOString(), now)).toBe(
      "09:55（5分前）",
    );
  });
});

describe("経過時間", () => {
  test.each([
    [0, "0秒"],
    [45_000, "45秒"],
    [12 * 60_000, "12分"],
    [3 * 3_600_000, "3時間"],
    [3 * 3_600_000 + 5 * 60_000, "3時間5分"],
    [2 * 86_400_000, "2日"],
    [2 * 86_400_000 + 4 * 3_600_000, "2日4時間"],
    [-1, "―"],
  ])("%d ms → %s", (ms, text) => {
    expect(formatDuration(ms)).toBe(text);
  });
});

describe("容量", () => {
  test.each([
    [null, "―"],
    [512, "512 B"],
    [1536, "1.5 KB"],
    [5 * 1024 * 1024 * 1024, "5.0 GB"],
  ])("%s → %s", (bytes, text) => {
    expect(formatBytes(bytes)).toBe(text);
  });
});

describe("エラーの表示", () => {
  test("名前と内容を出す（IndexedDB の DOMException も）", () => {
    expect(describeError(new TypeError("x is not a function"))).toBe("TypeError: x is not a function");
    expect(describeError(new DOMException("backing store", "UnknownError"))).toBe(
      "UnknownError: backing store",
    );
    expect(describeError("text")).toBe("text");
  });
});
