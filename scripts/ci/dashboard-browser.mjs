import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { chromium } from 'playwright';

/**
 * Serve only built assets and local fixtures. No registry or identity provider is contacted.
 */
const root = join(import.meta.dirname, '../../apps/web/dist/client');

/**
 * Isolated origin for browser navigation and form submissions.
 */
const origin = 'https://dashboard.example.test';

/**
 * Static navigation remains usable even if an interactive chunk fails to load.
 */
const shell = `<!doctype html><link rel="stylesheet" href="/registry.css">
<button data-jump>Find</button><dialog id="finder"><form method="dialog"><button>Close</button></form>
<nav><a href="/npm/tokens">npm / Tokens</a><a href="/docker/tokens">Docker / Tokens</a></nav></dialog>
<script type="module" src="/dashboard.js"></script>`;

/**
 * The same marked controls that a Worker renders before progressive enhancement.
 */
const controls = `<form class="edit" data-action="changeRole">
<fieldset data-picker><legend>Role</legend>
<label><input required checked type="radio" name="role" value="member"><span>Member</span></label>
<label><input required type="radio" name="role" value="owner"><span>Owner</span></label>
</fieldset><button type="submit">Save</button><output role="alert"></output></form>
<div id="image-editor"></div><code data-command="docker push team/api:latest">docker push team/api:latest</code>`;

/**
 * Count distinct JS responses actually requested, including shared chunks. Budgets are KiB gzip.
 */
function checkSize(files, label, limit) {
  const size = Array.from(files.values()).reduce((sum, length) => sum + length, 0) / 1024;
  process.stdout.write(label + ' ' + size.toFixed(2) + ' KiB gzip\n');
  assert.ok(size > 0 && size <= limit, label + ' exceeded ' + limit + ' KiB or never loaded');
}

/**
 * Exercise the production browser entry, keeping scripts and form responses on this origin.
 */
async function exercise(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(5000);
  const files = new Map();
  const errors = [];
  let posted;
  let offline = false;
  page.on('pageerror', (error) => errors.push(error.message));
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (url.origin !== origin) {
      return route.abort();
    }

    if (route.request().method() === 'POST') {
      posted = route.request().postData();
      return route.fulfill({
        status: 422,
        contentType: 'text/html',
        body: '<p role="alert">Choose another role</p>',
      });
    }

    if (
      path === '/registry.css' ||
      path === '/dashboard.js' ||
      /^\/assets\/[\w.-]+\.js$/u.test(path)
    ) {
      if (offline && path.startsWith('/assets/')) {
        return route.abort();
      }

      const body = readFileSync(join(root, path));
      const script = path.endsWith('.js');
      if (script) {
        files.set(path, gzipSync(body).length);
      }

      return route.fulfill({ contentType: script ? 'text/javascript' : 'text/css', body });
    }

    return route.fulfill({
      contentType: 'text/html',
      body: shell + (path === '/edit' ? controls : ''),
    });
  });
  await page.goto(origin);
  checkSize(files, 'Initial dashboard', 5);
  await page.keyboard.press('Control+k');
  const search = page.getByRole('searchbox');
  await search.fill('docker tokens');
  await page.getByRole('link', { name: 'npm / Tokens' }).waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('link').count(), 1);
  checkSize(files, 'Dashboard with finder', 85);
  await page.keyboard.press('Escape');
  await page.locator('[data-jump]').click();
  assert.equal(await search.inputValue(), 'docker tokens');
  await search.press('Enter');
  await page.waitForURL(origin + '/docker/tokens');
  files.clear();
  await page.goto(origin + '/edit');
  await page.getByRole('combobox').click();
  await page.getByRole('option', { name: 'Owner' }).click();
  await page.getByText('Save', { exact: true }).click();
  await page.getByText('Choose another role').waitFor();
  assert.equal(posted, 'role=owner');
  const image = page.getByLabel('Local image and tag');
  await image.fill('team/web:v2');
  await page.getByText('Update commands').click();
  await page.getByText('docker push team/web:v2').waitFor();
  checkSize(files, 'Dashboard with select and image editor', 110);
  offline = true;
  await page.reload();
  await page.locator('[data-jump]').click();
  await page.getByRole('link', { name: 'npm / Tokens' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('radio', { name: 'Member' }).isChecked(), true);
  assert.deepEqual(errors, []);
}

/**
 * Checks the built dashboard scripts in Chromium. Uses a fresh browser so no cached responses can
 * mask a bundle regression.
 */
export async function checkDashboardInteractions() {
  const browser = await chromium.launch();
  try {
    await exercise(browser);
  } finally {
    await browser.close();
  }
}
