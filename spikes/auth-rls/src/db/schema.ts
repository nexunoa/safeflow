// スパイク用の Drizzle スキーマ（業務テーブルの最小版）。DDL の正は sql/001_schema.sql。
// Better Auth のテーブルはここに置かない（業務コードから触らない。DATABASE.md §3.20）。
import { date, integer, pgTable, primaryKey, text, timestamp, uuid } from "drizzle-orm/pg-core";

export const tenants = pgTable("tenants", {
  id: uuid("id").primaryKey().defaultRandom(),
  name: text("name").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});

export const memberships = pgTable("memberships", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  userId: uuid("user_id"),
  role: text("role", { enum: ["worker", "foreman", "admin"] }).notNull(),
  displayName: text("display_name").notNull(),
  status: text("status", { enum: ["active", "suspended"] }).notNull().default("active"),
});

export const sites = pgTable("sites", {
  id: uuid("id").primaryKey().defaultRandom(),
  tenantId: uuid("tenant_id").notNull(),
  name: text("name").notNull(),
  status: text("status", { enum: ["active", "archived"] }).notNull().default("active"),
});

export const siteMembers = pgTable(
  "site_members",
  {
    tenantId: uuid("tenant_id").notNull(),
    siteId: uuid("site_id").notNull(),
    memberId: uuid("member_id").notNull(),
    roleInSite: text("role_in_site", { enum: ["foreman", "worker"] }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.memberId] })],
);

export const kySheets = pgTable("ky_sheets", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  siteId: uuid("site_id").notNull(),
  workDate: date("work_date").notNull(),
  workDescription: text("work_description").notNull().default(""),
  status: text("status", { enum: ["draft", "confirmed", "discarded"] }).notNull().default("draft"),
  draftRevision: integer("draft_revision").notNull().default(0),
  createdByMemberId: uuid("created_by_member_id").notNull(),
  createdByUserId: uuid("created_by_user_id").notNull(),
  confirmedByMemberId: uuid("confirmed_by_member_id"),
  confirmedByName: text("confirmed_by_name"),
  confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
});

// 書き込み用の定義（下書きの列だけ）。Drizzle の INSERT は未指定の列も `default` として列挙するため、
// 列単位の INSERT 権限（確定の列は与えない。DATABASE.md §4.5）と組み合わせると、kySheets では
// 確定の列を指定していなくても permission denied になる（スパイクで確認）。INSERT はこちらを使う。
export const kySheetDraftWrite = pgTable("ky_sheets", {
  id: uuid("id").primaryKey(),
  tenantId: uuid("tenant_id").notNull(),
  siteId: uuid("site_id").notNull(),
  workDate: date("work_date").notNull(),
  workDescription: text("work_description").notNull().default(""),
  status: text("status", { enum: ["draft"] }).notNull().default("draft"),
  draftRevision: integer("draft_revision").notNull().default(0),
  createdByMemberId: uuid("created_by_member_id").notNull(),
  createdByUserId: uuid("created_by_user_id").notNull(),
});
