// Better Auth の設定（DATABASE.md §8.2・§3.20 の初期案をスパイク用に最小化）。
// DB は auth_user ロールで接続した node-postgres のプール（Better Auth 内蔵の Kysely アダプタ）。
import { betterAuth, type BetterAuthPlugin } from "better-auth";
import type { Pool } from "pg";
import { staffInvitePlugin } from "./staff-invite-plugin";
import { workerDevicePlugin } from "./worker-device-plugin";

export type SpikeAuthOptions = {
  pool: Pool;
  secret: string;
  baseURL: string;
  ipHashKey: string;
  rateLimitEnabled?: boolean;
  /** テスト用：追加のプラグイン（対照実験用） */
  extraPlugins?: BetterAuthPlugin[];
};

export function createSpikeAuth(o: SpikeAuthOptions) {
  return betterAuth({
    database: o.pool,
    secret: o.secret,
    baseURL: o.baseURL,
    basePath: "/api/auth",
    telemetry: { enabled: false },
    emailAndPassword: {
      enabled: true,
      disableSignUp: true, // アカウントは招待からだけ作る
      minPasswordLength: 12, // 【初期案】SECURITY.md §3.1
    },
    user: {
      modelName: "auth_users",
      fields: { emailVerified: "email_verified", createdAt: "created_at", updatedAt: "updated_at" },
    },
    session: {
      modelName: "auth_sessions",
      fields: {
        userId: "user_id",
        expiresAt: "expires_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      cookieCache: { enabled: false }, // 失効したセッションがキャッシュで有効に見えるのを避ける
    },
    account: {
      modelName: "auth_accounts",
      fields: {
        userId: "user_id",
        accountId: "account_id",
        providerId: "provider_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    verification: {
      modelName: "auth_verifications",
      fields: { expiresAt: "expires_at", createdAt: "created_at", updatedAt: "updated_at" },
    },
    rateLimit: {
      enabled: o.rateLimitEnabled ?? false,
      storage: "database",
      modelName: "auth_rate_limits",
      fields: { lastRequest: "last_request" },
    },
    advanced: {
      database: { generateId: "uuid" },
      // Better Auth は NODE_ENV=test のとき Origin 確認を省く。スパイクでは本番と同じく常に確認させる
      // （本番は既定値 false のままでよい。値を true にしないこと）
      disableOriginCheck: false,
    },
    plugins: [
      workerDevicePlugin({ pool: o.pool, ipHashKey: o.ipHashKey }),
      staffInvitePlugin({ pool: o.pool, ipHashKey: o.ipHashKey }),
      ...(o.extraPlugins ?? []),
    ],
  });
}

export type SpikeAuth = ReturnType<typeof createSpikeAuth>;
