// プールの作成と、接続ロールの起動時確認（SECURITY.md §3.4.2 の SEC-06）。
// 本実装では server-only を import し、このモジュールの外にプールを出さない（WRAP-01）。
// スパイクでは Vitest から直接使うため server-only は入れていない。
import { Pool, type PoolConfig } from "pg";

export function createPool(connectionString: string, config: Partial<PoolConfig> = {}): Pool {
  return new Pool({ connectionString, max: 5, idleTimeoutMillis: 5000, ...config });
}

export class DbRoleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DbRoleError";
  }
}

/**
 * プールの接続ロールが期待どおりで、RLS を回避できない属性であることを確かめる。
 * 違えば例外（呼び出し側は DB 操作を拒否する）。
 */
export async function assertConnectionRole(pool: Pool, expected: "app_user" | "auth_user"): Promise<void> {
  const { rows } = await pool.query<{ role: string; rolsuper: boolean; rolbypassrls: boolean }>(
    "select current_user as role, r.rolsuper, r.rolbypassrls from pg_catalog.pg_roles r where r.rolname = current_user",
  );
  const row = rows[0];
  if (!row || row.role !== expected) {
    throw new DbRoleError(`DB_ROLE_MISMATCH: expected ${expected}, got ${row?.role ?? "unknown"}`);
  }
  if (row.rolsuper || row.rolbypassrls) {
    throw new DbRoleError(`DB_ROLE_PRIVILEGED: ${row.role} can bypass RLS`);
  }
}
