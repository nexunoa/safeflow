// 送信キューの送り先（確認用）。サーバは何も保存しない。
// 受け取った client_uuid と受信時刻を返す。同じ client_uuid を何度送っても同じ形で応答するので、
// 端末は「この ID はサーバに届いた」と判断でき、再送しても二重にはならない。
import {
  isProductionDeployment,
  jsonResponse,
  notFoundResponse,
  readJsonBody,
} from "../../_lib/http";
import { parseEchoRequest, type EchoResponseBody } from "../../_lib/outbox";

export const dynamic = "force-dynamic";

const ECHO_MAX_BYTES = 1024;

export async function POST(request: Request): Promise<Response> {
  if (isProductionDeployment()) return notFoundResponse();
  const body = await readJsonBody(request, ECHO_MAX_BYTES);
  if (!body.ok) {
    return jsonResponse({ result: "rejected", error: body.error }, body.status);
  }
  const parsed = parseEchoRequest(body.value);
  if (!parsed) {
    return jsonResponse(
      { result: "rejected", error: "client_uuid / created_at" },
      400,
    );
  }
  console.log("[device-check] echo", parsed.client_uuid);
  const response: EchoResponseBody = {
    result: "received",
    client_uuid: parsed.client_uuid,
    received_at: new Date().toISOString(),
  };
  return jsonResponse(response);
}
