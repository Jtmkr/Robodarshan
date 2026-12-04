-- =========================================================
-- Migration: Stage 5 "Python and Machine Learning" becomes a links-only topic
-- (like ROS-2 and OpenCV, 025/027): the page shows only the GeeksforGeeks
-- "Machine Learning with Python" tutorial, a "follow this study material
-- strictly" note and a "problem statement coming soon" note.
-- No quiz, no "Mark as complete", no XP, not counted in progress.
-- The body is the static file study-materials/stage-5/content/python-ml.html;
-- pdf_url points at python-ml.pdf only so the portal can find that file.
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 025
-- (which adds topics.reading_only). Safe to re-run.
-- =========================================================

alter table public.topics add column if not exists reading_only boolean not null default false;

update public.topics
set reading_only = true,
    pdf_url = '/study-materials/stage-5/python-ml.pdf',
    quiz = null,
    xp_value = 0,
    learning_objectives = null
where stage_id = (select id from public.stages where number = 5) and title = 'Python and Machine Learning';
