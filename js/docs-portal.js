// Docs-style learning portal (pages/learning-portal.html).
//
// Depends on js/supabase-client.js (global `supabaseClient`), js/auth.js
// (getCurrentUser) and js/completions.js (markTopicComplete, submitForApproval).
//
// One page, hash-routed:
//   #/                      all stages + overall progress
//   #/stage/<number>        a stage's sessions, topics and projects
//   #/session/<id>          session details + attendance
//   #/topic/<id>            lesson (HTML converted from the PDF) + quiz + completion
//   #/project/<id>          project guide + quiz + submit for review
//   #/group/<stage>/<name>[/v/<youtubeId>]
//                           a topic group (e.g. Solidworks) as one course:
//                           embedded YouTube player + playlist of every video
//
// Business rules are unchanged from the previous portal:
//   - topic checkbox unlocks once the stage's session(s) are submitted AND
//     the topic quiz has been attempted at least once (auto-verified, XP via DB trigger)
//   - project checkbox unlocks after one quiz attempt; needs admin approval
//   - sessions need admin approval
//   - every quiz attempt is stored as history and never affects XP
//
// Lesson bodies live next to the PDFs: /study-materials/stage-1/3.pdf is
// rendered from stage-1/content/3.html. Both are read from the private storage
// bucket "course-content" (not served publicly). If the HTML is missing the
// PDF is embedded instead.
//
// Course access (supabase/migrations/030_...): IIEST students, accounts that
// bought the course, veterans and admins see everything; other accounts see
// the stage and chapter names only, with a "locked: contact Robodarshan to
// buy" card instead of the content.

(function () {
  'use strict';

  const ICONS = {
    check:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M8.5 12.5l2.2 2.2 5-5.2"/></svg>',
    chevron:
      '<svg class="nav-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>',
    pdf:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>',
    bolt:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>',
    lock:
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>',
  };

  // Where locked users go to buy the course.
  const BUY_URL = '/pages/contact.html';

  const KIND_LABEL = { session: 'Session', topic: 'Topic', project: 'Project' };
  const GROUPS = [
    { kind: 'session', title: 'Sessions', key: 'sessions' },
    { kind: 'topic', title: 'Topics', key: 'topics' },
    { kind: 'project', title: 'Projects', key: 'projects' },
  ];

  const els = {
    nav: document.getElementById('docs-nav'),
    article: document.getElementById('docs-article'),
    toc: document.getElementById('docs-toc'),
    main: document.getElementById('docs-main'),
    shell: document.querySelector('.docs-shell'),
    sidebar: document.getElementById('docs-sidebar'),
    backdrop: document.getElementById('sidebar-backdrop'),
    sidebarToggle: document.getElementById('sidebar-toggle'),
    themeToggle: document.getElementById('theme-toggle'),
    backToTop: document.getElementById('back-to-top'),
    searchInput: document.getElementById('docs-search-input'),
    searchResults: document.getElementById('docs-search-results'),
  };

  const state = {
    user: null,
    access: false, // full course (IIEST / bought / veteran / admin); false = chapter names only
    stages: [], // [{ ...stage, sessions, topics, projects }]
    completions: new Map(), // "type:id" -> status
    attempts: new Map(), // "type:id" -> [{score,total,...}] oldest first
    openStages: new Set(),
    rootOpen: true,
  };

  const contentCache = new Map(); // url -> html | null
  const quizSubmissions = new Map(); // "type:id" -> { selections, score, total }
  let routeToken = 0;

  /* ----------------------------------------------------------
     Helpers
     ---------------------------------------------------------- */

  function esc(value) {
    const div = document.createElement('div');
    div.textContent = value ?? '';
    return div.innerHTML;
  }

  function escAttr(value) {
    return String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function multiline(text) {
    return esc(text).replace(/\n/g, '<br>');
  }

  const keyOf = (kind, id) => `${kind}:${id}`;
  const statusOf = (kind, id) => state.completions.get(keyOf(kind, id));
  const isVerified = (kind, id) => statusOf(kind, id) === 'verified';
  const attemptsOf = (kind, id) => state.attempts.get(keyOf(kind, id)) || [];

  function progressBar(done, total) {
    const percent = total ? Math.round((done / total) * 100) : 0;
    return `<div class="progress-bar" role="progressbar" aria-valuenow="${percent}" aria-valuemin="0" aria-valuemax="100"><div class="progress-bar-fill" style="width:${percent}%"></div></div>`;
  }

  // Topics in a group (e.g. Solidworks) are a video course with no quiz or
  // completion, so they are left out of progress counts, the pager and search.
  const isGrouped = (topic) => Boolean((topic.group_name || '').trim());
  // Links-only topics (topics.reading_only, e.g. Stage 5 ROS-2) just show their
  // content: no quiz, no completion, not counted in progress.
  const isReadingOnly = (topic) => topic.reading_only === true;
  const ownTopics = (stage) => stage.topics.filter((t) => !isGrouped(t) && !isReadingOnly(t));

  function stageItems(stage) {
    return [
      ...stage.sessions.map((item) => ({ kind: 'session', item })),
      ...ownTopics(stage).map((item) => ({ kind: 'topic', item })),
      ...stage.projects.map((item) => ({ kind: 'project', item })),
    ];
  }

  function stageDone(stage) {
    const entries = stageItems(stage);
    return { done: entries.filter((e) => isVerified(e.kind, e.item.id)).length, total: entries.length };
  }

  function sessionsSubmitted(stage) {
    return stage.sessions.length === 0 || stage.sessions.every((s) => state.completions.has(keyOf('session', s.id)));
  }

  // Topics can belong to a group (topics.group_name, e.g. "Solidworks - Designing"):
  // the group shows as one entry that opens its own page, with topics.section headings.
  function topicEntries(topics) {
    const out = [];
    for (const t of topics) {
      const group = (t.group_name || '').trim() || null;
      const last = out[out.length - 1];
      if (group && last && last.group === group) last.items.push(t);
      else out.push({ group, items: [t] });
    }
    return out;
  }

  function groupHref(stage, name) {
    return `#/group/${stage.number}/${encodeURIComponent(name)}`;
  }

  function groupItems(stage, name) {
    return stage.topics.filter((t) => (t.group_name || '').trim() === name);
  }

  const videoHref = (stage, name, videoId) => `${groupHref(stage, name)}/v/${encodeURIComponent(videoId)}`;

  /* ----------------------------------------------------------
     Group videos: a topic group (e.g. Solidworks) plays as one course
     playlist. The videos are read from the lessons' own HTML files
     (the a.video-link YouTube links), so there is one source of truth.
     ---------------------------------------------------------- */

  const groupVideoCache = new Map(); // "stageNumber/name" -> Promise<video[]>
  const lessonPractice = new Map(); // topic id -> the lesson's practice tasks (HTML from its #practice section)
  const lessonTheory = new Map(); // topic id -> { title, html } from its #theory section (optional)

  function youTubeIdFrom(href) {
    try {
      const url = new URL(href, location.href);
      if (/(^|\.)youtu\.be$/i.test(url.hostname)) return url.pathname.slice(1) || null;
      if (!/(^|\.)youtube(-nocookie)?\.com$/i.test(url.hostname)) return null;
      return url.searchParams.get('v') || (url.pathname.match(/\/(?:embed|shorts)\/([\w-]+)/) || [])[1] || null;
    } catch (err) {
      return null;
    }
  }

  function parseDuration(text) {
    if (!text) return 0;
    return text.split(':').reduce((sum, part) => sum * 60 + Number(part || 0), 0);
  }

  function formatTotal(seconds) {
    const h = Math.floor(seconds / 3600);
    const m = Math.round((seconds % 3600) / 60);
    return h ? `${h} h ${m} min` : `${m} min`;
  }

  function loadGroupVideos(stage, name) {
    const key = `${stage.number}/${name}`;
    if (groupVideoCache.has(key)) return groupVideoCache.get(key);
    const items = groupItems(stage, name);
    const promise = Promise.all(items.map((t) => fetchLessonHtml(contentUrlFor(t)))).then((pages) => {
      const videos = [];
      pages.forEach((html, lessonIndex) => {
        if (!html) return;
        const tpl = document.createElement('template');
        tpl.innerHTML = html;
        const theory = tpl.content.querySelector('#theory');
        if (theory) {
          const heading = theory.querySelector('h2');
          const title = heading?.textContent.trim() || 'Theory';
          heading?.remove();
          lessonTheory.set(items[lessonIndex].id, { title, html: theory.innerHTML.trim() });
        }
        const practice = tpl.content.querySelector('#practice');
        if (practice) {
          practice.querySelector('h2')?.remove();
          lessonPractice.set(items[lessonIndex].id, practice.innerHTML.trim());
        }
        const before = videos.length;
        tpl.content.querySelectorAll('a.video-link').forEach((a) => {
          const id = youTubeIdFrom(a.getAttribute('href'));
          if (!id) return;
          const text = a.textContent.trim();
          const duration = (text.match(/\((?:YouTube,\s*)?(\d+(?::\d+)+)\)\s*$/) || [])[1] || '';
          const title = text.replace(/\s*\((?:YouTube)?[^)]*\)\s*$/, '').replace(/^\d+\.\s*/, '').trim() || text;
          videos.push({ id, title, duration, seconds: parseDuration(duration), topic: items[lessonIndex], lessonIndex });
        });
        // Theory-only lesson (no video): one "reading" item, so it still appears in
        // the playlist and opens its theory + practice under the player.
        if (videos.length === before && (theory || practice)) {
          const topic = items[lessonIndex];
          videos.push({ id: `read-${topic.id}`, reading: true, title: topic.title, duration: '', seconds: 0, topic, lessonIndex });
        }
      });
      videos.forEach((v, i) => (v.index = i));
      return videos;
    });
    groupVideoCache.set(key, promise);
    return promise;
  }

  // Watched videos and the last one played, per user and group (this browser only).
  function courseStoreKey(stage, name) {
    return `rd-course:${state.user?.id || 'anon'}:${stage.number}/${name}`;
  }

  function readCourseStore(stage, name) {
    try {
      const data = JSON.parse(localStorage.getItem(courseStoreKey(stage, name)) || '{}');
      return { last: data.last || null, watched: new Set(Array.isArray(data.watched) ? data.watched : []) };
    } catch (err) {
      return { last: null, watched: new Set() };
    }
  }

  function writeCourseStore(stage, name, store) {
    try {
      localStorage.setItem(courseStoreKey(stage, name), JSON.stringify({ last: store.last, watched: [...store.watched] }));
    } catch (err) {
      /* storage unavailable: progress just won't persist */
    }
  }

  function findItem(kind, id) {
    for (const stage of state.stages) {
      const list = kind === 'session' ? stage.sessions : kind === 'topic' ? stage.topics : stage.projects;
      const item = list.find((x) => String(x.id) === String(id));
      if (item) return { stage, item, kind };
    }
    return null;
  }

  const hrefFor = (kind, id) => `#/${kind}/${id}`;

  // Lesson files live in the private storage bucket "course-content", at the
  // same paths as in the repo's study-materials/ folder (uploaded with
  // tools/upload-course-content.mjs). pdf_url "/study-materials/stage-1/3.pdf"
  // -> PDF "stage-1/3.pdf", lesson body "stage-1/content/3.html".
  const CONTENT_BUCKET = 'course-content';

  function storagePath(url) {
    return url ? url.replace(/^\/?study-materials\//, '') : null;
  }

  function contentUrlFor(item) {
    if (!item.pdf_url) return null;
    return storagePath(item.pdf_url).replace(/([^/]+)\.pdf$/i, 'content/$1.html');
  }

  /* ----------------------------------------------------------
     Data
     ---------------------------------------------------------- */

  // Only the chapter-list columns: quiz questions/answers and project details
  // come from get_item_details() for users with access (migrations 030/031).
  const TOPIC_COLUMNS =
    'id, stage_id, title, learning_objectives, pdf_url, order_index, xp_value, status, created_at, group_name, section, reading_only';
  const PROJECT_COLUMNS = 'id, stage_id, title, pdf_url, order_index, xp_value, created_at';

  async function loadStages() {
    const { data: stages, error } = await supabaseClient.from('stages').select('*').order('number', { ascending: true });
    if (error) throw new Error(`Could not load stages: ${error.message}`);

    state.stages = await Promise.all(
      (stages || []).map(async (stage) => {
        const topicQuery = (columns) =>
          supabaseClient
            .from('topics')
            .select(columns)
            .eq('stage_id', stage.id)
            .eq('status', 'published')
            .order('order_index', { ascending: true });
        let [sessions, topics, projects] = await Promise.all([
          supabaseClient.from('sessions').select('*').eq('stage_id', stage.id).order('created_at', { ascending: true }),
          topicQuery(TOPIC_COLUMNS),
          supabaseClient.from('projects').select(PROJECT_COLUMNS).eq('stage_id', stage.id).order('order_index', { ascending: true }),
        ]);
        // A database without one of the newer columns (an older migration not run yet).
        if (topics.error) {
          console.error('Failed to load topics:', topics.error.message);
          topics = await topicQuery('*');
        }
        if (topics.error) console.error('Failed to load topics:', topics.error.message);
        if (projects.error) console.error('Failed to load projects:', projects.error.message);
        return {
          ...stage,
          sessions: sessions.data || [],
          topics: topics.data || [],
          projects: projects.data || [],
        };
      })
    );
  }

  async function loadProgress() {
    const all = state.stages.flatMap(stageItems);
    const ids = all.map((e) => e.item.id);
    state.completions = new Map();
    state.attempts = new Map();
    if (!ids.length) return;

    const [completions, attempts] = await Promise.all([
      supabaseClient.from('completions').select('item_type, item_id, status').eq('user_id', state.user.id).in('item_id', ids),
      supabaseClient
        .from('quiz_attempts')
        .select('item_type, item_id, score, total, attempted_at')
        .eq('user_id', state.user.id)
        .in('item_id', ids)
        .order('attempted_at', { ascending: true }),
    ]);

    if (completions.error) console.error('Failed to load completions:', completions.error.message);
    if (attempts.error) console.error('Failed to load quiz attempts:', attempts.error.message);

    (completions.data || []).forEach((row) => state.completions.set(keyOf(row.item_type, row.item_id), row.status));
    (attempts.data || []).forEach((row) => {
      const key = keyOf(row.item_type, row.item_id);
      if (!state.attempts.has(key)) state.attempts.set(key, []);
      state.attempts.get(key).push(row);
    });
  }

  // Lesson images point at /study-materials/... (not served publicly): swap them
  // for signed links to the same files in the private bucket, in one request.
  const SIGNED_URL_SECONDS = 12 * 3600; // lesson HTML is cached for the visit

  async function withSignedImages(html) {
    const tpl = document.createElement('template');
    tpl.innerHTML = html;
    const images = [...tpl.content.querySelectorAll('img[src^="/study-materials/"]')];
    if (!images.length) return html;
    const paths = [...new Set(images.map((img) => storagePath(img.getAttribute('src'))))];
    const { data, error } = await supabaseClient.storage.from(CONTENT_BUCKET).createSignedUrls(paths, SIGNED_URL_SECONDS);
    if (error) {
      console.error('Failed to load lesson images:', error.message);
      return html;
    }
    const byPath = new Map((data || []).filter((d) => d.signedUrl).map((d) => [d.path, d.signedUrl]));
    images.forEach((img) => {
      const url = byPath.get(storagePath(img.getAttribute('src')));
      if (url) img.setAttribute('src', url);
    });
    return tpl.innerHTML;
  }

  async function fetchLessonHtml(path) {
    if (!path || !state.access) return null;
    if (contentCache.has(path)) return contentCache.get(path);
    let html = null;
    try {
      const { data, error } = await supabaseClient.storage.from(CONTENT_BUCKET).download(path);
      if (error) throw error;
      const text = await data.text();
      if (!/<!doctype|<html/i.test(text)) html = await withSignedImages(text);
    } catch (err) {
      console.error(`Failed to load lesson content ${path}:`, err.message || err);
    }
    contentCache.set(path, html);
    return html;
  }

  // The PDF is optional (a lesson can be HTML-only), so only offer it when
  // the file actually exists.
  const pdfCache = new Map(); // url -> boolean

  // Returns a short-lived signed URL for the lesson's PDF, or null if there is none.
  async function pdfLink(url) {
    if (!url || !state.access) return null;
    if (pdfCache.has(url)) return pdfCache.get(url);
    let link = null;
    try {
      const { data, error } = await supabaseClient.storage.from(CONTENT_BUCKET).createSignedUrl(storagePath(url), SIGNED_URL_SECONDS);
      if (!error && data?.signedUrl) link = data.signedUrl;
    } catch (err) {
      console.error('Failed to check PDF:', err.message);
    }
    pdfCache.set(url, link);
    return link;
  }

  // Quiz questions/answers and project details, for users with access.
  const detailsCache = new Map(); // "kind:id" -> details | null

  async function loadItemDetails(kind, item) {
    if (kind === 'session' || !state.access) return;
    const key = keyOf(kind, item.id);
    if (!detailsCache.has(key)) {
      let details = null;
      const { data, error } = await supabaseClient.rpc('get_item_details', { p_kind: kind, p_id: item.id });
      if (!error) details = data;
      else {
        // Before migration 030: read the columns directly.
        const columns = kind === 'project' ? 'quiz, requirements, instructions' : 'quiz';
        const direct = await supabaseClient.from(kind === 'project' ? 'projects' : 'topics').select(columns).eq('id', item.id).maybeSingle();
        if (direct.error) console.error('Failed to load lesson details:', error.message);
        else details = direct.data;
      }
      detailsCache.set(key, details);
    }
    Object.assign(item, detailsCache.get(key) || {});
  }

  /* ----------------------------------------------------------
     Sidebar
     ---------------------------------------------------------- */

  function navLink(kind, item, active) {
    const status = statusOf(kind, item.id);
    const marker =
      status === 'verified'
        ? `<span class="nav-done" aria-label="Completed">${ICONS.check}</span>`
        : status === 'pending'
          ? '<span class="nav-pending-dot" title="Pending approval"></span>'
          : '';
    return `<a class="nav-link${active ? ' is-active' : ''}" href="${hrefFor(kind, item.id)}"${active ? ' aria-current="page"' : ''}>
      <span class="nav-link-text">${esc(item.title)}</span>${marker}${lockMark()}</a>`;
  }

  function renderSidebar(route) {
    const html = state.stages
      .map((stage) => {
        const open = state.openStages.has(stage.id);
        const { done, total } = stageDone(stage);
        const groups = GROUPS.map((group) => {
          const list = stage[group.key];
          if (!list.length) return '';
          const isActive = (kind, item) => route.kind === kind && String(route.id) === String(item.id);
          const links =
            group.kind !== 'topic'
              ? list.map((item) => navLink(group.kind, item, isActive(group.kind, item))).join('')
              : topicEntries(list)
                  .map((entry) => {
                    if (!entry.group) return navLink('topic', entry.items[0], isActive('topic', entry.items[0]));
                    // One entry for the whole group (it opens the course player); its
                    // lessons are listed in the player's playlist, not here.
                    const onPage = route.kind === 'group' && Number(route.id) === stage.number && route.name === entry.group;
                    const inside = onPage || entry.items.some((t) => isActive('topic', t));
                    return `<a class="nav-link${inside ? ' is-active' : ''}" href="${escAttr(groupHref(stage, entry.group))}"${onPage ? ' aria-current="page"' : ''}>
                      <span class="nav-link-text">${esc(entry.group)}</span>${lockMark()}</a>`;
                  })
                  .join('');
          return `<div class="nav-group-title">${group.title}</div>${links}`;
        }).join('');

        return `
          <button type="button" class="nav-stage-toggle" data-stage="${stage.id}" aria-expanded="${open}">
            ${ICONS.chevron}<span>Stage ${esc(stage.number)}: ${esc(stage.title)}</span>
            <span class="nav-stage-meta">${done}/${total}</span>
          </button>
          <div class="nav-children"${open ? '' : ' hidden'}>
            <a class="nav-link${route.kind === 'stage' && Number(route.id) === stage.number ? ' is-active' : ''}" href="#/stage/${stage.number}"><span class="nav-link-text">Overview</span></a>
            ${groups}
          </div>`;
      })
      .join('');

    els.nav.innerHTML = `
      <button type="button" class="nav-root-toggle" aria-expanded="${state.rootOpen}" data-root>
        ${ICONS.chevron}<span>Learnings</span>
      </button>
      <div class="nav-children" style="margin-left:10px"${state.rootOpen ? '' : ' hidden'}>
        <a class="nav-link${route.kind === 'home' ? ' is-active' : ''}" href="#/"><span class="nav-link-text">All stages</span></a>
        ${html}
      </div>`;

    const active = els.nav.querySelector('.nav-link.is-active');
    if (active && !els.sidebar.dataset.scrolled) {
      active.scrollIntoView({ block: 'center' });
      els.sidebar.dataset.scrolled = '1';
    }
  }

  els.nav.addEventListener('click', (event) => {
    const stageBtn = event.target.closest('.nav-stage-toggle');
    if (stageBtn) {
      const id = Number(stageBtn.dataset.stage);
      if (state.openStages.has(id)) state.openStages.delete(id);
      else state.openStages.add(id);
      stageBtn.setAttribute('aria-expanded', String(state.openStages.has(id)));
      stageBtn.nextElementSibling.hidden = !state.openStages.has(id);
      return;
    }
    const rootBtn = event.target.closest('[data-root]');
    if (rootBtn) {
      state.rootOpen = !state.rootOpen;
      rootBtn.setAttribute('aria-expanded', String(state.rootOpen));
      rootBtn.nextElementSibling.hidden = !state.rootOpen;
      return;
    }
    if (event.target.closest('a.nav-link')) closeSidebar();
  });

  function openSidebar() {
    // Start at the top so the site links (Dashboard, Log out...) are visible,
    // not scrolled away to the current lesson.
    els.sidebar.scrollTop = 0;
    els.sidebar.classList.add('is-open');
    els.backdrop.hidden = false;
    els.sidebarToggle.setAttribute('aria-expanded', 'true');
  }

  function closeSidebar() {
    els.sidebar.classList.remove('is-open');
    els.backdrop.hidden = true;
    els.sidebarToggle.setAttribute('aria-expanded', 'false');
  }

  const drawerLogout = document.getElementById('drawer-logout');
  if (drawerLogout) {
    drawerLogout.addEventListener('click', () => {
      drawerLogout.disabled = true;
      logout(); // from js/auth.js: signs out, then goes to the login page
    });
  }

  els.sidebarToggle.addEventListener('click', () => (els.sidebar.classList.contains('is-open') ? closeSidebar() : openSidebar()));
  els.backdrop.addEventListener('click', closeSidebar);

  /* ----------------------------------------------------------
     "On this page"
     ---------------------------------------------------------- */

  let tocHeadings = [];

  function buildToc() {
    const headings = [...els.article.querySelectorAll('.prose h2, .doc-section-title, .prose h3')];
    const h2Count = headings.filter((h) => h.tagName === 'H2').length;
    const useSubs = headings.length - h2Count <= 14;
    const list = headings.filter((h) => h.tagName === 'H2' || useSubs);
    const used = new Set();

    // Headings get their own ids (prefixed so they never collide with the
    // converted lessons' <section id="..."> wrappers).
    list.forEach((heading, index) => {
      const base = heading.id || `h-${heading.closest('section[id]')?.id || 'sec'}`;
      let id = heading.tagName === 'H3' || used.has(base) ? `${base}-${index}` : base;
      while (used.has(id)) id += '-x';
      used.add(id);
      heading.id = id;
    });

    tocHeadings = list;
    if (!list.length) {
      els.toc.innerHTML = '';
      return;
    }
    els.toc.innerHTML = `<h2 class="toc-title">On this page</h2>${list
      .map((h) => `<a class="toc-link${h.tagName === 'H3' ? ' is-sub' : ''}" href="#${escAttr(h.id)}" data-target="${escAttr(h.id)}">${esc(h.textContent)}</a>`)
      .join('')}`;
    updateScrollState();
  }

  els.toc.addEventListener('click', (event) => {
    const link = event.target.closest('.toc-link');
    if (!link) return;
    event.preventDefault(); // the hash is reserved for routing
    document.getElementById(link.dataset.target)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });

  function updateScrollState() {
    els.backToTop.hidden = window.scrollY < 500;
    if (!tocHeadings.length) return;
    let current = tocHeadings[0];
    for (const heading of tocHeadings) {
      if (heading.getBoundingClientRect().top <= 110) current = heading;
      else break;
    }
    els.toc.querySelectorAll('.toc-link').forEach((link) => {
      const on = link.dataset.target === current.id;
      link.classList.toggle('is-active', on);
      if (on) link.setAttribute('aria-current', 'location');
      else link.removeAttribute('aria-current');
    });
  }

  let scrollTicking = false;
  window.addEventListener(
    'scroll',
    () => {
      if (scrollTicking) return;
      scrollTicking = true;
      requestAnimationFrame(() => {
        updateScrollState();
        scrollTicking = false;
      });
    },
    { passive: true }
  );

  els.backToTop.addEventListener('click', () => window.scrollTo({ top: 0, behavior: 'smooth' }));

  /* ----------------------------------------------------------
     Views
     ---------------------------------------------------------- */

  function lockedCard(what) {
    return `
      <div class="locked-card">
        <span class="locked-icon">${ICONS.lock}</span>
        <h2>${esc(what)} is locked</h2>
        <p>The full Robodarshan course (every stage: lessons, videos, quizzes, projects and practice) is included for
          IIEST students. With this account you can see the chapters; to study them, buy the course.</p>
        <a class="btn" href="${BUY_URL}">Contact Robodarshan to buy</a>
        <small>After payment, Robodarshan unlocks the course for <strong>${esc(state.user?.email || 'your account')}</strong>.
          IIEST student? Log in with your @students.iiests.ac.in account instead.</small>
      </div>`;
  }

  function lockedBanner() {
    return `
      <div class="locked-banner">
        <span class="locked-icon">${ICONS.lock}</span>
        <div><strong>Course locked</strong><span>You can see all the chapters. To open them, buy the course.</span></div>
        <a class="btn" href="${BUY_URL}">Contact Robodarshan to buy</a>
      </div>`;
  }

  const lockMark = () => (state.access ? '' : `<span class="nav-lock" aria-label="Locked">${ICONS.lock}</span>`);

  function crumbs(parts) {
    return `<nav class="crumbs" aria-label="Breadcrumb">${parts
      .map((p, i) => (p.href && i < parts.length - 1 ? `<a href="${p.href}">${esc(p.label)}</a>` : `<span>${esc(p.label)}</span>`))
      .join('<span aria-hidden="true">/</span>')}</nav>`;
  }

  function statusChip(kind, id) {
    const status = statusOf(kind, id);
    if (status === 'verified') return `<span class="chip chip-done">${ICONS.check}Completed</span>`;
    if (status === 'pending') return '<span class="chip chip-pending">Pending approval</span>';
    return '';
  }

  function overviewCard(label, counts) {
    const done = counts.reduce((n, c) => n + c.done, 0);
    const total = counts.reduce((n, c) => n + c.total, 0);
    return `
      <div class="overview-card">
        <div class="overview-top"><span>${esc(label)}</span><span>${done}/${total} completed</span></div>
        ${progressBar(done, total)}
        <div class="stat-row">
          ${counts.map((c) => `<div class="stat"><small>${c.label}</small><strong>${c.done}/${c.total}</strong></div>`).join('')}
        </div>
      </div>`;
  }

  function countsFor(stages) {
    const sum = (key, kind) => {
      const items = stages.flatMap((s) => (key === 'topics' ? ownTopics(s) : s[key]));
      return { done: items.filter((i) => isVerified(kind, i.id)).length, total: items.length };
    };
    return [
      { label: 'Sessions', ...sum('sessions', 'session') },
      { label: 'Topics', ...sum('topics', 'topic') },
      { label: 'Projects', ...sum('projects', 'project') },
    ];
  }

  function renderHome() {
    document.title = 'Learning Portal | Robodarshan';
    const cards = state.stages
      .map((stage) => {
        const { done, total } = stageDone(stage);
        return `
          <a class="stage-card" href="#/stage/${stage.number}">
            <span class="stage-card-num">Stage ${esc(stage.number)}</span>
            <h3>${esc(stage.title)}</h3>
            <p>${esc(stage.theme || '')}</p>
            ${progressBar(done, total)}
            <span class="progress-label">${done}/${total} completed</span>
          </a>`;
      })
      .join('');

    return `
      <h1 class="doc-title">Learning Portal</h1>
      <p class="doc-lead">Work through each stage: read the lessons, take the quizzes and complete the projects to earn XP.</p>
      ${state.access ? overviewCard('Overall progress', countsFor(state.stages)) : lockedBanner()}
      <h2 class="doc-section-title">Stages</h2>
      <div class="stage-grid">${cards || '<p class="content-note">No stages have been published yet.</p>'}</div>`;
  }

  function itemRow(kind, item, subtitle) {
    const status = statusOf(kind, item.id);
    const badge =
      status === 'verified'
        ? `<span class="status-ok">${ICONS.check}Completed</span>`
        : status === 'pending'
          ? '<span class="status-wait">Pending</span>'
          : '';
    return `
      <a class="item-row" href="${hrefFor(kind, item.id)}">
        <div class="item-row-main"><strong>${esc(item.title)}</strong>${subtitle ? `<span>${esc(subtitle)}</span>` : ''}</div>
        ${badge}
        ${Number(item.xp_value) > 0 ? `<span class="chip chip-xp">+${esc(item.xp_value)} XP</span>` : ''}
        ${lockMark()}
      </a>`;
  }

  function groupRow(stage, entry) {
    return `
      <a class="item-row" href="${escAttr(groupHref(stage, entry.group))}">
        <div class="item-row-main"><strong>${esc(entry.group)}</strong><span>Video course · ${entry.items.length} lessons</span></div>
        ${lockMark()}
      </a>`;
  }

  function renderStage(number) {
    const stage = state.stages.find((s) => s.number === Number(number));
    if (!stage) return notFound();
    document.title = `Stage ${stage.number} | Robodarshan Learning Portal`;
    state.openStages.add(stage.id);

    const section = (title, kind, list, subtitle) =>
      `<h2 class="doc-section-title">${title}</h2>
       <div class="item-list">${list.length ? list.map((item) => itemRow(kind, item, subtitle(item))).join('') : '<p class="content-note">Nothing here yet.</p>'}</div>`;

    return `
      ${crumbs([{ label: 'Learnings', href: '#/' }, { label: `Stage ${stage.number}` }])}
      <h1 class="doc-title">Stage ${esc(stage.number)}: ${esc(stage.title)}</h1>
      ${stage.theme ? `<p class="doc-lead">${esc(stage.theme)}</p>` : ''}
      ${state.access ? overviewCard('Stage progress', countsFor([stage])) : lockedBanner()}
      ${section('Sessions', 'session', stage.sessions, (s) => s.content)}
      <h2 class="doc-section-title">Topics</h2>
       <div class="item-list">${
         stage.topics.length
           ? topicEntries(stage.topics)
               .map((e) => (e.group ? groupRow(stage, e) : itemRow('topic', e.items[0], e.items[0].learning_objectives)))
               .join('')
           : '<p class="content-note">Nothing here yet.</p>'
       }</div>
      ${section('Projects', 'project', stage.projects, (p) => p.requirements || p.instructions)}`;
  }

  /* -------- course player: one topic group as a single video playlist -------- */

  // The live player, while a group page is on screen.
  let course = null; // { key, stage, name, videos, store, index, iframe, yt, ready, pending, timer }

  // Practice-problem lessons (a section such as "Part 3: Practice Problems"):
  // their titles carry their own number ("Problem 1: ..."), so no lesson number.
  const isProblemTopic = (topic) => /practice problem/i.test(topic?.section || '');
  const lessonLabel = (topic, lessonIndex) => (isProblemTopic(topic) ? '' : `${lessonIndex + 1}. `);

  function sectionsOf(items) {
    const sections = [];
    items.forEach((t, lessonIndex) => {
      const title = (t.section || '').trim() || 'Lessons';
      const last = sections[sections.length - 1];
      const lesson = { topic: t, lessonIndex };
      if (last && last.title === title) last.lessons.push(lesson);
      else sections.push({ title, lessons: [lesson] });
    });
    return sections;
  }

  function embedUrl(videoId, autoplay) {
    const origin = /^https?:/.test(location.protocol) ? `&origin=${encodeURIComponent(location.origin)}` : '';
    return `https://www.youtube-nocookie.com/embed/${encodeURIComponent(videoId)}?enablejsapi=1&rel=0&modestbranding=1&playsinline=1${origin}${autoplay ? '&autoplay=1' : ''}`;
  }

  async function renderGroup(number, name, videoId) {
    const stage = state.stages.find((s) => s.number === Number(number));
    const items = stage ? groupItems(stage, name) : [];
    if (!stage || !items.length) return notFound();
    document.title = `${name} | Robodarshan Learning Portal`;
    state.openStages.add(stage.id);

    if (!state.access) {
      return `
        ${crumbs([
          { label: 'Learnings', href: '#/' },
          { label: `Stage ${stage.number}`, href: `#/stage/${stage.number}` },
          { label: name },
        ])}
        <h1 class="doc-title">${esc(name)}</h1>
        <p class="doc-lead">Stage ${esc(stage.number)}: ${esc(stage.title)} &middot; video course &middot; ${items.length} lessons</p>
        ${lockedCard('This course')}
        ${sectionsOf(items)
          .map(
            (sec) => `<h2 class="doc-section-title">${esc(sec.title)}</h2>
          <div class="item-list">${sec.lessons
            .map(
              ({ topic, lessonIndex }) => `
            <div class="item-row is-locked">
              <div class="item-row-main"><strong>${lessonLabel(topic, lessonIndex)}${esc(topic.title)}</strong>${
                topic.learning_objectives ? `<span>${esc(topic.learning_objectives)}</span>` : ''
              }</div>
              ${lockMark()}
            </div>`
            )
            .join('')}</div>`
          )
          .join('')}`;
    }

    const [videos] = await Promise.all([loadGroupVideos(stage, name), loadPracticeSubmissions(items)]);
    const store = readCourseStore(stage, name);
    const crumbTrail = crumbs([
      { label: 'Learnings', href: '#/' },
      { label: `Stage ${stage.number}`, href: `#/stage/${stage.number}` },
      { label: name },
    ]);

    if (!videos.length) {
      return `${crumbTrail}<h1 class="doc-title">${esc(name)}</h1>
        <p class="content-note">The videos for this course could not be loaded. Please refresh and try again.</p>`;
    }

    const wanted = videos.find((v) => v.id === videoId) || videos.find((v) => v.id === store.last) || videos[0];
    const totalSeconds = videos.reduce((n, v) => n + v.seconds, 0);
    const videoCount = videos.filter((v) => !v.reading).length;
    const problemCount = videos.filter((v) => v.reading && isProblemTopic(v.topic)).length;
    const readingCount = videos.length - videoCount - problemCount;
    // The iframe always holds a real video (a theory-only item hides it).
    const firstVideo = wanted.reading ? videos.find((v) => !v.reading) : wanted;

    const list = sectionsOf(items)
      .map(
        (sec) => `
        <div class="cp-section" data-section>
          <div class="cp-section-title">${esc(sec.title)}</div>
          ${sec.lessons
            .map(({ topic, lessonIndex }) => {
              const own = videos.filter((v) => v.lessonIndex === lessonIndex);
              if (!own.length) return '';
              return `
              <div class="cp-lesson" data-lesson>
                <div class="cp-lesson-head" data-topic="${escAttr(topic.id)}">
                  <span class="cp-lesson-name">${lessonLabel(topic, lessonIndex)}${esc(topic.title)}</span>${
                    practiceSubs.has(topic.id) ? `<span class="cp-lesson-sub" title="Practice submitted">${ICONS.check}</span>` : ''
                  }
                </div>
                ${own
                  .map(
                    (v) => `
                  <a class="cp-item${store.watched.has(v.id) ? ' is-watched' : ''}${v.reading ? ' is-reading' : ''}" href="${escAttr(videoHref(stage, name, v.id))}" data-index="${v.index}" data-search="${escAttr(`${v.title} ${topic.title}`.toLowerCase())}">
                    <span class="cp-item-num">${v.index + 1}</span>
                    <span class="cp-item-title">${esc(v.title)}</span>
                    ${v.reading ? `<span class="cp-item-dur">${isProblemTopic(topic) ? 'Problem' : 'Theory'}</span>` : v.duration ? `<span class="cp-item-dur">${esc(v.duration)}</span>` : ''}
                  </a>`
                  )
                  .join('')}
              </div>`;
            })
            .join('')}
        </div>`
      )
      .join('');

    return `
      ${crumbTrail}
      <h1 class="doc-title">${esc(name)}</h1>
      <p class="doc-lead">Stage ${esc(stage.number)}: ${esc(stage.title)} &middot; ${videoCount} videos${readingCount ? ` &middot; ${readingCount} theory-only` : ''}${problemCount ? ` &middot; ${problemCount} practice problems` : ''} &middot; ${items.length} lessons${totalSeconds ? ` &middot; ${formatTotal(totalSeconds)}` : ''}</p>
      <div class="course-player" data-course="${escAttr(`${stage.number}/${name}`)}">
        <div class="cp-main">
          <div class="cp-frame${wanted.reading ? ' is-reading' : ''}" id="cp-frame">
            <div class="cp-reading-panel">
              <strong id="cp-reading-title">Theory-only lesson</strong>
              <span id="cp-reading-text">This lesson has no video. Read the theory below and do the practice.</span>
            </div>
            <iframe id="cp-iframe" src="${escAttr(firstVideo ? embedUrl(firstVideo.id, Boolean(videoId) && !wanted.reading) : 'about:blank')}" title="${escAttr(wanted.title)}"
              allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
              referrerpolicy="strict-origin-when-cross-origin" allowfullscreen></iframe>
          </div>
          <div class="cp-now">
            <div class="cp-now-meta" id="cp-now-meta"></div>
            <h2 class="cp-now-title" id="cp-now-title"></h2>
            <div class="cp-controls">
              <button type="button" class="btn btn-ghost cp-btn" data-step="-1">&larr; Previous</button>
              <button type="button" class="btn cp-btn" data-step="1">Next video &rarr;</button>
              <label class="cp-autoplay"><input type="checkbox" id="cp-autoplay" checked> Autoplay next</label>
              <a class="cp-yt-link" id="cp-yt-link" target="_blank" rel="noopener">Open on YouTube</a>
            </div>
            <div class="cp-lesson-card" id="cp-lesson-card"></div>
          </div>
        </div>
        <aside class="cp-list" aria-label="Course playlist">
          <div class="cp-list-head">
            <div class="cp-list-top"><strong>Course playlist</strong><span id="cp-watched-count"></span></div>
            <div id="cp-watched-bar"></div>
            <input type="search" class="cp-search" id="cp-search" placeholder="Find a video by name..." autocomplete="off" aria-label="Find a video by name">
          </div>
          <div class="cp-list-body" id="cp-list-body">
            ${list}
            <p class="cp-empty" id="cp-empty" hidden>No videos match.</p>
          </div>
        </aside>
      </div>`;
  }

  /* YouTube IFrame API: optional. Without it the plain embed still plays;
     with it we get autoplay-next and "watched" ticks. */
  let ytApiPromise = null;

  function loadYouTubeApi() {
    if (window.YT && window.YT.Player) return Promise.resolve(window.YT);
    if (ytApiPromise) return ytApiPromise;
    ytApiPromise = new Promise((resolve, reject) => {
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        if (typeof previous === 'function') previous();
        resolve(window.YT);
      };
      const script = document.createElement('script');
      script.src = 'https://www.youtube.com/iframe_api';
      script.async = true;
      script.onerror = () => {
        ytApiPromise = null;
        reject(new Error('YouTube player API failed to load'));
      };
      document.head.appendChild(script);
    });
    return ytApiPromise;
  }

  function stopCourse() {
    if (!course) return;
    clearInterval(course.timer);
    course = null;
  }

  function markWatched(video) {
    if (!course || course.store.watched.has(video.id)) return;
    course.store.watched.add(video.id);
    writeCourseStore(course.stage, course.name, course.store);
    els.article.querySelector(`.cp-item[data-index="${video.index}"]`)?.classList.add('is-watched');
    updateWatchedCount();
  }

  function updateWatchedCount() {
    const watched = course.videos.filter((v) => course.store.watched.has(v.id)).length;
    document.getElementById('cp-watched-count').textContent = `${watched}/${course.videos.length} watched`;
    document.getElementById('cp-watched-bar').innerHTML = progressBar(watched, course.videos.length);
  }

  // Shows video `index` in the "now playing" area and the playlist; loads it
  // into the player unless `load` is false (initial render: already in the iframe).
  function selectVideo(index, { autoplay = true, load = true } = {}) {
    if (!course) return;
    const video = course.videos[index];
    if (!video) return;
    course.index = index;
    course.store.last = video.id;
    writeCourseStore(course.stage, course.name, course.store);

    document.getElementById('cp-frame')?.classList.toggle('is-reading', Boolean(video.reading));
    if (video.reading) {
      if (course.ready) course.yt.pauseVideo();
      course.pending = null;
      markWatched(video); // opened = done, for a theory-only item
    } else if (load) {
      if (course.ready) {
        if (autoplay) course.yt.loadVideoById(video.id);
        else course.yt.cueVideoById(video.id);
      } else if (course.yt) {
        course.pending = { id: video.id, autoplay };
      } else {
        course.iframe.src = embedUrl(video.id, autoplay);
      }
    }
    course.iframe.title = video.title;

    const topic = video.topic;
    const problem = isProblemTopic(topic);
    const lessonNo = problem ? null : video.lessonIndex + 1;
    const section = (topic.section || '').trim();
    if (video.reading) {
      document.getElementById('cp-reading-title').textContent = problem ? 'Practice problem' : 'Theory-only lesson';
      document.getElementById('cp-reading-text').textContent = problem
        ? 'The problem sheet is below. Model it in SolidWorks, then submit your screenshots.'
        : 'This lesson has no video. Read the theory below and do the practice.';
    }
    document.getElementById('cp-now-meta').textContent = `${video.reading ? (problem ? 'Practice problem' : 'Theory-only lesson') : 'Video'} · ${index + 1} of ${course.videos.length}${section ? ` · ${section}` : ''}`;
    document.getElementById('cp-now-title').textContent = video.title;
    const ytLink = document.getElementById('cp-yt-link');
    ytLink.hidden = Boolean(video.reading);
    if (!video.reading) ytLink.href = `https://www.youtube.com/watch?v=${encodeURIComponent(video.id)}`;
    // Same lesson as before: keep the practice card (and anything being typed in it).
    if (course.practiceTopicId !== topic.id) renderPracticeCard(topic, lessonNo);

    els.article.querySelectorAll('.cp-btn[data-step]').forEach((btn) => {
      btn.disabled = Number(btn.dataset.step) < 0 ? index === 0 : index === course.videos.length - 1;
    });
    els.article.querySelectorAll('.cp-item.is-current').forEach((el) => {
      el.classList.remove('is-current');
      el.removeAttribute('aria-current');
    });
    const item = els.article.querySelector(`.cp-item[data-index="${index}"]`);
    if (item) {
      item.classList.add('is-current');
      item.setAttribute('aria-current', 'true');
      // Scroll inside the playlist only (scrollIntoView would also move the page).
      const body = document.getElementById('cp-list-body');
      const top = item.offsetTop; // .cp-list-body is the offsetParent (position: relative)
      if (top < body.scrollTop || top + item.offsetHeight > body.scrollTop + body.clientHeight) {
        body.scrollTop = Math.max(0, top - body.clientHeight / 3);
      }
    }

    // Keep the address pointing at this video (shareable) without re-rendering.
    const href = videoHref(course.stage, course.name, video.id);
    if (location.hash !== href) history.replaceState(null, '', href);
  }

  function wireCoursePlayer(route) {
    stopCourse();
    const root = els.article.querySelector('.course-player');
    if (!root) return;
    const stage = state.stages.find((s) => s.number === Number(route.id));
    const key = root.dataset.course;
    loadGroupVideos(stage, route.name).then((videos) => {
      if (els.article.querySelector('.course-player') !== root) return; // navigated away
      const store = readCourseStore(stage, route.name);
      const start = Math.max(
        0,
        videos.findIndex((v) => v.id === route.video) !== -1
          ? videos.findIndex((v) => v.id === route.video)
          : videos.findIndex((v) => v.id === store.last)
      );
      course = { key, stage, name: route.name, videos, store, index: start, iframe: document.getElementById('cp-iframe'), yt: null, ready: false, pending: null, timer: null, practiceTopicId: null };
      updateWatchedCount();
      selectVideo(start, { load: false });
      if (!route.video) history.replaceState(null, '', videoHref(stage, route.name, videos[start].id));

      root.addEventListener('click', (event) => {
        const item = event.target.closest('.cp-item');
        if (item && !event.ctrlKey && !event.metaKey && !event.shiftKey && event.button === 0) {
          event.preventDefault();
          selectVideo(Number(item.dataset.index));
          if (window.matchMedia('(max-width: 1100px)').matches) course.iframe.scrollIntoView({ behavior: 'smooth', block: 'center' });
          return;
        }
        const step = event.target.closest('.cp-btn[data-step]');
        if (step && course) selectVideo(course.index + Number(step.dataset.step));
      });

      const search = document.getElementById('cp-search');
      search.addEventListener('input', () => {
        const query = search.value.trim().toLowerCase();
        let any = false;
        root.querySelectorAll('[data-section]').forEach((sec) => {
          let secAny = false;
          sec.querySelectorAll('[data-lesson]').forEach((lesson) => {
            let lessonAny = false;
            lesson.querySelectorAll('.cp-item').forEach((el) => {
              const hit = !query || el.dataset.search.includes(query);
              el.hidden = !hit;
              lessonAny = lessonAny || hit;
            });
            lesson.hidden = !lessonAny;
            secAny = secAny || lessonAny;
          });
          sec.hidden = !secAny;
          any = any || secAny;
        });
        document.getElementById('cp-empty').hidden = any;
      });
      search.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        const first = root.querySelector('.cp-item:not([hidden])');
        if (first) {
          event.preventDefault();
          selectVideo(Number(first.dataset.index));
        }
      });

      loadYouTubeApi()
        .then((YT) => {
          if (!course || course.key !== key || !document.contains(course.iframe)) return;
          const current = course;
          current.yt = new YT.Player(current.iframe, {
            events: {
              onReady: () => {
                current.ready = true;
                if (current.pending) {
                  const { id, autoplay } = current.pending;
                  current.pending = null;
                  if (autoplay) current.yt.loadVideoById(id);
                  else current.yt.cueVideoById(id);
                }
              },
              onStateChange: (e) => {
                if (course !== current) return;
                clearInterval(current.timer);
                const video = current.videos[current.index];
                if (e.data === YT.PlayerState.PLAYING) {
                  // Counts as watched at 90%, even if the learner skips the end.
                  current.timer = setInterval(() => {
                    const duration = current.yt.getDuration?.() || 0;
                    if (duration && current.yt.getCurrentTime() / duration >= 0.9) {
                      markWatched(current.videos[current.index]);
                      clearInterval(current.timer);
                    }
                  }, 5000);
                } else if (e.data === YT.PlayerState.ENDED) {
                  markWatched(video);
                  // Autoplay stays inside the section: it does not roll from one part
                  // (or one alternative PCB playlist) into the next.
                  const next = current.videos[current.index + 1];
                  const sameSection = next && (next.topic.section || '') === (video.topic.section || '');
                  const sameLesson = next && next.topic.id === video.topic.id;
                  const alternatives = /only one option/i.test(video.topic.section || ''); // e.g. PCB Option A / B
                  if (document.getElementById('cp-autoplay')?.checked && sameSection && (sameLesson || !alternatives)) {
                    selectVideo(current.index + 1);
                  }
                }
              },
            },
          });
        })
        .catch((err) => console.warn(err.message)); // the plain embed keeps working
    });
  }

  /* -------- practice submissions (one per learner per lesson; see migration 023) -------- */

  const PRACTICE_BUCKET = 'practice-submissions';
  const PRACTICE_MAX_FILES = 5;
  const PRACTICE_MAX_BYTES = 5 * 1024 * 1024;
  const PRACTICE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
  const PRACTICE_XP = 10; // awarded by the database on the first submission only (migration 024)

  const practiceSubs = new Map(); // topic id -> practice_submissions row (this user)
  let practiceUnavailable = false; // table missing / not readable: show a note instead of the form

  async function loadPracticeSubmissions(items) {
    const { data, error } = await supabaseClient
      .from('practice_submissions')
      .select('*')
      .eq('user_id', state.user.id)
      .in('topic_id', items.map((t) => t.id));
    if (error) {
      console.error('Failed to load practice submissions:', error.message);
      practiceUnavailable = true;
      return;
    }
    practiceUnavailable = false;
    items.forEach((t) => practiceSubs.delete(t.id));
    (data || []).forEach((row) => practiceSubs.set(row.topic_id, row));
  }

  async function signedImageUrls(paths) {
    if (!paths || !paths.length) return [];
    const { data, error } = await supabaseClient.storage.from(PRACTICE_BUCKET).createSignedUrls(paths, 3600);
    if (error) {
      console.error('Failed to load practice images:', error.message);
      return [];
    }
    // Same order as `paths`; null where a URL could not be made.
    return paths.map((path) => (data || []).find((d) => d.path === path)?.signedUrl || null);
  }

  function practiceStatusChip(sub) {
    if (!sub) return `<span class="chip chip-xp">${ICONS.bolt}+${PRACTICE_XP} XP</span>`;
    return `<span class="cp-practice-chips">
      <span class="chip chip-xp">${ICONS.bolt}${PRACTICE_XP} XP earned</span>
      ${
        sub.status === 'reviewed'
          ? `<span class="chip chip-done">${ICONS.check}Reviewed</span>`
          : `<span class="chip chip-pending">${ICONS.check}Submitted</span>`
      }</span>`;
  }

  function practiceFormHtml(sub) {
    return `
      <form class="cp-practice-form" novalidate>
        <div class="cp-field">
          <span>Images of your work <small>(1 to ${PRACTICE_MAX_FILES}; PNG, JPG, WebP or GIF; max 5 MB each)</small></span>
          <div class="cp-previews" aria-live="polite"></div>
          <label class="btn btn-ghost cp-add-images">
            <input type="file" class="cp-practice-files" accept="${PRACTICE_TYPES.join(',')}" multiple>
            + Add images
          </label>
        </div>
        <label class="cp-field">
          <span>Explanation <small>(optional: what the problem was, how you solved it, anything you got stuck on)</small></span>
          <textarea class="cp-practice-text" rows="5" maxlength="5000">${sub ? esc(sub.explanation || '') : ''}</textarea>
        </label>
        <p class="cp-form-error" role="alert" hidden></p>
        <div class="cp-form-actions">
          <button type="submit" class="btn">${sub ? 'Update submission' : `Submit practice (+${PRACTICE_XP} XP)`}</button>
          ${sub ? '<small class="cp-field-hint">Updating does not earn more XP.</small>' : ''}
          ${sub ? '<button type="button" class="btn btn-ghost cp-practice-cancel">Cancel</button>' : ''}
        </div>
      </form>`;
  }

  // Fills the practice card for `topic` (lesson `lessonNo`, null for a practice
  // problem). editing: show the form even if submitted.
  async function renderPracticeCard(topic, lessonNo, { editing = false } = {}) {
    const card = document.getElementById('cp-lesson-card');
    if (!card || !course) return;
    course.practiceTopicId = topic.id;
    const tasks = lessonPractice.get(topic.id);
    const theory = lessonTheory.get(topic.id);
    const sub = practiceSubs.get(topic.id);
    // Click a picture in the theory (e.g. a problem sheet) to open it full size.
    card.onclick = (event) => {
      const img = event.target.closest('.cp-theory img');
      if (img?.src) window.open(img.src, '_blank', 'noopener');
    };
    const theoryHtml = theory
      ? `<div class="cp-theory">
        <div class="cp-lesson-card-text"><small>${lessonNo ? `Lesson ${lessonNo}` : 'Practice problem'}</small><strong>${esc(topic.title)}</strong></div>
        <h3 class="cp-block-title">${esc(theory.title)}</h3>
        <div class="prose">${theory.html}</div>
      </div>`
      : '';
    // A lesson without practice tasks has no submit form.
    card.hidden = !tasks && !theory;
    if (!tasks) {
      card.innerHTML = theoryHtml;
      return;
    }
    const head = `
      ${theoryHtml}
      <div class="cp-practice-head">
        <div class="cp-lesson-card-text">
          <small>${lessonNo ? `Lesson ${lessonNo} practice` : 'Your solution'}</small>
          <strong>${esc(topic.title)}</strong>
        </div>
        ${practiceStatusChip(sub)}
      </div>
      ${tasks ? `<div class="prose cp-practice-tasks">${tasks}</div>` : ''}`;

    if (practiceUnavailable) {
      card.innerHTML = `${head}<p class="content-note">Practice submissions are not available right now. Please try again later.</p>`;
      addCopyButtons();
      return;
    }
    if (!sub || editing) {
      card.innerHTML = `${head}${practiceFormHtml(sub)}`;
      addCopyButtons();
      wirePracticeForm(card, topic, lessonNo);
      return;
    }

    card.innerHTML = `${head}
      <div class="cp-sub">
        <div class="cp-sub-meta">Your submission &middot; ${esc(new Date(sub.submitted_at).toLocaleString())}</div>
        <div class="cp-sub-images" id="cp-sub-images">${sub.image_paths?.length ? '<span class="cp-sub-loading">Loading images...</span>' : ''}</div>
        ${sub.explanation ? `<p class="cp-sub-text">${multiline(sub.explanation)}</p>` : ''}
        ${
          sub.feedback
            ? `<div class="callout callout-note"><div class="callout-title">Feedback</div><p>${multiline(sub.feedback)}</p></div>`
            : ''
        }
        <button type="button" class="btn btn-ghost cp-practice-edit">Update submission</button>
      </div>`;
    addCopyButtons();
    card.querySelector('.cp-practice-edit').addEventListener('click', () => renderPracticeCard(topic, lessonNo, { editing: true }));

    const urls = (await signedImageUrls(sub.image_paths)).filter(Boolean);
    const box = document.getElementById('cp-sub-images');
    if (!box || course?.practiceTopicId !== topic.id) return; // moved on meanwhile
    box.innerHTML = urls.length
      ? urls
          .map(
            (url, i) =>
              `<a href="${escAttr(url)}" target="_blank" rel="noopener"><img src="${escAttr(url)}" alt="Practice image ${i + 1}" loading="lazy"></a>`
          )
          .join('')
      : sub.image_paths?.length
        ? '<span class="cp-sub-loading">Could not load the images.</span>'
        : '';
  }

  function wirePracticeForm(card, topic, lessonNo) {
    const form = card.querySelector('.cp-practice-form');
    const filesInput = form.querySelector('.cp-practice-files');
    const addButton = form.querySelector('.cp-add-images');
    const textInput = form.querySelector('.cp-practice-text');
    const previews = form.querySelector('.cp-previews');
    const errorEl = form.querySelector('.cp-form-error');
    const button = form.querySelector('button[type="submit"]');
    const existing = practiceSubs.get(topic.id);

    // The images that will be submitted, in order: ones already submitted
    // (kept unless removed) and newly picked files. Each can be removed.
    const images = (existing?.image_paths || []).map((path) => ({ path, url: null }));
    let busy = false;

    const showError = (message) => {
      errorEl.textContent = message;
      errorEl.hidden = !message;
    };

    const drawPreviews = () => {
      previews.innerHTML = images
        .map(
          (img, i) => `
          <div class="cp-thumb">
            ${img.url ? `<img src="${escAttr(img.url)}" alt="Image ${i + 1}">` : '<span class="cp-thumb-loading">Loading...</span>'}
            <button type="button" class="cp-thumb-remove" data-remove="${i}" aria-label="Remove image ${i + 1}" title="Remove"${busy ? ' disabled' : ''}>&times;</button>
          </div>`
        )
        .join('');
      addButton.hidden = busy || images.length >= PRACTICE_MAX_FILES;
    };

    drawPreviews();
    if (images.length) {
      signedImageUrls(images.map((img) => img.path)).then((urls) => {
        const byPath = new Map(existing.image_paths.map((path, i) => [path, urls[i]]));
        images.forEach((img) => {
          if (img.path && !img.url) img.url = byPath.get(img.path) || null;
        });
        if (document.contains(form)) drawPreviews();
      });
    }

    previews.addEventListener('click', (event) => {
      const remove = event.target.closest('[data-remove]');
      if (!remove || busy) return;
      const [img] = images.splice(Number(remove.dataset.remove), 1);
      if (img?.file && img.url) URL.revokeObjectURL(img.url);
      showError('');
      drawPreviews();
    });

    filesInput.addEventListener('change', () => {
      const picked = [...filesInput.files];
      filesInput.value = ''; // so the same file can be picked again after removing it
      const problems = [];
      for (const file of picked) {
        if (images.length >= PRACTICE_MAX_FILES) {
          problems.push(`Only ${PRACTICE_MAX_FILES} images are allowed; remove one to add another.`);
          break;
        }
        if (!PRACTICE_TYPES.includes(file.type)) problems.push(`"${file.name}" is not a PNG, JPG, WebP or GIF image.`);
        else if (file.size > PRACTICE_MAX_BYTES) problems.push(`"${file.name}" is larger than 5 MB.`);
        else images.push({ file, url: URL.createObjectURL(file) });
      }
      showError(problems.join(' '));
      drawPreviews();
    });

    form.querySelector('.cp-practice-cancel')?.addEventListener('click', () => {
      images.forEach((img) => img.file && URL.revokeObjectURL(img.url));
      renderPracticeCard(topic, lessonNo);
    });

    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (busy) return;
      const explanation = textInput.value.trim();
      if (!images.length) {
        showError('Add at least one image of your work.');
        return;
      }
      showError('');
      busy = true;
      drawPreviews();
      button.disabled = true;
      button.textContent = 'Uploading...';

      const uploaded = [];
      try {
        const paths = [];
        for (const [i, img] of images.entries()) {
          if (img.path) {
            paths.push(img.path);
            continue;
          }
          const safeName = img.file.name.replace(/[^a-zA-Z0-9.\-_]/g, '_').slice(-80);
          const path = `${state.user.id}/${topic.id}/${Date.now()}-${i}-${safeName}`;
          const { error } = await supabaseClient.storage.from(PRACTICE_BUCKET).upload(path, img.file, { contentType: img.file.type });
          if (error) throw new Error(`Could not upload "${img.file.name}": ${error.message}`);
          uploaded.push(path);
          paths.push(path);
        }

        button.textContent = 'Saving...';
        const query = existing
          ? supabaseClient.from('practice_submissions').update({ explanation, image_paths: paths }).eq('id', existing.id)
          : supabaseClient
              .from('practice_submissions')
              .insert({ user_id: state.user.id, topic_id: topic.id, explanation, image_paths: paths });
        const { data, error } = await query.select().single();
        if (error) throw new Error(`Could not save your submission: ${error.message}`);

        // Delete the files of images that were removed (best effort).
        const dropped = (existing?.image_paths || []).filter((path) => !paths.includes(path));
        if (dropped.length) {
          const { error: removeError } = await supabaseClient.storage.from(PRACTICE_BUCKET).remove(dropped);
          if (removeError) console.error('Failed to remove old practice images:', removeError.message);
        }

        practiceSubs.set(topic.id, data);
        images.forEach((img) => img.file && URL.revokeObjectURL(img.url));
        markLessonSubmitted(topic.id);
        await renderPracticeCard(topic, lessonNo);
      } catch (err) {
        console.error(err.message);
        if (uploaded.length) await supabaseClient.storage.from(PRACTICE_BUCKET).remove(uploaded);
        showError(err.message);
        busy = false;
        drawPreviews();
        button.disabled = false;
        button.textContent = existing ? 'Update submission' : `Submit practice (+${PRACTICE_XP} XP)`;
      }
    });
  }

  function markLessonSubmitted(topicId) {
    const head = els.article.querySelector(`.cp-lesson-head[data-topic="${CSS.escape(String(topicId))}"]`);
    if (head && !head.querySelector('.cp-lesson-sub')) {
      head.insertAdjacentHTML('beforeend', `<span class="cp-lesson-sub" title="Practice submitted">${ICONS.check}</span>`);
    }
  }

  // A hash change to another video of the course on screen just switches the
  // video instead of re-rendering the page (keeps the player and scroll).
  function routeInCourse(route) {
    if (!course || route.kind !== 'group' || !route.video) return false;
    if (`${Number(route.id)}/${route.name}` !== course.key) return false;
    if (!els.article.querySelector('.course-player')) return false;
    const index = course.videos.findIndex((v) => v.id === route.video);
    if (index === -1) return false;
    if (index !== course.index) selectVideo(index);
    return true;
  }


  function notFound() {
    document.title = 'Not found | Robodarshan Learning Portal';
    return `<h1 class="doc-title">Page not found</h1><p class="doc-lead">That lesson doesn't exist (or isn't published yet).</p><a class="btn" href="#/">Back to all stages</a>`;
  }

  /* -------- quiz -------- */

  // Options are shown in a shuffled order so the stored answer position
  // (which is skewed in the seed data) can't be guessed. Radio values stay
  // the ORIGINAL option index, so scoring and q.answer are unaffected.
  // The order is remembered per quiz, so re-renders (after saving an
  // attempt, switching theme, etc.) keep the options where the learner saw
  // them, and "Attempt Again" reshuffles.
  const quizOrders = new Map(); // "type:id" -> number[][] (displayed -> original index, per question)
  const PINNED_LAST = /^\s*(all|none|both|neither)\b.*\b(above|these|them)\b/i;

  function shuffledOrder(options) {
    const free = [];
    const pinned = [];
    options.forEach((opt, i) => (PINNED_LAST.test(String(opt)) ? pinned : free).push(i));
    for (let i = free.length - 1; i > 0; i -= 1) {
      const j = Math.floor(Math.random() * (i + 1));
      [free[i], free[j]] = [free[j], free[i]];
    }
    return [...free, ...pinned];
  }

  function quizOrderFor(kind, id, quiz) {
    const key = keyOf(kind, id);
    let order = quizOrders.get(key);
    if (!order || order.length !== quiz.length || order.some((o, qi) => o.length !== (quiz[qi].options || []).length)) {
      order = quiz.map((q) => shuffledOrder(q.options || []));
      quizOrders.set(key, order);
    }
    return order;
  }

  function renderQuizHistory(attempts) {
    if (!attempts.length) return '<p class="quiz-history-empty">Not attempted yet.</p>';
    return `<div class="quiz-history">${attempts
      .map((a, i) => `<span class="quiz-history-item">Attempt ${i + 1}: ${a.score}/${a.total}</span>`)
      .join('')}</div>`;
  }

  function renderQuiz(quiz, kind, id) {
    if (!Array.isArray(quiz) || !quiz.length) {
      return '<p class="content-note">The quiz for this lesson is coming soon.</p>';
    }
    const attempts = attemptsOf(kind, id);
    const submission = quizSubmissions.get(keyOf(kind, id));
    const attemptNumber = submission ? attempts.length : attempts.length + 1;
    const order = quizOrderFor(kind, id, quiz);

    return `
      <div class="quiz-card">
        <div class="quiz-top">
          <span class="quiz-attempt-count">${quiz.length} question${quiz.length === 1 ? '' : 's'} &middot; Attempt #${attemptNumber}</span>
          ${renderQuizHistory(attempts)}
        </div>
        <form class="quiz-form" data-quiz="${escAttr(JSON.stringify(quiz))}" data-kind="${esc(kind)}" data-id="${esc(id)}" data-attempt-count="${attempts.length}">
          ${quiz
            .map((q, qi) => {
              const selected = submission ? submission.selections[qi] : null;
              return `
                <fieldset class="quiz-question">
                  <legend class="quiz-question-text">${qi + 1}. ${esc(q.question)}</legend>
                  <div class="quiz-options">
                    ${order[qi]
                      .map((oi) => {
                        const opt = q.options[oi];
                        let cls = '';
                        if (submission) {
                          if (oi === q.answer) cls = 'quiz-correct';
                          else if (oi === selected) cls = 'quiz-incorrect';
                        }
                        return `<label class="quiz-option ${cls}">
                          <input type="radio" name="q${qi}" value="${oi}" ${oi === selected ? 'checked' : ''} ${submission ? 'disabled' : ''}>
                          <span>${esc(opt)}</span></label>`;
                      })
                      .join('')}
                  </div>
                </fieldset>`;
            })
            .join('')}
          <button type="submit" class="btn quiz-submit-button" ${submission ? 'hidden' : ''}>Check Answers</button>
          <button type="button" class="btn btn-ghost quiz-retry-button" ${submission ? '' : 'hidden'}>Attempt Again</button>
          <div class="quiz-result" role="status" ${submission ? '' : 'hidden'}>${submission ? `You got ${submission.score}/${submission.total} correct.` : ''}</div>
        </form>
      </div>`;
  }

  async function recordQuizAttempt(kind, id, score, total) {
    const { error } = await supabaseClient
      .from('quiz_attempts')
      .insert({ user_id: state.user.id, item_type: kind, item_id: id, score, total });
    if (error) throw new Error(`Failed to record quiz attempt: ${error.message}`);
  }

  function wireQuizzes() {
    els.article.querySelectorAll('.quiz-form').forEach((form) => {
      form.addEventListener('submit', async (event) => {
        event.preventDefault();
        const quiz = JSON.parse(form.dataset.quiz);
        const { kind, id } = form.dataset;

        const unanswered = quiz.findIndex((_, qi) => !form.querySelector(`input[name="q${qi}"]:checked`));
        const result = form.querySelector('.quiz-result');
        if (unanswered !== -1) {
          result.hidden = false;
          result.textContent = `Please answer question ${unanswered + 1} before checking.`;
          return;
        }

        let score = 0;
        const selections = {};
        quiz.forEach((q, qi) => {
          const value = Number(form.querySelector(`input[name="q${qi}"]:checked`).value);
          selections[qi] = value;
          if (value === q.answer) score += 1;
        });

        // Stored before re-rendering so the redraw keeps showing the result.
        quizSubmissions.set(keyOf(kind, id), { selections, score, total: quiz.length });
        form.querySelector('.quiz-submit-button').disabled = true;

        try {
          await recordQuizAttempt(kind, id, score, quiz.length);
          await loadProgress();
        } catch (err) {
          console.error(err.message);
          quizSubmissions.delete(keyOf(kind, id));
          form.querySelector('.quiz-submit-button').disabled = false;
          result.hidden = false;
          result.textContent = 'Could not save your attempt. Please try again.';
          return;
        }
        await render({ keepScroll: true });
      });

      form.querySelector('.quiz-retry-button').addEventListener('click', async () => {
        quizSubmissions.delete(keyOf(form.dataset.kind, form.dataset.id));
        quizOrders.delete(keyOf(form.dataset.kind, form.dataset.id));
        await render({ keepScroll: true });
      });
    });
  }

  /* -------- completion -------- */

  function completionBox(kind, item, stage) {
    const status = statusOf(kind, item.id);
    if (status === 'verified') {
      return `<div class="complete-box is-done"><span class="status-ok">${ICONS.check}${kind === 'topic' ? 'Completed' : 'Verified'}</span></div>`;
    }
    if (status === 'pending') {
      return '<div class="complete-box"><span class="status-wait">Pending admin approval</span></div>';
    }

    let unlocked = true;
    let label = 'Mark Attendance';
    let hint = '';
    if (kind === 'topic') {
      label = 'Mark lesson complete';
      if (!sessionsSubmitted(stage)) {
        unlocked = false;
        hint = 'Mark Session Attendance first to unlock.';
      } else if (!attemptsOf(kind, item.id).length) {
        unlocked = false;
        hint = 'Attempt the quiz at least once to unlock.';
      }
    } else if (kind === 'project') {
      label = 'Submit for review';
      if (!attemptsOf(kind, item.id).length) {
        unlocked = false;
        hint = 'Attempt the quiz at least once to unlock.';
      }
    }

    return `
      <div class="complete-box">
        <label class="complete-check">
          <input type="checkbox" class="complete-input" data-kind="${esc(kind)}" data-id="${esc(item.id)}" ${unlocked ? '' : 'disabled'}>
          <span>${esc(label)}</span>
        </label>
        ${hint ? `<span class="complete-hint">${esc(hint)}</span>` : ''}
        ${kind === 'topic' ? '' : '<span class="complete-hint">Needs admin approval</span>'}
      </div>`;
  }

  function wireCompletion() {
    els.article.querySelectorAll('.complete-input').forEach((box) => {
      box.addEventListener('change', async () => {
        if (!box.checked) return;
        box.disabled = true;
        const { kind, id } = box.dataset;
        try {
          if (kind === 'topic') await markTopicComplete(id);
          else await submitForApproval(kind, id);
          await loadProgress();
          await render({ keepScroll: true });
        } catch (err) {
          console.error('Failed to update completion:', err.message);
          box.checked = false;
          box.disabled = false;
        }
      });
    });
  }

  /* -------- copy buttons on code blocks -------- */

  const COPY_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
  const CHECK_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><polyline points="20 6 9 17 4 12"/></svg>';

  // clipboard.writeText needs a secure context (https); fall back to a hidden
  // textarea + execCommand so it also works on plain http / local previews.
  async function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch (err) {
        /* permission denied: try the fallback */
      }
    }
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0';
    document.body.appendChild(area);
    area.select();
    let ok = false;
    try {
      ok = document.execCommand('copy');
    } catch (err) {
      ok = false;
    }
    area.remove();
    return ok;
  }

  // Wraps every code block of a lesson in a box with a "Copy" button.
  function addCopyButtons() {
    els.article.querySelectorAll('.prose pre').forEach((pre) => {
      if (pre.parentElement.classList.contains('code-block')) return;
      const wrap = document.createElement('div');
      wrap.className = 'code-block';
      pre.parentNode.insertBefore(wrap, pre);
      wrap.appendChild(pre);

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'copy-btn';
      button.setAttribute('aria-label', 'Copy code');
      button.innerHTML = `${COPY_ICON}<span>Copy</span>`;
      let reset = null;
      button.addEventListener('click', async () => {
        const text = (pre.querySelector('code') || pre).textContent.replace(/\n$/, '');
        const ok = await copyText(text);
        button.classList.toggle('is-done', ok);
        button.classList.toggle('is-failed', !ok);
        button.innerHTML = ok ? `${CHECK_ICON}<span>Copied</span>` : `${COPY_ICON}<span>Press Ctrl+C</span>`;
        if (!ok) {
          // Select the code so the learner can copy it by hand.
          const range = document.createRange();
          range.selectNodeContents(pre);
          const selection = window.getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
        }
        clearTimeout(reset);
        reset = setTimeout(() => {
          button.classList.remove('is-done', 'is-failed');
          button.innerHTML = `${COPY_ICON}<span>Copy</span>`;
        }, 1800);
      });
      wrap.appendChild(button);
    });
  }

  /* -------- lesson / project / session pages -------- */

  function pagerFor(kind, item, stage) {
    const entries = stageItems(stage);
    const index = entries.findIndex((e) => e.kind === kind && e.item.id === item.id);
    const prev = entries[index - 1];
    const next = entries[index + 1];
    if (!prev && !next) return '';
    const link = (entry, cls, label) =>
      entry
        ? `<a class="${cls}" href="${hrefFor(entry.kind, entry.item.id)}"><small>${label}</small>${esc(entry.item.title)}</a>`
        : '';
    return `<div class="pager">${link(prev, 'pager-prev', '&larr; Previous')}${link(next, 'pager-next', 'Next &rarr;')}</div>`;
  }

  async function renderLesson(kind, id) {
    const found = findItem(kind, id);
    if (!found) return notFound();
    const { stage, item } = found;
    document.title = `${item.title} | Robodarshan Learning Portal`;
    state.openStages.add(stage.id);

    const crumbTrail = crumbs([
      { label: 'Learnings', href: '#/' },
      { label: `Stage ${stage.number}`, href: `#/stage/${stage.number}` },
      { label: item.title },
    ]);

    if (!state.access) {
      return `
        ${crumbTrail}
        <h1 class="doc-title">${esc(item.title)}</h1>
        ${kind === 'topic' && item.learning_objectives ? `<p class="doc-lead">${esc(item.learning_objectives)}</p>` : ''}
        <div class="chip-row"><span class="chip">${KIND_LABEL[kind]}</span></div>
        ${lockedCard(`This ${KIND_LABEL[kind].toLowerCase()}`)}`;
    }

    const [pdfUrl] = await Promise.all([kind !== 'session' ? pdfLink(item.pdf_url) : null, loadItemDetails(kind, item)]);
    const hasPdf = Boolean(pdfUrl);

    const chips = `
      <div class="chip-row">
        <span class="chip">${KIND_LABEL[kind]}</span>
        ${Number(item.xp_value) > 0 ? `<span class="chip chip-xp">${ICONS.bolt}+${esc(item.xp_value)} XP</span>` : ''}
        ${statusChip(kind, item.id)}
        ${hasPdf ? `<a class="chip chip-link" href="${escAttr(pdfUrl)}" target="_blank" rel="noopener noreferrer">${ICONS.pdf}Download PDF</a>` : ''}
      </div>`;

    if (kind === 'session') {
      return `
        ${crumbTrail}
        <h1 class="doc-title">${esc(item.title)}</h1>
        ${chips}
        <div class="prose"><p>${multiline(item.content || 'Details will be shared soon.')}</p></div>
        <h2 class="doc-section-title" id="attendance">Attendance</h2>
        ${completionBox(kind, item, stage)}
        ${pagerFor(kind, item, stage)}`;
    }

    const lessonHtml = await fetchLessonHtml(contentUrlFor(item));
    let body;
    if (lessonHtml) {
      body = `<div class="prose" id="lesson-content">${lessonHtml}</div>`;
    } else if (hasPdf) {
      body = `<div class="prose"><h2>Study material</h2><p class="content-note">The web version of this lesson isn't available yet, so the PDF is shown below.</p>
        <iframe class="pdf-embed" src="${escAttr(pdfUrl)}" title="${escAttr(item.title)} (PDF)"></iframe></div>`;
    } else {
      body = '<p class="content-note">Study material for this lesson is coming soon.</p>';
    }

    const projectIntro =
      kind === 'project'
        ? `${item.requirements ? `<div class="callout callout-key"><div class="callout-title">Requirements</div><p>${multiline(item.requirements)}</p></div>` : ''}
           ${item.instructions ? `<div class="callout callout-note"><div class="callout-title">Instructions</div><p>${multiline(item.instructions)}</p></div>` : ''}`
        : '';

    if (kind === 'topic' && isReadingOnly(item)) {
      return `
      ${crumbTrail}
      <h1 class="doc-title">${esc(item.title)}</h1>
      ${item.learning_objectives ? `<p class="doc-lead">${esc(item.learning_objectives)}</p>` : ''}
      ${body}`;
    }

    return `
      ${crumbTrail}
      <h1 class="doc-title">${esc(item.title)}</h1>
      ${kind === 'topic' && item.learning_objectives ? `<p class="doc-lead">${esc(item.learning_objectives)}</p>` : ''}
      ${chips}
      ${projectIntro}
      ${body}
      <h2 class="doc-section-title" id="quiz">Quiz</h2>
      ${renderQuiz(item.quiz, kind, item.id)}
      <h2 class="doc-section-title" id="complete">${kind === 'topic' ? 'Mark as complete' : 'Submit'}</h2>
      ${completionBox(kind, item, stage)}
      ${pagerFor(kind, item, stage)}`;
  }

  /* ----------------------------------------------------------
     Router
     ---------------------------------------------------------- */

  function parseRoute() {
    const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean);
    if (!parts.length) return { kind: 'home' };
    const [kind, id] = parts;
    if (kind === 'stage' || kind === 'session' || kind === 'topic' || kind === 'project') return { kind, id };
    if (kind === 'group' && parts[2]) {
      try {
        const video = parts[3] === 'v' && parts[4] ? decodeURIComponent(parts[4]) : null;
        return { kind, id, name: decodeURIComponent(parts[2]), video };
      } catch (err) {
        return { kind: 'home' };
      }
    }
    return { kind: 'home' };
  }

  async function render({ keepScroll = false } = {}) {
    const token = ++routeToken;
    let route = parseRoute();
    const scrollY = window.scrollY;

    const grouped = route.kind === 'topic' ? findItem('topic', route.id) : null;
    if (grouped && isGrouped(grouped.item)) {
      const name = grouped.item.group_name.trim();
      const videos = await loadGroupVideos(grouped.stage, name).catch(() => []);
      if (token !== routeToken) return;
      const first = videos.find((v) => v.topic.id === grouped.item.id);
      history.replaceState(null, '', first ? videoHref(grouped.stage, name, first.id) : groupHref(grouped.stage, name));
      route = parseRoute();
    }

    if (!keepScroll) els.article.innerHTML = '<p class="docs-loading">Loading...</p>';

    let html;
    if (route.kind === 'home') html = renderHome();
    else if (route.kind === 'stage') html = renderStage(route.id);
    else if (route.kind === 'group') html = await renderGroup(route.id, route.name, route.video);
    else html = await renderLesson(route.kind, route.id);

    if (token !== routeToken) return; // a newer navigation superseded this one

    stopCourse();
    els.article.innerHTML = html;
    // The course player uses the full width (no "On this page" column).
    els.shell?.classList.toggle('is-wide', Boolean(els.article.querySelector('.course-player')));
    wireCoursePlayer(route);
    renderSidebar(route);
    wireQuizzes();
    wireCompletion();
    addCopyButtons();
    buildToc();

    if (keepScroll) window.scrollTo(0, scrollY);
    else {
      window.scrollTo(0, 0);
      els.main.focus({ preventScroll: true });
    }
    updateScrollState();
  }

  window.addEventListener('hashchange', () => {
    if (!routeInCourse(parseRoute())) render();
  });

  /* ----------------------------------------------------------
     Search (Ctrl K)
     ---------------------------------------------------------- */

  // Videos of topic groups, filled in the background after boot (for search).
  const searchVideos = [];

  function prefetchGroupVideos() {
    state.stages.forEach((stage) => {
      topicEntries(stage.topics)
        .filter((e) => e.group)
        .forEach((e) => {
          loadGroupVideos(stage, e.group)
            .then((videos) =>
              videos.forEach((v) =>
                searchVideos.push({
                  href: videoHref(stage, e.group, v.id),
                  title: v.title,
                  where: `Stage ${stage.number} · ${e.group} · Video ${v.index + 1}: ${v.topic.title}`,
                })
              )
            )
            .catch((err) => console.error('Failed to load course videos:', err.message));
        });
    });
  }

  function searchIndex() {
    return [
      ...state.stages.flatMap((stage) =>
        [...stageItems(stage), ...stage.topics.filter(isReadingOnly).map((item) => ({ kind: 'topic', item }))].map(({ kind, item }) => ({
          href: hrefFor(kind, item.id),
          title: item.title,
          where: `Stage ${stage.number} · ${KIND_LABEL[kind]}`,
        }))
      ),
      ...searchVideos,
    ];
  }

  let searchActive = -1;

  function runSearch() {
    const query = els.searchInput.value.trim().toLowerCase();
    searchActive = -1;
    if (!query) {
      els.searchResults.hidden = true;
      return;
    }
    const hits = searchIndex()
      .filter((entry) => entry.title.toLowerCase().includes(query) || entry.where.toLowerCase().includes(query))
      .slice(0, 12);
    els.searchResults.innerHTML = hits.length
      ? hits.map((h) => `<a class="docs-search-result" href="${escAttr(h.href)}">${esc(h.title)}<small>${esc(h.where)}</small></a>`).join('')
      : '<div class="docs-search-empty">No matching lessons.</div>';
    els.searchResults.hidden = false;
  }

  function closeSearch() {
    els.searchResults.hidden = true;
    els.searchInput.value = '';
  }

  els.searchInput.addEventListener('input', runSearch);
  els.searchInput.addEventListener('focus', runSearch);
  els.searchInput.addEventListener('keydown', (event) => {
    const results = [...els.searchResults.querySelectorAll('.docs-search-result')];
    if (event.key === 'Escape') {
      closeSearch();
      els.searchInput.blur();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      if (!results.length) return;
      event.preventDefault();
      searchActive = (searchActive + (event.key === 'ArrowDown' ? 1 : -1) + results.length) % results.length;
      results.forEach((r, i) => r.classList.toggle('is-active', i === searchActive));
      results[searchActive].scrollIntoView({ block: 'nearest' });
    } else if (event.key === 'Enter' && results.length) {
      event.preventDefault();
      location.hash = results[Math.max(searchActive, 0)].getAttribute('href');
      closeSearch();
      els.searchInput.blur();
    }
  });
  els.searchResults.addEventListener('click', (event) => {
    if (event.target.closest('a')) closeSearch();
  });
  document.addEventListener('click', (event) => {
    if (!event.target.closest('.docs-search')) els.searchResults.hidden = true;
  });
  document.addEventListener('keydown', (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
      event.preventDefault();
      els.searchInput.focus();
      els.searchInput.select();
    }
  });

  /* ----------------------------------------------------------
     Theme
     ---------------------------------------------------------- */

  function syncThemeToggle() {
    els.themeToggle.setAttribute('aria-checked', String(document.documentElement.dataset.theme === 'light'));
  }

  els.themeToggle.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    try {
      localStorage.setItem('rd-docs-theme', next);
    } catch (err) {
      /* storage unavailable: theme just won't persist */
    }
    syncThemeToggle();
  });
  syncThemeToggle();

  /* ----------------------------------------------------------
     Boot
     ---------------------------------------------------------- */

  async function init() {
    const user = await getCurrentUser();
    if (!user) return; // getCurrentUser() already redirected to login/register
    state.user = user;
    state.access = await getCourseAccess(user); // from js/auth.js

    try {
      await loadStages();
      await loadProgress();
    } catch (err) {
      console.error(err.message);
      els.nav.innerHTML = '';
      els.article.innerHTML = '<h1 class="doc-title">Something went wrong</h1><p class="doc-lead">We could not load the portal. Please refresh and try again.</p>';
      return;
    }

    const route = parseRoute();
    const current =
      route.kind === 'stage' || route.kind === 'group' ? state.stages.find((s) => s.number === Number(route.id)) : null;
    const owner =
      route.kind !== 'home' && route.kind !== 'stage' && route.kind !== 'group' ? findItem(route.kind, route.id) : null;
    const open = current || owner?.stage || state.stages[0];
    if (open) state.openStages.add(open.id);

    await render();
    if (state.access) prefetchGroupVideos();
  }

  init();
})();
