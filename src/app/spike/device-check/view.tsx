// 端末の確認用ページの表示部品（使い捨て。本番のコードではない）。
// 上から順に 1〜9 の項目を並べるだけ。状態は記号（✓ ✗ ―）と文字で示し、色だけに頼らない。

import type { ReactNode } from "react";
import type { CookieCheck, Snapshot } from "./_lib/device";
import {
  formatBytes,
  formatDuration,
  formatTimestamp,
  formatTimestampWithAgo,
} from "./_lib/format";
import { summarizeOutbox, type OutboxItem, type SendVia } from "./_lib/outbox";
import { msSincePrevious, type DisplayMode, type QrResult } from "./_lib/records";

// ---- 表示用の部品 ----

type Mark = "yes" | "no" | "none";
const MARK_TEXT: Record<Mark, string> = { yes: "✓", no: "✗", none: "―" };

function Row({
  mark,
  label,
  children,
  tone = "plain",
}: {
  mark: Mark;
  label: string;
  children: ReactNode;
  tone?: "plain" | "warning" | "danger";
}) {
  const toneClass =
    tone === "warning"
      ? "rounded-md border-2 border-[#92400E] bg-[#FEF3C7] px-2"
      : tone === "danger"
        ? "rounded-md border-2 border-[#991B1B] bg-[#FEE2E2] px-2"
        : "";
  return (
    <div className={`flex gap-3 py-2 ${toneClass}`}>
      <span aria-hidden="true" className="w-7 shrink-0 text-center text-2xl font-bold leading-7">
        {MARK_TEXT[mark]}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-base font-bold text-[#374151]">{label}</div>
        <div className="text-lg break-words">{children}</div>
      </div>
    </div>
  );
}

function Section({
  num,
  title,
  children,
}: {
  num: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <section
      aria-labelledby={`section-${num}`}
      className="flex flex-col gap-2 rounded-lg border-2 border-[#4B5563] bg-white p-4"
    >
      <h2 id={`section-${num}`} className="text-xl font-bold">
        {num}. {title}
      </h2>
      {children}
    </section>
  );
}

function ActionButton({
  onClick,
  disabled,
  primary = false,
  children,
}: {
  onClick: () => void;
  disabled?: boolean;
  primary?: boolean;
  children: ReactNode;
}) {
  const base =
    "w-full rounded-lg px-4 font-bold focus-visible:outline focus-visible:outline-[3px] focus-visible:outline-offset-2 focus-visible:outline-[#1E40AF] disabled:border-[#4B5563] disabled:bg-[#E5E7EB] disabled:text-[#4B5563]";
  const look = primary
    ? "min-h-16 bg-[#1E40AF] text-xl text-white"
    : "min-h-14 border-2 border-[#1E40AF] bg-white text-lg text-[#1E40AF]";
  return (
    <button type="button" onClick={onClick} disabled={disabled} className={`${base} ${look}`}>
      {children}
    </button>
  );
}

function Note({ children }: { children: ReactNode }) {
  return <p className="text-base text-[#374151]">{children}</p>;
}

function displayModeText(mode: DisplayMode): [Mark, string] {
  switch (mode) {
    case "standalone":
      return ["yes", "ホーム画面のアプリ（standalone）"];
    case "fullscreen":
    case "minimal-ui":
      return ["yes", `ホーム画面のアプリ（${mode}）`];
    case "browser":
      return ["no", "ブラウザのタブ（ホーム画面のアプリではない）"];
    default:
      return ["none", "わかりません"];
  }
}

function outboxItemText(item: OutboxItem, now: Date): [Mark, string, "plain" | "warning" | "danger"] {
  if (item.status === "sent") {
    return [
      "yes",
      `送信済み（サーバーの受信 ${formatTimestamp(item.server_received_at, now)}）`,
      "plain",
    ];
  }
  switch (item.last_failure) {
    case "offline":
      return ["no", "未送信（圏外）", "warning"];
    case "network":
      return ["no", "未送信（つながりません）", "warning"];
    case "http_error":
      // 0（転送）・401・403 は、Preview の保護のログインが切れたときに起きうる
      return [
        "no",
        item.last_http_status === 0 ||
        item.last_http_status === 401 ||
        item.last_http_status === 403
          ? `未送信（送信先に入れません ${item.last_http_status}。開き直してください）`
          : `未送信（送信先のエラー ${item.last_http_status ?? "―"}）`,
        "danger",
      ];
    case "bad_response":
      return ["no", "未送信（受信を確認できません）", "danger"];
    default:
      return ["no", "未送信（送信待ち）", "warning"];
  }
}

const VIA_TEXT: Record<SendVia, string> = {
  immediate: "追加したとき",
  online_event: "電波が戻ったとき",
  launch: "起動したとき",
  resume: "画面に戻ったとき",
  manual: "「未送信を送る」",
  background_sync: "Background Sync",
};

const QR_TEXT: Record<QrResult, [Mark, string]> = {
  read: ["yes", "読めた"],
  not_read: ["no", "読めない"],
  camera_denied: ["no", "カメラの許可がありません"],
  camera_unavailable: ["no", "カメラを使えません"],
  unsupported: ["no", "この端末では使えません（BarcodeDetector なし）"],
  error: ["no", "読み取りでエラー"],
};

export function Contents({
  snap,
  now,
  busy,
  isBusy,
  cookieCheck,
  scanning,
  onPersist,
  onAddRecord,
  onFlush,
  onCookie,
  onStartQr,
  onStopQr,
}: {
  snap: Snapshot;
  now: Date;
  busy: string | null;
  isBusy: boolean;
  cookieCheck: CookieCheck;
  scanning: boolean;
  onPersist: () => void;
  onAddRecord: () => void;
  onFlush: () => void;
  onCookie: () => void;
  onStartQr: () => void;
  onStopQr: () => void;
}) {
  const { env, launches, persist, outbox, cookie, card, qr, report, sync } = snap;
  const summary = summarizeOutbox(outbox);
  const [modeMark, modeText] = displayModeText(env.display_mode);
  const sinceMs = msSincePrevious(launches);
  const recentItems = [...outbox]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : -1))
    .slice(0, 5);
  const viaUsed = (Object.keys(VIA_TEXT) as SendVia[]).filter(
    (v) => summary.sent_via[v] > 0,
  );

  return (
    <>
      <p className="text-base">
        テスト ID：<span className="font-mono break-all">{snap.testId}</span>
      </p>

      <Section num={1} title="端末と表示">
        <Row mark={modeMark} label="表示">{modeText}</Row>
        <Row mark={env.online ? "yes" : "no"} label="通信（ブラウザの表示）">
          {env.online ? "つながっている" : "圏外"}
        </Row>
        <Row
          mark={env.sw_controlled ? "yes" : "no"}
          label="Service Worker（圏外で開くための仕組み）"
        >
          {!env.sw_supported
            ? "この端末では使えません"
            : !env.sw_registered
              ? "登録されていません"
              : env.sw_controlled
                ? "登録済み・このページで動いています"
                : "登録済み・まだ動いていません（開き直すと動きます）"}
        </Row>
        <Row
          mark={env.storage_persisted === null ? "none" : env.storage_persisted ? "yes" : "no"}
          label="保存の固定"
        >
          {env.storage_persisted === null
            ? "確認できません"
            : env.storage_persisted
              ? "固定されている"
              : "固定されていない"}
        </Row>
        <Row mark="none" label="保存の使用量">
          {formatBytes(env.storage_usage)}／上限 {formatBytes(env.storage_quota)}
        </Row>
        <Row mark={env.barcode_detector && env.barcode_qr !== false ? "yes" : "no"} label="QR の読み取り（BarcodeDetector）">
          {!env.barcode_detector
            ? "なし"
            : env.barcode_qr === true
              ? "あり（QR に対応）"
              : env.barcode_qr === false
                ? "あり（QR に未対応）"
                : "あり（QR への対応は不明）"}
        </Row>
        <Row mark={env.background_sync ? "yes" : "no"} label="Background Sync">
          {env.background_sync ? "あり" : "なし"}
        </Row>
        <Row mark="none" label="ブラウザ（UA）">
          <span className="text-base">{env.ua}</span>
        </Row>
        <Note>確認した時刻：{formatTimestamp(now.toISOString(), now)}</Note>
      </Section>

      <Section num={2} title="保存の固定">
        <Row
          mark={!persist ? "none" : persist.granted === true ? "yes" : "no"}
          label="前回の要求の結果"
        >
          {!persist
            ? "まだ押していません"
            : persist.granted === null
              ? `使えません（${formatTimestamp(persist.requested_at, now)}）`
              : `${persist.granted ? "認められました" : "認められませんでした"}（${formatTimestamp(persist.requested_at, now)}）`}
        </Row>
        <ActionButton primary onClick={onPersist} disabled={isBusy}>
          {busy === "persist" ? "処理中…" : "保存を固定する"}
        </ActionButton>
      </Section>

      <Section num={3} title="端末内の保存（IndexedDB）">
        {launches.reset_suspected && (
          <Row mark="no" label="注意" tone="danger">
            端末内の保存が消えた可能性があります（テスト用の Cookie は残っていました）
          </Row>
        )}
        <Row mark="none" label="初回の起動">
          {formatTimestampWithAgo(launches.first_at, now)}
        </Row>
        <Row mark="none" label="起動回数">
          {launches.count}回
        </Row>
        <Row mark="none" label="前回の起動から">
          {sinceMs === null
            ? "今回が初回"
            : `${formatDuration(sinceMs)}（前回 ${formatTimestamp(launches.previous_at, now)}）`}
        </Row>
        <Note>日をまたいで開き直し、初回の起動の時刻が変わっていないかを見ます。</Note>
      </Section>

      <Section num={4} title="送信キュー">
        <Row
          mark={summary.pending > 0 ? "no" : "none"}
          label="未送信"
          tone={summary.pending > 0 ? "warning" : "plain"}
        >
          {summary.pending}件
          {summary.pending > 0 && `（最も古いもの ${formatTimestamp(summary.oldest_pending_at, now)}）`}
          {summary.pending > 0 && !env.online && "・圏外"}
        </Row>
        <Row mark={summary.sent > 0 ? "yes" : "none"} label="送信済み（サーバーの受信を確認できた分だけ）">
          {summary.sent}件
          {viaUsed.length > 0 &&
            `（${viaUsed.map((v) => `${VIA_TEXT[v]} ${summary.sent_via[v]}`).join("・")}）`}
        </Row>
        <Row mark="none" label="最後に送れた時刻">
          {formatTimestamp(summary.last_sent_at, now)}
        </Row>
        {sync && (
          <Row mark={sync.registered ? "yes" : "no"} label="Background Sync の予約">
            {sync.registered
              ? `予約しました（${formatTimestamp(sync.at, now)}）`
              : `予約できません（${formatTimestamp(sync.at, now)}）`}
          </Row>
        )}
        <div className="flex flex-col gap-4 pt-2">
          <ActionButton primary onClick={onAddRecord} disabled={isBusy}>
            {busy === "outbox_add" ? "処理中…" : "記録を追加"}
          </ActionButton>
          <ActionButton onClick={onFlush} disabled={isBusy || summary.pending === 0}>
            {busy === "outbox_flush" ? "処理中…" : "未送信を送る"}
          </ActionButton>
          {summary.pending === 0 && <Note>未送信はありません。</Note>}
        </div>
        {recentItems.length > 0 && (
          <div className="flex flex-col gap-1 pt-2">
            <h3 className="text-base font-bold">新しい順に5件</h3>
            <ul className="flex flex-col gap-1" data-testid="outbox-items">
              {recentItems.map((item) => {
                const [mark, text, tone] = outboxItemText(item, now);
                return (
                  <li key={item.client_uuid}>
                    <Row mark={mark} label={`作成 ${formatTimestamp(item.created_at, now)}・ID ${item.client_uuid.slice(0, 8)}`} tone={tone}>
                      {text}
                    </Row>
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </Section>

      <Section num={5} title="Cookie（ログイン維持の確認用）">
        <Row
          mark={
            cookieCheck === "present" ? "yes" : cookieCheck === "absent" ? "no" : "none"
          }
          label="テスト用の Cookie"
        >
          {cookieCheck === "checking"
            ? "確認中…"
            : cookieCheck === "offline"
              ? "いまは確認できません（圏外）"
              : cookieCheck === "unreachable"
                ? "いまは確認できません（つながりません）"
                : cookieCheck === "failed"
                ? "いまは確認できません（送信先のエラー）"
                : cookieCheck === "absent"
                  ? "ありません"
                  : `あります（発行 ${formatTimestamp(cookie?.issued_at ?? null, now)}・発行から ${cookie?.age_ms != null ? formatDuration(cookie.age_ms) : "―"}・ID ${cookie?.id_prefix ?? "―"}）`}
        </Row>
        {cookie && (
          <Note>
            前回確認できた時刻：{formatTimestamp(cookie.checked_at, now)}（
            {cookie.state === "present" ? "ありました" : "ありませんでした"}）
          </Note>
        )}
        <ActionButton primary onClick={onCookie} disabled={isBusy}>
          {busy === "cookie_set" ? "処理中…" : "テスト用のログイン"}
        </ActionButton>
        <Note>
          Cookie が何日残るかを見るためだけのものです。本物のログインではありません。発行から7日で切れます。
        </Note>
      </Section>

      <Section num={6} title="圏外での起動">
        <Row mark={env.sw_controlled ? "yes" : "no"} label="Service Worker">
          {env.sw_controlled ? "このページで動いています" : "まだ動いていません"}
        </Row>
        <Row
          mark={env.page_cached === null ? "none" : env.page_cached ? "yes" : "no"}
          label="端末に保存したページ"
        >
          {env.page_cached === null
            ? "確認できません"
            : env.page_cached
              ? `あり（部品のファイル ${env.static_cached ?? 0}個）`
              : "まだありません"}
        </Row>
        <Row mark="none" label="圏外（つながらない状態を含む）で起動した回数">
          {launches.offline_count}回
        </Row>
        <Note>
          電波のある所で一度開いた後、機内モードにして開き直してください。このページが出れば確認できています。
        </Note>
      </Section>

      <Section num={7} title="緊急連絡先（テスト用のダミー）">
        <p className="text-lg font-bold">
          緊急時は119番と現場の連絡体制を優先してください。このアプリから通報・連絡はできません。
        </p>
        {card ? (
          <div className="rounded-lg border-2 border-[#991B1B] p-3">
            <p className="text-lg font-bold">{card.title}</p>
            <dl className="flex flex-col gap-1">
              {card.lines.map((line) => (
                <div key={line.label}>
                  <dt className="text-base font-bold text-[#374151]">{line.label}</dt>
                  <dd className="text-lg">{line.value}</dd>
                </div>
              ))}
            </dl>
            <p className="pt-2 text-base">
              この端末に保存：{formatTimestamp(card.stored_at, now)}
            </p>
          </div>
        ) : (
          <Row mark="no" label="緊急連絡先" tone="danger">
            この端末には保存されていません
          </Row>
        )}
      </Section>

      <Section num={8} title="QR の読み取り">
        <Row
          mark={qr ? QR_TEXT[qr.result][0] : "none"}
          label="前回の結果"
        >
          {qr
            ? `${QR_TEXT[qr.result][1]}${qr.length !== null ? `（${qr.length}文字）` : ""}・${formatTimestamp(qr.at, now)}`
            : "まだ読んでいません"}
        </Row>
        {scanning ? (
          <ActionButton onClick={onStopQr} disabled={busy === "qr_stop"}>
            やめる
          </ActionButton>
        ) : (
          <ActionButton primary onClick={onStartQr} disabled={isBusy}>
            {busy === "qr" ? "カメラを準備中…" : "QR を読む"}
          </ActionButton>
        )}
        {scanning && <Note>QR をカメラに映してください（20秒でやめます）。</Note>}
        <Note>読んだ中身は保存・送信しません（文字数だけ）。</Note>
      </Section>

      <Section num={9} title="結果の送信">
        <Row
          mark={!report ? "none" : report.last_result === "sent" ? "yes" : "no"}
          label="前回"
        >
          {!report
            ? "まだ送っていません"
            : report.last_result === "sent"
              ? `送れました（${formatTimestamp(report.last_attempt_at, now)}）`
              : report.last_result === "offline"
                ? `送れませんでした（圏外・${formatTimestamp(report.last_attempt_at, now)}）`
                : `送れませんでした（${formatTimestamp(report.last_attempt_at, now)}）`}
        </Row>
        <Row mark="none" label="最後に送れた時刻">
          {formatTimestamp(report?.last_sent_at ?? null, now)}
        </Row>
        <Note>
          起動のたびと操作のたびに、この画面の状態を担当者に送ります。名前・位置・QR の中身は送りません。
        </Note>
      </Section>
    </>
  );
}
