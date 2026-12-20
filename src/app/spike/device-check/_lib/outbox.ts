// 送信キュー（outbox）の状態遷移。純粋な関数だけ（IndexedDB・fetch は呼ばない）。
// 「送信済み」にするのは、サーバの応答（送った client_uuid と受信時刻）を受け取ったときだけ。
// 送信を試みた・送ったつもり、では送信済みにしない。
//
// 注意：Service Worker（_lib/sw-source.ts）にも同じ処理の JavaScript 版がある。
// 片方を直したらもう片方も直す（sw-source.test.ts で結果が同じことを確かめている）。

import { isIsoTimestamp, isPlainObject, isUuid } from "./validate";

/** どのきっかけで送れたか（Background Sync が実際に働いたかを見るため） */
export const SEND_VIAS = [
  "immediate",
  "online_event",
  "launch",
  "resume",
  "manual",
  "background_sync",
] as const;
export type SendVia = (typeof SEND_VIAS)[number];

export const FAILURE_REASONS = [
  "offline",
  "network",
  "http_error",
  "bad_response",
] as const;
export type FailureReason = (typeof FAILURE_REASONS)[number];

export interface OutboxItem {
  client_uuid: string;
  created_at: string;
  status: "pending" | "sent";
  /** 実際に送ろうとした回数（圏外で送らなかった分は数えない） */
  attempts: number;
  last_attempt_at: string | null;
  last_failure: FailureReason | null;
  last_http_status: number | null;
  /** 端末がサーバの応答を受け取った時刻 */
  sent_at: string | null;
  /** サーバが返した受信時刻 */
  server_received_at: string | null;
  sent_via: SendVia | null;
  /**
   * Service Worker（Background Sync）が送れたときに、このページの画面が開いていたか。
   * ページが送ったとき・確かめられなかったときは null（この項目が無い古い記録も null と同じ）
   */
  sent_window_open?: boolean | null;
}

export type SendOutcome =
  | { kind: "acknowledged"; received_at: string }
  | { kind: "failed"; reason: FailureReason; http_status?: number };

export interface EchoRequestBody {
  client_uuid: string;
  created_at: string;
}

export interface EchoResponseBody {
  result: "received";
  client_uuid: string;
  received_at: string;
}

export function createOutboxItem(clientUuid: string, now: Date): OutboxItem {
  return {
    client_uuid: clientUuid,
    created_at: now.toISOString(),
    status: "pending",
    attempts: 0,
    last_attempt_at: null,
    last_failure: null,
    last_http_status: null,
    sent_at: null,
    server_received_at: null,
    sent_via: null,
    sent_window_open: null,
  };
}

/**
 * 送信の結果を反映する。送信済みの項目は変えない（同じ項目を2回送っても結果は1回分）。
 * windowOpen：Service Worker が送ったときの、画面が開いていたか（ページが送るときは null）
 */
export function applySendOutcome(
  item: OutboxItem,
  outcome: SendOutcome,
  now: Date,
  via: SendVia,
  windowOpen: boolean | null = null,
): OutboxItem {
  if (item.status === "sent") return item;
  const nowIso = now.toISOString();
  if (outcome.kind === "failed" && outcome.reason === "offline") {
    // 圏外のため送っていない
    return { ...item, last_failure: "offline", last_http_status: null };
  }
  const attempted: OutboxItem = {
    ...item,
    attempts: item.attempts + 1,
    last_attempt_at: nowIso,
  };
  if (outcome.kind === "acknowledged") {
    return {
      ...attempted,
      status: "sent",
      last_failure: null,
      last_http_status: null,
      sent_at: nowIso,
      server_received_at: outcome.received_at,
      sent_via: via,
      sent_window_open: windowOpen,
    };
  }
  return {
    ...attempted,
    last_failure: outcome.reason,
    last_http_status: outcome.http_status ?? null,
  };
}

/** サーバの応答を判定する。送った client_uuid と同じ ID・受信時刻が返ったときだけ受信を確認できたとする */
export function interpretEchoResponse(
  httpStatus: number,
  body: unknown,
  expectedUuid: string,
): SendOutcome {
  if (httpStatus < 200 || httpStatus > 299) {
    return { kind: "failed", reason: "http_error", http_status: httpStatus };
  }
  if (
    isPlainObject(body) &&
    body.result === "received" &&
    body.client_uuid === expectedUuid &&
    isIsoTimestamp(body.received_at)
  ) {
    return { kind: "acknowledged", received_at: body.received_at };
  }
  return { kind: "failed", reason: "bad_response", http_status: httpStatus };
}

/** サーバ側：送信キューの1件を確かめる（既知のキーだけを取り出す） */
export function parseEchoRequest(body: unknown): EchoRequestBody | null {
  if (!isPlainObject(body)) return null;
  if (!isUuid(body.client_uuid) || !isIsoTimestamp(body.created_at)) {
    return null;
  }
  return {
    client_uuid: body.client_uuid.toLowerCase(),
    created_at: body.created_at,
  };
}

export interface OutboxSummary {
  pending: number;
  sent: number;
  last_sent_at: string | null;
  oldest_pending_at: string | null;
  sent_via: Record<SendVia, number>;
  /** Background Sync で送れた件数のうち、画面を閉じていたとき（Background Sync が働いた証拠） */
  background_sync_window_closed: number;
  /** Background Sync で送れた件数のうち、画面が開いていたとき（裏に回っていた画面を含む） */
  background_sync_window_open: number;
}

export function summarizeOutbox(items: readonly OutboxItem[]): OutboxSummary {
  const sentVia = Object.fromEntries(SEND_VIAS.map((v) => [v, 0])) as Record<
    SendVia,
    number
  >;
  let pending = 0;
  let sent = 0;
  let lastSentAt: string | null = null;
  let oldestPendingAt: string | null = null;
  let bgClosed = 0;
  let bgOpen = 0;
  for (const item of items) {
    if (item.status === "sent") {
      sent += 1;
      if (item.sent_via) sentVia[item.sent_via] += 1;
      if (item.sent_via === "background_sync") {
        // 確かめられなかったもの（null・古い記録）はどちらにも数えない
        if (item.sent_window_open === false) bgClosed += 1;
        if (item.sent_window_open === true) bgOpen += 1;
      }
      if (item.sent_at && (lastSentAt === null || item.sent_at > lastSentAt)) {
        lastSentAt = item.sent_at;
      }
    } else {
      pending += 1;
      if (oldestPendingAt === null || item.created_at < oldestPendingAt) {
        oldestPendingAt = item.created_at;
      }
    }
  }
  return {
    pending,
    sent,
    last_sent_at: lastSentAt,
    oldest_pending_at: oldestPendingAt,
    sent_via: sentVia,
    background_sync_window_closed: bgClosed,
    background_sync_window_open: bgOpen,
  };
}

/** 未送信の項目を古い順に */
export function pendingInOrder(items: readonly OutboxItem[]): OutboxItem[] {
  return items
    .filter((i) => i.status === "pending")
    .sort((a, b) => (a.created_at < b.created_at ? -1 : 1));
}
