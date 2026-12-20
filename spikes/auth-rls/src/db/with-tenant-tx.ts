// テナント限定ラッパー（DATABASE.md §4.2、SECURITY.md §3.4.4、D-047）。
// - 1リクエスト＝1トランザクション。set_config(..., true) はトランザクション内だけ有効
// - 利用者 ID・テナント ID はサーバが検証したセッションから渡す（クライアントの値を使わない）
// - テナント ID は引数で受けても、同じトランザクション内で DB の有効な所属と照合する
// - 文脈を設定できなければ fn を呼ばずにエラー（閉じる側に倒す）
import { and, eq, sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import * as schema from "./schema";

export type AppDb = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<AppDb["transaction"]>[0]>[0];

export type Actor = {
  userId: string;
  tenantId: string;
  memberId: string;
  role: "worker" | "foreman" | "admin";
};

export class TenantContextError extends Error {
  constructor(public readonly code: "AUTH_REQUIRED" | "MEMBERSHIP_INACTIVE") {
    super(code);
    this.name = "TenantContextError";
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function createTenantDb(pool: Pool) {
  const db: AppDb = drizzle({ client: pool, schema });

  async function withTenantTx<T>(
    userId: string | null | undefined,
    tenantId: string | null | undefined,
    fn: (tx: Tx, actor: Actor) => Promise<T>,
  ): Promise<T> {
    if (!userId || !UUID_RE.test(userId) || !tenantId || !UUID_RE.test(tenantId)) {
      throw new TenantContextError("AUTH_REQUIRED");
    }
    return db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('app.user_id', ${userId}, true)`);
      // memberships の「自分の行」ポリシーで、テナント未設定でも自分の所属は読める
      const rows = await tx
        .select({
          memberId: schema.memberships.id,
          tenantId: schema.memberships.tenantId,
          role: schema.memberships.role,
        })
        .from(schema.memberships)
        .where(
          and(
            eq(schema.memberships.userId, userId),
            eq(schema.memberships.tenantId, tenantId),
            eq(schema.memberships.status, "active"),
          ),
        );
      const me = rows[0];
      if (!me) throw new TenantContextError("MEMBERSHIP_INACTIVE");
      await tx.execute(sql`select set_config('app.tenant_id', ${me.tenantId}, true)`);
      return fn(tx, { userId, tenantId: me.tenantId, memberId: me.memberId, role: me.role });
    });
  }

  return { withTenantTx };
}
