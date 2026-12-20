"use client";

// 端末の確認用ページの画面（使い捨て。本番のコードではない）。
// 状態と操作だけをここに置き、処理は _lib/device.ts、表示は view.tsx。

import { useCallback, useEffect, useRef, useState } from "react";
import { SESSION_PATH } from "./_lib/constants";
import {
  checkCookie,
  fetchWithTimeout,
  flushOutbox,
  getBarcodeDetector,
  launchOnce,
  loadSnapshot,
  registerBackgroundSyncIfPending,
  sendReport,
  type BarcodeDetectorLike,
  type CookieCheck,
  type Snapshot,
} from "./_lib/device";
import { kvSet, outboxAdd } from "./_lib/idb";
import { createOutboxItem } from "./_lib/outbox";
import {
  KV_KEYS,
  type PersistRecord,
  type QrRecord,
  type QrResult,
} from "./_lib/records";
import type { ReportTrigger } from "./_lib/report";
import { Contents } from "./view";

const QR_TIMEOUT_MS = 20_000;
const QR_INTERVAL_MS = 250;

interface ScanState {
  stream: MediaStream;
  detector: BarcodeDetectorLike;
  deadline: number;
  timer: number | null;
}

// ---- 画面 ----

export function DeviceCheck() {
  const [snap, setSnap] = useState<Snapshot | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [cookieCheck, setCookieCheck] = useState<CookieCheck>("checking");
  const [busy, setBusy] = useState<string | null>(null);
  const [now, setNow] = useState<Date>(() => new Date());
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);
  const scanRef = useRef<ScanState | null>(null);

  const refresh = useCallback(async (trigger: ReportTrigger | null) => {
    const s = await loadSnapshot();
    setSnap(s);
    setNow(new Date());
    if (trigger) {
      const report = await sendReport(trigger, s);
      setSnap({ ...s, report });
    }
  }, []);

  const stopCamera = useCallback(() => {
    const s = scanRef.current;
    scanRef.current = null;
    if (s) {
      if (s.timer !== null) window.clearTimeout(s.timer);
      s.stream.getTracks().forEach((t) => t.stop());
    }
    if (videoRef.current) videoRef.current.srcObject = null;
    setScanning(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const onOnline = () => {
      void (async () => {
        await flushOutbox("online_event");
        await registerBackgroundSyncIfPending();
        await refresh("online");
      })().catch(() => undefined);
    };
    const onPassiveChange = () => {
      void refresh(null).catch(() => undefined);
    };
    // ホーム画面から開き直したとき、アプリが閉じられずに残っていた場合は「起動」にならないので、
    // 画面に戻ったときにも Cookie の確認と未送信の送信を行う
    const onVisible = () => {
      if (document.visibilityState !== "visible") return;
      void (async () => {
        setCookieCheck(await checkCookie());
        await flushOutbox("resume");
        await registerBackgroundSyncIfPending();
        await refresh("resume");
      })().catch(() => undefined);
    };
    const onSwMessage = (event: MessageEvent) => {
      if ((event.data as { type?: unknown } | null)?.type === "outbox-updated") {
        void refresh("sw_message").catch(() => undefined);
      }
    };
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onPassiveChange);
    document.addEventListener("visibilitychange", onVisible);
    const sw = "serviceWorker" in navigator ? navigator.serviceWorker : null;
    sw?.addEventListener("message", onSwMessage);
    sw?.addEventListener("controllerchange", onPassiveChange);
    const tick = window.setInterval(() => setNow(new Date()), 30_000);

    void (async () => {
      try {
        const cookie = await launchOnce();
        if (cancelled) return;
        setCookieCheck(cookie);
        await refresh("launch");
      } catch (e) {
        if (!cancelled) {
          setFatal(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
        }
      }
    })();

    return () => {
      cancelled = true;
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onPassiveChange);
      document.removeEventListener("visibilitychange", onVisible);
      sw?.removeEventListener("message", onSwMessage);
      sw?.removeEventListener("controllerchange", onPassiveChange);
      window.clearInterval(tick);
      stopCamera();
    };
  }, [refresh, stopCamera]);

  async function runAction(name: string, action: () => Promise<void>) {
    setBusy(name);
    try {
      await action();
    } catch (e) {
      setFatal(e instanceof Error ? `${e.name}: ${e.message}` : String(e));
    } finally {
      setBusy(null);
    }
  }

  const onPersist = () =>
    runAction("persist", async () => {
      const granted = navigator.storage?.persist
        ? await navigator.storage.persist().catch(() => null)
        : null;
      await kvSet(KV_KEYS.persist, {
        requested_at: new Date().toISOString(),
        granted,
      } satisfies PersistRecord);
      await refresh("persist");
    });

  const onAddRecord = () =>
    runAction("outbox_add", async () => {
      await outboxAdd(createOutboxItem(crypto.randomUUID(), new Date()));
      await flushOutbox("immediate");
      await registerBackgroundSyncIfPending();
      await refresh("outbox_add");
    });

  const onFlush = () =>
    runAction("outbox_flush", async () => {
      await flushOutbox("manual");
      await registerBackgroundSyncIfPending();
      await refresh("outbox_flush");
    });

  const onCookie = () =>
    runAction("cookie_set", async () => {
      if (navigator.onLine) {
        await fetchWithTimeout(SESSION_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
        }).catch(() => undefined);
      }
      setCookieCheck(await checkCookie());
      await refresh("cookie_set");
    });

  async function saveQr(result: QrResult, length: number | null) {
    await kvSet(KV_KEYS.qr, {
      at: new Date().toISOString(),
      result,
      length,
    } satisfies QrRecord);
    await refresh("qr");
  }

  function scheduleDetect() {
    const state = scanRef.current;
    if (!state) return;
    state.timer = window.setTimeout(() => {
      void (async () => {
        const current = scanRef.current;
        const video = videoRef.current;
        if (!current || !video) return;
        if (Date.now() > current.deadline) {
          stopCamera();
          await saveQr("not_read", null);
          return;
        }
        try {
          const codes = await current.detector.detect(video);
          if (codes.length > 0) {
            // 中身は使わない。文字数だけを数えてすぐ捨てる
            const length = Array.from(codes[0].rawValue).length;
            stopCamera();
            await saveQr("read", length);
            return;
          }
        } catch {
          // 映像の準備ができていないときなど。続ける
        }
        scheduleDetect();
      })();
    }, QR_INTERVAL_MS);
  }

  const onStartQr = () =>
    runAction("qr", async () => {
      const Detector = getBarcodeDetector();
      if (!Detector) {
        await saveQr("unsupported", null);
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        await saveQr("camera_unavailable", null);
        return;
      }
      let detector: BarcodeDetectorLike;
      try {
        detector = new Detector({ formats: ["qr_code"] });
      } catch {
        await saveQr("unsupported", null);
        return;
      }
      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: { ideal: "environment" } },
          audio: false,
        });
      } catch (e) {
        const name = e instanceof DOMException ? e.name : "";
        await saveQr(
          name === "NotAllowedError" || name === "SecurityError"
            ? "camera_denied"
            : "camera_unavailable",
          null,
        );
        return;
      }
      const video = videoRef.current;
      if (!video) {
        stream.getTracks().forEach((t) => t.stop());
        await saveQr("error", null);
        return;
      }
      video.srcObject = stream;
      await video.play().catch(() => undefined);
      scanRef.current = {
        stream,
        detector,
        deadline: Date.now() + QR_TIMEOUT_MS,
        timer: null,
      };
      setScanning(true);
      scheduleDetect();
    });

  const onStopQr = () =>
    runAction("qr_stop", async () => {
      if (!scanRef.current) return;
      stopCamera();
      await saveQr("not_read", null);
    });

  const isBusy = busy !== null;

  return (
    <main className="mx-auto flex w-full max-w-2xl flex-1 flex-col gap-4 pb-10">
      <div
        role="note"
        className="sticky top-0 z-10 border-b-4 border-[#92400E] bg-[#FEF3C7] px-4 py-3 text-lg font-bold text-[#111827]"
      >
        確認用のページです。本物の記録や緊急連絡には使えません
      </div>

      <div className="flex flex-col gap-4 px-4">
        <h1 className="text-2xl font-bold">端末の確認（テスト用）</h1>

        {fatal && (
          <div role="alert" className="rounded-lg border-2 border-[#991B1B] bg-[#FEE2E2] p-3 text-lg">
            <p className="font-bold">✗ うまく動かない所があります</p>
            <p className="break-words text-base">{fatal}</p>
            <p className="text-base">この画面のスクリーンショットを担当者に送ってください。</p>
          </div>
        )}

        {!snap ? (
          <p className="text-lg" role="status">
            {fatal ? "端末内の保存を読めません。" : "読み込み中…"}
          </p>
        ) : (
          <Contents
            snap={snap}
            now={now}
            busy={busy}
            isBusy={isBusy}
            cookieCheck={cookieCheck}
            scanning={scanning}
            onPersist={onPersist}
            onAddRecord={onAddRecord}
            onFlush={onFlush}
            onCookie={onCookie}
            onStartQr={onStartQr}
            onStopQr={onStopQr}
          />
        )}

        {/* QR 用の映像。読み取り中だけ見せる */}
        <video
          ref={videoRef}
          playsInline
          muted
          aria-label="QR の読み取り用のカメラ映像"
          className={scanning ? "h-72 w-full rounded-lg bg-black object-cover" : "hidden"}
        />
      </div>
    </main>
  );
}
