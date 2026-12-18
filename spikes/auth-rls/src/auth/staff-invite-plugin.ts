// 職長・管理者の個人招待の利用（DATABASE.md §8.3、API.md §3.3 の最小版）。
// パスワードは Better Auth の password.hash（既定 scrypt）でハッシュし、DB 関数がアカウントを作る。
// その後の通常ログインは Better Auth 標準の /sign-in/email で行えることをテストで確かめる。
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import type { Pool } from "pg";
import * as z from "zod";
import { sha256Hex } from "./crypto";
import { ipHashOf, issueSession } from "./session";

export type StaffInvitePluginOptions = { pool: Pool; ipHashKey: string };

type AcceptResult = { ok: true; user_id: string; member_id: string } | { ok: false; reason: string };

export const staffInvitePlugin = (opts: StaffInvitePluginOptions) =>
  ({
    id: "staff-invite",
    endpoints: {
      staffInviteAccept: createAuthEndpoint(
        "/staff-invite/accept",
        {
          method: "POST",
          // 標準の /sign-in/email と同じ CSRF 対策（Origin・Fetch Metadata の確認）。ログイン前の要求は
          // Cookie を持たないため、全体の originCheck だけでは Origin が確かめられない（スパイクで確認）
          use: [formCsrfMiddleware],
          body: z.object({
            token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
            password: z.string(),
          }),
        },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const { token, password } = ctx.body;
          const { minPasswordLength, maxPasswordLength } = ctx.context.password.config;
          if (password.length < minPasswordLength || password.length > maxPasswordLength) {
            throw new APIError("UNPROCESSABLE_ENTITY", { code: "PASSWORD_WEAK" });
          }
          const passwordHash = await ctx.context.password.hash(password);
          const { rows } = await opts.pool.query<{ r: AcceptResult }>(
            "select private.auth_accept_staff_invite($1, $2, $3) as r",
            [sha256Hex(token), passwordHash, ipHashOf(ctx, opts.ipHashKey)],
          );
          const r = rows[0].r;
          if (!r.ok) throw new APIError("NOT_FOUND", { code: "INVITE_INVALID" });
          await issueSession(ctx, r.user_id);
          return ctx.json({ status: "succeeded", member_id: r.member_id });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
