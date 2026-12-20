// 結果の受け取り（確認用）。保存せず、既知のキーだけをログに出す（PM が Vercel のログで読む）。
// IP・ヘッダー・受け取った JSON そのものはログに出さない。
import {
  environmentLabel,
  isProductionDeployment,
  jsonResponse,
  notFoundResponse,
  readJsonBody,
} from "../../_lib/http";
import { REPORT_MAX_BYTES, validateReport } from "../../_lib/report";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  if (isProductionDeployment()) return notFoundResponse();
  const body = await readJsonBody(request, REPORT_MAX_BYTES);
  if (!body.ok) {
    console.log("[device-check] report rejected:", body.error);
    return jsonResponse({ result: "rejected", error: body.error }, body.status);
  }
  const validation = validateReport(body.value);
  if (!validation.ok) {
    // error は「キーの場所: 規則」だけで、受け取った値は含まない
    console.log("[device-check] report rejected:", validation.error);
    return jsonResponse({ result: "rejected", error: validation.error }, 400);
  }
  const receivedAt = new Date().toISOString();
  console.log(
    "[device-check]",
    JSON.stringify({
      kind: "report",
      env: environmentLabel(),
      received_at: receivedAt,
      report: validation.value,
    }),
  );
  return jsonResponse({ result: "received", received_at: receivedAt });
}
