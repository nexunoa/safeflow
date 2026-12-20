// ログイン維持の確認用 Cookie（認証ではない。何も守っていない）。
// POST：乱数 ID と発行時刻だけを入れた Cookie を設定する（HttpOnly・SameSite=Lax・Max-Age 7日、
//       Vercel 上と https では Secure）。GET：Cookie があるか・発行からの経過時間を返す。
// DELETE：Cookie を消す（「この確認用アプリのデータを消す」から呼ぶ）。
import { randomBytes } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { BASE_PATH } from "../../_lib/constants";
import {
  COOKIE_PROBE_MAX_AGE_SECONDS,
  COOKIE_PROBE_NAME,
  describeProbe,
  encodeProbeValue,
} from "../../_lib/cookie-probe";
import {
  API_HEADERS,
  isDeviceCheckEnabled,
  jsonResponse,
  notFoundResponse,
  readJsonBody,
} from "../../_lib/http";

export const dynamic = "force-dynamic";

export function GET(request: NextRequest): Response {
  if (!isDeviceCheckEnabled()) return notFoundResponse();
  const raw = request.cookies.get(COOKIE_PROBE_NAME)?.value;
  return jsonResponse(describeProbe(raw, Date.now()));
}

export async function POST(request: NextRequest): Promise<Response> {
  if (!isDeviceCheckEnabled()) return notFoundResponse();
  // 本文は使わないが、Content-Type: application/json を求めて他サイトのフォームからの送信を防ぐ
  const body = await readJsonBody(request, 256);
  if (!body.ok) {
    return jsonResponse({ result: "rejected", error: body.error }, body.status);
  }
  const issuedAt = Date.now();
  const value = encodeProbeValue(randomBytes(16).toString("hex"), issuedAt);
  const response = NextResponse.json(describeProbe(value, issuedAt), {
    headers: API_HEADERS,
  });
  response.cookies.set(probeCookie(request, value, COOKIE_PROBE_MAX_AGE_SECONDS));
  return response;
}

// 他サイトからの DELETE は CORS の事前確認で止まる（この Route は OPTIONS に許可を返さない）
export function DELETE(request: NextRequest): Response {
  if (!isDeviceCheckEnabled()) return notFoundResponse();
  const response = NextResponse.json({ result: "deleted" }, { headers: API_HEADERS });
  response.cookies.set(probeCookie(request, "", 0));
  return response;
}

/** 設定するときと消すときで、名前・path・属性をそろえる */
function probeCookie(request: NextRequest, value: string, maxAge: number) {
  return {
    name: COOKIE_PROBE_NAME,
    value,
    httpOnly: true,
    // Vercel（Preview）は https。ローカル（http://localhost）では Secure を付けない
    secure:
      process.env.VERCEL_ENV !== undefined ||
      request.nextUrl.protocol === "https:",
    sameSite: "lax" as const,
    maxAge,
    path: BASE_PATH,
  };
}
