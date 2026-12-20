// Web App Manifest（確認用）。Android Chrome でホーム画面に追加（インストール）できる条件：
// name / short_name、192px と 512px の PNG アイコン、start_url、display: standalone。
import { BASE_PATH, ICON_PATH } from "../_lib/constants";
import { isProductionDeployment, notFoundResponse } from "../_lib/http";

export const dynamic = "force-dynamic";

const MANIFEST = {
  id: BASE_PATH,
  name: "SafeFlow 端末の確認（テスト用）",
  short_name: "SF端末確認",
  description: "ホーム画面に追加したときの動きを確かめる、テスト用のページです。",
  lang: "ja",
  start_url: BASE_PATH,
  scope: BASE_PATH,
  display: "standalone",
  background_color: "#FFFFFF",
  theme_color: "#1E40AF",
  icons: [
    { src: ICON_PATH(192), sizes: "192x192", type: "image/png", purpose: "any" },
    { src: ICON_PATH(512), sizes: "512x512", type: "image/png", purpose: "any" },
  ],
};

export function GET(): Response {
  if (isProductionDeployment()) return notFoundResponse();
  return new Response(JSON.stringify(MANIFEST), {
    headers: {
      "Content-Type": "application/manifest+json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
