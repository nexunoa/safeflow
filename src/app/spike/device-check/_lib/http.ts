// サーバ側（Route Handler）の共通処理。
// 環境変数は VERCEL_ENV 以外は読まない。

/**
 * この確認用ページを動かしてよい環境か。許可する環境だけを挙げる（それ以外は 404）。
 * - VERCEL_ENV=preview：Vercel の Preview
 * - VERCEL_ENV が未設定：ローカル（next dev、Playwright 確認用の next start）
 * production・development など、Vercel 上のほかの環境は動かさない。空文字も動かさない。
 */
export function isDeviceCheckEnabled(): boolean {
  const env = process.env.VERCEL_ENV;
  return env === undefined || env === "preview";
}

/** ログに出す環境名（動かすのは preview とローカルだけ） */
export function environmentLabel(): "preview" | "local" {
  return process.env.VERCEL_ENV === "preview" ? "preview" : "local";
}

export const NOINDEX_HEADERS = { "X-Robots-Tag": "noindex" } as const;
export const API_HEADERS = {
  "Cache-Control": "no-store",
  "X-Robots-Tag": "noindex",
} as const;

export function notFoundResponse(): Response {
  return new Response("Not Found", { status: 404, headers: API_HEADERS });
}

export function jsonResponse(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: API_HEADERS });
}

export type BodyResult =
  | { ok: true; value: unknown }
  | { ok: false; status: 400 | 413 | 415; error: string };

/**
 * JSON の本文を、上限を超えたら読むのをやめて取り出す。
 * Content-Type が application/json でないものは受け付けない（他サイトのフォームからの送信を防ぐ）。
 */
export async function readJsonBody(
  request: Request,
  maxBytes: number,
): Promise<BodyResult> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!/^application\/json(\s*;|$)/i.test(contentType)) {
    return { ok: false, status: 415, error: "content-type must be application/json" };
  }
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: "too large" };
  }
  if (!request.body) return { ok: false, status: 400, error: "empty body" };

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return { ok: false, status: 413, error: "too large" };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(bytes)) };
  } catch {
    return { ok: false, status: 400, error: "invalid json" };
  }
}
