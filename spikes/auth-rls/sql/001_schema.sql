-- SafeFlow 技術スパイク②③：最小スキーマ（本実装ではない）
-- 所有者ロール（マイグレーション用。ローカルでは sf_owner）で実行する。
-- パスワードはこのファイルに書かず、実行側（test/global-setup.ts）が ALTER ROLE で設定する。
-- 設計の正は DATABASE.md v0.2（§3、§4、§8）。ここでは検証に必要な列だけを持つ。

-- =========================================================
-- 0. ロールとスキーマ
-- =========================================================
create role app_user login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;
create role auth_user login nosuperuser nocreatedb nocreaterole nobypassrls noinherit;

create schema private;

-- 関数は既定で PUBLIC に EXECUTE が付くため、この所有者が作る関数は既定で付けない。
-- 注意（スパイクで確認）：`alter default privileges IN SCHEMA private revoke execute ... from public` は効かない。
-- スキーマ単位の既定権限は全体の既定に「追加」されるだけで、全体の既定（PUBLIC への EXECUTE）は取り消せない。
-- そのためスキーマを指定せずに取り消す（この文を実行したロール＝sf_owner が今後作る関数に適用）。
alter default privileges revoke execute on functions from public;

grant usage on schema public to app_user, auth_user;
grant usage on schema private to app_user, auth_user;

-- =========================================================
-- 1. Better Auth のテーブル（auth_user だけが使う。RLS なし）
--    better-auth 1.7.30 の getMigrations() が modelName / fields / generateId: "uuid"
--    の設定から出力した SQL をもとに手で書いた（命名は DATABASE.md §3.20）
-- =========================================================
create table public.auth_users (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  email text not null unique,
  email_verified boolean not null,
  image text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table public.auth_sessions (
  id uuid primary key default gen_random_uuid(),
  expires_at timestamptz not null,
  token text not null unique,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null,
  ip_address text,
  user_agent text,
  user_id uuid not null references public.auth_users (id) on delete cascade
);
create index auth_sessions_user_id_idx on public.auth_sessions (user_id);

create table public.auth_accounts (
  id uuid primary key default gen_random_uuid(),
  account_id text not null,
  provider_id text not null,
  user_id uuid not null references public.auth_users (id) on delete cascade,
  access_token text,
  refresh_token text,
  id_token text,
  access_token_expires_at timestamptz,
  refresh_token_expires_at timestamptz,
  scope text,
  password text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null
);
create index auth_accounts_user_id_idx on public.auth_accounts (user_id);

create table public.auth_verifications (
  id uuid primary key default gen_random_uuid(),
  identifier text not null,
  value text not null,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index auth_verifications_identifier_idx on public.auth_verifications (identifier);

create table public.auth_rate_limits (
  id uuid primary key default gen_random_uuid(),
  key text not null unique,
  count integer not null,
  last_request bigint not null
);

grant select, insert, update, delete on
  public.auth_users, public.auth_sessions, public.auth_accounts,
  public.auth_verifications, public.auth_rate_limits
to auth_user;

-- =========================================================
-- 2. 業務テーブル（最小）
-- =========================================================
create table public.tenants (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 100),
  created_at timestamptz not null default now()
);

create table public.memberships (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id),
  user_id uuid unique references public.auth_users (id) on delete set null,
  role text not null check (role in ('worker', 'foreman', 'admin')),
  display_name text not null check (char_length(display_name) between 1 and 50),
  status text not null default 'active' check (status in ('active', 'suspended')),
  unique (tenant_id, id)
);

create table public.sites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null references public.tenants (id),
  name text not null check (char_length(name) between 1 and 100),
  status text not null default 'active' check (status in ('active', 'archived')),
  unique (tenant_id, id)
);

create table public.site_members (
  tenant_id uuid not null,
  site_id uuid not null,
  member_id uuid not null,
  role_in_site text not null check (role_in_site in ('foreman', 'worker')),
  primary key (site_id, member_id),
  foreign key (tenant_id, site_id) references public.sites (tenant_id, id),
  foreign key (tenant_id, member_id) references public.memberships (tenant_id, id)
);
create index site_members_member_idx on public.site_members (member_id);

create table public.ky_sheets (
  id uuid primary key,
  tenant_id uuid not null,
  site_id uuid not null,
  work_date date not null,
  work_description text not null default '' check (char_length(work_description) <= 500),
  status text not null default 'draft' check (status in ('draft', 'confirmed', 'discarded')),
  draft_revision integer not null default 0,
  created_by_member_id uuid not null,
  created_by_user_id uuid not null,
  confirmed_by_member_id uuid,
  confirmed_by_name text,
  confirmed_at timestamptz,
  unique (tenant_id, id),
  foreign key (tenant_id, site_id) references public.sites (tenant_id, id),
  foreign key (tenant_id, created_by_member_id) references public.memberships (tenant_id, id),
  -- 行値の IS NOT NULL はすべての要素が非 NULL のとき真
  check (status <> 'confirmed' or (confirmed_at, confirmed_by_member_id, confirmed_by_name) is not null)
);

-- 認証まわり（app_user・auth_user には表の権限を与えない。関数経由のみ）
create table public.invites (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  kind text not null check (kind in ('worker_device', 'staff_account')),
  member_id uuid not null,
  email text,
  token_hash text not null unique,
  expires_at timestamptz not null,
  used_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (tenant_id, member_id) references public.memberships (tenant_id, id)
);

create table public.pin_credentials (
  member_id uuid primary key,
  tenant_id uuid not null,
  pin_hash text not null,
  pin_set_at timestamptz not null default now(),
  consecutive_failures integer not null default 0,
  locked_at timestamptz,
  last_login_at timestamptz,
  foreign key (tenant_id, member_id) references public.memberships (tenant_id, id)
);

create table public.registered_devices (
  id uuid primary key default gen_random_uuid(),
  tenant_id uuid not null,
  member_id uuid not null,
  device_secret_hash text not null,
  label text,
  registered_via_invite_id uuid references public.invites (id),
  registered_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  foreign key (tenant_id, member_id) references public.memberships (tenant_id, id)
);
create index registered_devices_active_idx on public.registered_devices (member_id) where revoked_at is null;

create table public.access_attempts (
  id bigint generated always as identity primary key,
  attempted_at timestamptz not null default now(),
  kind text not null check (kind in ('worker_activate', 'staff_invite_accept', 'pin_login')),
  device_id uuid,
  ip_hash text not null,
  succeeded boolean not null,
  failure_reason text
);

-- =========================================================
-- 3. RLS 補助関数（DATABASE.md §4.3）
-- =========================================================
create function private.current_user_id() returns uuid
language sql stable set search_path = '' as $$
  select nullif(pg_catalog.current_setting('app.user_id', true), '')::uuid
$$;

create function private.current_tenant_id() returns uuid
language sql stable set search_path = '' as $$
  select nullif(pg_catalog.current_setting('app.tenant_id', true), '')::uuid
$$;

create function private.my_member_id() returns uuid
language sql stable security definer set search_path = '' as $$
  select m.id from public.memberships m
  where m.user_id = private.current_user_id()
    and m.tenant_id = private.current_tenant_id()
    and m.status = 'active'
$$;

create function private.my_role() returns text
language sql stable security definer set search_path = '' as $$
  select m.role from public.memberships m
  where m.user_id = private.current_user_id()
    and m.tenant_id = private.current_tenant_id()
    and m.status = 'active'
$$;

create function private.is_tenant_admin() returns boolean
language sql stable set search_path = '' as $$
  select coalesce(private.my_role() = 'admin', false)
$$;

create function private.is_site_member(p_site uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.site_members sm
    where sm.site_id = p_site
      and sm.tenant_id = private.current_tenant_id()
      and sm.member_id = private.my_member_id()
  )
$$;

create function private.is_site_foreman(p_site uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.site_members sm
    where sm.site_id = p_site
      and sm.tenant_id = private.current_tenant_id()
      and sm.member_id = private.my_member_id()
      and sm.role_in_site = 'foreman'
  )
$$;

create function private.can_manage_site(p_site uuid) returns boolean
language sql stable set search_path = '' as $$
  select private.is_tenant_admin() or private.is_site_foreman(p_site)
$$;

create function private.can_read_site(p_site uuid) returns boolean
language sql stable set search_path = '' as $$
  select private.is_tenant_admin() or private.is_site_member(p_site)
$$;

-- T0-16：「対象が自社の人か」を管理者の分岐より先に確かめる。
-- RLS のポリシー内では行の tenant_id 条件が別にあるが、SECURITY DEFINER 関数（RLS を通らない）から
-- 呼ぶと対象の行は絞られていないため、この関数自身が対象のテナントを確かめる。
create function private.can_manage_worker(p_member uuid) returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from public.memberships t
    where t.id = p_member
      and t.tenant_id = private.current_tenant_id()      -- 自社の人か（管理者の分岐にも効く）
      and private.my_member_id() is not null
      and (
        private.is_tenant_admin()
        or (
          t.role = 'worker'
          and exists (
            select 1
            from public.site_members me
            join public.site_members target
              on target.site_id = me.site_id and target.tenant_id = me.tenant_id
            where me.member_id = private.my_member_id()
              and me.role_in_site = 'foreman'
              and target.member_id = t.id
              and target.role_in_site = 'worker'
          )
        )
      )
  )
$$;

grant execute on function
  private.current_user_id(), private.current_tenant_id(), private.my_member_id(), private.my_role(),
  private.is_tenant_admin(), private.is_site_member(uuid), private.is_site_foreman(uuid),
  private.can_manage_site(uuid), private.can_read_site(uuid), private.can_manage_worker(uuid)
to app_user;

-- =========================================================
-- 4. RLS（ENABLE のみ。FORCE はしない：推奨構成。理由は docs/spikes/SPIKE_AUTH_RLS.md）
-- =========================================================
alter table public.tenants enable row level security;
alter table public.memberships enable row level security;
alter table public.sites enable row level security;
alter table public.site_members enable row level security;
alter table public.ky_sheets enable row level security;
alter table public.invites enable row level security;
alter table public.pin_credentials enable row level security;
alter table public.registered_devices enable row level security;
alter table public.access_attempts enable row level security;

create policy tenants_select on public.tenants for select to app_user
  using (id = (select private.current_tenant_id()) and (select private.my_member_id()) is not null);

-- 自分の行は tenant 未設定でも読める（withTenantTx が所属を引くため）
create policy memberships_select on public.memberships for select to app_user
  using (
    user_id = (select private.current_user_id())
    or (tenant_id = (select private.current_tenant_id()) and (select private.my_role()) in ('foreman', 'admin'))
  );
create policy memberships_update on public.memberships for update to app_user
  using (tenant_id = (select private.current_tenant_id()) and (select private.is_tenant_admin()))
  with check (tenant_id = (select private.current_tenant_id()) and (select private.is_tenant_admin()));

create policy sites_select on public.sites for select to app_user
  using (tenant_id = (select private.current_tenant_id()) and private.can_read_site(id));
create policy sites_insert on public.sites for insert to app_user
  with check (tenant_id = (select private.current_tenant_id()) and (select private.is_tenant_admin()));
create policy sites_update on public.sites for update to app_user
  using (tenant_id = (select private.current_tenant_id()) and (select private.is_tenant_admin()))
  with check (tenant_id = (select private.current_tenant_id()) and (select private.is_tenant_admin()));

create policy site_members_select on public.site_members for select to app_user
  using (
    tenant_id = (select private.current_tenant_id())
    and (member_id = (select private.my_member_id()) or private.can_manage_site(site_id))
  );

create policy ky_sheets_select on public.ky_sheets for select to app_user
  using (
    tenant_id = (select private.current_tenant_id())
    and (select private.my_member_id()) is not null
    and (
      (status = 'confirmed' and private.can_read_site(site_id))
      or (status = 'draft' and (created_by_user_id = (select private.current_user_id()) or private.can_manage_site(site_id)))
    )
  );
create policy ky_sheets_insert on public.ky_sheets for insert to app_user
  with check (
    tenant_id = (select private.current_tenant_id())
    and status = 'draft'
    and created_by_user_id = (select private.current_user_id())
    and created_by_member_id = (select private.my_member_id())
    and private.can_manage_site(site_id)
  );
create policy ky_sheets_update on public.ky_sheets for update to app_user
  using (tenant_id = (select private.current_tenant_id()) and status = 'draft'
         and created_by_user_id = (select private.current_user_id()))
  with check (tenant_id = (select private.current_tenant_id()) and status = 'draft'
              and created_by_user_id = (select private.current_user_id()));

-- app_user の表・列の権限（DATABASE.md §4.5 の縮小版）
grant select on public.tenants to app_user;
grant select on public.memberships to app_user;
grant update (display_name, role, status) on public.memberships to app_user;
grant select, insert on public.sites to app_user;
grant update (name, status) on public.sites to app_user;
grant select on public.site_members to app_user;
grant select on public.ky_sheets to app_user;
grant insert (id, tenant_id, site_id, work_date, work_description, status, draft_revision,
              created_by_member_id, created_by_user_id) on public.ky_sheets to app_user;
grant update (work_description, draft_revision) on public.ky_sheets to app_user;
-- invites / pin_credentials / registered_devices / access_attempts：app_user・auth_user ともに表の権限なし

-- =========================================================
-- 5. 業務の SECURITY DEFINER 関数（app_user が実行）
-- =========================================================

-- 確定（DATABASE.md §5.2 の縮小版）。所有者権限で RLS を通らないため、関数内で文脈とテナントを確かめる
create function private.confirm_ky_sheet(p_sheet_id uuid, p_expected_draft_revision integer)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_me uuid := private.my_member_id();
  v_sheet public.ky_sheets;
  v_name text;
begin
  if v_me is null then
    raise exception using errcode = 'P0001', message = 'AUTH_REQUIRED';
  end if;
  select * into v_sheet from public.ky_sheets s
   where s.id = p_sheet_id and s.tenant_id = private.current_tenant_id()   -- 自社のシートだけ
   for update;
  if not found then
    raise exception using errcode = 'P0001', message = 'KY_SHEET_NOT_FOUND';
  end if;
  if not private.can_manage_site(v_sheet.site_id) then
    raise exception using errcode = 'P0001', message = 'FORBIDDEN';
  end if;
  if v_sheet.status <> 'draft' then
    raise exception using errcode = 'P0001', message = 'KY_SHEET_IMMUTABLE';
  end if;
  if v_sheet.draft_revision <> p_expected_draft_revision then
    raise exception using errcode = 'P0001', message = 'KY_DRAFT_CHANGED';
  end if;
  select m.display_name into v_name from public.memberships m where m.id = v_me;
  update public.ky_sheets
     set status = 'confirmed', confirmed_at = now(), confirmed_by_member_id = v_me, confirmed_by_name = v_name
   where id = v_sheet.id;
  return jsonb_build_object('result', 'succeeded', 'sheet_id', v_sheet.id);
end $$;

-- PIN のロック解除（T0-16 の例）。対象が自社の人であることは can_manage_worker が確かめる
create function private.unlock_pin(p_member_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
begin
  if private.my_member_id() is null then
    raise exception using errcode = 'P0001', message = 'AUTH_REQUIRED';
  end if;
  if not private.can_manage_worker(p_member_id) then
    -- 他社の人・担当外の人は「存在しない」と同じ扱い（存在の有無を漏らさない）
    raise exception using errcode = 'P0001', message = 'TARGET_NOT_FOUND';
  end if;
  update public.pin_credentials
     set consecutive_failures = 0, locked_at = null
   where member_id = p_member_id and tenant_id = private.current_tenant_id();
  return jsonb_build_object('result', 'succeeded');
end $$;

-- セッションの失効（T0-16 の例）。app_user は auth_sessions に触れないが、この関数は所有者権限で消せる
create function private.revoke_user_sessions(p_member_id uuid)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_user uuid;
  v_count integer;
begin
  if private.my_member_id() is null then
    raise exception using errcode = 'P0001', message = 'AUTH_REQUIRED';
  end if;
  if not (p_member_id = private.my_member_id() or private.can_manage_worker(p_member_id)) then
    raise exception using errcode = 'P0001', message = 'TARGET_NOT_FOUND';
  end if;
  select m.user_id into v_user from public.memberships m
   where m.id = p_member_id and m.tenant_id = private.current_tenant_id();
  delete from public.auth_sessions s where s.user_id = v_user;
  get diagnostics v_count = row_count;
  return jsonb_build_object('result', 'succeeded', 'revoked', v_count);
end $$;

grant execute on function
  private.confirm_ky_sheet(uuid, integer), private.unlock_pin(uuid), private.revoke_user_sessions(uuid)
to app_user;

-- =========================================================
-- 6. 認証の SECURITY DEFINER 関数（auth_user だけが実行。DATABASE.md §8.3・§8.4）
--    失敗も例外にせず、試行を記録して jsonb で返す（呼び出し側が自動コミットするので記録が残る）
-- =========================================================

-- 職長・管理者の招待の利用（パスワードのハッシュは Better Auth の password.hash で計算済みのものを受け取る）
create function private.auth_accept_staff_invite(p_token_hash text, p_password_hash text, p_ip_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.invites;
  v_mem public.memberships;
  v_user uuid;
begin
  select * into v_inv from public.invites i where i.token_hash = p_token_hash for update;
  if not found or v_inv.kind <> 'staff_account' or v_inv.used_at is not null
     or v_inv.revoked_at is not null or v_inv.expires_at <= now() then
    insert into public.access_attempts (kind, ip_hash, succeeded, failure_reason)
    values ('staff_invite_accept', p_ip_hash, false, 'invalid_token');
    return jsonb_build_object('ok', false, 'reason', 'invalid_token');
  end if;
  select * into v_mem from public.memberships m
   where m.id = v_inv.member_id and m.tenant_id = v_inv.tenant_id for update;
  if v_mem.status <> 'active' or v_mem.role not in ('foreman', 'admin') then
    insert into public.access_attempts (kind, ip_hash, succeeded, failure_reason)
    values ('staff_invite_accept', p_ip_hash, false, 'invalid_token');
    return jsonb_build_object('ok', false, 'reason', 'invalid_token');
  end if;

  v_user := v_mem.user_id;
  if v_user is null then
    v_user := gen_random_uuid();
    insert into public.auth_users (id, name, email, email_verified)
    values (v_user, '-', lower(v_inv.email), false);
    -- Better Auth の /sign-in/email は providerId = 'credential' かつ accountId = user.id の行を探す
    insert into public.auth_accounts (account_id, provider_id, user_id, password, updated_at)
    values (v_user::text, 'credential', v_user, p_password_hash, now());
    update public.memberships set user_id = v_user where id = v_mem.id;
  else
    update public.auth_accounts set password = p_password_hash, updated_at = now()
     where user_id = v_user and provider_id = 'credential';
    delete from public.auth_sessions s where s.user_id = v_user;   -- パスワード再設定で全セッション失効
  end if;
  update public.invites set used_at = now() where id = v_inv.id;
  insert into public.access_attempts (kind, ip_hash, succeeded) values ('staff_invite_accept', p_ip_hash, true);
  return jsonb_build_object('ok', true, 'user_id', v_user, 'member_id', v_mem.id);
end $$;

-- 作業員の端末登録（招待の利用）
create function private.auth_activate_worker(
  p_token_hash text, p_pin_hash text, p_device_secret_hash text, p_label text, p_ip_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_inv public.invites;
  v_mem public.memberships;
  v_user uuid;
  v_device uuid;
begin
  select * into v_inv from public.invites i where i.token_hash = p_token_hash for update;
  if not found or v_inv.kind <> 'worker_device' or v_inv.used_at is not null
     or v_inv.revoked_at is not null or v_inv.expires_at <= now() then
    insert into public.access_attempts (kind, ip_hash, succeeded, failure_reason)
    values ('worker_activate', p_ip_hash, false, 'invalid_token');
    return jsonb_build_object('ok', false, 'reason', 'invalid_token');
  end if;
  select * into v_mem from public.memberships m
   where m.id = v_inv.member_id and m.tenant_id = v_inv.tenant_id for update;
  if v_mem.status <> 'active' or v_mem.role <> 'worker' then
    insert into public.access_attempts (kind, ip_hash, succeeded, failure_reason)
    values ('worker_activate', p_ip_hash, false, 'invalid_token');
    return jsonb_build_object('ok', false, 'reason', 'invalid_token');
  end if;

  v_user := v_mem.user_id;
  if v_user is null then
    v_user := gen_random_uuid();
    -- 作業員はメールを持たない。受信できない予約ドメイン（RFC 2606 の .invalid）のダミー
    insert into public.auth_users (id, name, email, email_verified)
    values (v_user, '-', 'w-' || v_user::text || '@workers.invalid', false);
    update public.memberships set user_id = v_user where id = v_mem.id;
  else
    -- 再登録：古い端末を取り消し、その人の全セッションを失効
    update public.registered_devices set revoked_at = now()
     where member_id = v_mem.id and revoked_at is null;
    delete from public.auth_sessions s where s.user_id = v_user;
  end if;

  insert into public.pin_credentials (member_id, tenant_id, pin_hash)
  values (v_mem.id, v_mem.tenant_id, p_pin_hash)
  on conflict (member_id) do update
    set pin_hash = excluded.pin_hash, pin_set_at = now(), consecutive_failures = 0, locked_at = null;

  insert into public.registered_devices (tenant_id, member_id, device_secret_hash, label, registered_via_invite_id)
  values (v_mem.tenant_id, v_mem.id, p_device_secret_hash, p_label, v_inv.id)
  returning id into v_device;

  update public.invites set used_at = now() where id = v_inv.id;
  insert into public.access_attempts (kind, device_id, ip_hash, succeeded)
  values ('worker_activate', v_device, p_ip_hash, true);
  return jsonb_build_object('ok', true, 'user_id', v_user, 'member_id', v_mem.id, 'device_id', v_device);
end $$;

-- PIN ログイン 1/2：端末の確認と PIN ハッシュの取得（照合は Node.js 側）
create function private.auth_pin_challenge(p_device_id uuid, p_device_secret_hash text, p_ip_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_dev public.registered_devices;
  v_mem public.memberships;
  v_pin public.pin_credentials;
begin
  select * into v_dev from public.registered_devices d where d.id = p_device_id;
  if not found or v_dev.revoked_at is not null or v_dev.device_secret_hash <> p_device_secret_hash then
    insert into public.access_attempts (kind, device_id, ip_hash, succeeded, failure_reason)
    values ('pin_login', p_device_id, p_ip_hash, false, 'device_invalid');
    return jsonb_build_object('ok', false, 'reason', 'device_invalid');
  end if;
  select * into v_mem from public.memberships m where m.id = v_dev.member_id and m.tenant_id = v_dev.tenant_id;
  select * into v_pin from public.pin_credentials p where p.member_id = v_dev.member_id;
  if v_mem.status <> 'active' or v_mem.user_id is null or v_pin.member_id is null then
    insert into public.access_attempts (kind, device_id, ip_hash, succeeded, failure_reason)
    values ('pin_login', p_device_id, p_ip_hash, false, 'member_inactive');
    return jsonb_build_object('ok', false, 'reason', 'member_inactive');
  end if;
  if v_pin.locked_at is not null then
    insert into public.access_attempts (kind, device_id, ip_hash, succeeded, failure_reason)
    values ('pin_login', p_device_id, p_ip_hash, false, 'locked');
    return jsonb_build_object('ok', false, 'reason', 'locked');
  end if;
  return jsonb_build_object('ok', true, 'member_id', v_mem.id, 'user_id', v_mem.user_id, 'pin_hash', v_pin.pin_hash);
end $$;

-- PIN ログイン 2/2：照合結果の記録。失敗回数は原子的に +1、上限（10回【初期案】）でロック
create function private.auth_pin_record(p_device_id uuid, p_member_id uuid, p_succeeded boolean, p_ip_hash text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  c_max_failures constant integer := 10;
  v_pin public.pin_credentials;
begin
  -- 端末がその人の有効な端末であること
  perform 1 from public.registered_devices d
   where d.id = p_device_id and d.member_id = p_member_id and d.revoked_at is null;
  if not found then
    insert into public.access_attempts (kind, device_id, ip_hash, succeeded, failure_reason)
    values ('pin_login', p_device_id, p_ip_hash, false, 'device_invalid');
    return jsonb_build_object('ok', false, 'reason', 'device_invalid');
  end if;

  if p_succeeded then
    -- 同時に別の失敗でロックされていたら成功にしない
    update public.pin_credentials
       set consecutive_failures = 0, last_login_at = now()
     where member_id = p_member_id and locked_at is null
    returning * into v_pin;
    if not found then
      insert into public.access_attempts (kind, device_id, ip_hash, succeeded, failure_reason)
      values ('pin_login', p_device_id, p_ip_hash, false, 'locked');
      return jsonb_build_object('ok', false, 'reason', 'locked');
    end if;
    update public.registered_devices set last_used_at = now() where id = p_device_id;
    insert into public.access_attempts (kind, device_id, ip_hash, succeeded)
    values ('pin_login', p_device_id, p_ip_hash, true);
    return jsonb_build_object('ok', true);
  end if;

  update public.pin_credentials
     set consecutive_failures = consecutive_failures + 1,
         locked_at = case when locked_at is null and consecutive_failures + 1 >= c_max_failures
                          then now() else locked_at end
   where member_id = p_member_id
  returning * into v_pin;
  insert into public.access_attempts (kind, device_id, ip_hash, succeeded, failure_reason)
  values ('pin_login', p_device_id, p_ip_hash, false,
          case when v_pin.locked_at is not null then 'locked' else 'pin_incorrect' end);
  return jsonb_build_object(
    'ok', false,
    'reason', case when v_pin.locked_at is not null then 'locked' else 'pin_incorrect' end,
    'remaining', greatest(0, c_max_failures - v_pin.consecutive_failures));
end $$;

grant execute on function
  private.auth_accept_staff_invite(text, text, text),
  private.auth_activate_worker(text, text, text, text, text),
  private.auth_pin_challenge(uuid, text, text),
  private.auth_pin_record(uuid, uuid, boolean, text)
to auth_user;

-- 念のため：既にある関数からも PUBLIC の EXECUTE を外す（既定権限の設定漏れへの保険）
revoke execute on all functions in schema private from public;
