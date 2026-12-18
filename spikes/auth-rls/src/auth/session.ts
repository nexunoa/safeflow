// 独自プラグインからのセッション発行（DATABASE.md §8.4 の 6、SECURITY.md §3.3.1）。
// Cookie は自分で組み立てず、Better Auth の setSessionCookie で通常のログインと同じ属性にする。
import type { GenericEndpointContext } from "better-auth";
import { APIError, getIP } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { hmacIp } from "./crypto";

export async function issueSession(ctx: GenericEndpointContext, userId: string) {
  const user = await ctx.context.internalAdapter.findUserById(userId);
  if (!user) {
    throw new APIError("SERVICE_UNAVAILABLE", { code: "AUTH_UNAVAILABLE", retry_with: "pin-login" });
  }
  const session = await ctx.context.internalAdapter.createSession(userId);
  await setSessionCookie(ctx, { session, user });
  return { session, user };
}

/** IP は生で保存しない（DATABASE.md §3.14）。取れない場合は "unknown" の HMAC */
export function ipHashOf(ctx: GenericEndpointContext, key: string): string {
  const ip = ctx.request ? getIP(ctx.request, ctx.context.options) : null;
  return hmacIp(ip ?? "unknown", key);
}
