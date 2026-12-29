-- 2026-12-29-account-logins.sql: usernames, passwords and email recovery for player accounts.
--
-- Until now every account was an anonymous Supabase user kept by one browser (other devices joined it with a
-- QR / link code, tetris_device_links). An account can now get a username and password, so it can be signed in
-- to from anywhere, plus an optional recovery email for "Forgot password".
--
-- How it fits together:
--   * The password lives where Supabase keeps passwords (auth.users), set by the scuffed-perms Worker through the
--     Auth admin API (scuffed_perms/worker/src/accounts.js), which turns the anonymous user into a permanent one
--     IN PLACE: same id, so the profile, friends, XP, staff level and linked devices all stay.
--   * Supabase signs in by email, so each password account gets an internal sign-in address
--     u-<account id>@players.kanaris-beans.com. It is never mailed (the subdomain has no mail server); the
--     username points at it through login_address(). The real recovery email is kept separately, privately, below.
--   * Both tables are private: row level security on, no policies, so only the Worker's service key reads or
--     writes them. Players see their own state through my_login().

create table if not exists public.account_logins (
  user_id uuid primary key references auth.users(id) on delete cascade,
  username text not null,
  username_key text generated always as (lower(username)) stored,
  email text,                      -- recovery email, lowercased; null = none
  email_verified boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint account_logins_username_format check (username ~ '^[A-Za-z0-9_]{3,20}$'),
  constraint account_logins_email_format check (email is null or (email = lower(email) and email ~ '^[^@\s]+@[^@\s]+\.[^@\s]+$'))
);
create unique index if not exists account_logins_username_key on public.account_logins (username_key);
create index if not exists account_logins_email on public.account_logins (email) where email is not null;
alter table public.account_logins enable row level security;
revoke all on public.account_logins from anon, authenticated;

-- One-time links: password resets and email confirmations. Only a SHA-256 of the token is stored.
create table if not exists public.account_tokens (
  id bigserial primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  kind text not null check (kind in ('reset', 'verify')),
  token_hash text not null unique,
  email text,
  expires_at timestamptz not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists account_tokens_user on public.account_tokens (user_id, kind, created_at desc);
alter table public.account_tokens enable row level security;
revoke all on public.account_tokens from anon, authenticated;
revoke all on sequence public.account_tokens_id_seq from anon, authenticated;

-- This device's account: does it have a profile and a login? (The site asks everyone with a profile but no login
-- to set one up.) The email comes back masked.
create or replace function public.my_login() returns jsonb language sql stable security definer set search_path = public as $$
  select case when auth.uid() is null then null else jsonb_build_object(
    'account', public.tetris_me(),
    'device_linked', public.tetris_me() <> auth.uid(),
    'profile', exists (select 1 from public.tetris_profiles p where p.id = public.tetris_me()),
    'login', l.user_id is not null,
    'username', l.username,
    'email', case when l.email is null then null else regexp_replace(l.email, '^(.)[^@]*', '\1•••') end,
    'email_verified', coalesce(l.email_verified, false)
  ) end
  from (select 1) one left join public.account_logins l on l.user_id = public.tetris_me();
$$;

-- Sign in by username: the account's internal sign-in address, or null if there's no such username.
create or replace function public.login_address(name text) returns text language sql stable security definer set search_path = public as $$
  select 'u-' || user_id::text || '@players.kanaris-beans.com' from public.account_logins where username_key = lower(btrim(name));
$$;

create or replace function public.username_available(name text) returns boolean language sql stable security definer set search_path = public as $$
  select btrim(name) ~ '^[A-Za-z0-9_]{3,20}$' and not exists (select 1 from public.account_logins where username_key = lower(btrim(name)));
$$;

revoke all on function public.my_login(), public.login_address(text), public.username_available(text) from public;
grant execute on function public.my_login(), public.login_address(text), public.username_available(text) to anon, authenticated;
