// 独自プラグイン worker-device（DATABASE.md §8.4、API.md §3.5・§3.6）。
// - /worker-device/activate：招待トークンで端末を登録し PIN を設定、セッションを発行
// - /worker-device/pin-login：登録済み端末＋PIN でセッションを発行
// DB の読み書きは auth_user 接続から private.auth_* 関数だけで行う。各関数呼び出しは自動コミットなので、
// 失敗の記録（失敗回数・試行）は、この後にエラー応答を返しても巻き戻らない。
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, formCsrfMiddleware } from "better-auth/api";
import type { Pool } from "pg";
import * as z from "zod";
import { hashPin, isAcceptablePin, sha256Hex, verifyPin } from "./crypto";
import { ipHashOf, issueSession } from "./session";

export type WorkerDevicePluginOptions = {
  /** auth_user で接続したプール（Better Auth と同じもの） */
  pool: Pool;
  /** IP を HMAC にする鍵（環境変数から渡す） */
  ipHashKey: string;
};

const base64url256 = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "256-bit base64url");

type ActivateResult =
  | { ok: true; user_id: string; member_id: string; device_id: string }
  | { ok: false; reason: string };
type ChallengeResult =
  | { ok: true; member_id: string; user_id: string; pin_hash: string }
  | { ok: false; reason: "device_invalid" | "member_inactive" | "locked" };
type RecordResult = { ok: true } | { ok: false; reason: string; remaining?: number };

export const workerDevicePlugin = (opts: WorkerDevicePluginOptions) =>
  ({
    id: "worker-device",
    endpoints: {
      workerDeviceActivate: createAuthEndpoint(
        "/worker-device/activate",
        {
          method: "POST",
          // 標準の /sign-in/email と同じ CSRF 対策（Origin・Fetch Metadata の確認）。ログイン前の要求は
          // Cookie を持たないため、全体の originCheck だけでは Origin が確かめられない（スパイクで確認）
          use: [formCsrfMiddleware],
          body: z.object({
            token: base64url256,
            pin: z.string().max(32),
            device_secret: base64url256,
            device_label: z.string().max(60).optional(),
          }),
        },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const { token, pin, device_secret, device_label } = ctx.body;
          if (!isAcceptablePin(pin)) {
            throw new APIError("UNPROCESSABLE_ENTITY", { code: "PIN_WEAK" });
          }
          const pinHash = await hashPin(pin);
          const { rows } = await opts.pool.query<{ r: ActivateResult }>(
            "select private.auth_activate_worker($1, $2, $3, $4, $5) as r",
            [sha256Hex(token), pinHash, sha256Hex(device_secret), device_label ?? null, ipHashOf(ctx, opts.ipHashKey)],
          );
          const r = rows[0].r;
          if (!r.ok) {
            throw new APIError("NOT_FOUND", { code: "INVITE_INVALID" });
          }
          await issueSession(ctx, r.user_id);
          return ctx.json({ status: "succeeded", device_id: r.device_id, member_id: r.member_id });
        },
      ),

      workerDevicePinLogin: createAuthEndpoint(
        "/worker-device/pin-login",
        {
          method: "POST",
          // 標準の /sign-in/email と同じ CSRF 対策（Origin・Fetch Metadata の確認）。ログイン前の要求は
          // Cookie を持たないため、全体の originCheck だけでは Origin が確かめられない（スパイクで確認）
          use: [formCsrfMiddleware],
          body: z.object({
            device_id: z.uuid(),
            device_secret: base64url256,
            pin: z.string().max(32),
          }),
        },
        async (ctx) => {
          ctx.setHeader("Cache-Control", "no-store");
          const { device_id, device_secret, pin } = ctx.body;
          const ipHash = ipHashOf(ctx, opts.ipHashKey);

          // 1/3 端末の確認と PIN ハッシュの取得（失敗は関数内で記録済み）
          const challenge = (
            await opts.pool.query<{ r: ChallengeResult }>("select private.auth_pin_challenge($1, $2, $3) as r", [
              device_id,
              sha256Hex(device_secret),
              ipHash,
            ])
          ).rows[0].r;
          if (!challenge.ok) {
            if (challenge.reason === "locked") throw new APIError("LOCKED", { code: "PIN_LOCKED" });
            throw new APIError("UNAUTHORIZED", { code: "DEVICE_NOT_REGISTERED" });
          }

          // 2/3 Node.js で照合（時間一定の比較）
          const matched = await verifyPin(pin, challenge.pin_hash);

          // 3/3 結果を記録（自動コミット）。この後に例外を投げても記録は残る
          const recorded = (
            await opts.pool.query<{ r: RecordResult }>("select private.auth_pin_record($1, $2, $3, $4) as r", [
              device_id,
              challenge.member_id,
              matched,
              ipHash,
            ])
          ).rows[0].r;
          if (!recorded.ok) {
            if (recorded.reason === "locked") throw new APIError("LOCKED", { code: "PIN_LOCKED" });
            if (recorded.reason === "device_invalid") {
              throw new APIError("UNAUTHORIZED", { code: "DEVICE_NOT_REGISTERED" });
            }
            throw new APIError("UNAUTHORIZED", { code: "PIN_INCORRECT", remaining_attempts: recorded.remaining });
          }

          await issueSession(ctx, challenge.user_id);
          return ctx.json({ status: "succeeded", member_id: challenge.member_id });
        },
      ),
    },
  }) satisfies BetterAuthPlugin;
