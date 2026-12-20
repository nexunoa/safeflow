// テスト用 DB の作成（毎回作り直す）。
// 1. ブートストラップ用スーパーユーザー（Unix ソケット）で、所有者ロール sf_owner と DB を作る
//    （Neon の neondb_owner の代わり。sf_owner は NOSUPERUSER・NOBYPASSRLS・CREATEROLE）
// 2. sf_owner で TCP 接続し、sql/001_schema.sql を実行（app_user・auth_user もここで作る）
// 3. パスワードは実行ごとの乱数。リポジトリには書かない
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import type { TestProject } from "vitest/node";

declare module "vitest" {
  export interface ProvidedContext {
    adminConfig: { host: string; port: number; user: string; database: string };
    ownerUrl: string;
    appUrl: string;
    authUrl: string;
    dbName: string;
  }
}

const SOCKET_DIR = process.env.SPIKE_PG_SOCKET_DIR ?? "/tmp/safeflow-spike-pg/sock";
const PORT = Number(process.env.SPIKE_PG_PORT ?? 54329);
const TCP_HOST = "127.0.0.1";
const DB_NAME = "safeflow_spike";
const ROLES = ["app_user", "auth_user", "sf_owner", "a3_owner_plain", "a3_owner_bypass"];

const dummyPassword = (role: string) => `dummy-${role}-${randomBytes(12).toString("hex")}`;
const url = (user: string, password: string) =>
  `postgresql://${user}:${encodeURIComponent(password)}@${TCP_HOST}:${PORT}/${DB_NAME}`;

export default async function setup(project: TestProject) {
  const adminConfig = { host: SOCKET_DIR, port: PORT, user: "postgres", database: "postgres" };
  const admin = new Client(adminConfig);
  await admin.connect();
  await admin.query(`drop database if exists ${DB_NAME} with (force)`);
  for (const role of ROLES) await admin.query(`drop role if exists ${role}`);

  const ownerPw = dummyPassword("sf_owner");
  await admin.query(
    `create role sf_owner login nosuperuser nobypassrls createrole nocreatedb password ${admin.escapeLiteral(ownerPw)}`,
  );
  await admin.query(`create database ${DB_NAME} owner sf_owner`);
  await admin.end();

  const owner = new Client({ connectionString: url("sf_owner", ownerPw) });
  await owner.connect();
  const ddl = readFileSync(fileURLToPath(new URL("../sql/001_schema.sql", import.meta.url)), "utf8");
  await owner.query(ddl);
  const appPw = dummyPassword("app_user");
  const authPw = dummyPassword("auth_user");
  await owner.query(`alter role app_user password ${owner.escapeLiteral(appPw)}`);
  await owner.query(`alter role auth_user password ${owner.escapeLiteral(authPw)}`);
  await owner.end();

  project.provide("adminConfig", adminConfig);
  project.provide("ownerUrl", url("sf_owner", ownerPw));
  project.provide("appUrl", url("app_user", appPw));
  project.provide("authUrl", url("auth_user", authPw));
  project.provide("dbName", DB_NAME);
}
