-- =========================================================
-- Migration: Solidworks practice problems.
--
-- The per-lesson practice tasks of the 23 Solidworks video lessons are replaced
-- by 16 practice problems (15 problems + 1 assembly problem, from the sheet
-- PDF study-materials/stage-5/solidwork problems.pdf). They are added to the
-- "Solidworks - Designing" course as the section "Part 3: Practice Problems":
-- each problem is a lesson with no video (the player shows its problem sheet
-- and a submit form). The first submission of each problem earns 10 XP
-- (migrations 023/024); updates earn nothing. No quiz, 0 XP on the topics.
-- Lesson bodies: study-materials/stage-5/content/sw-*.html (+ img/sw-*.jpg);
-- pdf_url points at the matching .pdf only so the portal can find the file.
--
-- The problems take order_index 24-39 (straight after the 23 lessons, so the
-- course stays one entry); the other stage 5 topics (ROS-2, Electronics, ...)
-- move down by 16. Do not re-run 022/026/028 after this: they would put their
-- old order numbers back.
--
-- Run in the Supabase SQL editor of the WEBSITE project, after 030.
-- Safe to re-run.
-- =========================================================

do $$
declare
  v_stage integer := (select id from public.stages where number = 5);
  v_group constant text := 'Solidworks - Designing';
  v_section constant text := 'Part 3: Practice Problems';
  r record;
begin
  -- Move the topics after the Solidworks course down, once.
  if not exists (
    select 1 from public.topics where stage_id = v_stage and group_name = v_group and section = v_section
  ) then
    update public.topics
    set order_index = order_index + 16
    where stage_id = v_stage and order_index >= 24 and coalesce(group_name, '') <> v_group;
  end if;

  for r in
    select * from (values
    ($t$Problem 1: Basic sketch and extrusion$t$, $t$Lines, centerlines, rectangles, circles; Extrude Boss.$t$, '/study-materials/stage-5/sw-p1.pdf', 24),
    ($t$Problem 2: Sketch tools and end conditions$t$, $t$Lines, circles, trim, rectangles, slots; Extrude Boss end conditions.$t$, '/study-materials/stage-5/sw-p2.pdf', 25),
    ($t$Problem 3: Arcs, polygons and end conditions$t$, $t$Lines, circles, arcs, polygons; Extrude Boss.$t$, '/study-materials/stage-5/sw-p3.pdf', 26),
    ($t$Problem 4: Revolves, fillets and chamfers$t$, $t$Extrude Boss, Revolve, fillets and chamfers.$t$, '/study-materials/stage-5/sw-p4.pdf', 27),
    ($t$Problem 5: Cuts, slots and patterns$t$, $t$Extrude Boss, Extrude Cut, linear and mirror patterns.$t$, '/study-materials/stage-5/sw-p5.pdf', 28),
    ($t$Problem 6: Revolve boss and cut$t$, $t$Revolve, Extrude Boss, Extrude Cut, fillets and chamfers.$t$, '/study-materials/stage-5/sw-p6.pdf', 29),
    ($t$Problem 7: Hole Wizard and patterns$t$, $t$Hole Wizard holes repeated with patterns.$t$, '/study-materials/stage-5/sw-p7.pdf', 30),
    ($t$Problem 8: Exam level, cuts, fillets and chamfers$t$, $t$Extrude Boss, Extrude Cut, fillets and chamfers.$t$, '/study-materials/stage-5/sw-p8.pdf', 31),
    ($t$Problem 9: Feature patterning with revolves$t$, $t$Extrude Boss, Extrude Cut, Revolve, fillets, chamfers and patterns.$t$, '/study-materials/stage-5/sw-p9.pdf', 32),
    ($t$Problem 10: Shell and rib$t$, $t$Two parts: a shelled part with Hole Wizard holes (10.1) and internal ribs (10.2).$t$, '/study-materials/stage-5/sw-p10.pdf', 33),
    ($t$Problem 11: Multibody part$t$, $t$Model a screwdriver as one multibody part (not an assembly) and find its mass.$t$, '/study-materials/stage-5/sw-p11.pdf', 34),
    ($t$Problem 12: Extrude cut, fillets and chamfers$t$, $t$Rectangles, slots; Extrude Boss, Extrude Cut, fillets and chamfers.$t$, '/study-materials/stage-5/sw-p12.pdf', 35),
    ($t$Problem 13: Exam level, revolves and cuts$t$, $t$Extrude Boss, Extrude Cut, Revolve, fillets and chamfers.$t$, '/study-materials/stage-5/sw-p13.pdf', 36),
    ($t$Problem 14: Exam level, revolve, extrude and shell$t$, $t$Revolve, Extrude, Shell and fillets.$t$, '/study-materials/stage-5/sw-p14.pdf', 37),
    ($t$Problem 15: Toy building brick$t$, $t$Model a 2 x 4 toy building brick from its drawing.$t$, '/study-materials/stage-5/sw-p15.pdf', 38),
    ($t$Assembly Problem: Crane hook$t$, $t$Model every part of the crane hook and put them together in an assembly with mates.$t$, '/study-materials/stage-5/sw-asm.pdf', 39)
    ) as p(title, objectives, pdf_url, order_index)
  loop
    update public.topics
    set learning_objectives = r.objectives, pdf_url = r.pdf_url, quiz = null, order_index = r.order_index,
        xp_value = 0, status = 'published', group_name = v_group, section = v_section, reading_only = false
    where stage_id = v_stage and title = r.title;
    if not found then
      insert into public.topics (stage_id, title, learning_objectives, pdf_url, quiz, order_index,
                                 xp_value, status, group_name, section, reading_only)
      values (v_stage, r.title, r.objectives, r.pdf_url, null, r.order_index, 0, 'published',
              v_group, v_section, false);
    end if;
  end loop;
end;
$$;
