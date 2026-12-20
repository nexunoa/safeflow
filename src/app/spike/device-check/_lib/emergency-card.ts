// （テスト用のダミー）緊急連絡先。圏外でも端末内（IndexedDB）から表示できるかだけを見る。
// 誤発信を防ぐため、電話番号の形の文字列は入れない。tel: リンクも作らない。

import type { EmergencyCardRecord } from "./records";

export function createDummyEmergencyCard(now: Date): EmergencyCardRecord {
  return {
    stored_at: now.toISOString(),
    title: "（テスト用のダミー）緊急連絡先",
    lines: [
      { label: "現場の代表番号", value: "ダミー（番号は入っていません）" },
      { label: "搬送先", value: "ダミー病院（架空）" },
      { label: "現場の住所", value: "ダミー県ダミー市（架空）" },
      { label: "対応手順", value: "ダミー：現場の連絡体制に従う" },
    ],
  };
}

export function isEmergencyCardRecord(value: unknown): value is EmergencyCardRecord {
  if (typeof value !== "object" || value === null) return false;
  const v = value as Partial<EmergencyCardRecord>;
  return (
    typeof v.stored_at === "string" &&
    typeof v.title === "string" &&
    Array.isArray(v.lines) &&
    v.lines.every(
      (l) => typeof l?.label === "string" && typeof l?.value === "string",
    )
  );
}
