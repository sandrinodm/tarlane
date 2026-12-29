import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { chromium } from 'playwright';

import { deriveSecretKey } from '../../apps/web/src/server/auth/keys.server.ts';
import { signSessionData } from '../../apps/web/src/server/auth/session.server.ts';

/**
 * Create a disposable admin session in the local Worker using the dashboard's normal cookie
 * serializer. No external identity provider or network is needed.
 */
export async function dashboardFixture(secret) {
  const sessionId = randomBytes(32).toString('base64url');
  const digest = createHash('sha256').update(sessionId).digest('hex');
  const value = await signSessionData(
    { sessionId },
    await deriveSecretKey(secret, 'session-cookie', 'HMAC'),
  );
  const sql = `INSERT INTO users (id, email, role) VALUES ('usr_browser', 'admin@example.test', 'admin');
    INSERT INTO user_sessions (id, user_id, session_id, idle_expires_at, absolute_expires_at)
    VALUES ('ses_browser', 'usr_browser', '${digest}', unixepoch()+600, unixepoch()+600);`;
  return { sql, exercise: (base) => exerciseDashboard(base, value) };
}

/**
 * Drive real server-rendered pages, persist an allowlist change and confirm that signing out
 * invalidates the session even with the previous cookie. Returns what was verified.
 */
async function exerciseDashboard(base, value) {
  // The boot check owns SIGINT and SIGTERM: Playwright's SIGINT handler would exit before wrangler
  // has stopped. Playwright still closes the browser when the process exits.
  const browser = await chromium.launch({ handleSIGINT: false, handleSIGTERM: false });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(10_000);
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === base ? route.continue() : route.abort(),
    );
    const cookie = {
      // Chromium validates __Host- cookies against an HTTPS source URL.
      // The loopback origin also permits Secure cookies during local tests.
      url: 'https://' + new URL(base).host + '/',
      name: '__Host-tarlane_auth',
      value,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    };
    await page.context().addCookies([cookie]);
    await page.goto(base + '/users');
    await page.getByText('Invite a user', { exact: true }).click();
    await page
      .locator('form[data-action="createUser"] input[name="email"]')
      .fill('new@example.test');
    await page.getByRole('button', { name: 'Allow sign-in' }).click();
    const member = page.getByRole('link', { name: 'new@example.test' });
    await member.waitFor();
    await page.reload();
    await member.waitFor();
    await page.goto(base + '/login-providers');
    await page.getByRole('heading', { name: 'Login providers', exact: true }).waitFor();
    await page.locator('summary[aria-label="Account"]').click();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.waitForURL(base + '/login');
    await page.context().addCookies([cookie]);
    await page.goto(base + '/users');
    assert.equal(new URL(page.url()).pathname, '/login');
    assert.deepEqual(errors, []);
    return 'admin session, user creation and logout';
  } finally {
    await browser.close();
  }
}
