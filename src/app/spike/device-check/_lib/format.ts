// 時刻・経過時間・容量の表示（DESIGN_SYSTEM.md §7.4 の書き方に合わせる。端末の時刻帯で表示）。

const pad = (n: number) => String(n).padStart(2, "0");

/** 今日なら「08:12」、今年なら「12/17 08:12」、それより前なら「2025/12/17 08:12」 */
export function formatTimestamp(iso: string | null, now: Date): string {
  if (!iso) return "―";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "―";
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const sameYear = d.getFullYear() === now.getFullYear();
  const sameDay =
    sameYear && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  if (sameDay) return hm;
  const md = `${d.getMonth() + 1}/${d.getDate()}`;
  return sameYear ? `${md} ${hm}` : `${d.getFullYear()}/${md} ${hm}`;
}

/** 「45秒」「12分」「3時間5分」「2日4時間」 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "―";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec}秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}分`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return min % 60 === 0 ? `${hour}時間` : `${hour}時間${min % 60}分`;
  const day = Math.floor(hour / 24);
  return hour % 24 === 0 ? `${day}日` : `${day}日${hour % 24}時間`;
}

/** 絶対時刻と経過時間を並べる：「08:12（5分前）」 */
export function formatTimestampWithAgo(iso: string | null, now: Date): string {
  if (!iso) return "―";
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "―";
  const ago = now.getTime() - t;
  const base = formatTimestamp(iso, now);
  return ago >= 0 ? `${base}（${formatDuration(ago)}前）` : base;
}

export function formatBytes(bytes: number | null): string {
  if (bytes === null || !Number.isFinite(bytes) || bytes < 0) return "―";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${i === 0 ? value : value.toFixed(1)} ${units[i]}`;
}

/** 画面に出すエラーの文字列（名前と内容。IndexedDB の失敗は DOMException の名前で種類がわかる） */
export function describeError(e: unknown): string {
  if (e instanceof Error) return `${e.name}: ${e.message}`;
  if (typeof DOMException !== "undefined" && e instanceof DOMException) {
    return `${e.name}: ${e.message}`;
  }
  return String(e);
}
