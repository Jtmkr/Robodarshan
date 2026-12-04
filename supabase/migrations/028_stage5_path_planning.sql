-- =========================================================
-- Migration: Stage 5 "Path Planning" = a short video course + a links page.
--
-- 1. The "Path Planning" placeholder topic is replaced by 5 topics grouped
--    under "Path Planning" (group_name): the Study Portal plays them as one
--    course (embedded player + playlist), shows each lesson's theory and
--    practice under the video, and takes practice submissions (10 XP on the
--    first submission, migrations 023/024). No quiz, 0 XP on the topics.
--    "Maze solving: flood fill" is theory-only (no video): the player lists it
--    as a "Theory" item and shows its theory + practice instead of a video.
-- 2. "Path Planning: Further study" is a links-only topic (reading_only, see
--    025): PythonRobotics and Nav2.
-- Lesson bodies are the static files study-materials/stage-5/content/pp-*.html;
-- pdf_url points at the matching .pdf only so the portal can find the file.
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 027.
-- Safe to re-run.
-- =========================================================

alter table public.topics add column if not exists reading_only boolean not null default false;
alter table public.topics add column if not exists group_name text;
alter table public.topics add column if not exists section text;

delete from public.topics
where stage_id = (select id from public.stages where number = 5)
  and title = 'Path Planning' and pdf_url is null and group_name is null;

-- Upsert one topic by title (stage 5).
create or replace function pg_temp.upsert_stage5_topic(
  p_title text, p_objectives text, p_pdf text, p_order integer,
  p_group text, p_section text, p_reading_only boolean
) returns void language plpgsql as $$
declare
  v_stage integer := (select id from public.stages where number = 5);
begin
  update public.topics
  set learning_objectives = p_objectives, pdf_url = p_pdf, quiz = null, order_index = p_order,
      xp_value = 0, status = 'published', group_name = p_group, section = p_section,
      reading_only = p_reading_only
  where stage_id = v_stage and title = p_title;
  if not found then
    insert into public.topics (stage_id, title, learning_objectives, pdf_url, quiz, order_index,
                               xp_value, status, group_name, section, reading_only)
    values (v_stage, p_title, p_objectives, p_pdf, null, p_order, 0, 'published', p_group, p_section, p_reading_only);
  end if;
end;
$$;

select pg_temp.upsert_stage5_topic($t$Grids, graphs and BFS$t$,
  $t$Turn an arena into a grid map and find the shortest path with breadth-first search.$t$,
  '/study-materials/stage-5/pp-1.pdf', 35, 'Path Planning', 'Core lessons', false);
select pg_temp.upsert_stage5_topic($t$Dijkstra's algorithm$t$,
  $t$Find the cheapest path when moves have different costs.$t$,
  '/study-materials/stage-5/pp-2.pdf', 36, 'Path Planning', 'Core lessons', false);
select pg_temp.upsert_stage5_topic($t$A* search$t$,
  $t$Find the optimal path while searching far fewer cells, using a heuristic.$t$,
  '/study-materials/stage-5/pp-3.pdf', 37, 'Path Planning', 'Core lessons', false);
select pg_temp.upsert_stage5_topic($t$Maze solving: flood fill$t$,
  $t$Explore an unknown maze and find the shortest route with flood fill (theory-only lesson).$t$,
  '/study-materials/stage-5/pp-5.pdf', 38, 'Path Planning', 'Core lessons', false);
select pg_temp.upsert_stage5_topic($t$Following the path: pure pursuit$t$,
  $t$Turn a planned path into smooth wheel speeds with the pure pursuit controller.$t$,
  '/study-materials/stage-5/pp-4.pdf', 39, 'Path Planning', 'Core lessons', false);
select pg_temp.upsert_stage5_topic($t$Path Planning: Further study$t$,
  null,
  '/study-materials/stage-5/pp-links.pdf', 40, null, null, true);

-- The last Stage 5 topic comes after these.
update public.topics set order_index = 41
where stage_id = (select id from public.stages where number = 5) and title = 'Python and Machine Learning';
