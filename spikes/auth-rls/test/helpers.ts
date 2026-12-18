// テスト共通：接続、架空データ（fixture）、HTTP 呼び出し。
// データはすべて架空（会社名・氏名は「架空」、メールは予約ドメイン .invalid）。
import { randomBytes, randomUUID } from "node:crypto";
import { Client, Pool } from "pg";
import { inject } from "vitest";
import type { SpikeAuth } from "../src/auth/auth";
import { createSpikeAuth } from "../src/auth/auth";
import { randomToken, sha256Hex } from "../src/auth/crypto";

export const dummySecret = (label: string) => `dummy-${label}-${randomBytes(24).toString("hex")}`;

export async function ownerClient(): Promise<Client> {
  const c = new Client({ connectionString: inject("ownerUrl") });
  await c.connect();
  return c;
}

export async function adminClient(): Promise<Client> {
  const cfg = inject("adminConfig");
  const c = new Client({ ...cfg, database: inject("dbName") });
  await c.connect();
  return c;
}

export const appPool = (max = 5) => new Pool({ connectionString: inject("appUrl"), max });
export const authPool = (max = 5) => new Pool({ connectionString: inject("authUrl"), max });

export type Person = { userId: string | null; memberId: string; name: string };
export type TenantFixture = {
  tenantId: string;
  admin: Person;
  foreman: Person;
  worker: Person; // site1 の担当作業員
  workerOffSite: Person; // どの現場の担当でもない作業員
  site1Id: string; // foreman・worker の担当現場
  site2Id: string; // 担当者なし
  draftSheetId: string; // site1、foreman の下書き
  confirmedSheetId: string; // site1、確定済み
  site2SheetId: string; // site2、確定済み
};

/** 所有者ロールで架空の会社を1つ作る。withLogin=false の人は auth_users を持たない（招待前） */
export async function createTenantFixture(
  owner: Client,
  label: string,
  opts: { workerWithLogin?: boolean } = {},
): Promise<TenantFixture> {
  const tenantId: string = (
    await owner.query("insert into tenants (name) values ($1) returning id", [`架空電設 ${label}`])
  ).rows[0].id;

  async function person(role: "admin" | "foreman" | "worker", name: string, withLogin = true): Promise<Person> {
    let userId: string | null = null;
    if (withLogin) {
      userId = randomUUID();
      await owner.query("insert into auth_users (id, name, email, email_verified) values ($1, '-', $2, false)", [
        userId,
        `${role}-${userId}@example.invalid`,
      ]);
    }
    const memberId: string = (
      await owner.query(
        "insert into memberships (tenant_id, user_id, role, display_name) values ($1, $2, $3, $4) returning id",
        [tenantId, userId, role, name],
      )
    ).rows[0].id;
    return { userId, memberId, name };
  }

  const admin = await person("admin", `架空 管理者${label}`);
  const foreman = await person("foreman", `架空 職長${label}`);
  const worker = await person("worker", `架空 作業員${label}`, opts.workerWithLogin ?? true);
  const workerOffSite = await person("worker", `架空 担当外${label}`);

  const site = async (name: string): Promise<string> =>
    (await owner.query("insert into sites (tenant_id, name) values ($1, $2) returning id", [tenantId, name])).rows[0]
      .id;
  const site1Id = await site(`架空現場1 ${label}`);
  const site2Id = await site(`架空現場2 ${label}`);
  await owner.query(
    "insert into site_members (tenant_id, site_id, member_id, role_in_site) values ($1, $2, $3, 'foreman'), ($1, $2, $4, 'worker')",
    [tenantId, site1Id, foreman.memberId, worker.memberId],
  );

  const sheet = async (siteId: string, confirmed: boolean): Promise<string> => {
    const id = randomUUID();
    await owner.query(
      `insert into ky_sheets (id, tenant_id, site_id, work_date, work_description, status, created_by_member_id,
         created_by_user_id, confirmed_by_member_id, confirmed_by_name, confirmed_at)
       values ($1, $2, $3, current_date, '架空の作業', $4, $5, $6, $7, $8, $9)`,
      [
        id,
        tenantId,
        siteId,
        confirmed ? "confirmed" : "draft",
        foreman.memberId,
        foreman.userId,
        confirmed ? foreman.memberId : null,
        confirmed ? foreman.name : null,
        confirmed ? new Date() : null,
      ],
    );
    return id;
  };
  const draftSheetId = await sheet(site1Id, false);
  const confirmedSheetId = await sheet(site1Id, true);
  const site2SheetId = await sheet(site2Id, true);

  return { tenantId, admin, foreman, worker, workerOffSite, site1Id, site2Id, draftSheetId, confirmedSheetId, site2SheetId };
}

/** 招待を作り、トークン本体（端末に渡す値）を返す。DB にはハッシュだけを保存 */
export async function createInvite(
  owner: Client,
  f: { tenantId: string },
  memberId: string,
  kind: "worker_device" | "staff_account",
  email?: string,
): Promise<string> {
  const token = randomToken();
  await owner.query(
    `insert into invites (tenant_id, kind, member_id, email, token_hash, expires_at)
     values ($1, $2, $3, $4, $5, now() + interval '24 hours')`,
    [f.tenantId, kind, memberId, email ?? null, sha256Hex(token)],
  );
  return token;
}

export const BASE_URL = "http://localhost:3000";

export function makeAuth(pool: Pool, baseURL = BASE_URL, rateLimitEnabled = false): SpikeAuth {
  return createSpikeAuth({
    pool,
    secret: dummySecret("better-auth-secret"),
    baseURL,
    ipHashKey: dummySecret("ip-hash-key"),
    rateLimitEnabled,
  });
}

/** Better Auth の handler に HTTP 相当の Request を渡す */
export async function call(
  handler: (req: Request) => Promise<Response>,
  path: string,
  init: { method?: "GET" | "POST"; body?: unknown; cookie?: string; baseURL?: string } = {},
): Promise<{ status: number; json: unknown; setCookie: string[]; cookie: string }> {
  const baseURL = init.baseURL ?? BASE_URL;
  const headers = new Headers({ origin: baseURL });
  if (init.body !== undefined) headers.set("content-type", "application/json");
  if (init.cookie) headers.set("cookie", init.cookie);
  const res = await handler(
    new Request(`${baseURL}/api/auth${path}`, {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers,
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    }),
  );
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = text;
  }
  const setCookie = res.headers.getSetCookie();
  // 次の要求に付ける Cookie ヘッダ（name=value だけ）
  const cookie = setCookie
    .map((c) => c.split(";")[0])
    .filter((c) => !c.endsWith("="))
    .join("; ");
  return { status: res.status, json, setCookie, cookie };
}

/** pg のエラーコードを取り出す */
export async function pgErrorCode(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    return (e as { code?: string }).code ?? String(e);
  }
}

/** pg のエラーメッセージを取り出す（drizzle は cause に元の例外を持つ） */
export async function errorMessage(p: Promise<unknown>): Promise<string | undefined> {
  try {
    await p;
    return undefined;
  } catch (e) {
    const err = e as { message?: string; cause?: { message?: string } };
    return err.cause?.message ?? err.message;
  }
}
