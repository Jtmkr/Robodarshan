-- =========================================================
-- Migration: hide course content columns from direct reads (see 030).
--
-- Everyone logged in can still read the chapter list (titles, order, XP,
-- grouping). Quiz questions/answers, project requirements/instructions and
-- the old long-form topic text can no longer be selected directly; users
-- with access get them through public.get_item_details() (migration 030).
--
-- Run AFTER the matching website code is deployed (the old portal code
-- selects every column and would stop loading). Safe to re-run.
-- Admins editing content in the Supabase dashboard / SQL editor are not
-- affected (they use the postgres role).
--
-- To undo:  grant select on public.topics, public.projects to anon, authenticated;
-- =========================================================

revoke select on public.topics from anon, authenticated;
grant select (id, stage_id, title, learning_objectives, pdf_url, order_index, xp_value, status,
              created_at, group_name, section, reading_only)
  on public.topics to anon, authenticated;

revoke select on public.projects from anon, authenticated;
grant select (id, stage_id, title, pdf_url, order_index, xp_value, created_at)
  on public.projects to anon, authenticated;
