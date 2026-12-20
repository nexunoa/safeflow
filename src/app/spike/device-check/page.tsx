// 端末の確認用ページ（使い捨てのスパイク。TEST_PLAN §5.16 SPIKE-01〜07、TASKS T0-12・T0-13）。
// 動かすのは Preview（VERCEL_ENV=preview）とローカル（VERCEL_ENV 未設定）だけ。ほかは 404。DB・Better Auth は使わない。
import type { Metadata, Viewport } from "next";
import { notFound } from "next/navigation";
import { MANIFEST_PATH } from "./_lib/constants";
import { isDeviceCheckEnabled } from "./_lib/http";
import { DeviceCheck } from "./device-check";

export const dynamic = "force-dynamic";

export function generateMetadata(): Metadata {
  if (!isDeviceCheckEnabled()) notFound();
  return {
    title: "端末の確認（テスト用）",
    description: "ホーム画面に追加したときの動きを確かめる、テスト用のページです。",
    // 相対パスにする（Vercel の Preview では Next.js が crossorigin="use-credentials" を付け、
    // 保護のログインの Cookie つきでマニフェストを取得できる）
    manifest: MANIFEST_PATH,
    robots: { index: false, follow: false },
    // iOS で番号らしい文字列が自動で電話リンクにならないように（誤発信防止）
    formatDetection: { telephone: false },
  };
}

export const viewport: Viewport = {
  themeColor: "#1E40AF",
  colorScheme: "light",
};

export default function DeviceCheckPage() {
  if (!isDeviceCheckEnabled()) notFound();
  return <DeviceCheck />;
}
