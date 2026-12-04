-- =========================================================
-- Migration: Stage 5 "ROS-2" becomes a links-only topic.
--
-- topics.reading_only = true: the Study Portal shows only the lesson body
-- (no quiz, no "Mark as complete", no XP) and leaves the topic out of
-- progress counts.
-- The body is the static file study-materials/stage-5/content/ros2.html
-- (two links to the ROS 2 Humble docs); pdf_url points at ros2.pdf only so
-- the portal can find that file (no PDF is needed).
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 024.
-- Safe to re-run.
-- =========================================================

alter table public.topics add column if not exists reading_only boolean not null default false;

update public.topics
set reading_only = true,
    pdf_url = '/study-materials/stage-5/ros2.pdf',
    quiz = null,
    xp_value = 0,
    learning_objectives = null
where stage_id = (select id from public.stages where number = 5) and title = 'ROS-2';
