// Service Worker の配信（確認用）。scope は /spike/device-check（末尾の / なし。_lib/constants.ts の説明）。
import { SW_SCOPE } from "../_lib/constants";
import { isProductionDeployment, notFoundResponse } from "../_lib/http";
import { buildServiceWorkerSource } from "../_lib/sw-source";

export const dynamic = "force-dynamic";

const SOURCE = buildServiceWorkerSource();

export function GET(): Response {
  if (isProductionDeployment()) return notFoundResponse();
  return new Response(SOURCE, {
    headers: {
      "Content-Type": "text/javascript; charset=utf-8",
      "Cache-Control": "no-store",
      "Service-Worker-Allowed": SW_SCOPE,
      "X-Robots-Tag": "noindex",
    },
  });
}
