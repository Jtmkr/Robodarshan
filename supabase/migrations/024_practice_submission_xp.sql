-- =========================================================
-- Migration: 10 XP for each lesson's practice submission (see 023).
--
--   * XP is awarded once, when the learner FIRST submits a lesson's practice
--     (insert into practice_submissions). Updating the submission never
--     awards XP.
--   * At most once per learner per lesson, ever: if a submission is deleted
--     and made again, no second award (checked against xp_transactions).
--   * Recorded like all XP: an xp_transactions row (activity_type 'practice',
--     item_id = the lesson's topic id); trg_apply_xp_transaction adds it to
--     users.total_xp. An admin can take it back by setting that row's
--     status to 'reversed'.
--   * Also awards the XP for submissions made before this migration ran.
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 023.
-- Safe to re-run.
-- =========================================================

-- Allow the new activity type.
alter table public.xp_transactions drop constraint if exists xp_transactions_activity_type_check;
alter table public.xp_transactions
  add constraint xp_transactions_activity_type_check
  check (activity_type in ('session', 'topic', 'project', 'practice'));

create or replace function public.practice_submission_xp()
returns integer
language sql
immutable
as $$ select 10 $$;

create or replace function public.award_xp_on_practice_submission()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (
    select 1 from public.xp_transactions
    where user_id = new.user_id and activity_type = 'practice' and item_id = new.topic_id
  ) then
    insert into public.xp_transactions (user_id, activity_type, item_id, xp_amount, status)
    values (new.user_id, 'practice', new.topic_id, public.practice_submission_xp(), 'awarded');
  end if;
  return new;
end;
$$;

-- INSERT only: updating a submission never awards XP.
drop trigger if exists trg_award_xp_on_practice_submission on public.practice_submissions;
create trigger trg_award_xp_on_practice_submission
after insert on public.practice_submissions
for each row execute function public.award_xp_on_practice_submission();

-- Submissions made before this migration: award their XP once.
insert into public.xp_transactions (user_id, activity_type, item_id, xp_amount, status)
select s.user_id, 'practice', s.topic_id, public.practice_submission_xp(), 'awarded'
from public.practice_submissions s
where not exists (
  select 1 from public.xp_transactions x
  where x.user_id = s.user_id and x.activity_type = 'practice' and x.item_id = s.topic_id
);
