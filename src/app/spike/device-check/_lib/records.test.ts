import { describe, expect, test } from "vitest";
import { msSincePrevious, nextLaunchRecord } from "./records";

const T0 = new Date("2026-12-18T00:00:00.000Z");
const T1 = new Date("2026-12-19T06:00:00.000Z");
const T2 = new Date("2026-12-20T06:00:00.000Z");

describe("起動の記録", () => {
  test("初回は初回の起動時刻を記録し、前回は無い", () => {
    const r = nextLaunchRecord(undefined, T0, true);
    expect(r).toEqual({
      first_at: T0.toISOString(),
      count: 1,
      last_at: T0.toISOString(),
      previous_at: null,
      offline_count: 0,
      reset_suspected: false,
    });
    expect(msSincePrevious(r)).toBeNull();
  });

  test("起動のたびに回数・前回・圏外での起動回数を更新し、初回の時刻は変えない", () => {
    const r1 = nextLaunchRecord(undefined, T0, true);
    const r2 = nextLaunchRecord(r1, T1, false);
    const r3 = nextLaunchRecord(r2, T2, true);
    expect(r3).toMatchObject({
      first_at: T0.toISOString(),
      count: 3,
      last_at: T2.toISOString(),
      previous_at: T1.toISOString(),
      offline_count: 1,
    });
    expect(msSincePrevious(r3)).toBe(24 * 3_600_000);
  });
});
