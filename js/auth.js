// Depends on js/supabase-client.js being loaded first (exposes global `supabaseClient`).

// Any Google account can log in. IIEST students (this domain) get the full
// Study Portal automatically; other accounts see the chapter list but the
// content is locked until they buy the course. The database decides access
// (public.has_full_access, supabase/migrations/030_...); isIiestEmail() is only
// used for wording and the registration form.
const IIEST_EMAIL_DOMAIN = 'students.iiests.ac.in';
const LOGIN_PAGE = '/pages/login.html';
const REGISTER_PAGE = '/pages/register.html';
const POST_LOGIN_REDIRECT = '/pages/dashboard.html'; // update if your post-login page is named/located differently

function isIiestEmail(email) {
  return typeof email === 'string' && email.toLowerCase().endsWith(`@${IIEST_EMAIL_DOMAIN}`);
}

// Whether the logged-in user has the full course (IIEST, bought, or veteran/admin).
// Falls back to the email domain if the database function is not there yet.
async function getCourseAccess(user) {
  const { data, error } = await supabaseClient.rpc('my_course_access');
  if (error) {
    console.warn('Could not check course access:', error.message);
    return isIiestEmail(user?.email);
  }
  return data === true;
}

async function login() {
  const { error } = await supabaseClient.auth.signInWithOAuth({
    provider: 'google',
    options: {
      redirectTo: `${window.location.origin}${POST_LOGIN_REDIRECT}`,
      queryParams: { prompt: 'select_account' }, // let people pick which Google account to use
    },
  });

  if (error) {
    console.error('Login failed:', error.message);
  }

  return { error };
}

async function logout() {
  const { error } = await supabaseClient.auth.signOut();

  if (error) {
    console.error('Logout failed:', error.message);
  }

  window.location.href = LOGIN_PAGE;

  return { error };
}

// Session-only check: confirms the visitor is logged in via Supabase Auth,
// but does NOT require a completed `users` profile row. Used by register.html
// itself, which must not redirect back to itself in a loop.
async function getSessionUser() {
  const {
    data: { session },
    error,
  } = await supabaseClient.auth.getSession();

  if (error) {
    console.error('Failed to get session:', error.message);
  }

  if (!session?.user) {
    window.location.href = LOGIN_PAGE;
    return null;
  }

  return session.user;
}

// Full check used by every gated page (dashboard, learning portal, stage
// pages, etc.): requires both a session AND a completed registration row
// in `users`. Redirects to login.html or register.html as appropriate.
// Returns the session user merged with their `users` row as `.profile`.
async function getCurrentUser() {
  const user = await getSessionUser();
  if (!user) return null;

  const { data: profile, error } = await supabaseClient
    .from('users')
    .select('*')
    .eq('id', user.id)
    .maybeSingle();

  if (error) {
    console.error('Failed to load user profile:', error.message);
    return null;
  }

  if (!profile) {
    window.location.href = REGISTER_PAGE;
    return null;
  }

  return { ...user, profile };
}
