-- =========================================================
-- Migration: login for every Google account + a paid course lock.
--
--   * IIEST students (Google login email @students.iiests.ac.in) get the full
--     Study Portal automatically.
--   * Everyone else can log in and register, sees every stage and chapter
--     name, but the content is locked until they buy the course (contact
--     Robodarshan). An ADMIN then unlocks the account:
--
--       update public.users set full_access = true
--       where gsuite_email = 'their.login@gmail.com';
--
--     (In the Supabase Table Editor: users > full_access = true. Set it back
--     to false to lock the account again.)
--   * Veterans and admins always have access.
--   * Paid (non-IIEST) users earn XP but are never auto-promoted to club roles.
--
-- What enforces the lock (not just the website):
--   * public.has_full_access(uid): the single access rule. It reads the email
--     Google verified (auth.users), not anything the browser sent.
--   * Private storage bucket "course-content": the lesson HTML files and PDFs.
--     Only users with access can read them (upload them with
--     tools/upload-course-content.mjs). Netlify stops serving /study-materials.
--   * Locked users cannot record quiz attempts, completions, practice
--     submissions or XP (trigger require_course_access).
--   * public.get_item_details(): quiz questions/answers and project
--     instructions, only for users with access. Migration 031 then hides
--     those columns from direct reads.
--   * users.full_access can only be changed by an admin (or the SQL editor).
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 029, BEFORE
-- deploying the matching website code. Safe to re-run.
-- =========================================================

-- ---------------------------------------------------------
-- users: access flag + non-IIEST registration field
-- ---------------------------------------------------------
alter table public.users add column if not exists full_access boolean not null default false;
alter table public.users add column if not exists access_granted_at timestamptz;
alter table public.users add column if not exists access_granted_by uuid references public.users(id) on delete set null;
alter table public.users add column if not exists institution text;
alter table public.users alter column enrollment_number drop not null;

-- ---------------------------------------------------------
-- The access rule
-- ---------------------------------------------------------
create or replace function public.is_iiest_user(uid uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select coalesce(
    (select lower(email) like '%@students.iiests.ac.in' from auth.users where id = uid),
    false
  );
$$;

create or replace function public.has_full_access(uid uuid)
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select uid is not null and (
    public.is_iiest_user(uid)
    or exists (
      select 1 from public.users
      where id = uid and (full_access or role in ('veteran', 'admin'))
    )
  );
$$;

-- For the website: "does the logged-in user have the course?"
create or replace function public.my_course_access()
returns boolean
language sql
security definer
set search_path = public
stable
as $$
  select public.has_full_access(auth.uid());
$$;

-- ---------------------------------------------------------
-- users: only an admin (or the SQL editor / service role) may change
-- full_access; the login email is always the one Google verified.
-- ---------------------------------------------------------
create or replace function public.guard_user_access_fields()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is null or public.user_role(auth.uid()) = 'admin' then
    if tg_op = 'UPDATE' and new.full_access is distinct from old.full_access then
      new.access_granted_at := case when new.full_access then now() end;
      new.access_granted_by := case when new.full_access then auth.uid() end;
    elsif tg_op = 'INSERT' and new.full_access then
      new.access_granted_at := now();
      new.access_granted_by := auth.uid();
    end if;
    return new;
  end if;

  if tg_op = 'INSERT' then
    new.full_access := false;
    new.access_granted_at := null;
    new.access_granted_by := null;
    if new.id = auth.uid() then
      new.gsuite_email := coalesce((select email from auth.users where id = new.id), new.gsuite_email);
    end if;
  else
    new.full_access := old.full_access;
    new.access_granted_at := old.access_granted_at;
    new.access_granted_by := old.access_granted_by;
  end if;
  return new;
end;
$$;

drop trigger if exists trg_guard_user_access_fields on public.users;
create trigger trg_guard_user_access_fields
before insert or update on public.users
for each row execute function public.guard_user_access_fields();

-- ---------------------------------------------------------
-- Club roles stay for IIEST members: only they are auto-promoted.
-- (Same rule as migration 010, plus the IIEST check.)
-- ---------------------------------------------------------
create or replace function public.promote_role_by_xp()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.role = 'member'
     and new.total_xp >= public.rookie_xp_threshold()
     and public.is_iiest_user(new.id) then
    new.role := 'rookie';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------
-- Locked users cannot record progress.
-- ---------------------------------------------------------
create or replace function public.require_course_access()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null and new.user_id = auth.uid() and not public.has_full_access(auth.uid()) then
    raise exception 'The course is locked for this account. Contact Robodarshan to buy it.'
      using errcode = '42501';
  end if;
  return new;
end;
$$;

drop trigger if exists trg_require_course_access on public.completions;
create trigger trg_require_course_access
before insert or update on public.completions
for each row execute function public.require_course_access();

drop trigger if exists trg_require_course_access on public.quiz_attempts;
create trigger trg_require_course_access
before insert on public.quiz_attempts
for each row execute function public.require_course_access();

drop trigger if exists trg_require_course_access on public.xp_transactions;
create trigger trg_require_course_access
before insert on public.xp_transactions
for each row execute function public.require_course_access();

do $$
begin
  if to_regclass('public.practice_submissions') is not null then
    execute 'drop trigger if exists trg_require_course_access on public.practice_submissions';
    execute 'create trigger trg_require_course_access before insert or update on public.practice_submissions
             for each row execute function public.require_course_access()';
  end if;
end;
$$;

-- ---------------------------------------------------------
-- Quiz questions/answers and project details, for users with access only.
-- ---------------------------------------------------------
create or replace function public.get_item_details(p_kind text, p_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
stable
as $$
begin
  if not public.has_full_access(auth.uid()) then
    return null;
  end if;
  if p_kind = 'topic' then
    return (
      select jsonb_build_object('quiz', quiz)
      from public.topics
      where id = p_id and (status = 'published' or public.is_admin(auth.uid()))
    );
  elsif p_kind = 'project' then
    return (
      select jsonb_build_object('quiz', quiz, 'requirements', requirements, 'instructions', instructions)
      from public.projects
      where id = p_id
    );
  end if;
  return null;
end;
$$;

-- ---------------------------------------------------------
-- Storage: private bucket for the lesson files and PDFs.
-- Paths mirror the repo folder study-materials/, e.g. stage-5/content/1.html
-- and stage-1/3.pdf. Only users with access can read; uploads use the
-- service role key (tools/upload-course-content.mjs) or the dashboard.
-- ---------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('course-content', 'course-content', false)
on conflict (id) do update set public = false;

drop policy if exists course_content_read on storage.objects;
create policy course_content_read on storage.objects
  for select to authenticated
  using (bucket_id = 'course-content' and public.has_full_access(auth.uid()));
