// Google Chrome started as a plain process, with patchright attached over CDP
// afterwards (REAL_CHROME).
//
// Launched by patchright, even the branded Chrome with its extra switches
// removed failed GOG's Cloudflare Turnstile ("Verification failed"). The same
// Chrome started as a normal process, with patchright's own switch set but
// nothing attached, was not even challenged, and neither was it with
// patchright connected afterwards through connectOverCDP. That is also how the
// Remaster's nodriver works. The attached browser keeps the window's own size
// and gets no locale, timezone or viewport emulation; Chrome takes those from
// --lang and the container's TZ.

import { chromium } from 'patchright';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import path from 'node:path';
import { CHROME_PATH } from './android-chrome.js';

const PORT_FILE = 'DevToolsActivePort';
const START_TIMEOUT_MS = 30_000;
const EXIT_TIMEOUT_MS = 15_000;

/**
 * Start Google Chrome on `profileDir` and attach patchright to it.
 * `context.close()` disconnects and then stops Chrome gracefully, so it can
 * write cookies and session state to the profile before it exits.
 *
 * @param {string} profileDir
 * @param {object} [opts]  see startChrome().
 * @returns {Promise<{ browser: import('patchright').Browser, context: import('patchright').BrowserContext, page: import('patchright').Page }>}
 */
export async function launchAttachedChrome(profileDir, opts = {}) {
  const chrome = await startChrome(profileDir, opts);
  return chrome.attach();
}

/**
 * Start Google Chrome on `profileDir` with nothing attached. The returned
 * handle attaches patchright when asked, which lets a page pass a Cloudflare
 * check first: attached, patchright intercepts the requests of every target,
 * the challenge's own frame included, and Epic's "One more step" never clears
 * then, not even when clicked by hand. The Remaster's nodriver attaches no
 * such interception, and the same check passes there.
 *
 * @param {string} profileDir
 * @param {object} [opts]
 * @param {string[]} [opts.args]  extra Chrome switches.
 * @param {boolean} [opts.headless]
 * @param {string} [opts.startUrl]  the page Chrome opens on its own (default about:blank).
 * @returns {Promise<{ port: number, attach: () => Promise<{ browser: import('patchright').Browser, context: import('patchright').BrowserContext, page: import('patchright').Page }>, detach: () => Promise<void>, stop: () => Promise<void> }>}
 */
export async function startChrome(profileDir, { args = [], headless = false, startUrl = 'about:blank' } = {}) {
  ignoreClosedTargetRejections();
  const portFile = path.join(profileDir, PORT_FILE);
  rmSync(portFile, { force: true });
  const chrome = spawn(CHROME_PATH, [
    `--user-data-dir=${profileDir}`,
    '--remote-debugging-port=0', // Chrome picks a free port and writes it to DevToolsActivePort
    '--no-first-run',
    '--no-default-browser-check',
    // Same as patchright's launches, so the cookies it encrypted stay readable.
    '--password-store=basic',
    '--use-mock-keychain',
    // Also as patchright launched it: Chrome's sandbox can't start in the
    // container. No --disable-dev-shm-usage, which the runs that passed GOG's
    // Turnstile did not have; the compose file sets shm_size instead.
    '--no-sandbox',
    ...headless ? ['--headless=new'] : [],
    ...args,
    startUrl,
  ], { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  chrome.stderr.on('data', d => {
    stderr = (stderr + d).slice(-4000);
  });
  const exited = new Promise(resolve => chrome.once('exit', resolve));

  const stop = async () => {
    if (chrome.exitCode !== null || chrome.signalCode !== null) return;
    chrome.kill('SIGTERM');
    const timer = new Promise(resolve => setTimeout(resolve, EXIT_TIMEOUT_MS, 'timeout'));
    if (await Promise.race([exited, timer]) === 'timeout') {
      chrome.kill('SIGKILL');
      await exited;
    }
  };
  const failed = async e => {
    await stop();
    const tail = stderr.trim().split('\n').slice(-5).join('\n');
    return new Error(`Google Chrome did not start: ${e.message}${tail ? `\n${tail}` : ''}`);
  };

  let port;
  try {
    port = await waitForPort(portFile, chrome);
  } catch (e) {
    throw await failed(e);
  }

  let browser = null;
  const detach = async () => {
    if (!browser) return;
    const b = browser;
    browser = null;
    try {
      await b.close(); // for a connected browser this only disconnects
    } catch {
      // already disconnected
    }
  };
  const attach = async () => {
    await detach();
    try {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    } catch (e) {
      throw await failed(e);
    }
    const context = browser.contexts()[0];
    context.close = async () => {
      await detach();
      await stop();
    };
    const pages = context.pages();
    const page = pages.find(p => (/^https?:/).test(p.url())) || pages[0] || await context.newPage();
    return { browser, context, page };
  };
  return { port, attach, detach, stop };
}

// Chrome's own titles for Cloudflare's interstitial; Epic's branded one says
// "One more step" on the page and "Just a moment..." in the tab.
const CHALLENGE_TITLE = /^(just a moment|one more step|attention required|um momento|checking your browser)/i;
// While a page loads, /json/list reports its address (or nothing) as the title.
const LOADING_TITLE = /^$|^[\w.-]+\.[a-z]{2,}(\/\S*)?$/i;

/**
 * Wait, with nothing attached, until the pages of the Chrome on `port` are
 * past a Cloudflare check. Reads the titles from DevTools' HTTP target list,
 * which attaches no session. `onAsk` runs once when a check is still up after
 * `quietMs` (time to let it pass by itself).
 *
 * @param {number} port
 * @param {object} [opts]
 * @param {number} [opts.quietMs]
 * @param {number} [opts.timeoutMs]
 * @param {() => Promise<void>|void} [opts.onAsk]
 * @returns {Promise<{ cleared: boolean, challenged: boolean, waitedMs: number }>}
 */
export async function passChallengeDetached(port, { quietMs = 15_000, timeoutMs = 180_000, onAsk } = {}) {
  const started = Date.now();
  let challenged = false, asked = false, settled = 0;
  while (Date.now() - started < timeoutMs) {
    const pages = await listPages(port).catch(() => []);
    const page = pages.find(p => (/^https?:/).test(p.url)) || pages[0];
    const title = page?.title || '';
    if (CHALLENGE_TITLE.test(title)) {
      challenged = true;
      settled = 0;
      if (!asked && onAsk && Date.now() - started >= quietMs) {
        asked = true;
        await onAsk();
      }
    } else if (page && !LOADING_TITLE.test(title) && title !== page.url && ++settled >= 2) {
      return { cleared: true, challenged, waitedMs: Date.now() - started };
    }
    await new Promise(resolve => setTimeout(resolve, 2000));
  }
  return { cleared: false, challenged, waitedMs: Date.now() - started };
}

async function listPages(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(5000) });
  return (await res.json()).filter(t => t.type === 'page');
}

// Attached to a browser that is already running, patchright sets request
// interception on every target it finds, service workers included. When one
// closes in the middle (a site's service worker starting and stopping), the
// send rejects with "Protocol error (Network.setCacheDisabled): ... session
// closed" inside patchright, nothing awaits it, and Node ends the process: the
// panel restarted three times in a row on 2026-11-22 once gog.com had
// registered a service worker. A launchPersistentContext launch never hits
// this, because it attaches before any target exists. Only that error is
// ignored; anything else is reported and exits with code 1, as Node does.
let closedTargetGuard = false;
function ignoreClosedTargetRejections() {
  if (closedTargetGuard) return;
  closedTargetGuard = true;
  process.on('unhandledRejection', reason => {
    // patchright's ProtocolError sets no `name`; it carries the CDP method and type.
    if (reason?.type === 'closed' && typeof reason?.method === 'string') {
      console.warn(`Ignored ${reason.method || 'a CDP call'} on a browser target that had already closed.`);
      return;
    }
    console.error(reason);
    process.exit(1);
  });
}

async function waitForPort(portFile, chrome) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (chrome.exitCode !== null) throw new Error(`Chrome exited with code ${chrome.exitCode}`);
    if (existsSync(portFile)) {
      const port = Number(readFileSync(portFile, 'utf8').split('\n')[0]);
      if (port > 0) return port;
    }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`no ${PORT_FILE} after ${START_TIMEOUT_MS / 1000}s`);
}
