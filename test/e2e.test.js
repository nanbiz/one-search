import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createServer } from 'node:http';
import { inflateSync } from 'node:zlib';
import { after, afterEach, before, describe, test as nodeTest } from 'node:test';

// E2E_SHARD=i/n runs every nth test from the ith on and skips the rest, so
// n runs side by side share the suite.
const [shardIndex, shardCount] = (process.env.E2E_SHARD ?? '0/1').split('/').map(Number);
let testOrdinal = 0;
function test(name, ...rest) {
  const mine = testOrdinal++ % shardCount === shardIndex;
  return mine ? nodeTest(name, ...rest) : nodeTest.skip(name, ...rest);
}
import { fileURLToPath } from 'node:url';
import fc from 'fast-check';
import { createSandbox, findBrowserExecutable, launchBrowser, waitFor } from './browser.js';

const extensionPath = dirname(dirname(fileURLToPath(import.meta.url)));
const executable = findBrowserExecutable();
const skip = executable ? false : 'no browser: set CHROME_PATH or put chromium on PATH';

// Helium keeps the pinned tabs of every window alike itself;
// ONE_SEARCH_HELIUM_PINS=1 runs the suite with that on.
const browserSharesPins = process.env.ONE_SEARCH_HELIUM_PINS === '1';
const unshared = browserSharesPins ? 'the browser adds pinned tabs of its own' : false;

// Starting a browser and its extension worker takes several seconds on a busy
// machine.
const STARTUP_TIMEOUT_MS = 30_000;

// The pages opened in the tests: every path is a page titled after itself.
// What the extension sent to Sentry, each an envelope's event.
const sentryEvents = [];
const server = createServer((request, response) => {
  const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname.slice(1));
  if (/^api\/\d+\/envelope\/$/.test(name) && request.method === 'POST') {
    let body = '';
    request.on('data', (chunk) => { body += chunk; });
    request.on('end', () => {
      sentryEvents.push(JSON.parse(body.split('\n')[2]));
      response.writeHead(200, { 'access-control-allow-origin': '*' });
      response.end('{}');
    });
    return;
  }
  // A site behind a login, as a GitHub Enterprise Server: the page sets the
  // session and declares its search, whose description only the session
  // gets, anyone else being answered with the login page.
  if (name === 'gated') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': 'session=1; Path=/' });
    response.end('<!doctype html><title>gated</title><link rel="search" type="application/opensearchdescription+xml" href="/gated.xml"><h1>gated</h1>');
    return;
  }
  if (name === 'gated.xml') {
    const signedIn = /(^|;\s*)session=1/.test(request.headers.cookie ?? '');
    response.writeHead(200, { 'content-type': signedIn ? 'application/opensearchdescription+xml' : 'text/html; charset=utf-8' });
    response.end(signedIn
      ? `<OpenSearchDescription xmlns="http://a9.com/-/spec/opensearch/1.1/"><ShortName>gated</ShortName><Url type="text/html" method="get" template="http://${request.headers.host}/find?q={searchTerms}&amp;ref=opensearch"/></OpenSearchDescription>`
      : '<!doctype html><title>Sign in</title><form>login</form>');
    return;
  }
  // An application that shows its box some time after loading, replaces it
  // once and empties it, as one taking over a page the server drew does; and
  // ones whose page has no box or asks for a password.
  if (name === 'ask' || name === 'full') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end(`<!doctype html><title>${name}</title><div id="app"></div><script>
      const draw = () => { app.innerHTML = '<div role="textbox" contenteditable="true" style="width:400px;height:60px;border:1px solid">${name === 'full' ? 'a draft' : ''}</div>'; };
      setTimeout(draw, 800); setTimeout(() => { if ('${name}' === 'ask') draw(); }, 1600);
      window.sent = []; addEventListener('keydown', (event) => { const box = document.querySelector('[role=textbox]'); if (event.key === 'Enter' && box) { event.preventDefault(); window.sent.push(box.innerText.trim()); box.textContent = ''; } });
    </script>`);
    return;
  }
  if (name === 'signin') {
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    response.end('<!doctype html><title>signin</title><textarea style="width:300px;height:60px"></textarea><input type="password" style="width:200px;height:30px">');
    return;
  }
  response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  response.end(`<!doctype html><title>${name}</title><h1>${name}</h1>`);
});
let origin;
before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
// A browser process that outlives its kill, as Vivaldi's can, holds a
// keep-alive connection open, which would keep the server and so the test run
// from ending.
after(() => {
  server.closeAllConnections();
  server.close();
  // Whatever still holds the process open once every test has ended, which
  // scripts/test-e2e.sh then ends with --test-force-exit.
  setTimeout(() => {
    const open = process.getActiveResourcesInfo().filter((name) => name !== 'TTYWrap');
    if (open.length > 0) console.log(`# still open after the tests: ${open.join(', ')}`);
  }, 2000).unref();
});

const pageUrl = (name) => `${origin}/${name}`;

// Runs one browser, on a fresh profile unless a sandbox is handed back in for
// a restart. Developer mode is on so the unpacked extension survives
// chrome.runtime.reload(). On restart the profile reopens its last session
// when restoreSession is set and otherwise follows Chromium's default of
// opening a New Tab page.
async function start({ restoreSession = false, sandbox, extension = extensionPath, keepSetup = false, language, zoomLevel, scale } = {}) {
  const fresh = !sandbox;
  if (fresh) {
    sandbox = await createSandbox();
    await mkdir(join(sandbox.profile, 'Default'), { recursive: true });
    await writeFile(join(sandbox.profile, 'Default', 'Preferences'), JSON.stringify({
      extensions: { ui: { developer_mode: true } },
      session: { restore_on_startup: restoreSession ? 1 : 5 },
      // Brave asks before closing a window with several tabs and Edge before
      // closing one with pinned tabs, which holds up chrome.windows.remove
      // until someone answers.
      brave: { enable_window_closing_confirm: false },
      browser: { edge_show_warn_before_closing_window_with_pinned_tabs_prompt: false },
      helium: { browser: { persistent_pins: browserSharesPins } },
      ...(zoomLevel === undefined ? {} : { partition: { default_zoom_level: { x: zoomLevel } } }),
    }));
  }
  let browser;
  try {
    browser = await launchBrowser({ executable, sandbox, extensionPath: extension, language, scale });
    const worker = extension === extensionPath
      ? await readyWorker(browser)
      : await browser.extensionWorker();
    if (extension === extensionPath && fresh && !keepSetup) await closeSetup(worker);
    return { sandbox, browser, worker };
  } catch (error) {
    await browser?.kill();
    if (fresh) await sandbox.remove();
    throw error;
  }
}

// Vivaldi takes chrome.tabs.group without error and leaves the tab outside
// any group; elsewhere a tab left ungrouped is a failure of the test.
async function groupingIgnored(worker, tabId) {
  await new Promise((resolve) => setTimeout(resolve, 300));
  const ungrouped = await worker.run(async (id) => (await chrome.tabs.get(id)).groupId === -1, tabId);
  if (ungrouped && !/vivaldi/i.test(executable ?? '')) assert.fail('the tab was not grouped');
  return ungrouped;
}

// The page the extension opens once after installation, closed so the
// windows hold only what a test opens.
async function closeSetup(worker) {
  await waitFor(() => worker.run(async () => (await chrome.storage.local.get('setupPending')).setupPending === false),
    { timeout: STARTUP_TIMEOUT_MS });
  await worker.run(async () => {
    const page = chrome.runtime.getURL('src/welcome.html');
    const tabs = (await chrome.tabs.query({})).filter((tab) => (tab.pendingUrl || tab.url).startsWith(page));
    if (tabs.length > 0) await chrome.tabs.remove(tabs.map((tab) => tab.id));
  });
}

// The extension's worker. After a reload the previous worker is gone, so a
// failing context is looked up afresh.
function readyWorker(browser) {
  return waitFor(async () => {
    try {
      const worker = await browser.extensionWorker();
      return await worker.run(() => chrome.runtime.getManifest() !== undefined) && worker;
    } catch {
      return false;
    }
  }, { timeout: STARTUP_TIMEOUT_MS });
}

let current;
afterEach(async () => {
  await current?.browser.kill();
  await current?.sandbox.remove();
  current = undefined;
});

async function open(options) {
  current = await start(options);
  return current;
}

// Quits the browser the way the user does and starts it again on the same
// profile.
async function restart(options) {
  await current.browser.quit();
  current = await start({ ...options, sandbox: current.sandbox });
  return current;
}

function createWindow(worker, name, options = {}) {
  return worker.run(async (url, options) => (await chrome.windows.create({ url, focused: true, ...options })).id,
    pageUrl(name), options);
}

// Vivaldi ignores the pinned property of chrome.tabs.create, so a tab to be
// pinned is pinned once open, as the user pins one.
function openTab(worker, windowId, name, { pinned = false, ...properties } = {}) {
  return worker.run(async (windowId, url, pinned, properties) => {
    const tab = await chrome.tabs.create({ windowId, url, ...properties });
    if (pinned) await chrome.tabs.update(tab.id, { pinned: true });
    return tab.id;
  }, windowId, pageUrl(name), pinned, properties);
}

async function waitForTitle(worker, tabId, title) {
  await waitFor(() => worker.run(async (id, title) => (await chrome.tabs.get(id)).title === title, tabId, title)).catch(async (error) => {
    const tabs = await worker.run(async () => (await chrome.tabs.query({})).map((tab) => [tab.id, tab.windowId, tab.title, tab.pendingUrl || tab.url, tab.status, tab.active, tab.pinned]));
    throw new Error(`${error.message}\ntab ${tabId}, tabs: ${JSON.stringify(tabs)}`);
  });
}

// Two normal windows, the first with the pinned tabs 'a' and 'b'.
async function twoWindowsWithPins(worker) {
  const windows = [await createWindow(worker, 'A'), await createWindow(worker, 'B')];
  const a = await openTab(worker, windows[0], 'a', { pinned: true, active: false });
  await waitForTitle(worker, a, 'a');
  const b = await openTab(worker, windows[0], 'b', { pinned: true, active: false });
  await waitForTitle(worker, b, 'b');
  return { windows, a, b };
}

function focus(worker, windowId) {
  return worker.run((id) => chrome.windows.update(id, { focused: true }), windowId);
}

describe('pinned tabs and the switch', { skip, concurrency: 1 }, () => {
  test('pinned tabs are left alone: pinning and a new window change no other tab', { skip: unshared }, async () => {
    const { worker } = await open();
    const A = await createWindow(worker, 'A');
    const a = await openTab(worker, A, 'a', { pinned: true, active: false });
    await waitForTitle(worker, a, 'a');
    const B = await createWindow(worker, 'B');
    await new Promise((resolve) => setTimeout(resolve, 2000));
    const own = (tabs) => tabs.filter((tab) => tab.pinned && tab.id !== a).length;
    assert.equal(own(await tabsIn(worker, A)) + own(await tabsIn(worker, B)), 0);
  });

  test('switched off a New Tab page stays the browser\'s own; switched on it becomes the overlay', async () => {
    const { worker } = await open();
    const A = await createWindow(worker, 'A');
    // The switch sits in the button's right-click menu; updating an entry
    // fails where there is none.
    await worker.run(() => chrome.contextMenus.update('on', {}));
    await worker.run(() => chrome.storage.local.set({ off: true }));
    await waitFor(() => worker.run(async () => (await chrome.action.getTitle({})).endsWith(' is off')));
    const newTab = () => worker.run(async (windowId) => (await chrome.tabs.create({ windowId, url: 'chrome://newtab/' })).id, A);
    const urlOf = (id) => worker.run(async (tabId) => { const tab = await chrome.tabs.get(tabId); return tab.pendingUrl || tab.url; }, id);
    const left = await newTab();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.doesNotMatch(await urlOf(left), /overlay\.html/);
    await worker.run(() => chrome.storage.local.set({ off: false }));
    await waitFor(() => worker.run(async () => !(await chrome.action.getTitle({})).endsWith(' is off')));
    await newTab();
    await waitFor(async () => (await tabsIn(worker, A)).some((tab) => tab.url.includes('/src/overlay.html?mode=tab')));
  });
});

// The overlay frame over the page in the window, once it has started.
async function overlayFrame(browser) {
  const target = await waitFor(async () => (await browser.targets()).find(
    (info) => info.type === 'iframe' && info.url.includes('/src/overlay.html'),
  )).catch(async (error) => {
    const targets = (await browser.targets()).filter((info) => info.type === 'page' || info.type === 'iframe')
      .map((info) => `${info.type} ${info.url.slice(0, 90)}`);
    const fallback = await current.worker.run(async () => (await chrome.storage.session.get('overlayFallback')).overlayFallback ?? null);
    throw new Error(`${error.message}\nfallback: ${JSON.stringify(fallback)}\ntargets: ${JSON.stringify(targets)}`);
  });
  const frame = await focusedContext(() => browser.attach(target.targetId), async () => {
    const again = (await browser.targets()).find((info) => info.type === 'iframe' && info.url.includes('/src/overlay.html'));
    return again && browser.attach(again.targetId);
  });
  // The box opens once the page has shown the frame and given it the
  // keyboard; text sent to the frame before then reaches no field.
  await waitFor(() => frame.run(() => document.documentElement.dataset.shown === '1' && document.activeElement?.id === 'query' && !document.getElementById('box').classList.contains('opening')));
  return frame;
}

// A context with focus emulated in it. Vivaldi now and then replaces a page's
// or frame's target just as it is attached to, which leaves the session
// without a target; the target that took its place is attached to instead.
async function focusedContext(attach, reattach) {
  let context = await attach();
  for (let attempt = 1; ; attempt++) {
    try {
      await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, context.sessionId);
      return context;
    } catch (error) {
      if (attempt === 3 || !/Session with given id not found/.test(error.message)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 300));
      context = await reattach() ?? context;
    }
  }
}

// Presses the extension's shortcut, Ctrl+Shift+Space, on the page.
async function pressShortcut(context) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    current.browser.connection.send('Input.dispatchKeyEvent', {
      type, key: ' ', code: 'Space', modifiers: 2 | 8, windowsVirtualKeyCode: 32, nativeVirtualKeyCode: 32,
    }, context.sessionId).catch(() => {});
  }
}

function pressCtrlT(context) {
  for (const type of ['rawKeyDown', 'keyUp']) {
    current.browser.connection.send('Input.dispatchKeyEvent', {
      type, key: 't', code: 'KeyT', modifiers: 2, windowsVirtualKeyCode: 84, nativeVirtualKeyCode: 84,
    }, context.sessionId).catch(() => {});
  }
}

function overlayOpen(browser) {
  return browser.targets().then((targets) => targets.some((info) => info.url.includes('/src/overlay.html')));
}

// Opens the overlay with the extension's shortcut, pressed on the page. A
// press right after the page loaded is now and then dropped, so a press that
// opens nothing is repeated.
// Vivaldi from its own repository grants the shortcut no access to the page
// on the CI runner, so the overlay opens as a tab of its own there; a test of
// the overlay over a page then has nothing to test.
class NoOverlayInPage extends Error {}

// A shortcut press on the CI runners is now and then dropped several times in
// a row.
const SHORTCUT_TRIES = 5;

function overlayTest(name, fn) {
  test(name, async (context) => {
    try {
      await fn(context);
    } catch (error) {
      if (!(error instanceof NoOverlayInPage)) throw error;
      context.skip(error.message);
    }
  });
}

// Presses the overlay's shortcut over the page and holds the overlay's frame
// at its start, so keys can reach the page while the overlay is in it but not
// yet ready, however fast the machine. Resolves with the frame's session to
// let go of, or null where the shortcut gave no access to the page.
async function shortcutWithFrameHeld(page) {
  let paused;
  const frameStarted = new Promise((resolve) => {
    const stop = current.browser.connection.onEvent((message) => {
      if (message.method !== 'Target.attachedToTarget' || message.sessionId !== page.sessionId) return;
      // The frame's address is not known yet when it attaches; the page has
      // no frame of its own.
      if (message.params.targetInfo.type !== 'iframe') return;
      paused = message.params.sessionId;
      stop();
      resolve();
    });
  });
  await current.browser.connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, page.sessionId);
  pressShortcut(page);
  const started = await Promise.race([frameStarted.then(() => true), new Promise((resolve) => setTimeout(resolve, 8_000, false))]);
  if (!started) return null;
  // Vivaldi loses keys sent within a moment of its shortcut before any script
  // of the page sees them, even with the overlay's listeners in place; the
  // frame stays held meanwhile, so what is typed after still meets an
  // overlay that is not ready.
  await waitFor(() => page.run(() => document.getElementById('one-search-overlay')?.open === true));
  await new Promise((resolve) => setTimeout(resolve, 500));
  return paused;
}

// The bar the page draws before the overlay's frame has loaded, read through
// its closed shadow root: where its box is, its text, and the part of the
// text shown selected.
async function shellBarOf(page) {
  const { root } = await current.browser.connection.send('DOM.getDocument', { depth: -1, pierce: true }, page.sessionId);
  const find = (node) => {
    if (node.attributes?.includes('class') && node.attributes[node.attributes.indexOf('class') + 1] === 'box') return node;
    for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
      const found = find(child);
      if (found) return found;
    }
    return null;
  };
  const box = find(root);
  if (!box) return null;
  const { model } = await current.browser.connection.send('DOM.getBoxModel', { backendNodeId: box.backendNodeId }, page.sessionId);
  const read = await current.browser.connection.send('DOM.resolveNode', { backendNodeId: box.backendNodeId }, page.sessionId)
    .then(({ object }) => current.browser.connection.send('Runtime.callFunctionOn', {
      objectId: object.objectId,
      functionDeclaration: 'function () { const kept = this.querySelector(".kept"); return { text: this.textContent, selected: kept ? kept.textContent : null, selectedColor: kept ? getComputedStyle(kept).backgroundColor : null }; }',
      returnByValue: true,
    }, page.sessionId));
  const [x, y, right] = model.border;
  return { x: Math.round(x), y: Math.round(y), width: Math.round(right - x), ...read.result.value };
}

// The overlay's opening, frame by frame: its animations run at a tenth of
// their speed, so however fast the machine and whatever redraws the list
// meanwhile, the panel's surface, every row and offer (place, opacity, icon)
// are measured many times along the way, each at the time the surface's own
// animation has reached.
async function openingTimeline(browser, page, until) {
  const { connection } = current.browser;
  const paused = await shortcutWithFrameHeld(page);
  if (!paused) return null;
  await connection.send('Animation.enable', {}, paused);
  await connection.send('Animation.setPlaybackRate', { playbackRate: 0.1 }, paused);
  await connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
  const frame = await overlayFrame(browser);
  const samples = [];
  for (;;) {
    const sample = await frame.run(() => {
      const surface = document.getElementById('sheet');
      // The opening's animations started together; the one running longest
      // tells how far it has got.
      const times = document.getAnimations().map((animation) => animation.currentTime).filter((time) => time !== null);
      const parts = [...document.querySelectorAll('#results .row, .offer:not([hidden])')].map((element) => {
        const { top, bottom } = element.getBoundingClientRect();
        const icon = element.querySelector('img');
        return { top, bottom, opacity: Number(getComputedStyle(element).opacity), icon: icon ? icon.complete && icon.naturalWidth > 0 : null };
      });
      // The surface shows down to where its clip lets it.
      const clipped = /^inset\(([-\d.]+)px(?: ([-\d.]+)px)?(?: ([-\d.]+)px)?/.exec(getComputedStyle(surface).clipPath);
      const below = clipped ? Number(clipped[3] ?? clipped[1]) : 0;
      return { time: times.length ? Math.round(Math.max(...times)) : null, sheetBottom: surface.getBoundingClientRect().bottom - below, parts };
    });
    samples.push(sample);
    // Once every animation has ended the box is open.
    if (sample.time === null || sample.time >= until) break;
  }
  await connection.send('Animation.setPlaybackRate', { playbackRate: 1 }, paused);
  return { frame, samples };
}

// The pixels of a PNG, for reading the frames a screencast gives.
function decodePng(buffer) {
  let at = 8;
  let width;
  let height;
  let channels;
  const data = [];
  while (at < buffer.length) {
    const length = buffer.readUInt32BE(at);
    const type = buffer.toString('ascii', at + 4, at + 8);
    const body = buffer.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      channels = { 2: 3, 6: 4 }[body[9]];
      if (body[8] !== 8 || !channels || body[12] !== 0) throw new Error(`a PNG of 8 bit RGB or RGBA, not interlaced, expected: ${[...body.subarray(8, 13)]}`);
    } else if (type === 'IDAT') {
      data.push(body);
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * channels;
  const pixels = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? pixels[y * stride + x - channels] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + x] : 0;
      const upLeft = x >= channels && y > 0 ? pixels[(y - 1) * stride + x - channels] : 0;
      let value = line[x];
      if (filter === 1) value += left;
      else if (filter === 2) value += up;
      else if (filter === 3) value += (left + up) >> 1;
      else if (filter === 4) {
        const estimate = left + up - upLeft;
        const [a, b, c] = [Math.abs(estimate - left), Math.abs(estimate - up), Math.abs(estimate - upLeft)];
        value += a <= b && a <= c ? left : b <= c ? up : upLeft;
      }
      pixels[y * stride + x] = value & 255;
    }
  }
  return { width, height, at: (x, y) => [...pixels.subarray((y * width + x) * channels, (y * width + x) * channels + 3)] };
}

// The page under the overlay in a colour nothing of the overlay has, and the
// overlay's surface in another, so each pixel of a frame tells what it shows:
// the page, the surface, or what the overlay draws on its surface.
const FILM_PAGE = 'rgb(0 200 0)';
const FILM_SURFACE = 'rgb(255 0 255)';
const isPage = ([r, g, b]) => g > 30 && r < 25 && b < 25;
// The frame's surface, or that of the bar the page draws, light or dark.
const near = (pixel, colour) => pixel.every((value, index) => Math.abs(value - colour[index]) <= 6);
const isSurface = (pixel) => (pixel[0] > 200 && pixel[2] > 200 && pixel[1] < 60) || near(pixel, [250, 250, 250]) || near(pixel, [31, 31, 35]);

// The overlay's opening as the screen shows it: the page's frames, as the
// browser composites them with the overlay's frame in them, from the press of
// the shortcut until the box has long been open. The overlay's frame may run
// on a slower processor, as on a machine busy with other work, which the
// browser's compositor does not share.
async function filmOpening(browser, page, { slowdown = 1, film = 3000 } = {}) {
  const { connection } = current.browser;
  await page.run((colour) => {
    const cover = document.createElement('div');
    cover.style.cssText = `position:fixed;inset:0;z-index:2147483646;background:${colour}`;
    document.documentElement.append(cover);
  }, FILM_PAGE);
  const frames = [];
  const stopFrames = connection.onEvent((message) => {
    if (message.method !== 'Page.screencastFrame' || message.sessionId !== page.sessionId) return;
    frames.push({ data: message.params.data, metadata: message.params.metadata });
    connection.send('Page.screencastFrameAck', { sessionId: message.params.sessionId }, page.sessionId).catch(() => {});
  });
  // The overlay's frame starts held, gets its surface's colour and its
  // processor's speed, and goes on at once.
  const stopAttach = connection.onEvent((message) => {
    if (message.method !== 'Target.attachedToTarget' || message.sessionId !== page.sessionId) return;
    const { sessionId } = message.params;
    if (message.params.targetInfo.type !== 'iframe') {
      connection.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
      return;
    }
    stopAttach();
    (async () => {
      await connection.send('Page.enable', {}, sessionId).catch(() => {});
      await connection.send('Page.addScriptToEvaluateOnNewDocument', {
        source: `document.addEventListener('DOMContentLoaded', () => { const style = document.createElement('style'); style.textContent = '#sheet { background: ${FILM_SURFACE} !important; }'; document.head.append(style); });`,
      }, sessionId).catch(() => {});
      if (slowdown > 1) await connection.send('Emulation.setCPUThrottlingRate', { rate: slowdown }, sessionId).catch(() => {});
      await connection.send('Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    })();
  });
  await connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, page.sessionId);
  await connection.send('Page.startScreencast', { format: 'png', everyNthFrame: 1, maxWidth: 640, maxHeight: 480 }, page.sessionId);
  // The screencast sends a first frame of the page as it is.
  await waitFor(() => frames.length > 0);
  await new Promise((resolve) => setTimeout(resolve, 200));
  // A press the CI runners give no access to the page opens the overlay as
  // a tab instead; that try goes, and the shortcut is pressed again.
  let pressed;
  for (let attempt = 1; ; attempt++) {
    pressed = Date.now();
    pressShortcut(page);
    const kind = await waitFor(async () => {
      const targets = await browser.targets();
      if (targets.some((info) => info.type === 'iframe' && info.url.includes('/src/overlay.html'))) return 'page';
      if (targets.some((info) => info.url.includes('/src/overlay.html?mode=tab'))) return 'tab';
      return null;
    }, { timeout: 8_000 }).catch(() => null);
    if (kind === 'page') break;
    if (attempt === SHORTCUT_TRIES) throw new Error(`the shortcut was given no access to the page in ${SHORTCUT_TRIES} tries`);
    for (const info of (await browser.targets()).filter((target) => target.url.includes('/src/overlay.html?mode=tab'))) {
      await connection.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
    }
    await waitFor(async () => !(await overlayOpen(browser)));
    await connection.send('Page.bringToFront', {}, page.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 300));
  }
  await new Promise((resolve) => setTimeout(resolve, Math.max(0, film - (Date.now() - pressed))));
  await connection.send('Page.stopScreencast', {}, page.sessionId);
  stopFrames();
  stopAttach();
  await connection.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: true }, page.sessionId);
  const frame = await overlayFrame(browser);
  const box = await frame.run(() => {
    const { left, right, top, bottom } = document.getElementById('box').getBoundingClientRect();
    const bar = document.getElementById('bar').getBoundingClientRect();
    return { left, right, top, bottom, barBottom: bar.bottom };
  });
  const shownAt = Number(await page.run(() => document.getElementById('one-search-overlay')?.dataset.shownAt)) - pressed;
  const revealedAt = Number(await page.run(() => document.getElementById('one-search-overlay')?.dataset.revealedAt ?? NaN)) - pressed;
  if (process.env.ONE_SEARCH_FILM_DIR) {
    for (const { data, metadata } of frames) {
      await writeFile(join(process.env.ONE_SEARCH_FILM_DIR, `${String(Math.round(metadata.timestamp * 1000 - pressed)).padStart(5, '0')}.png`), Buffer.from(data, 'base64'));
    }
  }
  return { frame, box, pressed, shownAt, revealedAt, frames: frames.map(({ data, metadata }) => ({ image: decodePng(Buffer.from(data, 'base64')), metadata })) };
}

// What each frame of a film shows, read off its pixels alone: whether the
// page is still there around the overlay, where the bar's top edge lies,
// how far down the surface reaches, and what the overlay draws past it.
function readFilm({ box, pressed, frames }) {
  return frames.map(({ image, metadata }) => {
    const scale = image.width / metadata.deviceWidth;
    const px = (value) => Math.round(value * scale);
    const [left, right] = [px(box.left) + 2, px(box.right) - 3];
    const middle = px((box.left + box.right) / 2);
    let top = null;
    for (let y = 0; y < image.height && top === null; y++) if (!isPage(image.at(middle, y))) top = y;
    // The left edge at the bar's middle height, where no corner rounds it.
    let leftEdge = null;
    if (top !== null) {
      const y = top + Math.round((px(box.barBottom) - px(box.top)) / 2);
      for (let x = 0; x < middle && leftEdge === null; x++) if (!isPage(image.at(x, y))) leftEdge = x;
    }
    // The page as the backdrop shows it, and how far down a shadow darkens it.
    const pageGreen = image.at(2, image.height - 3)[1];
    let shadowBottom = null;
    let surfaceBottom = null;
    let contentBottom = null;
    let outside = 0;
    for (let y = 0; y < image.height; y++) {
      let surface = false;
      let content = false;
      for (let x = left; x <= right; x += 2) {
        const pixel = image.at(x, y);
        if (isSurface(pixel)) surface = true;
        else if (!isPage(pixel) && pixel[0] > 40) content = true;
        else if (isPage(pixel) && pixel[1] < pageGreen - 12) shadowBottom = y;
      }
      if (surface) surfaceBottom = y;
      if (content) contentBottom = y;
    }
    const barBottom = px(box.barBottom);
    // What the rows draw: pixels inside the surface below the bar that are
    // neither surface nor page, as text and icons are.
    let rows = 0;
    if (top !== null && surfaceBottom !== null) {
      for (let y = top + barBottom - px(box.top) + 6; y < surfaceBottom - 6; y++) {
        for (let x = left + 6; x <= right - 6; x += 2) {
          const pixel = image.at(x, y);
          if (!isSurface(pixel) && !isPage(pixel)) rows++;
        }
      }
    }
    // A rounded corner leaves the page showing at the very corner of the
    // box's outline; a square one covers it.
    const corner = (x, y) => isPage(image.at(x, y));
    const roundTop = top === null ? null : corner(px(box.left) + 1, top + 1) && corner(px(box.right) - 2, top + 1);
    // Content further down than the surface and the bar, beyond the border's
    // and edges' blending, shows the overlay drawing where it has no surface.
    if (contentBottom !== null && contentBottom > Math.max(surfaceBottom ?? 0, top === null ? 0 : top + barBottom - px(box.top)) + 4) {
      outside = contentBottom - Math.max(surfaceBottom ?? 0, barBottom);
    }
    return { leftEdge, 
      time: Math.round(metadata.timestamp * 1000 - pressed),
      page: isPage(image.at(2, image.height - 3)) || isPage(image.at(image.width - 3, image.height - 3)),
      top,
      surfaceBottom,
      contentBottom,
      outside,
      rows,
      roundTop,
      // How far the shadow reaches below the surface, in the page's pixels.
      shadow: surfaceBottom !== null && shadowBottom !== null ? Math.round((shadowBottom - surfaceBottom) / scale) : null,
    };
  });
}

function printFilm(name, film) {
  if (!process.env.ONE_SEARCH_FILM) return;
  console.log(`# film ${name}`);
  for (const frame of film) console.log(`#   ${JSON.stringify(frame)}`);
}

async function pressOverlayShortcut(browser, name, url = pageUrl(name)) {
  // The shortcut acts on the selected tab of the window focused last.
  // A page still loading replaces the document the overlay is drawn into.
  await waitFor(() => current.worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), url));
  const windowId = await current.worker.run(async (url) => (await chrome.tabs.query({ url })).find((tab) => tab.active)?.windowId, url);
  if (windowId !== undefined) {
    await focus(current.worker, windowId);
    await waitFor(() => current.worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, windowId));
  }
  const page = await focusedContext(() => browser.page(url), () => browser.page(url));
  // The shortcut grants the extension the selected tab of the browser's
  // active window; without a window manager that need not be the window the
  // key goes to, so the page's window is made the active one.
  await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
  for (let attempt = 1; ; attempt++) {
    await pressShortcut(page);
    // Which overlay the press opened: over the page, or, where the shortcut
    // was given no access to it, as a tab.
    let kind;
    try {
      kind = await waitFor(async () => {
        const targets = await browser.targets();
        if (targets.some((info) => info.type === 'iframe' && info.url.includes('/src/overlay.html'))) return 'page';
        if (targets.some((info) => info.url.includes('/src/overlay.html?mode=tab'))) return 'tab';
        return null;
      }, { timeout: 8_000 });
    } catch (error) {
      if (attempt === SHORTCUT_TRIES) throw error;
      await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
      continue;
    }
    if (kind === 'page') return overlayFrame(browser);
    if (kind === 'tab' && /vivaldi/i.test(executable ?? '')) {
      throw new NoOverlayInPage('Vivaldi gave the shortcut no access to the page, so the overlay opened as a tab');
    }
    // Now and then on the CI runners the shortcut grants no access to the
    // page; the fallback goes again and that try counts as lost.
    for (const info of (await browser.targets()).filter((target) => target.url.includes('/src/overlay.html?mode=tab'))) {
      await current.browser.connection.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
    }
    await waitFor(async () => !(await overlayOpen(browser)));
    if (attempt === SHORTCUT_TRIES) throw new Error(`the shortcut was given no access to the page in ${SHORTCUT_TRIES} tries; the overlay opened as the ${kind}`);
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
  }
}

// Sets the browser's "Allow access to file URLs" for the extension, which
// reloads it, and gives back its new worker.
async function setFileAccess(browser, worker, fileAccess) {
  const tab = await worker.run(async () => (await chrome.tabs.create({ url: 'chrome://extensions' })).id);
  await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', tab));
  const page = await browser.page((url) => /^[a-z]+:\/\/extensions\/?$/.test(url));
  const extensionId = await worker.run(() => chrome.runtime.id);
  await page.run((id, allowed) => new Promise((resolve) => chrome.developerPrivate.updateExtensionConfiguration({ extensionId: id, fileAccess: allowed }, resolve)), extensionId, fileAccess);
  const next = await waitFor(async () => {
    try {
      const candidate = await readyWorker(browser);
      return await candidate.run(() => chrome.extension.isAllowedFileSchemeAccess()) === fileAccess && candidate;
    } catch {
      return false;
    }
  });
  current.worker = next;
  await next.run((id) => chrome.tabs.remove(id), tab);
  return next;
}

// Clicks the toolbar button, or with an entry that entry of its right-click
// menu, by raising the event the click raises: the protocol has no click on
// the browser's own toolbar.
async function clickButton(worker, tabId, entry) {
  await worker.run(async (id, menuItemId) => {
    const tab = await chrome.tabs.get(id);
    if (menuItemId) chrome.contextMenus.onClicked.dispatch({ menuItemId }, tab);
    else chrome.action.onClicked.dispatch(tab);
  }, tabId, entry);
}

// The selected row carries the Tab key; a wait that ends without it says
// which rows the overlay showed.
async function tabKeyShown(frame) {
  await waitFor(() => frame.run(() => document.querySelector('#results .row.selected .tabkey') !== null)).catch(async (error) => {
    const seen = await frame.run(() => ({
      query: document.getElementById('query').value,
      opening: document.getElementById('box').classList.contains('opening'),
      focused: [document.hasFocus(), document.activeElement?.id],
      rows: [...document.querySelectorAll('#results .row')].map((row) => `${row.classList.contains('selected') ? '>' : ''}${row.textContent.slice(0, 60)}`),
    }));
    throw new Error(`${error.message}\n${JSON.stringify(seen)}`);
  });
}

async function typeInto(frame, text) {
  await current.browser.connection.send('Input.insertText', { text }, frame.sessionId);
}

function overlayResults(frame) {
  return frame.run(() => [...document.querySelectorAll('#results .row')].map((row) => ({
    title: row.querySelector('.title').textContent,
    kind: row.querySelector('.kind').textContent,
    key: row.querySelector('.key')?.textContent,
    selected: row.classList.contains('selected'),
  })));
}

// A picture of page A, for ONE_SEARCH_SHOTS=<folder>.
async function shoot(browser, name) {
  if (!process.env.ONE_SEARCH_SHOTS) return;
  const page = await browser.page(pageUrl('A'));
  const { data } = await browser.connection.send('Page.captureScreenshot', { format: 'png' }, page.sessionId);
  await writeFile(join(process.env.ONE_SEARCH_SHOTS, `${name}.png`), Buffer.from(data, 'base64'));
}

function tabsIn(worker, windowId) {
  return worker.run(async (id) => (await chrome.tabs.query({ windowId: id })).map((tab) => ({
    id: tab.id, title: tab.title, url: tab.pendingUrl || tab.url, pinned: tab.pinned, active: tab.active, groupId: tab.groupId,
  })), windowId);
}

test('the bar drawn in the page has the icon of the overlay that takes its place', async () => {
  const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8');
  const drawn = (markup) => [...markup.matchAll(/(viewBox|fill|stroke[\w-]*|[rd]|c[xy])="([^"]*)"/g)].map(([pair]) => pair).sort();
  const [inPage] = (await read('tools.js')).match(/<svg[^']*<\/svg>/);
  assert.deepEqual(drawn(inPage), drawn(await read('search.svg')));
});

describe('overlay and toolbar button', { skip, concurrency: 1 }, () => {
  overlayTest('as the box opens out of its bar nothing shows past its growing surface, and it is open with its icons within a third of a second', async (context) => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await openTab(worker, A, 'B', { active: false });
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    const timeline = await openingTimeline(browser, page, 400);
    if (!timeline) return context.skip('the shortcut gave no access to the page this time');
    const { samples } = timeline;
    const table = samples.map(({ time, sheetBottom, parts }) => `${String(time ?? 'end').padStart(3)} ms  edge ${sheetBottom.toFixed(0)}  ${parts.map((part) => `${part.top.toFixed(0)}-${part.bottom.toFixed(0)}:${part.opacity.toFixed(2)}${part.icon === false ? '!' : ''}`).join(' ')}`).join('\n');
    // Visible text lies within the surface, which grows ahead of it.
    for (const { time, sheetBottom, parts } of samples) {
      for (const part of parts) {
        if (part.opacity > 0.15) assert.ok(part.bottom <= sheetBottom + 2, `at ${time} ms a part shows past the surface\n${table}`);
      }
    }
    // The rows' icons are there by the time a row shows.
    const first = samples.find(({ parts }) => parts.some((part) => part.opacity > 0.15));
    assert.ok(first.parts.every((part) => part.icon !== false), `icons missing as the rows show\n${table}`);
    // Open, everything in place, within a third of a second.
    const last = samples.at(-1);
    const ended = samples.at(-2)?.time ?? 0;
    assert.ok(last.time === null && ended <= 330, `still opening at ${ended} ms\n${table}`);
    assert.ok(last.parts.length >= 2 && last.parts.every((part) => part.opacity > 0.99 && part.bottom <= last.sheetBottom + 2), `not open at ${last.time} ms\n${table}`);
    if (process.env.ONE_SEARCH_TIMELINE) console.log(`# opening\n${table.replace(/^/gm, '# ')}`);
  });

  overlayTest('the bar drawn in the page at once lies where the overlay\'s own bar takes its place, under a default zoom other than 100 %', async (context) => {
    const { worker, browser } = await open({ zoomLevel: Math.log(1.25) / Math.log(1.2) });
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    const paused = await shortcutWithFrameHeld(page);
    if (!paused) return context.skip('the shortcut gave no access to the page this time');
    // The bar drawn in the page sits in a closed shadow root, which only the
    // DevTools protocol reaches.
    const { connection } = current.browser;
    const { root } = await connection.send('DOM.getDocument', { depth: -1, pierce: true }, page.sessionId);
    const find = (node) => {
      const at = node.attributes?.indexOf('class') ?? -1;
      if (at >= 0 && node.attributes[at + 1] === 'box') return node;
      for (const child of [...(node.children ?? []), ...(node.shadowRoots ?? [])]) {
        const found = find(child);
        if (found) return found;
      }
      return null;
    };
    const { model: { border } } = await connection.send('DOM.getBoxModel', { backendNodeId: find(root).backendNodeId }, page.sessionId);
    const drawn = [border[0], border[1], border[2] - border[0]].map(Math.round);
    await connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
    const frame = await overlayFrame(browser);
    // The frame lies over the page at its left top corner, unscaled at the
    // default zoom.
    const own = await frame.run(() => {
      const { left, top, width } = document.getElementById('box').getBoundingClientRect();
      return [left, top, width].map(Math.round);
    });
    assert.ok(drawn.every((value, index) => Math.abs(value - own[index]) <= 1), JSON.stringify({ drawn, own }));
  });

  overlayTest('letters typed between the shortcut and the overlay being ready go to its field, not to the page', async (context) => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    // The page's own listener sits below the window, where a site's would.
    await page.run(() => {
      window.pageKeys = '';
      document.addEventListener('keydown', (event) => { window.pageKeys += event.key; });
    });
    const paused = await shortcutWithFrameHeld(page);
    if (!paused) return context.skip('the shortcut gave no access to the page this time');
    const word = 'youtube';
    for (const letter of word) {
      for (const type of ['keyDown', 'keyUp']) {
        await current.browser.connection.send('Input.dispatchKeyEvent', {
          type, key: letter, code: `Key${letter.toUpperCase()}`, text: type === 'keyDown' ? letter : undefined,
          windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: letter.toUpperCase().charCodeAt(0),
        }, page.sessionId);
      }
    }
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
    const frame = await overlayFrame(browser);
    await waitFor(() => frame.run(() => document.getElementById('query').value.startsWith('youtube'))).catch(async (error) => {
      const seen = { query: await frame.run(() => document.getElementById('query').value), page: await page.run(() => [window.pageKeys, window.pagePastes]) };
      throw new Error(`${error.message}\n${JSON.stringify(seen)}`);
    });
    // Vivaldi passes the shortcut's own Space to the page as well; no typed
    // letter may arrive there.
    assert.equal((await page.run(() => window.pageKeys)).replace(/[^a-z]/g, ''), '');
  });

  // The box's size can change while it opens, as when the sites' searches
  // arrive, which ends the opening early; the rows a key then draws show at
  // once, as after any other opening, instead of fading in again.
  overlayTest('a key typed after an opening its size cut short draws its rows at once', async (context) => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    const paused = await shortcutWithFrameHeld(page);
    if (!paused) return context.skip('the shortcut gave no access to the page this time');
    // In the first frame the opening draws, the box grows taller.
    await current.browser.connection.send('Page.enable', {}, paused);
    await current.browser.connection.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `addEventListener('DOMContentLoaded', () => {
        const sheet = document.getElementById('sheet');
        const box = document.getElementById('box');
        const tick = () => {
          if (sheet.getAnimations().length === 0) return requestAnimationFrame(tick);
          box.style.minHeight = (box.offsetHeight + 60) + 'px';
          window.grewWhileOpening = true;
        };
        requestAnimationFrame(tick);
      });`,
    }, paused);
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
    const frame = await overlayFrame(browser);
    await waitFor(() => frame.run(() => window.grewWhileOpening === true));
    await waitFor(() => frame.run(() => document.getAnimations().length === 0));
    await frame.run(() => { document.getElementById('box').style.minHeight = ''; });
    for (const word of ['e', 'ex']) {
      await frame.run((text) => {
        const query = document.getElementById('query');
        query.value = text;
        query.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text.at(-1) }));
      }, word);
      const fading = await frame.run(() => [...document.querySelectorAll('#results .row')]
        .filter((row) => row.getAnimations().some((animation) => animation.effect.getKeyframes().some((frame) => frame.opacity !== undefined))).length);
      assert.equal(fading, 0, `rows fading in after typing "${word}"`);
    }
  });

  overlayTest('text pasted between the shortcut and the overlay being ready goes to its field, not to the page', async (context) => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    await current.browser.connection.send('Browser.grantPermissions', { origin: new URL(pageUrl('A')).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
    await page.run(async () => {
      await navigator.clipboard.writeText('example.org/pasted');
      window.pagePastes = 0;
      document.addEventListener('paste', () => { window.pagePastes++; });
    });
    const paused = await shortcutWithFrameHeld(page);
    if (!paused) return context.skip('the shortcut gave no access to the page this time');
    for (const type of ['rawKeyDown', 'keyUp']) {
      await current.browser.connection.send('Input.dispatchKeyEvent', {
        type, key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86,
        commands: type === 'rawKeyDown' ? ['paste'] : undefined,
      }, page.sessionId);
    }
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
    const frame = await overlayFrame(browser);
    await waitFor(() => frame.run(() => document.getElementById('query').value.startsWith('example.org/pasted'))).catch(async (error) => {
      const seen = { query: await frame.run(() => document.getElementById('query').value), page: await page.run(() => [window.pageKeys, window.pagePastes]) };
      throw new Error(`${error.message}\n${JSON.stringify(seen)}`);
    });
    assert.equal(await page.run(() => window.pagePastes), 0);
    // It is in the field as the overlay shows, not some moments later.
    assert.ok((await frame.run(() => document.documentElement.dataset.shownWith)).startsWith('example.org/pasted'));
  });

  // The page's script for the extension notes what goes to nothing on the
  // page, so what was pasted after the shortcut, before the worker even got
  // to it, still reaches the overlay.
  overlayTest('text pasted after the shortcut, before the extension answers it, goes to its field', async (context) => {
    const copy = await mkdtemp(join(tmpdir(), 'one-search-early-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      manifest.host_permissions = ['<all_urls>'];
      delete manifest.optional_host_permissions;
      await writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));
      const { worker, browser } = await open({ extension: copy });
      await waitFor(() => worker.run(async () => (await chrome.scripting.getRegisteredContentScripts()).length > 0));
      const A = await createWindow(worker, 'A');
      await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
      await focus(worker, A);
      await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
      const page = await browser.page(pageUrl('A'));
      await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
      await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
      await current.browser.connection.send('Browser.grantPermissions', { origin: new URL(pageUrl('A')).origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => {});
      await page.run(() => {
        window.pagePastes = 0;
        window.addEventListener('paste', () => { window.pagePastes++; }, true);
        return navigator.clipboard.writeText('example.org/early');
      });
      // The page's script runs once the page is idle, which in a page opened
      // just now can come after it reports itself loaded.
      await waitFor(() => worker.run(async (url) => {
        const [tab] = await chrome.tabs.query({ url });
        const [{ result } = {}] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: () => Array.isArray(globalThis.oneSearchEarly) });
        return result === true;
      }, pageUrl('A')));
      // The worker is busy for most of a second, as one woken from sleep on
      // a slow machine is.
      worker.run(() => {
        const end = Date.now() + 700;
        while (Date.now() < end);
      }).catch(() => {});
      // As a hand presses it: Ctrl goes down first, which the page sees.
      // Vivaldi gives the page no paste after a Ctrl sent on its own.
      const vivaldi = /vivaldi/i.test(executable ?? '');
      const control = (type) => !vivaldi && current.browser.connection.send('Input.dispatchKeyEvent', {
        type, key: 'Control', code: 'ControlLeft', modifiers: type === 'keyUp' ? 0 : 2, windowsVirtualKeyCode: 17, nativeVirtualKeyCode: 17,
      }, page.sessionId);
      await control('rawKeyDown');
      await pressShortcut(page);
      for (const type of ['rawKeyDown', 'keyUp']) {
        await current.browser.connection.send('Input.dispatchKeyEvent', {
          type, key: 'v', code: 'KeyV', modifiers: 2, windowsVirtualKeyCode: 86, nativeVirtualKeyCode: 86,
          commands: type === 'rawKeyDown' ? ['paste'] : undefined,
        }, page.sessionId);
      }
      await control('keyUp');
      if (!(await waitFor(() => overlayOpen(browser), { timeout: 8_000 }).catch(() => false))) return context.skip('the shortcut gave no access to the page this time');
      const frame = await overlayFrame(browser);
      // Vivaldi now and then passes none of these keys to the page.
      if (vivaldi && await page.run(() => window.pagePastes) === 0) return context.skip('Vivaldi passed no paste to the page this time');
      await waitFor(() => frame.run(() => document.getElementById('query').value === 'example.org/early')).catch(async (error) => {
        throw new Error(`${error.message}\n${JSON.stringify(await frame.run(() => document.getElementById('query').value))}`);
      });
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  overlayTest('the overlay\'s bar shows at once with what is typed, before its frame has loaded, where the overlay then draws it', async (context) => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    // Which keys reach the page, for telling a key lost on its way from a
    // bar that did not show it.
    await page.run(() => {
      globalThis.keysSeen = [];
      window.addEventListener('keydown', (event) => globalThis.keysSeen.push(event.key), true);
    });
    const paused = await shortcutWithFrameHeld(page);
    if (!paused) return context.skip('the shortcut gave no access to the page this time');
    for (const letter of 'gh') {
      for (const type of ['keyDown', 'keyUp']) {
        await current.browser.connection.send('Input.dispatchKeyEvent', {
          type, key: letter, code: `Key${letter.toUpperCase()}`, text: type === 'keyDown' ? letter : undefined,
          windowsVirtualKeyCode: letter.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: letter.toUpperCase().charCodeAt(0),
        }, page.sessionId);
      }
    }
    const shellBar = () => shellBarOf(page);
    const early = await waitFor(async () => {
      const bar = await shellBar();
      return bar?.text === 'gh' ? bar : null;
    }).catch(async (error) => {
      const seen = await page.run(() => ({
        keys: globalThis.keysSeen,
        focused: [document.hasFocus(), document.activeElement?.tagName, document.activeElement?.id],
        open: document.getElementById('one-search-overlay')?.open,
      }));
      throw new Error(`${error.message}\nbar: ${JSON.stringify(await shellBar())}, page: ${JSON.stringify(seen)}`);
    });
    assert.equal(await page.run(() => document.getElementById('one-search-overlay').dataset.ready), undefined);
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
    const frame = await overlayFrame(browser);
    await waitFor(() => page.run(() => document.getElementById('one-search-overlay').dataset.ready === '1'));
    await waitFor(() => frame.run(() => document.getElementById('query').value.startsWith('gh')));
    await waitFor(() => frame.run(() => document.getAnimations().length === 0));
    const box = await frame.run(() => {
      const rect = document.getElementById('box').getBoundingClientRect();
      return { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width) };
    });
    // The same box, to the pixel the two measurements round to.
    for (const side of ['x', 'y', 'width']) assert.ok(Math.abs(early[side] - box[side]) <= 1, `${side}: ${JSON.stringify({ early, box })}`);
    assert.equal(await shellBar(), null);
  });

  overlayTest('opened again with a query kept from before, the bar drawn in the page shows it selected at once, and a key typed replaces it', async (context) => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (id) => (await chrome.windows.getLastFocused()).id === id, A));
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    const first = await pressOverlayShortcut(browser, 'A');
    await typeInto(first, 'span');
    await first.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    await new Promise((resolve) => setTimeout(resolve, 300));
    const paused = await shortcutWithFrameHeld(page);
    if (!paused) return context.skip('the shortcut gave no access to the page this time');
    // Before the overlay's frame has run at all, the page's bar holds the
    // kept query, selected, as the overlay will show it.
    const before = await shellBarOf(page);
    assert.equal(before?.text, 'span', JSON.stringify(before));
    assert.equal(before.selected, 'span');
    assert.notEqual(before.selectedColor, 'rgba(0, 0, 0, 0)');
    for (const type of ['keyDown', 'keyUp']) {
      await current.browser.connection.send('Input.dispatchKeyEvent', {
        type, key: 'x', code: 'KeyX', text: type === 'keyDown' ? 'x' : undefined, windowsVirtualKeyCode: 88, nativeVirtualKeyCode: 88,
      }, page.sessionId);
    }
    await waitFor(async () => (await shellBarOf(page))?.text === 'x');
    assert.equal((await shellBarOf(page)).selected, null);
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, paused);
    const frame = await overlayFrame(browser);
    await waitFor(() => frame.run(() => document.getElementById('query').value === 'x'));
  });

  overlayTest('over a page busy for most of a second the overlay opens over the page once it is free, never as a tab', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    await waitFor(() => worker.run(async (windowId) => (await chrome.windows.getLastFocused()).id === windowId, A));
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    const overlayTabs = () => worker.run(async (windowId) => (await chrome.tabs.query({ windowId }))
      .filter((tab) => (tab.pendingUrl || tab.url).includes('/src/overlay.html')).map((tab) => tab.id), A);
    let inPage = false;
    for (let attempt = 1; ; attempt++) {
      // The page's main thread is busy for most of a second, as a page with
      // a stuttering video can be.
      await page.run(() => {
        setTimeout(() => {
          const end = Date.now() + 800;
          while (Date.now() < end);
        }, 0);
      });
      pressShortcut(page);
      // Until the overlay is over the page, and a while after, no tab of it
      // opens.
      const end = Date.now() + 2500;
      let lost = false;
      while (Date.now() < end) {
        const tabs = await overlayTabs();
        if (tabs.length > 0) {
          const fallback = await worker.run(async () => (await chrome.storage.session.get('overlayFallback')).overlayFallback ?? null);
          // Now and then the CI runner gives a press no access to any page,
          // busy or not; that try counts as lost.
          lost = /Cannot access contents/.test(fallback?.reason ?? '') && attempt < SHORTCUT_TRIES;
          if (!lost) assert.fail(`the overlay opened as a tab: ${JSON.stringify(fallback)}`);
          await worker.run(async (ids) => {
            await chrome.tabs.remove(ids);
            await chrome.storage.session.remove('overlayFallback');
          }, tabs);
          await focus(worker, A);
          await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
          break;
        }
        inPage ||= await page.run(() => document.getElementById('one-search-overlay')?.open === true).catch(() => false);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      if (!lost) break;
    }
    if (!inPage && /vivaldi/i.test(executable ?? '')) throw new NoOverlayInPage('Vivaldi gives the extension no access to the page on the CI runner');
    assert.ok(inPage, 'the overlay never opened over the page');
    const frame = await overlayFrame(browser);
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
  });

  // The opening as the screen shows it, frame by frame, judged by its pixels:
  // the page stays in view around the overlay, the bar appears at once where
  // it stays, the surface grows down without going back, the overlay never
  // draws past its surface, and the box is open soon after the press. The
  // same holds with the overlay's own processor slowed down, as on a busy
  // machine, since the browser's compositor draws on regardless.
  for (const [slowdown, scale, zoomLevel] of [[1, 1], [4, 1], [1, 1.2]]) {
    overlayTest(`as the screen shows it, the overlay opens out of its bar at once and never draws past its surface${slowdown > 1 ? `, its processor ${slowdown} times slower` : ''}${scale !== 1 ? `, on a screen scaled ${scale} times` : ''}${zoomLevel ? ', pages zoomed to 125 % by default' : ''}`, async () => {
      const { browser, worker } = await open(scale !== 1 || zoomLevel ? { scale, zoomLevel } : undefined);
      const A = await createWindow(worker, 'A');
      await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
      await focus(worker, A);
      const page = await browser.page(pageUrl('A'));
      await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
      await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
      // An opening before tells the bar drawn in the page how far down to
      // open from the press.
      const before = await pressOverlayShortcut(browser, 'A');
      await before.press('Escape', { wait: false });
      await waitFor(async () => !(await overlayOpen(browser)));
      const shot = await filmOpening(browser, page, { slowdown });
      const film = readFilm(shot);
      printFilm(`slowdown ${slowdown}`, film);
      if (process.env.ONE_SEARCH_FILM) console.log(`# timings ${JSON.stringify((await worker.run(() => chrome.storage.local.get('overlayTimings'))).overlayTimings)}`);
      const after = film.filter((frame) => frame.time > 0);
      assert.ok(after.length > 0, 'the screencast gave no frame after the press');
      // No frame without the page: no tab, no flash of black or grey.
      assert.deepEqual(after.filter((frame) => !frame.page).map((frame) => frame.time), []);
      // The shadow follows the surface: it never reaches further below it
      // than its own blur, as it would drawn at the box's full size under a
      // box still opening.
      assert.deepEqual(after.filter((frame) => frame.shadow > 90).map(({ time, shadow }) => ({ time, shadow })), []);
      // Nothing drawn past the surface, in any frame.
      assert.deepEqual(after.filter((frame) => frame.outside > 0).map(({ time, outside }) => ({ time, outside })), []);
      const shown = after.filter((frame) => frame.top !== null);
      assert.ok(shown.length > 0, 'the bar never showed');
      // The bar appears soon after the press and stays where it appeared.
      assert.ok(shown[0].time <= 250, `the bar first showed ${shown[0].time} ms after the press`);
      // It opens down from the frame it appears in, or the next the
      // screencast catches.
      const barHeight = Math.round((shot.box.barBottom - shot.box.top) * (shot.frames[0].image.width / shot.frames[0].metadata.deviceWidth));
      const growing = shown.findIndex((frame) => frame.surfaceBottom !== null && frame.surfaceBottom > frame.top + barHeight + 3);
      assert.ok(growing !== -1 && growing <= 1, `the box began to open ${growing === -1 ? 'never' : `${shown[growing].time - shown[0].time} ms after the bar showed`}`);
      // Its edges stay on the pixel they appeared on: a jump of one pixel as
      // the overlay takes the bar's place shows as a flicker of the border.
      const tops = shown.map((frame) => frame.top);
      assert.equal(new Set(tops).size, 1, `the bar's top edge moved: ${tops.join(', ')}`);
      const lefts = shown.map((frame) => frame.leftEdge);
      assert.equal(new Set(lefts).size, 1, `the bar's left edge moved: ${lefts.join(', ')}`);
      // The surface grows without going back, in several steps, and the box
      // is open soon after the press.
      const bottoms = shown.map((frame) => frame.surfaceBottom).filter((bottom) => bottom !== null);
      for (let index = 1; index < bottoms.length; index++) assert.ok(bottoms[index] >= bottoms[index - 1] - 1, `the surface went back: ${bottoms.join(', ')}`);
      const full = Math.max(...bottoms);
      const opened = shown.find((frame) => frame.surfaceBottom !== null && frame.surfaceBottom >= full - 1);
      assert.ok(opened.time <= 1000 * slowdown ** 0.5, `the box was open ${opened.time} ms after the press`);
      // Its top corners are round in every frame, from the first.
      assert.deepEqual(shown.filter((frame) => frame.roundTop === false).map((frame) => frame.time), []);
      // The overlay takes the bar's place soon after the bar stands open,
      // with its rows there at once: they show in the first frame the
      // screencast catches once that has been drawn, a few frames on.
      assert.ok(shot.shownAt <= 600 * slowdown ** 0.5, `the overlay took the bar's place ${shot.shownAt} ms after the press`);
      // Where the overlay was ready while the bar opened, it shows through
      // the opening edge from then on, its rows with it.
      if (Number.isFinite(shot.revealedAt)) {
        const bare = shown.filter((frame) => frame.time >= shot.revealedAt + 100 * slowdown && frame.rows <= 200).map((frame) => frame.time);
        assert.deepEqual(bare, [], `no rows though the overlay showed through the opening from ${shot.revealedAt} ms`);
      }
      const drawn = shown.find((frame) => frame.time >= shot.shownAt + 100 * slowdown);
      assert.ok(!drawn || drawn.rows > 200, `no rows ${drawn?.time} ms after the press, though the overlay showed at ${shot.shownAt} ms`);
      // A frame in between: the screencast catches a frame every few
      // hundredths of a second, so a glide shows in one at least, and a box
      // that jumps open shows in none.
      // Judged only where the screencast caught a frame within the opening's
      // time, as it gives one every tenth of a second or so.
      const first = Math.min(...bottoms);
      const withSurface = shown.filter((frame) => frame.surfaceBottom !== null);
      const jump = withSurface.findIndex((frame, index) => index > 0 && withSurface[index - 1].surfaceBottom <= first + 1 && frame.surfaceBottom >= full - 1);
      if (jump !== -1) {
        const gap = withSurface[jump].time - withSurface[jump - 1].time;
        assert.ok(gap > 120, `the surface jumped open within ${gap} ms: ${bottoms.join(', ')}`);
      }
    });
  }

  overlayTest('the shortcut opens the overlay over the page without a tab, and Escape closes it', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const before = (await tabsIn(worker, A)).length;
    const frame = await pressOverlayShortcut(browser, 'A');
    assert.equal((await tabsIn(worker, A)).length, before);
    // How long the opening took is kept, step by step.
    let timing;
    await waitFor(async () => {
      [timing] = (await worker.run(() => chrome.storage.local.get('overlayTimings'))).overlayTimings ?? [];
      return timing?.ready !== undefined;
    });
    assert.ok(['pageRan', 'injected', 'frameStarted', 'ready'].every((step) => Number.isFinite(timing[step])), JSON.stringify(timing));
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
  });

  overlayTest('an address typed in the overlay opens in a new tab', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, pageUrl('typed').replace('http://', ''));
    await waitFor(async () => (await overlayResults(frame))[0]?.kind === 'Open');
    await frame.press('Enter', { wait: false });
    await waitFor(async () => (await tabsIn(worker, A)).some((tab) => tab.title === 'typed' && tab.active));
    await waitFor(async () => !(await overlayOpen(browser)));
  });

  overlayTest('the overlay offers open tabs and pins, and picking one selects it', async () => {
    const { worker, browser } = await open();
    const { windows: [A, B] } = await twoWindowsWithPins(worker);
    const other = await openTab(worker, A, 'other', { active: false });
    await waitForTitle(worker, other, 'other');
    await focus(worker, B);
    const frame = await pressOverlayShortcut(browser, 'B');
    await typeInto(frame, 'othe');
    await waitFor(async () => (await overlayResults(frame)).some((row) => row.title === 'other' && row.kind === 'Switch to Tab'));
    const rows = await overlayResults(frame);
    for (let index = 0; index < rows.findIndex((row) => row.title === 'other'); index++) await frame.press('ArrowDown');
    await frame.press('Enter', { wait: false });
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).active, other));
    await waitFor(async () => !(await overlayOpen(browser)));
    // A pinned tab is picked like any other, in whichever window it is, and
    // offered once where every window has a copy of it.
    const copy = await openTab(worker, B, 'a', { pinned: true, active: false });
    await waitForTitle(worker, copy, 'a');
    await focus(worker, B);
    const again = await pressOverlayShortcut(browser, 'B');
    await typeInto(again, 'a');
    const pinRows = async () => (await overlayResults(again)).filter((row) => row.title === 'a' && row.kind === 'Switch to Tab');
    await waitFor(async () => (await pinRows()).length > 0);
    assert.equal((await pinRows()).length, 1);
    const all = await overlayResults(again);
    for (let index = 0; index < all.findIndex((row) => row.title === 'a' && row.kind === 'Switch to Tab'); index++) await again.press('ArrowDown');
    await again.press('Enter', { wait: false });
    await waitFor(async () => (await tabsIn(worker, B)).some((tab) => tab.active && tab.pinned && tab.title === 'a'));
  });

  overlayTest('an action named in the overlay acts on the tab it was opened over', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const [tab] = (await tabsIn(worker, A));
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, 'pin tab');
    await waitFor(async () => (await overlayResults(frame))[0]?.title === 'Pin Tab');
    await frame.press('Enter', { wait: false });
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).pinned, tab.id));
  });

  overlayTest('a browser page whose name only holds the typed letters in order comes after the search', async () => {
    const { worker, browser } = await open();
    await createWindow(worker, 'A');
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, 'series');
    let rows;
    await waitFor(async () => (rows = await overlayResults(frame)).some((row) => row.title === 'Search Engines'));
    assert.deepEqual(rows.slice(0, 2).map((row) => [row.title, row.kind]), [['series', 'Search'], ['Search Engines', rows[1].kind]]);
    // Named from the start of one of its words, it comes first.
    await frame.run(() => { const query = document.getElementById('query'); query.value = ''; query.dispatchEvent(new InputEvent('input')); });
    await typeInto(frame, 'engines');
    await waitFor(async () => (await overlayResults(frame))[0]?.title === 'Search Engines');
  });

  overlayTest('a browser page named in the overlay shows its address and opens', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, 'downloads');
    await waitFor(async () => (await overlayResults(frame))[0]?.title === 'Downloads');
    const first = await frame.run(() => {
      const row = document.querySelector('#results .row');
      return { kind: row.querySelector('.kind').textContent, site: row.querySelector('.site').textContent };
    });
    assert.ok(['Browser', 'Brave', 'Edge'].includes(first.kind), first.kind);
    assert.match(first.site, /^[a-z]+:\/\/downloads$/);
    // Every page of the list is one the browser has.
    const pages = await frame.run(async () => (await import('./quick-actions.js')).browserPages());
    await frame.press('Enter', { wait: false });
    await waitFor(async () => (await tabsIn(worker, A)).some((tab) => /^[a-z]+:\/\/downloads\/?$/.test(tab.url)));
    const opened = await worker.run(async (addresses, windowId) => {
      const tabs = await Promise.all(addresses.map((url) => chrome.tabs.create({ windowId, url, active: false })));
      await new Promise((resolve) => setTimeout(resolve, 3000));
      return Promise.all(tabs.map(async ({ id }) => {
        const tab = await chrome.tabs.get(id);
        return { url: tab.url || tab.pendingUrl, title: tab.title };
      }));
    }, pages.map((page) => page.address), A);
    const missing = opened.filter(({ url, title }) => !url || /not available|can.t be reached|ERR_/i.test(title ?? ''));
    assert.deepEqual(missing, [], JSON.stringify(opened));
  });

  overlayTest('closing other tabs leaves pins and tab groups, from the overlay and from the button\'s menu', async (context) => {
    const { worker, browser } = await open();
    const { windows: [A], a } = await twoWindowsWithPins(worker);
    await focus(worker, A);
    const grouped = await openTab(worker, A, 'grouped');
    await worker.run((id) => chrome.tabs.group({ tabIds: [id] }), grouped);
    if (await groupingIgnored(worker, grouped)) return context.skip('Vivaldi ignores tab groups made by an extension');
    const loose = await openTab(worker, A, 'loose');
    const current = await openTab(worker, A, 'current', { active: true });
    await waitForTitle(worker, current, 'current');
    const frame = await pressOverlayShortcut(browser, 'current');
    await typeInto(frame, 'close other');
    await waitFor(async () => (await overlayResults(frame))[0]?.title === 'Close Other Tabs');
    await frame.press('Enter', { wait: false });
    await waitFor(async () => {
      const titles = (await tabsIn(worker, A)).filter((tab) => !tab.pinned).map((tab) => tab.title);
      return titles.join() === 'grouped,current';
    });
    assert.equal(await worker.run((id) => chrome.tabs.get(id).then(() => true, () => false), loose), false);
    // Named in the overlay once only the selected tab is left, it closes
    // nothing more.
    const again = await pressOverlayShortcut(browser, 'current');
    await typeInto(again, 'close other');
    await waitFor(async () => (await overlayResults(again))[0]?.title === 'Close Other Tabs');
    await again.press('Enter', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    assert.equal(await worker.run((id) => chrome.tabs.get(id).then(() => true, () => false), current), true);
    // The entry of the button's menu does the same.
    const more = await openTab(worker, A, 'more', { active: false });
    await clickButton(worker, current, 'close-others');
    await waitFor(() => worker.run((id) => chrome.tabs.get(id).then(() => false, () => true), more));
    for (const id of [a, grouped, current]) assert.equal(await worker.run((tabId) => chrome.tabs.get(tabId).then(() => true, () => false), id), true);
  });

  overlayTest('the shortcut kept pressed leaves the overlay open and opens no tab; pressed again it closes it', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const [tab] = await tabsIn(worker, A);
    const first = await pressOverlayShortcut(browser, 'A');
    await first.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    await new Promise((resolve) => setTimeout(resolve, 1300));
    // What the browser sends while the key is down: one press, a pause, then
    // one every few hundredths of a second.
    const send = (times, pause) => worker.run(async (id, times, pause) => {
      const tab = await chrome.tabs.get(id);
      for (let n = 0; n < times; n++) {
        chrome.commands.onCommand.dispatch('open-overlay', tab);
        await new Promise((resolve) => setTimeout(resolve, pause));
      }
    }, tab.id, times, pause);
    await send(1, 500);
    await send(60, 33);
    await new Promise((resolve) => setTimeout(resolve, 600));
    assert.equal((await tabsIn(worker, A)).length, 1);
    const frame = await overlayFrame(browser);
    // Letting the key go and pressing it again closes it.
    await frame.run(() => window.dispatchEvent(new KeyboardEvent('keyup', { key: 't' })));
    await new Promise((resolve) => setTimeout(resolve, 200));
    await send(1, 0);
    await waitFor(async () => !(await overlayOpen(browser)));
    assert.equal((await tabsIn(worker, A)).length, 1);
  });

  overlayTest('the overlay keeps its size whatever the page\'s zoom, also when that changes while it is open', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const [tab] = await tabsIn(worker, A);
    const zoom = (factor) => worker.run((id, value) => chrome.tabs.setZoom(id, value), tab.id, factor);
    // In screen pixels, which the page's zoom multiplies.
    const size = (frame) => frame.run(() => {
      const { width, height } = document.getElementById('bar').getBoundingClientRect();
      return { viewport: [innerWidth, innerHeight], bar: [width, height].map(Math.round) };
    });
    const at100 = await size(await pressOverlayShortcut(browser, 'A'));
    await zoom(2);
    const frame = await overlayFrame(browser);
    const near = (a, b) => a.every((value, index) => Math.abs(value - b[index]) <= 2);
    let shown;
    await waitFor(async () => near((shown = await size(frame)).viewport, at100.viewport)).catch(() => assert.deepEqual(shown, at100));
    assert.ok(near(shown.bar, at100.bar), JSON.stringify({ shown, at100 }));
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    const again = await pressOverlayShortcut(browser, 'A');
    await waitFor(async () => near((shown = await size(again)).viewport, at100.viewport)).catch(() => assert.deepEqual(shown, at100));
    assert.ok(near(shown.bar, at100.bar), JSON.stringify({ shown, at100 }));
    await zoom(1);
  });

  overlayTest('a click on the toolbar button opens the overlay over the page, and nothing while switched off', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const [tab] = await tabsIn(worker, A);
    // The shortcut lets the extension draw on the page, as a real click does.
    const first = await pressOverlayShortcut(browser, 'A');
    await first.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    await clickButton(worker, tab.id);
    const frame = await overlayFrame(browser);
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    await worker.run(() => chrome.storage.local.set({ off: true }));
    await waitFor(() => worker.run(async () => (await chrome.action.getTitle({})).endsWith(' is off')));
    const other = await openTab(worker, A, 'other', { active: false });
    await clickButton(worker, tab.id);
    await clickButton(worker, tab.id, 'close-others');
    await new Promise((resolve) => setTimeout(resolve, 1000));
    assert.equal(await overlayOpen(browser), false);
    assert.equal(await worker.run((id) => chrome.tabs.get(id).then(() => true, () => false), other), true);
    assert.equal((await tabsIn(worker, A)).length, 2);
  });

  test('over a page the browser keeps to itself the overlay opens as a tab beside it, which Escape closes', async () => {
    const { worker, browser } = await open();
    const B = await createWindow(worker, 'B');
    const [{ id }] = await tabsIn(worker, B);
    await worker.run((tabId) => chrome.tabs.update(tabId, { url: 'chrome://version' }), id);
    // Edge shows chrome://version as edge://version.
    const version = await browser.page((url) => /^[a-z]+:\/\/version/.test(url));
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, version.sessionId);
    const shown = async () => (await browser.targets()).some((info) => info.url.includes('/src/overlay.html?mode=tab'));
    for (let attempt = 1; !(await shown()); attempt++) {
      await pressShortcut(version);
      await waitFor(shown, { timeout: 8_000 }).catch((error) => {
        if (attempt === 3) throw error;
      });
    }
    // Vivaldi leaves a page that is attached to while it loads unanswered.
    await waitFor(() => worker.run(async (windowId) => (await chrome.tabs.query({ windowId, active: true }))[0]?.status === 'complete', B));
    const overlay = await browser.page((url) => url.includes('/src/overlay.html?mode=tab'));
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, overlay.sessionId);
    await waitFor(() => overlay.run(() => document.activeElement?.id === 'query'));
    assert.equal(await overlay.run(() => document.getElementById('files').hidden), true);
    await overlay.press('Escape', { wait: false });
    let tabs;
    await waitFor(async () => {
      tabs = await tabsIn(worker, B);
      return tabs.length === 1 && tabs[0].id === id && tabs[0].active;
    }).catch((error) => assert.fail(`${error.message}\nversion tab ${id}, window B: ${JSON.stringify(tabs)}`));
  });

  test('two quick presses over a page the browser keeps to itself open one overlay tab', async () => {
    const { worker, browser } = await open();
    const B = await createWindow(worker, 'B');
    const [{ id }] = await tabsIn(worker, B);
    await worker.run((tabId) => chrome.tabs.update(tabId, { url: 'chrome://version' }), id);
    const version = await browser.page((url) => /^[a-z]+:\/\/version/.test(url));
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, version.sessionId);
    const overlays = async () => (await tabsIn(worker, B)).filter((tab) => tab.url.includes('/src/overlay.html'));
    for (let attempt = 1; (await overlays()).length === 0; attempt++) {
      pressShortcut(version);
      pressShortcut(version);
      await waitFor(async () => (await overlays()).length > 0, { timeout: 8_000 }).catch((error) => {
        if (attempt === 3) throw error;
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const tabs = await tabsIn(worker, B);
    assert.equal(tabs.filter((tab) => tab.url.includes('/src/overlay.html')).length, 1, JSON.stringify(tabs));
  });

  overlayTest('a local file takes the browser\'s file access: without it the overlay offers the switch, with it the file opens and the overlay draws over it', async () => {
    let { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const local = (name) => join(current.sandbox.profile, `${name}.html`);
    await writeFile(local('report'), '<title>report</title>');
    await writeFile(local('other'), '<title>other</title>');
    const isOverlayTab = (url) => url.includes('/src/overlay.html?mode=tab');
    // An extension installed from a store starts without it, one loaded from
    // a folder with it.
    worker = await setFileAccess(browser, worker, false);
    const first = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.navigate', { url: `file://${local('report')}` }, first.sessionId);
    await waitFor(() => worker.run(async (windowId) => {
      const [tab] = await chrome.tabs.query({ windowId });
      return tab.status === 'complete' && tab.url.startsWith('file:');
    }, A));
    const file = await browser.page((url) => url.startsWith('file:'));
    await current.browser.connection.send('Page.bringToFront', {}, file.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, file.sessionId);
    await focus(worker, A);
    const tabShown = async () => (await browser.targets()).some((info) => isOverlayTab(info.url));
    for (let attempt = 1; !(await tabShown()); attempt++) {
      await pressShortcut(file);
      await waitFor(tabShown, { timeout: 8_000 }).catch((error) => {
        if (attempt === 3) throw error;
      });
    }
    await waitFor(() => worker.run(async (windowId) => (await chrome.tabs.query({ windowId, active: true }))[0]?.status === 'complete', A));
    const overlay = await browser.page(isOverlayTab);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, overlay.sessionId);
    await waitFor(() => overlay.run(() => document.activeElement?.id === 'query'));
    await waitFor(() => overlay.run(() => !document.getElementById('files').hidden));
    await typeInto(overlay, `file://${local('other')}`);
    await waitFor(async () => (await overlayResults(overlay))[0]?.kind === 'Open');
    await overlay.press('Enter', { wait: false });
    // The browser would refuse the file, so Enter leads to the switch.
    const id = await worker.run(() => chrome.runtime.id);
    await waitFor(() => worker.run(async (windowId, extension) => (await chrome.tabs.query({ windowId }))
      .some((tab) => /^[a-z]+:\/\/extensions\/\?id=/.test(tab.pendingUrl || tab.url) && (tab.pendingUrl || tab.url).endsWith(extension)), A, id));

    worker = await setFileAccess(browser, worker, true);
    await current.browser.connection.send('Page.bringToFront', {}, file.sessionId);
    await worker.run(async (windowId) => {
      const [tab] = (await chrome.tabs.query({ windowId })).filter((other) => other.url.startsWith('file:'));
      await chrome.tabs.update(tab.id, { active: true });
    }, A);
    await focus(worker, A);
    const frame = await pressOverlayShortcut(browser, 'report', `file://${local('report')}`);
    await typeInto(frame, `file://${local('other')}`);
    await waitFor(async () => (await overlayResults(frame))[0]?.kind === 'Open');
    assert.equal(await frame.run(() => document.getElementById('files').hidden), true);
    await frame.press('Enter', { wait: false });
    await waitFor(() => worker.run(async (windowId) => (await chrome.tabs.query({ windowId })).some((tab) => tab.url.endsWith('/other.html') && tab.status === 'complete'), A));
  });

  overlayTest('a path as a file manager gives it reads as a local file and opens', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const path = join(current.sandbox.profile, 'my#report.html');
    await writeFile(path, '<title>report</title>');
    const frame = await pressOverlayShortcut(browser, 'A');
    const type = async (text) => {
      await frame.run(() => { const input = document.getElementById('query'); input.value = ''; input.dispatchEvent(new Event('input')); });
      await typeInto(frame, text);
    };
    const paths = [
      ['C:/Users/me/Documents/a.html', 'file:///C:/Users/me/Documents/a.html'],
      ['C:\\Users\\me\\My Documents\\a.html', 'file:///C:/Users/me/My%20Documents/a.html'],
      ['"C:\\Users\\me\\a.html"', 'file:///C:/Users/me/a.html'],
      ['z:\\Shared\\a.html', 'file:///z:/Shared/a.html'],
      ['D:/a.html', 'file:///D:/a.html'],
      ['\\\\server\\share\\a.html', 'file://server/share/a.html'],
    ];
    for (const [text, address] of paths) {
      await type(text);
      await waitFor(async () => {
        const [first] = await overlayResults(frame);
        return first?.kind === 'Open' && first.title === address;
      });
    }
    await type('/r/rust memes');
    await waitFor(async () => (await overlayResults(frame))[0]?.kind === 'Search');
    await type(path);
    await waitFor(async () => (await overlayResults(frame))[0]?.kind === 'Open');
    await frame.press('Enter', { wait: false });
    await waitFor(() => worker.run(async (windowId) => (await chrome.tabs.query({ windowId })).some((tab) => tab.url.endsWith('/my%23report.html') && tab.status === 'complete'), A));
  });

  overlayTest('the overlay opens a private window', async () => {
    const { worker, browser } = await open();
    await createWindow(worker, 'A');
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, 'private window');
    await waitFor(async () => (await overlayResults(frame))[0]?.title === 'Open Private Window');
    await frame.press('Enter', { wait: false });
    // The extension is kept out of private windows and cannot see them, so
    // the new window is looked for as a page in a browser context of its own.
    const main = (await browser.targets()).find((info) => info.type === 'page' && info.url === pageUrl('A')).browserContextId;
    let privatePage;
    await waitFor(async () => {
      privatePage = (await browser.targets()).find((info) => info.type === 'page' && info.browserContextId !== main);
      return privatePage;
    });
    // Vivaldi keeps the test run alive after its kill while a private window
    // is left open.
    await current.browser.connection.send('Target.closeTarget', { targetId: privatePage.targetId });
  });

  test('a tab opened on the New Tab page becomes the overlay, and Escape goes back to the tab before', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const [before] = await tabsIn(worker, A);
    await worker.run(async (windowId) => chrome.tabs.create({ windowId, url: 'chrome://newtab/' }), A);
    let created;
    await waitFor(async () => {
      created = await worker.run(async (windowId) => (await chrome.tabs.query({ windowId }))
        .find((tab) => (tab.pendingUrl || tab.url).includes('/src/overlay.html?mode=tab&newtab=1') && tab.status === 'complete')?.id, A);
      return created;
    });
    const afterNewTab = await tabsIn(worker, A);
    assert.equal(afterNewTab.length, 2, JSON.stringify(afterNewTab.map((tab) => tab.url)));
    const page = await browser.page((url) => url.includes('/src/overlay.html?mode=tab&newtab=1'));
    await waitFor(() => page.run(() => document.activeElement?.id === 'query'));
    await page.press('Escape', { wait: false });
    await waitFor(async () => (await worker.run((id) => chrome.tabs.get(id).then(() => true, () => false), created)) === false);
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).active, before.id));
  });

  overlayTest('going to another tab closes the overlay, over a page and as a tab of its own, and what was typed comes back', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const [first] = await tabsIn(worker, A);
    const other = await openTab(worker, A, 'other', { active: false });
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, 'half typed');
    await worker.run((id) => chrome.tabs.update(id, { active: true }), other);
    await waitFor(async () => !(await overlayOpen(browser)));
    await worker.run((id) => chrome.tabs.update(id, { active: true }), first.id);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(await overlayOpen(browser), false);
    const again = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => again.run(() => document.getElementById('query').value === 'half typed'));
    await again.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    // As a tab that stands for a new tab, it goes with its tab.
    // A New Tab page right after the shortcut is the browser's own answer to
    // it, which the extension closes.
    await new Promise((resolve) => setTimeout(resolve, 600));
    await worker.run(async (windowId) => chrome.tabs.create({ windowId, url: 'chrome://newtab/' }), A);
    let created;
    await waitFor(async () => {
      created = await worker.run(async (windowId) => (await chrome.tabs.query({ windowId }))
        .find((tab) => (tab.pendingUrl || tab.url).includes('/src/overlay.html?mode=tab&newtab=1') && tab.status === 'complete')?.id, A);
      return created;
    });
    const page = await browser.page((url) => url.includes('/src/overlay.html?mode=tab&newtab=1'));
    await waitFor(() => page.run(() => document.activeElement?.id === 'query'));
    await worker.run((id) => chrome.tabs.update(id, { active: true }), other);
    await waitFor(async () => (await worker.run((id) => chrome.tabs.get(id).then(() => true, () => false), created)) === false);
    assert.deepEqual((await tabsIn(worker, A)).map((tab) => [tab.id, tab.active]), [[first.id, false], [other, true]]);
  });

  overlayTest('text selected in the field shows as a selection, and only a filled-in address as grey text', async () => {
    const { browser } = await open();
    const { worker } = current;
    await createWindow(worker, 'A');
    const frame = await pressOverlayShortcut(browser, 'A');
    await typeInto(frame, 'hello world');
    const shown = () => frame.run(() => {
      const query = document.getElementById('query');
      query.select();
      const muted = getComputedStyle(document.body).getPropertyValue('--muted').trim();
      const probe = Object.assign(document.createElement('span'), { style: `color:${muted}` });
      document.body.append(probe);
      const grey = getComputedStyle(probe).color;
      probe.remove();
      return { color: getComputedStyle(query, '::selection').color, grey };
    });
    const { color, grey } = await shown();
    assert.notEqual(color, grey);
  });

  overlayTest('over a page in full screen the first Escape closes the overlay and the page stays in full screen', async () => {
    const { worker, browser } = await open();
    await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.status === 'complete'), pageUrl('A')));
    const page = await browser.page(pageUrl('A'));
    // Video sites put their player in full screen, not the whole page.
    await page.run(() => {
      const player = document.createElement('div');
      player.id = 'player';
      player.style.background = 'black';
      document.body.append(player);
    });
    await current.browser.connection.send('Runtime.evaluate', { expression: "document.getElementById('player').requestFullscreen()", userGesture: true, awaitPromise: true }, page.sessionId);
    await waitFor(() => page.run(() => document.fullscreenElement?.id === 'player'));
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
    await waitFor(() => page.run(() => document.getElementById('one-search-overlay')?.dataset.ready === '1'));
    const escape = await page.run(() => document.getElementById('one-search-overlay')?.dataset.escape ?? 'not settled');
    // The overlay is drawn over the player, not under it.
    assert.equal(await page.run(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.closest('#one-search-overlay') !== null), true);
    // The key goes in through the page, the way the keyboard sends it. In
    // full screen with the keyboard held Chrome at times never confirms the
    // key event, so the outcome is waited for instead.
    await page.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    // Brave and Vivaldi take Escape to leave full screen whatever the page
    // holds; the overlay goes with it.
    if (/brave|vivaldi/i.test(executable ?? '')) return;
    assert.equal(await page.run(() => document.fullscreenElement !== null), true, `the page left full screen; Escape when the overlay was ready: ${escape}`);
    assert.equal(await page.run(() => document.hasFocus()), true);
    // With the overlay gone Escape is the browser's again, once the keyboard
    // the overlay held is let go as the first Escape's key comes up.
    await waitFor(async () => {
      await page.press('Escape', { wait: false });
      return page.run(() => document.fullscreenElement === null);
    });
  });

  // The folder the browser loads the extension from gets a newer build, its
  // worker under a new name as the release zip names it, while the browser
  // runs: the extension reloads into it, though not while an overlay is open.
  overlayTest('a newer build written into the extension\'s folder takes over once no overlay is open', async () => {
    const copy = await mkdtemp(join(tmpdir(), 'one-search-update-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const { worker, browser } = await open({ extension: copy });
      const before = await worker.run(() => chrome.runtime.getManifest().version);
      await createWindow(worker, 'A');
      const frame = await pressOverlayShortcut(browser, 'A');
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      const next = `${before}.1`;
      await writeFile(join(copy, 'src', 'background-next.js'), `${await readFile(join(copy, manifest.background.service_worker), 'utf8')}\nglobalThis.oneSearchBuild = 'next';\n`);
      await writeFile(join(copy, 'manifest.json'), JSON.stringify({ ...manifest, version: next, background: { ...manifest.background, service_worker: 'src/background-next.js' } }));
      // With the overlay open the running build stays.
      await worker.run(() => chrome.alarms.onAlarm.dispatch({ name: 'keep-warm' }));
      await new Promise((resolve) => setTimeout(resolve, 1500));
      assert.equal(await worker.run(() => chrome.runtime.getManifest().version), before);
      await frame.press('Escape', { wait: false });
      await waitFor(async () => !(await overlayOpen(browser)));
      await worker.run(() => chrome.alarms.onAlarm.dispatch({ name: 'keep-warm' })).catch(() => {});
      const reloaded = await waitFor(async () => {
        const target = (await browser.targets()).find((info) => info.type === 'service_worker' && info.url.endsWith('/src/background-next.js'));
        return target && browser.attach(target.targetId);
      });
      await waitFor(() => reloaded.run(() => globalThis.oneSearchBuild === 'next' && chrome.runtime.getManifest().version)
        .then((version) => version === next, () => false));
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  overlayTest('with history allowed, a typed site comes first and visited pages after the tabs', async () => {
    // A copy that asks for history and bookmarks up front, which an unpacked
    // extension is granted without the dialog the overlay's Include opens.
    const copy = await mkdtemp(join(tmpdir(), 'one-search-history-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      manifest.permissions.push('history', 'bookmarks');
      delete manifest.optional_permissions;
      await writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));
      const { worker, browser } = await open({ extension: copy });
      await createWindow(worker, 'A');
      const visited = await worker.run(async (url) => (await chrome.tabs.create({ url, active: false })).id, pageUrl('remembered'));
      await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', visited));
      await worker.run((id) => chrome.tabs.remove(id), visited);
      const frame = await pressOverlayShortcut(browser, 'A');
      assert.equal(await frame.run(() => document.getElementById('history').hidden), true);
      await typeInto(frame, 'remembered');
      await waitFor(async () => (await overlayResults(frame)).some((row) => row.title === 'remembered' && row.kind === 'History'));
      await frame.run(() => { const input = document.getElementById('query'); input.value = ''; input.dispatchEvent(new Event('input')); });
      await typeInto(frame, '127');
      await waitFor(async () => {
        const [first] = await overlayResults(frame);
        return first?.title === '127.0.0.1' && first.kind === 'Site';
      });
      // The rest of the site's address is filled in, selected, after the typed
      // text, so the next key replaces it.
      await waitFor(() => frame.run(() => {
        const input = document.getElementById('query');
        return input.value === '127.0.0.1' && input.selectionStart === 3 && !document.getElementById('hint').hidden;
      }));
      // The hint names the page that opens, the site's front page, never
      // another page of the site visited more.
      assert.equal(await frame.run(() => document.querySelector('#hint span').textContent), '127.0.0.1');
      await frame.press('Backspace');
      assert.deepEqual(await frame.run(() => [document.getElementById('query').value, document.getElementById('hint').hidden]), ['127', true]);
      await frame.press('Escape', { wait: false });
      await waitFor(async () => !(await overlayOpen(browser)));
      // Text that reads as an address of its own still gives way to a visited
      // site it starts, and sign-in steps are not offered.
      await worker.run(async () => {
        await chrome.history.addUrl({ url: 'https://photos.example.com/' });
        await chrome.history.addUrl({ url: 'https://photos.example.com/signin/challenge/pwd' });
      });
      const again = await pressOverlayShortcut(browser, 'A');
      await typeInto(again, 'photos.ex');
      await waitFor(async () => {
        const [first] = await overlayResults(again);
        return first?.title === 'photos.example.com' && first.kind === 'Site';
      });
      await waitFor(() => again.run(() => document.getElementById('query').value === 'photos.example.com'));
      const rows = await overlayResults(again);
      assert.equal(rows[1]?.kind, 'Open', JSON.stringify(rows));
      assert.ok(!rows.some((row) => row.kind === 'History'), JSON.stringify(rows));
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  overlayTest('Tab on a site with a search of its own searches that site', async () => {
    const copy = await mkdtemp(join(tmpdir(), 'one-search-history-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      manifest.permissions.push('history', 'bookmarks');
      delete manifest.optional_permissions;
      await writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));
      const { worker, browser } = await open({ extension: copy });
      const A = await createWindow(worker, 'A');
      await worker.run(() => chrome.history.addUrl({ url: 'https://www.youtube.com/' }));
      const frame = await pressOverlayShortcut(browser, 'A');
      await typeInto(frame, 'youtu');
      // The site row, selected, carries the Tab key once the list of
      // searches is read.
      await tabKeyShown(frame);
      await frame.press('Tab');
      await waitFor(() => frame.run(() => !document.getElementById('chip').hidden));
      assert.deepEqual(await frame.run(() => [document.getElementById('chip').textContent, document.getElementById('query').value]), ['youtube.com', '']);
      await typeInto(frame, 'cats');
      await waitFor(async () => (await overlayResults(frame)).some((row) => row.title === 'cats' && row.kind === 'Search'));
      await frame.press('Enter', { wait: false });
      await waitFor(async () => (await tabsIn(worker, A)).some((tab) => tab.url === 'https://www.youtube.com/results?search_query=cats'));
      // Backspace on an empty field leaves the site.
      const [{ id: first }] = await tabsIn(worker, A);
      await worker.run((id) => chrome.tabs.update(id, { active: true }), first);
      const again = await pressOverlayShortcut(browser, 'A');
      await typeInto(again, 'youtu');
      await tabKeyShown(again);
      await again.press('Tab');
      await waitFor(() => again.run(() => !document.getElementById('chip').hidden));
      await again.press('Backspace');
      await waitFor(() => again.run(() => document.getElementById('chip').hidden));
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  test('a site behind a login has its search learned with the page\'s session', async () => {
    const copy = await mkdtemp(join(tmpdir(), 'one-search-learn-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      manifest.host_permissions = ['<all_urls>'];
      delete manifest.optional_host_permissions;
      await writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));
      const { worker } = await open({ extension: copy });
      await waitFor(() => worker.run(async () => (await chrome.scripting.getRegisteredContentScripts()).length > 0));
      await worker.run((url) => chrome.tabs.create({ url }), pageUrl('gated'));
      let learned;
      await waitFor(async () => {
        learned = await worker.run(async () => (await chrome.storage.local.get('learnedSearch')).learnedSearch?.['127.0.0.1']);
        return learned !== undefined;
      });
      assert.equal(learned, `${origin}/find?q={{{s}}}&ref=opensearch`);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  overlayTest('a site without a search of its own whose page has a text box gets the text typed and sent', async () => {
    const copy = await mkdtemp(join(tmpdir(), 'one-search-type-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      manifest.host_permissions = ['<all_urls>'];
      manifest.permissions.push('history', 'bookmarks');
      delete manifest.optional_host_permissions;
      delete manifest.optional_permissions;
      await writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));
      const { worker, browser } = await open({ extension: copy });
      await waitFor(() => worker.run(async () => (await chrome.scripting.getRegisteredContentScripts()).length > 0));
      const boxes = () => worker.run(async () => (await chrome.storage.local.get('textBoxes')).textBoxes?.['127.0.0.1']);
      const A = await createWindow(worker, 'A');
      // A page asking for a password has no box to type into.
      await openTab(worker, A, 'signin', { active: true });
      await new Promise((resolve) => setTimeout(resolve, 2500));
      assert.equal(await boxes(), undefined);
      const ask = await openTab(worker, A, 'ask', { active: true });
      await waitFor(async () => (await boxes()) === pageUrl('ask'));
      await worker.run((id) => chrome.tabs.remove(id), ask);
      await worker.run((url) => chrome.history.addUrl({ url }), pageUrl('ask'));
      await worker.run(async (url) => { const [tab] = await chrome.tabs.query({ url }); await chrome.tabs.update(tab.id, { active: true }); }, pageUrl('A'));
      const enter = async () => {
        const frame = await pressOverlayShortcut(browser, 'A');
        await typeInto(frame, '127');
        await tabKeyShown(frame);
        await frame.press('Tab');
        await waitFor(() => frame.run(() => !document.getElementById('chip').hidden));
        return frame;
      };
      let frame = await enter();
      await typeInto(frame, 'what is a spoon');
      await waitFor(async () => (await overlayResults(frame))[0]?.kind === 'Send to page');
      await frame.press('Enter', { wait: false });
      // Vivaldi leaves a page that is attached to while it loads unanswered.
      await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.status === 'complete'), pageUrl('ask')));
      const page = await browser.page(pageUrl('ask'));
      await waitFor(() => page.run(() => window.sent.length > 0 && document.documentElement.children.length === 2));
      await new Promise((resolve) => setTimeout(resolve, 500));
      // Sent once, into the box the page drew last, and the pill gone.
      assert.deepEqual(await page.run(() => window.sent), ['what is a spoon']);
      // A draft the page kept in its box gives way to the text.
      await worker.run((url) => chrome.storage.local.set({ textBoxes: { '127.0.0.1': url } }), pageUrl('full'));
      await worker.run(async (url) => { const [tab] = await chrome.tabs.query({ url }); await chrome.tabs.update(tab.id, { active: true }); }, pageUrl('A'));
      frame = await enter();
      await typeInto(frame, 'another');
      await waitFor(async () => (await overlayResults(frame))[0]?.kind === 'Send to page');
      await frame.press('Enter', { wait: false });
      // Vivaldi leaves a page that is attached to while it loads unanswered.
      await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.status === 'complete'), pageUrl('full')));
      const full = await browser.page(pageUrl('full'));
      await waitFor(() => full.run(() => window.sent.length > 0));
      assert.deepEqual(await full.run(() => window.sent), ['another']);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  overlayTest('with nothing typed the overlay lists the window\'s tabs with their keys, and offers history until allowed or dismissed', async () => {
    const { worker, browser } = await open();
    const { windows: [A] } = await twoWindowsWithPins(worker);
    await focus(worker, A);
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(async () => (await overlayResults(frame)).length > 0);
    // The window's tabs in strip order, its pins first, each with its key,
    // and nothing selected.
    const rows = await overlayResults(frame);
    assert.deepEqual(rows.map(({ title, kind, key, selected }) => [title, kind, key, selected]),
      [['a', 'Pinned', '1', false], ['b', 'Pinned', '2', false], ['A', 'Current', '3', false]]);
    assert.equal(await frame.run(() => document.getElementById('history').hidden), false);
    await frame.run(() => document.getElementById('history-dismiss').click());
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    const again = await pressOverlayShortcut(browser, 'A');
    await waitFor(async () => (await overlayResults(again)).length > 0);
    assert.equal(await again.run(() => document.getElementById('history').hidden), true);
  });

  // What a browser that keeps Ctrl+T for itself, like Vivaldi, does on the
  // key: it opens its own New Tab page, selected, at the same moment as the
  // shortcut, and either may reach the extension first. Whichever does, one
  // overlay opens, over the page or in place of the New Tab page, and no New
  // Tab page stays.
  overlayTest('a New Tab page opened by the same key press as the overlay closes again', async (context) => {
    // Edge hands a Ctrl+T it gave to the extension over whole and opens no
    // New Tab page of its own, so the case cannot arise there.
    if (/edge/i.test(executable ?? '')) return context.skip('Edge opens no New Tab page of its own on a key it gave the extension');
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await waitFor(() => worker.run(async (url) => (await chrome.tabs.query({ url })).some((tab) => tab.active && tab.status === 'complete'), pageUrl('A')));
    await focus(worker, A);
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await pressShortcut(page);
    await worker.run(async (windowId) => chrome.tabs.create({ windowId, url: 'chrome://newtab/', active: true }), A);
    // Edge turns that same tab into the overlay, others close it; either way
    // no New Tab page stays.
    const newTab = /^[a-z]+:\/\/(newtab|new-tab-page|startpage|vivaldi-webui\/startpage)/;
    await waitFor(async () => !(await tabsIn(worker, A)).some((tab) => newTab.test(tab.pendingUrl || tab.url))).catch(async (error) => {
      throw new Error(`${error.message}; tabs: ${JSON.stringify((await tabsIn(worker, A)).map((tab) => [tab.pendingUrl || tab.url, tab.active]))}`);
    });
    await waitFor(() => overlayOpen(browser));
    await new Promise((resolve) => setTimeout(resolve, 600));
    const left = (await tabsIn(worker, A)).map((tab) => tab.pendingUrl || tab.url);
    const overlays = (await browser.targets()).filter((info) => info.url.includes('/src/overlay.html')).map((info) => info.url);
    assert.ok(!left.some((url) => newTab.test(url)), `tabs left: ${JSON.stringify(left)}`);
    assert.equal(overlays.length, 1, `overlays: ${JSON.stringify(overlays)}, tabs left: ${JSON.stringify(left)}`);
  });

  test('the browser\'s own new tab becomes the overlay with the keyboard in its bar', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await focus(worker, A);
    const page = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    const overlayTab = () => worker.run(async (windowId) => (await chrome.tabs.query({ windowId }))
      .find((tab) => (tab.pendingUrl || tab.url).includes('/src/overlay.html?mode=tab&newtab=1') && tab.status === 'complete')?.id, A);
    // Ctrl+T, still the browser's own here.
    for (let attempt = 1; !(await overlayTab()); attempt++) {
      pressCtrlT(page);
      await waitFor(overlayTab, { timeout: 5_000 }).catch((error) => {
        if (attempt === SHORTCUT_TRIES) throw error;
      });
    }
    const overlay = await browser.page((url) => url.includes('/src/overlay.html?mode=tab&newtab=1'));
    await waitFor(() => overlay.run(() => document.hasFocus() && document.activeElement?.id === 'query'))
      .catch(async (error) => assert.fail(`${error.message}\n${JSON.stringify(await tabsIn(worker, A))}`));
    assert.equal((await tabsIn(worker, A)).length, 2);
  });

  // Alt on its own, sent to the overlay's frame, where the keyboard is.
  async function tapAlt(frame) {
    for (const type of ['rawKeyDown', 'keyUp']) {
      await current.browser.connection.send('Input.dispatchKeyEvent', {
        type, key: 'Alt', code: 'AltLeft', modifiers: type === 'keyUp' ? 0 : 1, windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18,
      }, frame.sessionId);
    }
  }

  async function pressKey(frame, key, { alt = false } = {}) {
    const code = /^[0-9]$/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`;
    for (const type of ['rawKeyDown', 'keyUp']) {
      await current.browser.connection.send('Input.dispatchKeyEvent', {
        type, key, code, modifiers: alt ? 1 : 0, windowsVirtualKeyCode: key.toUpperCase().charCodeAt(0), nativeVirtualKeyCode: key.toUpperCase().charCodeAt(0),
      }, frame.sessionId);
    }
  }

  const activeIn = async (worker, windowId) => (await tabsIn(worker, windowId)).find((tab) => tab.active)?.id;

  overlayTest('holding Alt shows the tabs\' keys at once; tapped they stay, held a while or with another key typing comes back', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await openTab(worker, A, 'b', { active: false });
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
    const alt = (type) => current.browser.connection.send('Input.dispatchKeyEvent', {
      type, key: 'Alt', code: 'AltLeft', modifiers: type === 'keyUp' ? 0 : 1, windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18,
    }, frame.sessionId);
    const numbers = () => frame.run(() => document.getElementById('box').classList.contains('numbers'));
    // Down: the keys show before Alt is let go.
    await alt('rawKeyDown');
    await waitFor(numbers);
    await alt('keyUp');
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await numbers(), true);
    // A tap turns typing back on, in the field.
    await alt('rawKeyDown');
    await alt('keyUp');
    await waitFor(async () => !(await numbers()));
    assert.equal(await frame.run(() => document.activeElement?.id), 'query');
    // Held with Shift, which picks no tab, typing comes back when let go.
    await alt('rawKeyDown');
    await waitFor(numbers);
    await current.browser.connection.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Shift', code: 'ShiftLeft', modifiers: 9, windowsVirtualKeyCode: 16 }, frame.sessionId);
    await current.browser.connection.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Shift', code: 'ShiftLeft', modifiers: 1, windowsVirtualKeyCode: 16 }, frame.sessionId);
    await alt('keyUp');
    await waitFor(async () => !(await numbers()));
    // Held a while alone, as to look at the keys, the field comes back with
    // the keyboard when it is let go.
    await alt('rawKeyDown');
    await waitFor(numbers);
    await new Promise((resolve) => setTimeout(resolve, 700));
    await alt('keyUp');
    await waitFor(async () => !(await numbers()));
    assert.equal(await frame.run(() => document.activeElement?.id), 'query');
    await typeInto(frame, 'abc');
    await waitFor(() => frame.run(() => document.getElementById('query').value === 'abc'));
  });

  overlayTest('the arrows start from the current tab, also with Alt held, and keep the row they reached once Alt is let go', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    for (const name of ['one', 'two', 'three']) await waitForTitle(worker, await openTab(worker, A, name, { active: false }), name);
    // Vivaldi opens tabs where it likes, so the order is read.
    const order = (await tabsIn(worker, A)).map((tab) => tab.title);
    const from = (step) => order[(order.indexOf('A') + step + order.length) % order.length];
    await focus(worker, A);
    const selected = async (frame) => (await overlayResults(frame)).find((row) => row.selected)?.title;
    // Nothing typed and no Alt: one up is the tab above.
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(async () => (await overlayResults(frame)).length === 4);
    await frame.press('ArrowUp');
    await waitFor(async () => (await selected(frame)) === from(-1));
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    // Alt held: one down is the tab below, the next the one after it.
    const again = await pressOverlayShortcut(browser, 'A');
    await waitFor(async () => (await overlayResults(again)).length === 4);
    await waitFor(() => again.run(() => document.activeElement?.id === 'query' && document.hasFocus()));
    const key = (type, name, code, number, modifiers) => current.browser.connection.send('Input.dispatchKeyEvent', {
      type, key: name, code, modifiers, windowsVirtualKeyCode: number, nativeVirtualKeyCode: number,
    }, again.sessionId);
    const down = async () => {
      await key('rawKeyDown', 'ArrowDown', 'ArrowDown', 40, 1);
      await key('keyUp', 'ArrowDown', 'ArrowDown', 40, 1);
    };
    await key('rawKeyDown', 'Alt', 'AltLeft', 18, 1);
    await down();
    await waitFor(async () => (await selected(again)) === from(1));
    await down();
    await waitFor(async () => (await selected(again)) === from(2));
    await key('keyUp', 'Alt', 'AltLeft', 18, 0);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(await selected(again), from(2));
    assert.equal(await again.run(() => document.getElementById('box').classList.contains('numbers')), true);
    await again.press('Enter', { wait: false });
    await waitFor(async () => (await tabsIn(worker, A)).some((tab) => tab.active && tab.title === from(2)));
  });

  overlayTest('a tap on Alt turns typing off, and a tab\'s key alone picks it; Alt again turns typing back on with the text kept, and Escape closes', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const names = ['b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k', 'l'];
    for (const name of names) await openTab(worker, A, name, { active: false });
    const order = (await tabsIn(worker, A));
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
    await frame.run(() => {
      const query = document.getElementById('query');
      query.value = 'kept';
      query.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'kept' }));
    });
    await tapAlt(frame);
    await waitFor(() => frame.run(() => document.getElementById('box').classList.contains('numbers')));
    // The field is gone and every tab is listed with its key.
    assert.equal(await frame.run(() => getComputedStyle(document.getElementById('bar')).display), 'none');
    const rows = await overlayResults(frame);
    assert.deepEqual(rows.map((row) => row.key), ['1', '2', '3', '4', '5', '6', '7', '8', '9', 'a', 'b', 'c']);
    // A letter types nothing; Alt again brings the text back.
    await pressKey(frame, 'z');
    await tapAlt(frame);
    await waitFor(() => frame.run(() => !document.getElementById('box').classList.contains('numbers')));
    assert.equal(await frame.run(() => document.getElementById('query').value), 'kept');
    assert.equal(await overlayOpen(browser), true);
    // Again, and the 11th tab's key picks it.
    await tapAlt(frame);
    await waitFor(() => frame.run(() => document.getElementById('box').classList.contains('numbers')));
    await pressKey(frame, 'b');
    await waitFor(async () => (await activeIn(worker, A)) === order[10].id);
    await waitFor(async () => !(await overlayOpen(browser)));
    // In number mode one Escape closes the overlay.
    // The tab picked is the 11th in the strip, whichever page that is where
    // the browser opened a page of its own beside the window's first.
    const again = await pressOverlayShortcut(browser, order[10].title, order[10].url);
    await waitFor(() => again.run(() => document.activeElement?.id === 'query'));
    await tapAlt(again);
    await waitFor(() => again.run(() => document.getElementById('box').classList.contains('numbers')));
    await again.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
  });

  overlayTest('Alt with a tab\'s key picks it while typing', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    for (const name of ['b', 'c']) await openTab(worker, A, name, { active: false });
    const order = await tabsIn(worker, A);
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
    await frame.run(() => {
      const query = document.getElementById('query');
      query.value = 'something';
      query.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: 'something' }));
    });
    await pressKey(frame, '3', { alt: true });
    await waitFor(async () => (await activeIn(worker, A)) === order[2].id);
  });

  overlayTest('number mode shows every tab at once, however many, and the list with nothing typed fades out where it goes on', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    let opened = 1;
    for (const count of [5, 10, 13, 30, 72]) {
      await worker.run(async (windowId, urls) => {
        await Promise.all(urls.map((url) => chrome.tabs.create({ windowId, url, active: false })));
      }, A, Array.from({ length: count - opened }, (_, n) => pageUrl(`tab ${opened + n}`)));
      opened = count;
      const frame = await pressOverlayShortcut(browser, 'A');
      await waitFor(async () => (await overlayResults(frame)).length === count);
      const fades = () => frame.run(() => [document.getElementById('results').classList.contains('above'), document.getElementById('results').classList.contains('below')]);
      assert.deepEqual(await fades(), [false, count > 7]);
      if (count > 7) {
        // The fade is a gradient laid over the list, with the surface's
        // colour at the edge; the list itself has no mask, which would make
        // the browser draw all its text soft.
        const fade = await frame.run(() => {
          const results = document.getElementById('results');
          const after = getComputedStyle(results, '::after');
          return { mask: getComputedStyle(results).maskImage, gradient: after.backgroundImage.startsWith('linear-gradient'), height: after.height };
        });
        assert.deepEqual(fade, { mask: 'none', gradient: true, height: '37px' });
        await frame.run(() => document.getElementById('results').scrollTo({ top: 1e5 }));
        await waitFor(async () => JSON.stringify(await fades()) === '[true,false]');
      }
      await shoot(browser, `list-${count}`);
      await tapAlt(frame);
      await waitFor(() => frame.run(() => document.getElementById('box').classList.contains('numbers')));
      await waitFor(() => frame.run(() => document.getAnimations().length === 0));
      const layout = await frame.run(() => {
        const rows = [...document.querySelectorAll('#results .row')].map((row) => row.getBoundingClientRect());
        const results = document.getElementById('results');
        return {
          rows: rows.length,
          outside: rows.filter((row) => row.top < 0 || row.bottom > innerHeight || row.right > innerWidth).length,
          scrolls: results.scrollHeight > results.clientHeight + 1,
          faded: results.matches('.above, .below'),
          keyWidths: new Set([...results.querySelectorAll('.key')].map((key) => key.offsetWidth)).size,
          compact: document.getElementById('box').classList.contains('compact'),
          sites: [...results.querySelectorAll('.site')].filter((site) => site.offsetWidth > 60).length,
        };
      });
      await shoot(browser, `numbers-${count}`);
      // Only so many may need the columns of titles alone, by the window's size.
      const compact = count === 72 && layout.compact;
      assert.deepEqual(layout, { rows: count, outside: 0, scrolls: false, faded: false, keyWidths: 1, compact, sites: compact ? 0 : count });
      await frame.press('Escape', { wait: false });
      await waitFor(async () => !(await overlayOpen(browser)));
    }
  });

  overlayTest('number mode shows a few tabs as one list and forty in columns', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    for (let n = 0; n < 4; n++) await openTab(worker, A, `t${n}`, { active: false });
    let frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
    await tapAlt(frame);
    await waitFor(() => frame.run(() => document.getElementById('box').dataset.columns === '1' && document.getElementById('box').classList.contains('numbers')));
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    for (let n = 4; n < 39; n++) await openTab(worker, A, `t${n}`, { active: false });
    frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
    await tapAlt(frame);
    await waitFor(() => frame.run(() => Number(document.getElementById('box').dataset.columns) > 1));
    await waitFor(() => frame.run(() => document.getAnimations().length === 0));
    const layout = await frame.run(() => {
      const rows = [...document.querySelectorAll('#results .row')];
      const columns = new Set(rows.map((row) => Math.round(row.getBoundingClientRect().left)));
      const results = document.getElementById('results');
      return { rows: rows.length, columns: columns.size, keys: rows.map((row) => row.querySelector('.key').textContent).slice(-5), scrolls: results.scrollHeight > results.clientHeight + 1 };
    });
    assert.ok(layout.columns > 1);
    delete layout.columns;
    assert.deepEqual(layout, { rows: 40, keys: ['01', '02', '03', '04', '05'], scrolls: false });
    // A two key label: 0, then the key.
    const order = await tabsIn(worker, A);
    await pressKey(frame, '0');
    await pressKey(frame, '2');
    await waitFor(async () => (await activeIn(worker, A)) === order[36].id);
  });

  overlayTest('with pages allowed, a New Tab page goes and the overlay opens over the page before it', async () => {
    // A copy that asks for every page up front, which an unpacked extension
    // is granted without the dialog the overlay's Allow opens.
    const copy = await mkdtemp(join(tmpdir(), 'one-search-pages-'));
    try {
      await cp(extensionPath, copy, { recursive: true, filter: (path) => !/\/(node_modules|dist|\.git)(\/|$)/.test(path) });
      const manifest = JSON.parse(await readFile(join(copy, 'manifest.json'), 'utf8'));
      manifest.host_permissions = ['<all_urls>'];
      delete manifest.optional_host_permissions;
      await writeFile(join(copy, 'manifest.json'), JSON.stringify(manifest));
      const { worker, browser } = await open({ extension: copy });
      const A = await createWindow(worker, 'A');
      const [before] = await tabsIn(worker, A);
      await focus(worker, A);
      // A page still loading replaces the document the overlay is drawn into.
      await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', before.id));
      await worker.run(async (windowId) => chrome.tabs.create({ windowId, url: 'chrome://newtab/' }), A);
      await waitFor(async () => (await browser.targets()).some((info) => info.url.includes('/src/overlay.html')));
      if (/vivaldi/i.test(executable ?? '') && !(await browser.targets()).some((info) => info.type === 'iframe' && info.url.includes('/src/overlay.html'))) {
        throw new NoOverlayInPage('Vivaldi gives the extension no access to the page on the CI runner, so the overlay opened as a tab');
      }
      const frame = await overlayFrame(browser).catch((error) => {
        if (/vivaldi/i.test(executable ?? '')) throw new NoOverlayInPage(`Vivaldi on the CI runner gives the overlay over the page no focus: ${error.message}`);
        throw error;
      });
      await waitFor(() => frame.run(() => document.activeElement?.id === 'query'));
      const tabs = await tabsIn(worker, A);
      assert.deepEqual(tabs.map((tab) => [tab.id, tab.active]), [[before.id, true]]);
    } finally {
      await rm(copy, { recursive: true, force: true });
    }
  });

  test('whether the browser\'s shortcuts page records Ctrl+T and Ctrl+L for the overlay', async () => {
    const { worker, browser } = await open();
    const tabId = await worker.run(async () => (await chrome.tabs.create({ url: 'chrome://extensions/shortcuts' })).id);
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', tabId));
    const page = await browser.page((url) => /^[a-z]+:\/\/extensions\/shortcuts/.test(url));
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    const id = await worker.run(() => chrome.runtime.id);
    for (const { name, description, key, code, number } of [
      { name: 'open-overlay', description: 'Open a new tab', key: 't', code: 'KeyT', number: 84 },
      { name: 'edit-address', description: 'Edit the address of the page', key: 'l', code: 'KeyL', number: 76 },
    ]) {
      // The page is built of nested shadow roots; the command's row is found
      // by its name or description and its edit button clicked.
      const clicked = await page.run((extensionId, commandName, text) => {
        const all = (root) => [root, ...[...root.querySelectorAll('*')].flatMap((element) => (element.shadowRoot ? all(element.shadowRoot) : []))];
        const roots = all(document);
        const inputs = roots.flatMap((root) => [...root.querySelectorAll('cr-shortcut-input, extensions-shortcut-input')]);
        const input = inputs.find((candidate) => (candidate.item?.id ?? candidate.extension ?? '') === extensionId && (candidate.commandName ?? candidate.command?.name) === commandName)
          ?? inputs.find((candidate) => candidate.closest?.('.command-entry')?.textContent?.includes(text));
        // Edge's page is plain inputs named after the command.
        const plain = document.querySelector(`input[aria-label^="Shortcut ${text}"]`);
        if (!input && plain) {
          plain.click();
          plain.focus();
          return 'clicked';
        }
        if (!input) return `no input among ${inputs.length}`;
        const edit = input.shadowRoot?.querySelector('#edit, cr-icon-button');
        if (!edit) return 'no edit button';
        edit.click();
        return 'clicked';
      }, id, name, description);
      let recorded = 'not tried';
      if (clicked === 'clicked') {
        await new Promise((resolve) => setTimeout(resolve, 500));
        try {
          for (const type of ['rawKeyDown', 'keyUp']) {
            await current.browser.connection.send('Input.dispatchKeyEvent', { type, key, code, modifiers: 2, windowsVirtualKeyCode: number, nativeVirtualKeyCode: number }, page.sessionId);
          }
          await new Promise((resolve) => setTimeout(resolve, 1000));
          recorded = await worker.run(async (commandName) => (await chrome.commands.getAll()).find((command) => command.name === commandName)?.shortcut, name);
        } catch (error) {
          recorded = `the page took no keys: ${error.message}`;
        }
      }
      console.log(`SHORTCUTS PAGE ${executable}: ${name} ${clicked}, now ${JSON.stringify(recorded)}`);
    }
  });

  test('installing opens the page that puts the overlay on Ctrl+T, once', async () => {
    const { browser, worker, sandbox } = await open({ keepSetup: true });
    // Vivaldi leaves a page that is attached to while it loads unanswered.
    await waitFor(() => worker.run(async () => (await chrome.tabs.query({})).some((tab) => tab.url.includes('/src/welcome.html') && tab.status === 'complete')));
    const page = await browser.page((url) => url.includes('/src/welcome.html'));
    await waitFor(async () => (await page.run(() => document.getElementById('shortcut').textContent)) === 'Ctrl + Shift + Space');
    const { worker: again } = await restart({ sandbox });
    await waitFor(() => again.run(async () => (await chrome.windows.getAll()).length > 0));
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    const pages = await again.run(async () => (await chrome.tabs.query({})).filter((tab) => (tab.pendingUrl || tab.url).includes('/src/welcome.html')).length);
    assert.ok(pages <= 1, `${pages} setup pages after a restart`);
  });

  // Puts the extension's command on a key, as the browser's shortcuts page
  // does, and presses that key on the page until the overlay is over it.
  // With held set, the overlay's frame is kept from running once it starts,
  // so the bar the page draws can be read; the frame's session comes back as
  // paused, for Runtime.runIfWaitingForDebugger.
  async function pressBoundKey(worker, browser, commandName, keybinding, url, key, { held = false } = {}) {
    const extensions = await worker.run(async () => (await chrome.tabs.create({ url: 'chrome://extensions', active: false })).id);
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', extensions));
    const settings = await browser.page((candidate) => /^[a-z]+:\/\/extensions/.test(candidate));
    const id = await worker.run(() => chrome.runtime.id);
    await settings.run((extensionId, name, keys) => new Promise((resolve) => chrome.developerPrivate.updateExtensionCommand(
      { extensionId, commandName: name, keybinding: keys }, resolve)), id, commandName, keybinding);
    await worker.run((tabId) => chrome.tabs.remove(tabId), extensions);
    await waitFor(async () => (await worker.run(async (name) => (await chrome.commands.getAll()).find((c) => c.name === name).shortcut, commandName)) === keybinding);
    await waitFor(() => worker.run(async (address) => (await chrome.tabs.query({ url: address })).some((tab) => tab.active && tab.status === 'complete'), url));
    const page = await browser.page(url);
    await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, page.sessionId);
    let paused = null;
    if (held) {
      current.browser.connection.onEvent((message) => {
        if (message.method === 'Target.attachedToTarget' && message.sessionId === page.sessionId && message.params.targetInfo.type === 'iframe') paused ??= message.params.sessionId;
      });
      await current.browser.connection.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, page.sessionId);
    }
    for (let attempt = 1; ; attempt++) {
      for (const type of ['rawKeyDown', 'keyUp']) {
        current.browser.connection.send('Input.dispatchKeyEvent', { type, ...key, modifiers: 2 }, page.sessionId).catch(() => {});
      }
      if (held) {
        const started = await waitFor(() => paused, { timeout: 8_000 }).then(() => true, () => false);
        if (started) return { page, paused };
        if (attempt === SHORTCUT_TRIES) throw new NoOverlayInPage('the key was given no access to the page');
        continue;
      }
      const opened = await waitFor(async () => (await browser.targets()).some((info) => info.type === 'iframe' && info.url.includes('/src/overlay.html')), { timeout: 8_000 }).then(() => true, () => false);
      if (opened) return { page, frame: await overlayFrame(browser) };
      if (attempt === SHORTCUT_TRIES) throw new NoOverlayInPage('the key was given no access to the page');
      for (const info of (await browser.targets()).filter((target) => target.url.includes('/src/overlay.html?mode=tab'))) {
        await current.browser.connection.send('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
      }
      await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
    }
  }
  const CTRL_L = { key: 'l', code: 'KeyL', windowsVirtualKeyCode: 76, nativeVirtualKeyCode: 76 };

  overlayTest('Ctrl+L opens the overlay holding the page\'s address, selected and alone, and a new address opens in that tab', async (context) => {
    if (/vivaldi/i.test(executable ?? '')) return context.skip('Vivaldi gives the shortcut no access to the page on the CI runner');
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const { frame } = await pressBoundKey(worker, browser, 'edit-address', 'Ctrl+L', pageUrl('A'), CTRL_L);
    const shown = await frame.run(() => {
      const input = document.getElementById('query');
      return { value: input.value, selected: input.selectionStart === 0 && input.selectionEnd === input.value.length, rows: document.querySelectorAll('#results .row').length, chip: !document.getElementById('chip').hidden };
    });
    assert.deepEqual(shown, { value: pageUrl('A'), selected: true, rows: 0, chip: false });
    const before = (await tabsIn(worker, A)).length;
    await typeInto(frame, pageUrl('B'));
    await waitFor(async () => (await overlayResults(frame)).length > 0);
    await frame.press('Enter', { wait: false });
    await waitFor(async () => (await tabsIn(worker, A)).some((tab) => tab.active && tab.title === 'B'));
    assert.equal((await tabsIn(worker, A)).length, before);
  });

  overlayTest('Ctrl+L on a search results page holds the site\'s search with its term, and the edited term searches in that tab', async (context) => {
    if (/vivaldi/i.test(executable ?? '')) return context.skip('Vivaldi gives the shortcut no access to the page on the CI runner');
    const { worker, browser } = await open();
    // The test server's search, as one learned from a site visited.
    await worker.run((address) => chrome.storage.local.set({ learnedSearch: { '127.0.0.1': address } }), `${origin}/find?q={{{s}}}`);
    const results = `${origin}/find?q=spanish+stories`;
    const A = await worker.run(async (url) => (await chrome.windows.create({ url, focused: true })).id, results);
    await focus(worker, A);
    const { frame } = await pressBoundKey(worker, browser, 'edit-address', 'Ctrl+L', results, CTRL_L);
    const shown = await frame.run(() => {
      const input = document.getElementById('query');
      return { value: input.value, caret: input.selectionStart === input.value.length && input.selectionEnd === input.value.length, chip: document.getElementById('chip').textContent, rows: document.querySelectorAll('#results .row').length };
    });
    assert.deepEqual(shown, { value: 'spanish stories', caret: true, chip: '127.0.0.1', rows: 0 });
    const before = (await tabsIn(worker, A)).length;
    await typeInto(frame, ' beginner');
    await waitFor(async () => (await overlayResults(frame)).length > 0);
    await frame.press('Enter', { wait: false });
    await waitFor(async () => (await tabsIn(worker, A)).some((tab) => tab.active && tab.url === `${origin}/find?q=spanish%20stories%20beginner`));
    assert.equal((await tabsIn(worker, A)).length, before);
  });

  overlayTest('on Ctrl+L the bar drawn in the page holds what the overlay will: the address selected, or a search page\'s term with the cursor after it', async (context) => {
    if (/vivaldi/i.test(executable ?? '')) return context.skip('Vivaldi gives the shortcut no access to the page on the CI runner');
    const { worker, browser } = await open();
    await worker.run((address) => chrome.storage.local.set({ learnedSearch: { '127.0.0.1': address } }), `${origin}/find?q={{{s}}}`);
    const A = await createWindow(worker, 'A');
    const plain = await pressBoundKey(worker, browser, 'edit-address', 'Ctrl+L', pageUrl('A'), CTRL_L, { held: true });
    await waitFor(async () => (await shellBarOf(plain.page))?.text === pageUrl('A'));
    assert.equal((await shellBarOf(plain.page)).selected, pageUrl('A'));
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, plain.paused);
    const first = await overlayFrame(browser);
    await waitFor(() => first.run(() => document.getElementById('query').value !== ''));
    await first.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    const results = `${origin}/find?q=spanish+stories`;
    await worker.run(async ([windowId, url]) => chrome.tabs.update((await chrome.tabs.query({ windowId, active: true }))[0].id, { url }), [A, results]);
    const search = await pressBoundKey(worker, browser, 'edit-address', 'Ctrl+L', results, CTRL_L, { held: true });
    await waitFor(async () => (await shellBarOf(search.page))?.text === 'spanish stories');
    assert.equal((await shellBarOf(search.page)).selected, null);
    await current.browser.connection.send('Runtime.runIfWaitingForDebugger', {}, search.paused);
    const frame = await overlayFrame(browser);
    await waitFor(() => frame.run(() => document.getElementById('query').value === 'spanish stories'));
  });

  // Each way the overlay opens, with each way of pressing Alt in it: the box
  // always shows its field or rows, never nothing, and once Alt has let
  // typing back on, the field holds what it held, with the keyboard.
  overlayTest('in every way the overlay opens, Alt tapped, tapped again and held leaves something in the box and gives the field back', async (context) => {
    if (/vivaldi/i.test(executable ?? '')) return context.skip('Vivaldi gives the shortcut no access to the page on the CI runner');
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await openTab(worker, A, 'b', { active: false });
    const opens = {
      plain: async () => pressOverlayShortcut(browser, 'A'),
      typed: async () => {
        const frame = await pressOverlayShortcut(browser, 'A');
        await typeInto(frame, 'b');
        return frame;
      },
      'edit address': async () => (await pressBoundKey(worker, browser, 'edit-address', 'Ctrl+L', pageUrl('A'), CTRL_L)).frame,
    };
    const look = (frame) => frame.run(() => {
      const bar = getComputedStyle(document.getElementById('bar')).display !== 'none';
      const rows = document.querySelectorAll('#results .row').length;
      return { bar, rows, height: Math.round(document.getElementById('box').getBoundingClientRect().height), numbers: document.getElementById('box').classList.contains('numbers'), value: document.getElementById('query').value, focused: document.activeElement?.id === 'query' };
    });
    const alt = (frame, type) => current.browser.connection.send('Input.dispatchKeyEvent', {
      type, key: 'Alt', code: 'AltLeft', modifiers: type === 'keyUp' ? 0 : 1, windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18,
    }, frame.sessionId);
    for (const [name, openIt] of Object.entries(opens)) {
      const frame = await openIt();
      await waitFor(() => frame.run(() => !document.getElementById('box').classList.contains('opening')));
      await frame.run(() => new Promise((resolve) => setTimeout(resolve, 300)));
      const before = await look(frame);
      const steps = [
        ['tap', async () => tapAlt(frame), true],
        ['tap again', async () => tapAlt(frame), false],
        ['hold', async () => { await alt(frame, 'rawKeyDown'); }, true],
        ['let go', async () => { await new Promise((resolve) => setTimeout(resolve, 700)); await alt(frame, 'keyUp'); }, false],
      ];
      for (const [step, act, numbers] of steps) {
        await act();
        await waitFor(async () => (await look(frame)).numbers === numbers);
        await frame.run(() => new Promise((resolve) => setTimeout(resolve, 250)));
        const now = await look(frame);
        assert.ok(now.bar || now.rows > 0, `${name}, ${step}: neither field nor rows ${JSON.stringify(now)}`);
        assert.ok(now.height > 30, `${name}, ${step}: the box is ${now.height} px high`);
        if (!numbers) assert.deepEqual([now.value, now.focused], [before.value, true], `${name}, ${step}`);
      }
      await frame.press('Escape', { wait: false });
      await waitFor(async () => !(await overlayOpen(browser)));
    }
  });

  // Random sequences of the keys the overlay answers, each checked after
  // every step against what must always hold: the box shows its field or its
  // rows, and with typing on the field has the keyboard and holds what was
  // typed. A failure is cut down to the shortest sequence that still fails
  // and names the seed that replays it (ONE_SEARCH_SEED).
  overlayTest('whatever keys come in whatever order, the overlay keeps something in its box, and its field the keyboard and what was typed', async (context) => {
    if (/vivaldi/i.test(executable ?? '')) return context.skip('Vivaldi gives the shortcut no access to the page on the CI runner');
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    await openTab(worker, A, 'b', { active: false });
    const look = (frame) => frame.run(() => {
      const query = document.getElementById('query');
      const box = document.getElementById('box');
      return {
        bar: getComputedStyle(document.getElementById('bar')).display !== 'none',
        rows: document.querySelectorAll('#results .row').length,
        height: Math.round(box.getBoundingClientRect().height),
        numbers: box.classList.contains('numbers'),
        value: query.value,
        start: query.selectionStart,
        end: query.selectionEnd,
        focused: document.activeElement === query,
      };
    });
    const alt = (frame, type) => current.browser.connection.send('Input.dispatchKeyEvent', {
      type, key: 'Alt', code: 'AltLeft', modifiers: type === 'keyUp' ? 0 : 1, windowsVirtualKeyCode: 18, nativeVirtualKeyCode: 18,
    }, frame.sessionId);
    const settle = (frame) => frame.run(() => new Promise((resolve) => setTimeout(resolve, 250)));
    let bound = false;
    const real = { frame: null };
    const opened = async (frame) => {
      await waitFor(() => frame.run(() => !document.getElementById('box').classList.contains('opening')));
      await settle(frame);
      real.frame = frame;
    };
    class Open {
      constructor(how) { this.how = how; }
      check(model) { return !model.open; }
      async run(model) {
        if (this.how === 'Ctrl+L' && !bound) {
          bound = true;
          await opened((await pressBoundKey(worker, browser, 'edit-address', 'Ctrl+L', pageUrl('A'), CTRL_L)).frame);
        } else if (this.how === 'Ctrl+L') {
          const page = await browser.page(pageUrl('A'));
          await current.browser.connection.send('Page.bringToFront', {}, page.sessionId);
          for (const type of ['rawKeyDown', 'keyUp']) {
            current.browser.connection.send('Input.dispatchKeyEvent', { type, ...CTRL_L, modifiers: 2 }, page.sessionId).catch(() => {});
          }
          await waitFor(async () => (await browser.targets()).some((info) => info.type === 'iframe' && info.url.includes('/src/overlay.html')), { timeout: 8_000 });
          await opened(await overlayFrame(browser));
        } else {
          await opened(await pressOverlayShortcut(browser, 'A'));
        }
        Object.assign(model, this.how === 'Ctrl+L'
          ? { open: true, numbers: false, text: pageUrl('A'), selected: true }
          : { open: true, numbers: false, text: '', selected: false });
      }
      toString() { return `open with ${this.how}`; }
    }
    class Type {
      constructor(letter) { this.letter = letter; }
      check(model) { return model.open && !model.numbers; }
      async run(model) {
        await typeInto(real.frame, this.letter);
        await settle(real.frame);
        model.text = model.selected ? this.letter : model.text + this.letter;
        model.selected = false;
      }
      toString() { return `type ${this.letter}`; }
    }
    class Backspace {
      check(model) { return model.open && !model.numbers; }
      async run(model) {
        await real.frame.press('Backspace');
        await settle(real.frame);
        model.text = model.selected ? '' : model.text.slice(0, -1);
        model.selected = false;
      }
      toString() { return 'Backspace'; }
    }
    class AltTap {
      check(model) { return model.open; }
      async run(model) {
        for (const type of ['rawKeyDown', 'keyUp']) await alt(real.frame, type);
        model.numbers = !model.numbers;
        await waitFor(async () => (await look(real.frame)).numbers === model.numbers);
        await settle(real.frame);
      }
      toString() { return 'Alt tapped'; }
    }
    class AltHold {
      check(model) { return model.open; }
      async run(model) {
        await alt(real.frame, 'rawKeyDown');
        await new Promise((resolve) => setTimeout(resolve, 600));
        await alt(real.frame, 'keyUp');
        model.numbers = false;
        await waitFor(async () => !(await look(real.frame)).numbers);
        await settle(real.frame);
      }
      toString() { return 'Alt held'; }
    }
    class Escape {
      check(model) { return model.open; }
      async run(model) {
        await real.frame.press('Escape', { wait: false });
        await waitFor(async () => !(await overlayOpen(browser)));
        model.open = false;
        real.frame = null;
      }
      toString() { return 'Escape'; }
    }
    Type.prototype.event = 'letter';
    Backspace.prototype.event = 'backspace';
    AltTap.prototype.event = 'alt-tap';
    AltHold.prototype.event = 'alt-hold';
    Escape.prototype.event = 'escape';
    // The spec's state and event table is the oracle: a key whose cell is
    // still undecided is not pressed, and after every other key the overlay
    // must stand in the state the cell's row names as next.
    const spec = JSON.parse(await readFile(join(extensionPath, 'spec', 'state-event.json'), 'utf8'));
    const cellOf = (model) => ({ field: model.selected ? 'address' : model.text ? 'typed' : 'empty', numbers: model.numbers ? 'on' : 'off', site: 'off' });
    const rowFor = (model, event) => {
      const cell = cellOf(model);
      return spec.rows.find((row) => row.event === event && Object.entries(row.when).every(([mode, value]) => cell[mode] === value));
    };
    const expectNext = async (row, steps) => {
      const where = `after ${steps.join(', ')} (spec: ${JSON.stringify(row.when)} + ${row.event})`;
      if (row.next === 'closes') {
        assert.equal(await overlayOpen(browser), false, `the overlay stayed open ${where}`);
        return;
      }
      const now = await look(real.frame);
      if (row.next.numbers) assert.equal(now.numbers ? 'on' : 'off', row.next.numbers, `number mode ${where}`);
      if (row.next.field && !now.numbers) {
        const field = now.value === '' ? 'empty' : now.start === 0 && now.end === now.value.length && now.end > 0 && row.next.field === 'address' ? 'address' : 'typed';
        assert.equal(field, row.next.field, `the field ${where}: ${JSON.stringify(now)}`);
      }
    };
    const invariants = async (model, steps) => {
      if (!model.open) return;
      const now = await look(real.frame);
      const where = `after ${steps.join(', ')}: ${JSON.stringify(now)}`;
      assert.ok(now.bar || now.rows > 0, `neither field nor rows ${where}`);
      assert.ok(now.height > 30, `the box is ${now.height} px high ${where}`);
      if (model.numbers) return;
      assert.ok(now.focused, `the field lost the keyboard ${where}`);
      if (model.selected) assert.deepEqual([now.value, now.start, now.end], [model.text, 0, model.text.length], `the address is not whole and selected ${where}`);
      else assert.equal(now.value.slice(0, now.start), model.text, `the field lost what was typed ${where}`);
    };
    // A sequence is a few sessions, each opened one way, given a few keys and
    // closed with Escape, so every generated key acts on an open overlay.
    const key = fc.oneof(
      fc.constantFrom('q', 'x', 'z').map((letter) => new Type(letter)),
      fc.constant(new Backspace()),
      fc.constant(new AltTap()),
      fc.constant(new AltHold()),
    );
    const session = fc.record({ how: fc.constantFrom('Ctrl+T', 'Ctrl+L'), keys: fc.array(key, { minLength: 1, maxLength: 6 }) });
    const seed = process.env.ONE_SEARCH_SEED ? Number(process.env.ONE_SEARCH_SEED) : undefined;
    await fc.assert(fc.asyncProperty(fc.array(session, { minLength: 1, maxLength: 3 }), async (sessions) => {
      if (real.frame) {
        await real.frame.press('Escape', { wait: false });
        await waitFor(async () => !(await overlayOpen(browser)));
        real.frame = null;
      }
      const model = { open: false, numbers: false, text: '', selected: false };
      const steps = [];
      for (const { how, keys } of sessions) {
        for (const command of [new Open(how), ...keys, new Escape()]) {
          // Typing is off in number mode, where a letter picks a tab.
          if (!command.check(model)) continue;
          const row = command.event && rowFor(model, command.event);
          if (row?.then === 'undecided') continue;
          await command.run(model);
          steps.push(String(command));
          if (row?.next) await expectNext(row, steps);
          await invariants(model, steps);
        }
      }
    }), { numRuns: Number(process.env.ONE_SEARCH_RUNS ?? 12), seed });
  });

  test('errors and a daily summary of opening times reach Sentry, with no page address in them', async () => {
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    sentryEvents.length = 0;
    await worker.run((dsn) => chrome.storage.local.set({ reportDsn: dsn, timingsReportedAt: 0 }), `http://key@${new URL(origin).host}/7`);
    const frame = await pressOverlayShortcut(browser, 'A');
    await frame.run(() => setTimeout(() => { throw new Error(`no answer from ${location.protocol === 'chrome-extension:' ? 'https://intranet.example.com/jira/BUG-1' : ''}`); }));
    await waitFor(() => sentryEvents.some((event) => event.level === 'error'));
    const error = sentryEvents.find((event) => event.level === 'error');
    assert.equal(error.exception.values[0].value, 'no answer from <address>');
    assert.equal(error.tags.where, 'overlay');
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    // The summary goes once openings were noted, at most once a day.
    for (let round = 0; round < 2; round++) {
      await pressOverlayShortcut(browser, 'A');
      const opened = await overlayFrame(browser);
      await opened.press('Escape', { wait: false });
      await waitFor(async () => !(await overlayOpen(browser)));
    }
    await waitFor(() => sentryEvents.some((event) => event.level === 'info'));
    const summary = sentryEvents.filter((event) => event.level === 'info');
    assert.equal(summary.length, 1);
    assert.ok(summary[0].extra.steps.injected, JSON.stringify(summary[0].extra));
    const sent = JSON.stringify(sentryEvents);
    assert.ok(!sent.includes('127.0.0.1') && !sent.includes('intranet'), sent);
  });

  overlayTest('once put on Ctrl+T, Ctrl+T opens the overlay and no tab', async (context) => {
    // Vivaldi on the CI runner gives the shortcut no access to the page, so
    // the overlay opens as a tab there, which is a tab more.
    if (/vivaldi/i.test(executable ?? '')) return context.skip('Vivaldi gives the shortcut no access to the page on the CI runner');
    const { worker, browser } = await open();
    const A = await createWindow(worker, 'A');
    const extensions = await worker.run(async () => (await chrome.tabs.create({ url: 'chrome://extensions' })).id);
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', extensions));
    const page = await browser.page((url) => /^[a-z]+:\/\/extensions/.test(url));
    const id = await worker.run(() => chrome.runtime.id);
    await page.run((extensionId) => new Promise((resolve) => chrome.developerPrivate.updateExtensionCommand(
      { extensionId, commandName: 'open-overlay', keybinding: 'Ctrl+T' }, resolve)), id);
    await worker.run((tabId) => chrome.tabs.remove(tabId), extensions);
    await waitFor(async () => (await worker.run(async () => (await chrome.commands.getAll()).find((c) => c.name === 'open-overlay').shortcut)) === 'Ctrl+T');
    const before = (await tabsIn(worker, A)).length;
    await focus(worker, A);
    const target = await browser.page(pageUrl('A'));
    await current.browser.connection.send('Page.bringToFront', {}, target.sessionId);
    await current.browser.connection.send('Emulation.setFocusEmulationEnabled', { enabled: true }, target.sessionId);
    for (let attempt = 1; !(await overlayOpen(browser)); attempt++) {
      pressCtrlT(target);
      await waitFor(() => overlayOpen(browser), { timeout: 8_000 }).catch((error) => {
        if (attempt === 3) throw error;
      });
    }
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    const after = await tabsIn(worker, A);
    assert.equal(after.length, before, JSON.stringify(after.map((tab) => tab.url)));
  });

  test('the welcome page asks for pages, history and bookmarks in one dialog, leads to the file switch and marks what is set, with only the next step as the primary one', async () => {
    let { worker, browser } = await open();
    worker = await setFileAccess(browser, worker, false);
    await worker.run(() => chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome.html') }));
    await waitFor(() => worker.run(async () => (await chrome.tabs.query({})).some((tab) => tab.url.endsWith('/src/welcome.html') && tab.status === 'complete')));
    let welcome = await browser.page((url) => url.endsWith('/src/welcome.html'));
    const state = (page) => page.run(() => Object.fromEntries(['full-allow', 'ctrl-t', 'files-allow'].map((id) => {
      const button = document.getElementById(id);
      return [id, button.hidden ? 'set' : button.classList.contains('primary') ? 'primary' : 'offered'];
    })));
    await waitFor(async () => (await state(welcome))['full-allow'] === 'primary');
    assert.deepEqual(await state(welcome), { 'full-allow': 'primary', 'ctrl-t': 'offered', 'files-allow': 'offered' });
    assert.equal(await welcome.run(() => document.getElementById('files-done').hidden), true);
    // The browser's own dialog cannot be answered from a test, so what is
    // asked of it is read instead.
    const asked = await welcome.run(() => new Promise((resolve) => {
      chrome.permissions.request = async (wanted) => {
        resolve(wanted);
        return false;
      };
      document.getElementById('full-allow').click();
    }));
    assert.deepEqual(asked, { permissions: ['history', 'bookmarks'], origins: ['<all_urls>'] });
    const id = await worker.run(() => chrome.runtime.id);
    await welcome.run(() => document.getElementById('files-allow').click());
    await waitFor(() => worker.run(async (extension) => (await chrome.tabs.query({}))
      .some((tab) => /^[a-z]+:\/\/extensions\/\?id=/.test(tab.pendingUrl || tab.url) && (tab.pendingUrl || tab.url).endsWith(extension)), id));
    worker = await setFileAccess(browser, worker, true);
    // The switch reloads the extension, which closes the page; it comes back
    // in place of the tab holding the switch.
    await waitFor(() => worker.run(async () => (await chrome.tabs.query({})).some((tab) => tab.url.endsWith('/src/welcome.html') && tab.status === 'complete')));
    welcome = await browser.page((url) => url.endsWith('/src/welcome.html'));
    await waitFor(async () => (await state(welcome))['files-allow'] === 'set');
    assert.equal(await welcome.run(() => document.getElementById('files-done').hidden), false);
    await waitFor(() => worker.run(async () => !(await chrome.tabs.query({})).some((tab) => /:\/\/extensions\/\?id=/.test(tab.url))));
  });

  overlayTest('a browser in German, where Ctrl+T reads Strg+T, offers no setup once the overlay is on Ctrl+T and Ctrl+L', async (context) => {
    const { worker, browser } = await open({ language: 'de' });
    const extensions = await worker.run(async () => (await chrome.tabs.create({ url: 'chrome://extensions' })).id);
    await waitFor(() => worker.run(async (id) => (await chrome.tabs.get(id)).status === 'complete', extensions));
    const page = await browser.page((url) => /^[a-z]+:\/\/extensions/.test(url));
    const id = await worker.run(() => chrome.runtime.id);
    for (const [commandName, keybinding] of [['open-overlay', 'Ctrl+T'], ['edit-address', 'Ctrl+L']]) {
      const answer = await page.run((extensionId, commandName, keybinding) => new Promise((resolve) => chrome.developerPrivate.updateExtensionCommand(
        { extensionId, commandName, keybinding }, () => resolve(chrome.runtime.lastError?.message ?? 'set'))), id, commandName, keybinding);
      assert.equal(answer, 'set', `${commandName} ${keybinding}`);
      // The page redraws after each change; the next waits until it shows.
      await waitFor(() => worker.run(async (name) => (await chrome.commands.getAll()).find((c) => c.name === name)?.shortcut !== '', commandName));
    }
    await worker.run((tabId) => chrome.tabs.remove(tabId), extensions);
    const shortcut = await waitFor(async () => {
      const commands = await worker.run(async () => Object.fromEntries((await chrome.commands.getAll()).map((c) => [c.name, c.shortcut])));
      return /T$/.test(commands['open-overlay']) && /L$/.test(commands['edit-address']) && commands['open-overlay'];
    }).catch(async (error) => {
      throw new Error(`${error.message}\n${JSON.stringify(await worker.run(async () => (await chrome.commands.getAll()).map((c) => [c.name, c.shortcut])))}`);
    });
    console.log(`# Ctrl+T reads ${shortcut}`);
    assert.notEqual(shortcut, 'Ctrl+T', 'the browser did not take the German interface');
    await worker.run(() => chrome.tabs.create({ url: `chrome-extension://${chrome.runtime.id}/src/overlay.html?mode=tab` }));
    // A page can be found before its document runs, so it is asked until it
    // answers.
    const loaded = (page) => waitFor(() => page.run(() => document.readyState === 'complete').catch(() => false));
    // Vivaldi leaves a page that is attached to while it loads unanswered.
    const complete = (path) => waitFor(() => worker.run(async (path) => (await chrome.tabs.query({})).some((tab) => tab.url.includes(path) && tab.status === 'complete'), path));
    await complete('/src/overlay.html?mode=tab');
    const overlay = await browser.page((url) => url.includes('/src/overlay.html?mode=tab'));
    await loaded(overlay);
    // The overlay decides on the row from these two reads; the same reads
    // asked after them answer after them, so the row is settled then.
    const setupHidden = await overlay.run(async () => {
      await Promise.all([chrome.commands.getAll(), chrome.commands.getAll(), chrome.storage.local.get('shortcutsDismissed')]);
      await new Promise((resolve) => setTimeout(resolve));
      return document.getElementById('setup').hidden;
    });
    assert.equal(setupHidden, true);
    await worker.run(() => chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome.html') }));
    await complete('/src/welcome.html');
    const welcome = await browser.page((url) => url.endsWith('/src/welcome.html'));
    await loaded(welcome);
    await waitFor(() => welcome.run(() => !document.getElementById('done').hidden && !document.getElementById('edit-done').hidden));
    assert.deepEqual(await welcome.run(() => ['ctrl-t', 'ctrl-l'].map((id) => document.getElementById(id).hidden)), [true, true]);
  });

  overlayTest('the overlay offers to go on Ctrl+T until dismissed, and its Set up opens the shortcuts page with the guide beside it', async () => {
    const { worker, browser } = await open();
    await createWindow(worker, 'A');
    const frame = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => frame.run(() => !document.getElementById('setup').hidden));
    await frame.run(() => document.getElementById('setup-dismiss').click());
    await frame.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    const again = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => again.run(() => document.getElementById('query') === document.activeElement));
    assert.equal(await again.run(() => document.getElementById('setup').hidden), true);
    await again.press('Escape', { wait: false });
    await waitFor(async () => !(await overlayOpen(browser)));
    await worker.run(() => chrome.storage.local.remove('shortcutsDismissed'));
    const third = await pressOverlayShortcut(browser, 'A');
    await waitFor(() => third.run(() => !document.getElementById('setup').hidden));
    await third.run(() => document.getElementById('setup-open').click());
    // The browser's shortcuts page opens in a window of its own, with the
    // guide beside it.
    let windows;
    await waitFor(async () => {
      windows = await worker.run(async () => (await chrome.windows.getAll({ populate: true })).map((window) => ({ id: window.id, type: window.type, urls: window.tabs.map((tab) => tab.pendingUrl || tab.url) })));
      return windows.some((window) => window.urls.some((url) => /^[a-z]+:\/\/extensions\/shortcuts/.test(url)))
        && windows.some((window) => window.urls.some((url) => url.includes('/src/welcome.html?guide')));
    });
    const shortcutsWindow = windows.find((window) => window.urls.some((url) => /extensions\/shortcuts/.test(url))).id;
    await waitFor(() => worker.run(async () => (await chrome.tabs.query({})).some((tab) => tab.url.includes('/src/welcome.html?guide') && tab.status === 'complete')));
    const guide = await browser.page((url) => url.includes('/src/welcome.html?guide'));
    assert.deepEqual(await guide.run(() => ['page-steps', 'console-steps', 'worked'].map((id) => document.getElementById(id).hidden)), [false, true, true]);
    // The browser that refuses Ctrl+T there gets the console steps, and its
    // window the extensions page.
    await guide.run(() => document.getElementById('refuses').click());
    await waitFor(() => guide.run(() => !document.getElementById('console-steps').hidden));
    await waitFor(() => worker.run(async (windowId) => (await chrome.tabs.query({ windowId })).some((tab) => /^[a-z]+:\/\/extensions\/?$/.test(tab.pendingUrl || tab.url)), shortcutsWindow));
    // Each key set shows as a step done; once both are, the guide says so
    // and the other window goes.
    await waitFor(() => worker.run(async (windowId) => (await chrome.tabs.query({ windowId }))[0]?.status === 'complete', shortcutsWindow));
    const extensions = await browser.page((url) => /^[a-z]+:\/\/extensions\/?$/.test(url));
    const id = await worker.run(() => chrome.runtime.id);
    const bind = (commandName, keybinding) => extensions.run((extensionId, commandName, keybinding) => new Promise((resolve) => chrome.developerPrivate.updateExtensionCommand(
      { extensionId, commandName, keybinding }, resolve)), id, commandName, keybinding);
    await bind('open-overlay', 'Ctrl+T');
    await waitFor(() => guide.run(() => document.getElementById('step-t').classList.contains('done')));
    assert.equal(await guide.run(() => document.getElementById('worked').hidden), true);
    await bind('edit-address', 'Ctrl+L');
    await waitFor(() => guide.run(() => !document.getElementById('worked').hidden));
    await waitFor(async () => !(await worker.run(async (windowId) => chrome.windows.get(windowId).then(() => true, () => false), shortcutsWindow)));
    await worker.run(async () => {
      const tabs = await chrome.tabs.query({ url: chrome.runtime.getURL('src/welcome.html') + '*' });
      await chrome.tabs.remove(tabs.map((tab) => tab.id));
    });
  });
});
