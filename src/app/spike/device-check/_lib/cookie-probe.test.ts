import { describe, expect, test } from "vitest";
import { describeProbe, encodeProbeValue, parseProbeValue } from "./cookie-probe";

const ID = "0123456789abcdef0123456789abcdef";
const ISSUED = Date.UTC(2026, 11, 20, 0, 0, 0);

describe("確認用 Cookie の値", () => {
  test("乱数 ID と発行時刻だけを入れ、読み戻せる", () => {
    const value = encodeProbeValue(ID, ISSUED);
    expect(value).toBe(`${ID}.${ISSUED}`);
    expect(parseProbeValue(value)).toEqual({ id: ID, issuedAtMs: ISSUED });
  });

  test("形が違う値は無いものとして扱う", () => {
    for (const raw of [undefined, "", "abc", `${ID}`, `${ID}.12`, `${ID.toUpperCase()}.${ISSUED}`]) {
      expect(parseProbeValue(raw)).toBeNull();
      expect(describeProbe(raw, ISSUED).present).toBe(false);
    }
  });

  test("発行からの経過時間と ID の先頭だけを返す", () => {
    expect(describeProbe(encodeProbeValue(ID, ISSUED), ISSUED + 90_000)).toEqual({
      present: true,
      issued_at: "2026-12-20T00:00:00.000Z",
      age_ms: 90_000,
      id_prefix: "01234567",
    });
  });
});
