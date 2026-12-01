-- AI 并行对话平台 · 数据库结构 v1
-- 目标：Neon Postgres（项目 ai_together，分支 production）
-- 说明：登录采用 PostgreSQL 内置 pgcrypto 做 bcrypt 密码哈希，登录与鉴权由 Neon Functions 实现，
--       以完整支持「纯用户名、无邮箱、管理员建号」的要求。Better Auth 可后续按需补充。

create extension if not exists pgcrypto;
create schema if not exists app;

-- 当前登录用户（由 Neon Functions 在每个请求的事务上下文里设置）
create or replace function app.current_user_id() returns uuid
language sql stable as
$$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- 1) 用户
create table app.app_users (
  id uuid primary key default gen_random_uuid(),
  username text not null,
  password_hash text not null,
  role text not null default 'user' check (role in ('super_admin', 'user')),
  status text not null default 'active' check (status in ('active', 'disabled')),
  must_change_password boolean not null default false,
  created_by uuid references app.app_users(id),
  last_login_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index app_users_username_key on app.app_users (lower(username));
-- 全库只允许一个「启用状态的超级管理员」
create unique index one_active_super_admin on app.app_users (role)
  where role = 'super_admin' and status = 'active';

-- 是否超管（依赖 app_users 表，放在建表之后）
create or replace function app.is_admin() returns boolean
language sql stable as
$$ select exists (
  select 1 from app.app_users u
  where u.id = app.current_user_id()
    and u.role = 'super_admin'
    and u.status = 'active'
) $$;

-- 2) 登录会话
create table app.auth_sessions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app.app_users(id) on delete cascade,
  token_hash text not null unique,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);

-- 3) 管理员操作记录
create table app.admin_audit_logs (
  id bigint generated always as identity primary key,
  actor_id uuid references app.app_users(id) on delete set null,
  action text not null,
  target_type text,
  target_id text,
  detail jsonb,
  created_at timestamptz not null default now()
);

-- 4) 对话
create table app.conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app.app_users(id) on delete cascade,
  title text not null default '新对话',
  status text not null default 'active' check (status in ('active', 'deleted')),
  deleted_at timestamptz,
  purge_after timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_message_at timestamptz
);
create index conversations_user_updated_idx on app.conversations (user_id, last_message_at desc);

-- 5) 消息（一次提问 + 五家回答共用同一个 turn_id）
create table app.messages (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references app.conversations(id) on delete cascade,
  user_id uuid not null references app.app_users(id) on delete cascade,
  turn_id uuid,
  role text not null check (role in ('user', 'assistant')),
  provider_key text,
  model_id text,
  content text not null default '',
  status text not null default 'pending'
    check (status in ('pending', 'streaming', 'completed', 'failed', 'stopped')),
  error_code text,
  error_message text,
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  cost_estimated numeric(12, 6) not null default 0,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);
create index messages_conversation_idx on app.messages (conversation_id, created_at);
create index messages_turn_idx on app.messages (turn_id);

-- 6) 附件
create table app.attachments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references app.app_users(id) on delete cascade,
  conversation_id uuid references app.conversations(id) on delete cascade,
  message_id uuid references app.messages(id) on delete set null,
  file_name text not null,
  mime_type text not null,
  size_bytes bigint not null,
  storage_path text not null,
  extracted_text text,
  parse_status text not null default 'pending' check (parse_status in ('pending', 'ok', 'failed')),
  parse_error text,
  created_at timestamptz not null default now()
);

-- 7) AI 平台配置（密钥只存密文，永不回显）
create table app.ai_providers (
  id uuid primary key default gen_random_uuid(),
  provider_key text not null unique,
  display_name text not null,
  api_base_url text not null,
  encrypted_api_key bytea,
  key_nonce bytea,
  key_configured boolean not null default false,
  enabled boolean not null default false,
  updated_by uuid references app.app_users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- 8) 模型
create table app.ai_models (
  id uuid primary key default gen_random_uuid(),
  provider_id uuid not null references app.ai_providers(id) on delete cascade,
  model_id text not null,
  display_name text,
  enabled boolean not null default true,
  supports_vision boolean not null default false,
  input_price_per_million numeric(12, 6),
  output_price_per_million numeric(12, 6),
  sort_order integer not null default 0,
  unique (provider_id, model_id)
);

-- 9) 全局设置（小秘书总结模型等）
create table app.app_settings (
  key text primary key,
  value jsonb not null,
  updated_by uuid references app.app_users(id),
  updated_at timestamptz not null default now()
);

-- 10) 会议纪要
create table app.summaries (
  id uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references app.conversations(id) on delete cascade,
  user_id uuid not null references app.app_users(id) on delete cascade,
  version integer not null,
  provider_key text,
  model_id text,
  content_markdown text not null default '',
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  cost_estimated numeric(12, 6) not null default 0,
  created_at timestamptz not null default now(),
  unique (conversation_id, version)
);

-- 11) 用量记录
create table app.usage_records (
  id bigint generated always as identity primary key,
  user_id uuid not null references app.app_users(id) on delete cascade,
  conversation_id uuid references app.conversations(id) on delete set null,
  message_id uuid references app.messages(id) on delete set null,
  summary_id uuid references app.summaries(id) on delete set null,
  provider_key text not null,
  model_id text not null,
  kind text not null check (kind in ('chat', 'summary', 'attachment', 'test')),
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  cost_estimated numeric(12, 6) not null default 0,
  created_at timestamptz not null default now()
);
create index usage_user_created_idx on app.usage_records (user_id, created_at);
create index usage_provider_created_idx on app.usage_records (provider_key, created_at);

-- ===== 行级安全（RLS）=====
alter table app.app_users enable row level security;
alter table app.auth_sessions enable row level security;
alter table app.admin_audit_logs enable row level security;
alter table app.conversations enable row level security;
alter table app.messages enable row level security;
alter table app.attachments enable row level security;
alter table app.ai_providers enable row level security;
alter table app.ai_models enable row level security;
alter table app.app_settings enable row level security;
alter table app.summaries enable row level security;
alter table app.usage_records enable row level security;

-- 用户表：本人可读；超管可读全部
create policy users_read_self on app.app_users for select
  using (id = app.current_user_id());
create policy users_read_admin on app.app_users for select
  using (app.is_admin());

-- 对话与子表：本人 CRUD
create policy conversations_own on app.conversations for all
  using (user_id = app.current_user_id());
create policy messages_own on app.messages for all
  using (user_id = app.current_user_id());
create policy attachments_own on app.attachments for all
  using (user_id = app.current_user_id());
create policy summaries_own on app.summaries for all
  using (user_id = app.current_user_id());

-- 用量：本人可读
create policy usage_read_own on app.usage_records for select
  using (user_id = app.current_user_id());

-- 密钥、模型、全局设置、会话、审计：浏览器永不直连，
-- 一律由 Neon Functions（service role，bypass RLS）读写
revoke all on app.ai_providers from public;
revoke all on app.ai_models from public;
revoke all on app.app_settings from public;
revoke all on app.auth_sessions from public;
revoke all on app.admin_audit_logs from public;
