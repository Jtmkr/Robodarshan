-- =========================================================
-- Migration: practice submissions for video-course lessons (Stage 5 Solidworks).
--
-- Under each lesson's video, the Study Portal (js/docs-portal.js) shows the
-- lesson's practice tasks and a form: the learner uploads up to 5 images of
-- their work and can add an explanation of the problem / what they did (optional).
--
--   * One submission per learner per lesson; submitting again updates it
--     (images are replaced).
--   * Images go to the PRIVATE storage bucket "practice-submissions", under
--     <user id>/<topic id>/..., and are shown with short-lived signed URLs.
--   * The learner sees their own; their assigned Trainee and every
--     Veteran/Admin can see all of them (e.g. in the Supabase dashboard:
--     Table editor > practice_submissions, Storage > practice-submissions).
--   * Veteran/Admin can write feedback (column `feedback`, and set
--     status = 'reviewed'); the learner sees it under their submission.
--   * No XP is involved.
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 022.
-- Safe to re-run.
-- =========================================================

create table if not exists public.practice_submissions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users(id) on delete cascade,
  topic_id uuid not null references public.topics(id) on delete cascade,
  explanation text not null default '' check (char_length(explanation) <= 5000),
  image_paths text[] not null default '{}' check (cardinality(image_paths) <= 5),
  status text not null default 'submitted' check (status in ('submitted', 'reviewed')),
  feedback text,
  reviewed_by uuid references public.users(id) on delete set null,
  reviewed_at timestamptz,
  submitted_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, topic_id)
);

-- The explanation is optional (an earlier version of this migration required it).
alter table public.practice_submissions alter column explanation set default '';
alter table public.practice_submissions drop constraint if exists practice_submissions_explanation_check;
alter table public.practice_submissions
  add constraint practice_submissions_explanation_check check (char_length(explanation) <= 5000);

create index if not exists practice_submissions_topic_idx on public.practice_submissions (topic_id);

alter table public.practice_submissions enable row level security;

-- A learner updating their own submission cannot touch the review fields;
-- an update by the learner (re)opens it as 'submitted'.
create or replace function public.practice_submissions_guard()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  new.updated_at := now();
  if public.user_role(auth.uid()) in ('veteran', 'admin') and new.user_id <> auth.uid() then
    if new.feedback is distinct from old.feedback or new.status is distinct from old.status then
      new.reviewed_by := auth.uid();
      new.reviewed_at := now();
    end if;
    return new;
  end if;
  new.user_id := old.user_id;
  new.topic_id := old.topic_id;
  new.feedback := old.feedback;
  new.reviewed_by := old.reviewed_by;
  new.reviewed_at := old.reviewed_at;
  new.status := 'submitted';
  new.submitted_at := now();
  return new;
end;
$$;

drop trigger if exists trg_practice_submissions_guard on public.practice_submissions;
create trigger trg_practice_submissions_guard
before update on public.practice_submissions
for each row execute function public.practice_submissions_guard();

drop policy if exists practice_submissions_select on public.practice_submissions;
create policy practice_submissions_select on public.practice_submissions
  for select to authenticated
  using (
    user_id = auth.uid()
    or public.assigned_trainee_of(user_id) = auth.uid()
    or public.user_role(auth.uid()) in ('veteran', 'admin')
  );

drop policy if exists practice_submissions_insert on public.practice_submissions;
create policy practice_submissions_insert on public.practice_submissions
  for insert to authenticated
  with check (user_id = auth.uid() and status = 'submitted' and feedback is null and reviewed_by is null);

drop policy if exists practice_submissions_update on public.practice_submissions;
create policy practice_submissions_update on public.practice_submissions
  for update to authenticated
  using (user_id = auth.uid() or public.user_role(auth.uid()) in ('veteran', 'admin'))
  with check (user_id = auth.uid() or public.user_role(auth.uid()) in ('veteran', 'admin'));

drop policy if exists practice_submissions_delete on public.practice_submissions;
create policy practice_submissions_delete on public.practice_submissions
  for delete to authenticated
  using (public.user_role(auth.uid()) in ('veteran', 'admin'));

-- ---------------------------------------------------------
-- Storage: private bucket, images only, 5 MB each.
-- Path: <user id>/<topic id>/<file>. Learners write only in their own folder.
-- ---------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('practice-submissions', 'practice-submissions', false, 5242880,
        array['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists practice_submissions_files_read on storage.objects;
create policy practice_submissions_files_read on storage.objects
  for select to authenticated
  using (
    bucket_id = 'practice-submissions'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or public.assigned_trainee_of(((storage.foldername(name))[1])::uuid) = auth.uid()
      or public.user_role(auth.uid()) in ('veteran', 'admin')
    )
  );

drop policy if exists practice_submissions_files_insert on storage.objects;
create policy practice_submissions_files_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'practice-submissions' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists practice_submissions_files_delete on storage.objects;
create policy practice_submissions_files_delete on storage.objects
  for delete to authenticated
  using (
    bucket_id = 'practice-submissions'
    and (
      (storage.foldername(name))[1] = auth.uid()::text
      or public.user_role(auth.uid()) in ('veteran', 'admin')
    )
  );
