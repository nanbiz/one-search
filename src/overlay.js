import { containsWords, matchScore } from './match.js';
import { browserPages, quickActions } from './quick-actions.js';
import { chatSearch } from './chat-search.js';
import { shortcutsSet } from './shortcut.js';

// What fails on this page goes to the worker, which reports it (report.js).
const forwardError = (error) => chrome.runtime.sendMessage({ type: 'reportError', where: 'overlay', error: { name: error?.name, message: String(error?.message ?? error), stack: error?.stack } }).catch(() => {});
window.addEventListener('error', (event) => forwardError(event.error ?? event.message));
window.addEventListener('unhandledrejection', (event) => forwardError(event.reason));

// When this script began, for the opening's timings.
const scriptRan = Date.now();

// The worker reloads into a newer build of the extension only while no
// overlay holds this connection.
chrome.runtime.connect({ name: 'overlay' });

// The overlay opened instead of a new tab: type an address, a search or the
// name of an action, or pick one of the open tabs, and only then does
// a tab open. It runs over a page (frame) or as a tab of its own (tab).
const params = new URLSearchParams(location.search);
const mode = params.get('mode') ?? 'tab';
// The overlay's own tab is given up for whatever is picked.
const replacing = mode === 'tab';
// Opened to edit the page's address (Ctrl+L): what is picked loads in the
// page's tab.
const editing = params.get('edit') === '1';
const inTargetTab = replacing || editing;
// What it opened holding, shown alone until it is changed.
let editPrefill = null;
// The extension's fixed address, where the overlay opens as a tab, and the
// one chrome.runtime.getURL gives, which use_dynamic_url can make new for
// every browser start.
const overlayPages = [`chrome-extension://${chrome.runtime.id}/src/overlay.html`, chrome.runtime.getURL('src/overlay.html')];

// The text of an overlay closed without a choice is kept for this long, so
// opening it again over the same tab brings the text back.
const KEEP_QUERY_MS = 45_000;
// Actions are offered from this many letters on, unless the name matches
// exactly or from its start, and at most this many of them.
const ACTION_MIN_QUERY = 3;
const ACTION_MIN_SCORE = 92;
const ACTION_STRONG_SCORE = 100_000;
const MAX_ACTIONS = 5;
const MAX_TABS = 6;

const query = document.getElementById('query');
const chip = document.getElementById('chip');
const resultsList = document.getElementById('results');
document.body.classList.add(mode);

let target;
let tabs = [];
let items = [];
let selected = 0;

function isOverlay(tab) {
  return overlayPages.some((page) => (tab.pendingUrl || tab.url || '').startsWith(page));
}

// An address as the row shows it beside the title: host and path, without
// the scheme or a leading www.
function siteOf(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return `${hostname.replace(/^www\./, '')}${pathname === '/' ? '' : pathname}`;
  } catch {
    return url;
  }
}

// History and bookmarks, once the user has let the extension read them. A
// site whose name starts with what is typed is offered as the site itself,
// ahead of the search, as the address bar completes it; single pages from
// history and bookmarks come after the open tabs. Searching history in the
// browser takes some 150 ms a word and the searches queue up while typing, so
// the most recent pages and every bookmark are read once when the overlay
// opens and each query is matched against them here.
const MAX_SITES = 2;
const MAX_PAGES = 4;
const MAX_BOOKMARKS = 3;
// The whole history is read, which takes the browser most of a second for
// ten thousand pages; the last one read is kept for the session, so the
// overlay starts from it at once and reads it afresh behind.
const FIRST_PAGES = 2000;
const ALL_PAGES = 1_000_000;
let remembered = null;

// An entry as matching needs it: its words lower-cased and its site, worked
// out once rather than on every key.
function indexed(entry) {
  const title = entry.title ?? '';
  return { url: entry.url, title, words: `${title} ${entry.url}`.toLowerCase(), host: hostOf(entry.url), weight: (entry.visitCount ?? 1) + 2 * (entry.typedCount ?? 0) };
}

function keep(history, bookmarks) {
  // Sign-in steps are passed through, never gone back to, so they are left
  // out of what the overlay offers.
  const signIn = /\/(signin|ServiceLogin|challenge)\b|\/oauth2?\//i;
  const web = (entry) => /^https?:/.test(entry.url ?? '') && !signIn.test(new URL(entry.url).pathname);
  remembered = {
    history: history.filter(web).map(indexed).sort((a, b) => b.weight - a.weight),
    bookmarks: bookmarks.filter(web).map(indexed),
  };
  if (typed.trim()) {
    render();
    complete();
  }
}

async function remember() {
  if (!chrome.history && !chrome.bookmarks) return;
  const { recallCache } = await chrome.storage.session.get('recallCache');
  if (recallCache) keep(recallCache.history, recallCache.bookmarks);
  const bookmarks = [];
  if (chrome.bookmarks) {
    const walk = (nodes) => nodes.forEach((node) => (node.url ? bookmarks.push(node) : walk(node.children ?? [])));
    walk(await chrome.bookmarks.getTree().catch(() => []));
  }
  if (!chrome.history) return keep([], bookmarks);
  if (!recallCache) keep(await chrome.history.search({ text: '', startTime: 0, maxResults: FIRST_PAGES }), bookmarks);
  const history = await chrome.history.search({ text: '', startTime: 0, maxResults: ALL_PAGES });
  keep(history, bookmarks);
  const slim = (entry) => ({ url: entry.url, title: entry.title, visitCount: entry.visitCount, typedCount: entry.typedCount });
  await chrome.storage.session.set({ recallCache: { history: history.map(slim), bookmarks: bookmarks.map(slim) } }).catch(() => {});
}

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

function isFrontPage(url) {
  try {
    const { pathname } = new URL(url);
    return pathname === '/' || pathname === '';
  } catch {
    return false;
  }
}

function withoutFragment(url) {
  return url.split('#')[0];
}

function recalled(text) {
  if (!remembered) return { sites: [], pages: [] };
  const word = text.trim().toLowerCase();
  const words = word.split(/\s+/);
  // Sites: hosts that start with the typed word, or have a part that does,
  // ranked by how often they were visited.
  const visits = new Map();
  const startsSite = (host) => host.startsWith(word) || host.includes(`.${word}`);
  for (const entry of remembered.history) {
    if (!startsSite(entry.host)) continue;
    let site = visits.get(entry.host);
    if (site) site.count += entry.weight;
    else visits.set(entry.host, site = { host: entry.host, url: entry.url, page: '', count: entry.weight });
    // The site opens on its front page, so that page's title is the one shown
    // for it, never that of another page of the site, such as Google Maps for
    // google.com.
    if (!site.page && isFrontPage(entry.url)) site.page = entry.title;
  }
  const sites = [...visits.values()]
    .sort((a, b) => (b.host.startsWith(word) - a.host.startsWith(word)) || b.count - a.count)
    .slice(0, MAX_SITES)
    .map((site) => {
      const url = `${new URL(site.url).origin}/`;
      return { title: site.host, url, favIconUrl: null, kind: 'Site', page: site.page, pick: () => openAddress(url) };
    });
  // A page shows once, whatever its fragment, and pages of one site with the
  // same title, such as a page reached with different parameters, once too.
  const shown = new Set();
  const seen = (url, title) => {
    const keys = [withoutFragment(url), `${hostOf(url)} ${title ?? ''}`];
    if (keys.some((key) => shown.has(key))) return true;
    keys.forEach((key) => shown.add(key));
    return false;
  };
  for (const item of [...tabs, ...sites.map((site) => ({ url: site.url, title: site.title }))]) {
    if (item.url) shown.add(withoutFragment(item.url));
  }
  const take = (entries, max, kind) => {
    const found = [];
    for (const entry of entries) {
      if (found.length === max) break;
      if (!words.every((part) => entry.words.includes(part)) || seen(entry.url, entry.title)) continue;
      found.push({ title: entry.title || siteOf(entry.url), url: entry.url, favIconUrl: null, kind, pick: () => openAddress(entry.url) });
    }
    return found;
  };
  return { sites, pages: [...take(remembered.history, MAX_PAGES, 'History'), ...take(remembered.bookmarks, MAX_BOOKMARKS, 'Bookmark')] };
}

// Sites with a search of their own, from the list shipped with the extension
// and the ones learned from the sites visited, each with the address that
// searches it, {{{s}}} standing for the search. Read once the overlay shows,
// as the list is large.
let searchAddresses = null;
// Sites without one whose page has a main text box, which the overlay can type
// into.
let textBoxes = {};

async function readSearchAddresses() {
  const [shipped, { learnedSearch = {}, ...typing }] = await Promise.all([
    fetch(chrome.runtime.getURL('src/site-search.json')).then((response) => response.json()).catch(() => ({})),
    chrome.storage.local.get(['learnedSearch', 'textBoxes']),
  ]);
  textBoxes = await chrome.permissions.contains(PAGES).catch(() => false) ? typing.textBoxes ?? {} : {};
  searchAddresses = { ...learnedSearch, ...shipped, ...chatSearch };
  if (!numberMode && !siteSearch) render();
}

// The term a search results page was asked for, read off its address by its
// site's search address, or null.
function searchTermOf(url) {
  const address = searchAddressOf(url);
  if (!address) return null;
  try {
    const page = new URL(url);
    const template = new URL(address.replaceAll('{{{s}}}', 'TERM_HERE'));
    if (hostOf(template.href) !== hostOf(page.href)) return null;
    for (const [name, value] of template.searchParams) {
      if (!value.includes('TERM_HERE') || template.pathname !== page.pathname) continue;
      const [before, after] = value.split('TERM_HERE');
      const found = page.searchParams.get(name) ?? '';
      return found.startsWith(before) && found.endsWith(after) ? found.slice(before.length, found.length - after.length) || null : null;
    }
    const [before, after] = template.pathname.split('TERM_HERE');
    if (after !== undefined && page.pathname.startsWith(before) && page.pathname.endsWith(after) && page.pathname.length > before.length + after.length) {
      return decodeURIComponent(page.pathname.slice(before.length, page.pathname.length - after.length)).replaceAll('+', ' ');
    }
  } catch {
    // An address the URL parser does not take holds no search.
  }
  return null;
}

function searchAddressOf(url) {
  const host = hostOf(url ?? '');
  return host && searchAddresses ? searchAddresses[host] || null : null;
}

function takesTab(item) {
  return item?.kind === 'Site' && Boolean(searchAddressOf(item.url) || textBoxes[hostOf(item.url)]);
}

// Searching one site: Tab on a site that has a search of its own puts the
// site in the field, and what is typed then searches it. On a site that has
// none, but a page with a main text box, it is typed into that page and sent.
let siteSearch = null;

function enterSiteSearch(item) {
  siteSearch = { host: hostOf(item.url), url: item.url, address: searchAddressOf(item.url) };
  chip.replaceChildren(iconImage(item.url, null), Object.assign(document.createElement('span'), { textContent: siteSearch.host }));
  chip.hidden = false;
  query.placeholder = '';
  uncomplete();
  typed = '';
  query.value = '';
  selected = 0;
  render();
}

function leaveSiteSearch() {
  siteSearch = null;
  chip.hidden = true;
  query.placeholder = 'Search or enter address';
  selected = 0;
  render();
}

function siteSearchItems(text) {
  if (!text.trim()) return [];
  if (!siteSearch.address) {
    return [{
      title: text.trim(),
      icon: chrome.runtime.getURL('src/text-cursor-input.svg'),
      glyph: true,
      kind: 'Send to page',
      site: siteSearch.host,
      pick: () => chrome.runtime.sendMessage({ type: 'typeInto', site: siteSearch.host, text: text.trim(), ...(inTargetTab ? { tabId: target.id } : { windowId: target.windowId }) }),
    }];
  }
  const url = siteSearch.address.replaceAll('{{{s}}}', encodeURIComponent(text.trim()));
  return [{ title: text.trim(), url: siteSearch.url, favIconUrl: null, kind: 'Search', site: siteSearch.host, pick: () => openAddress(url) }];
}

// An icon element that falls back to the browser's own copy of the site's
// icon where the site does not let other pages load it.
// Site icons are kept as data for the browser session, by site, so an overlay
// draws them with its first rows rather than waiting for each to load. Each
// shown icon is also loaded anew and replaces the kept one where it changed.
const KEPT_ICONS = 300;
let keptIcons = {};
let keepingIcons = null;

function iconKey(url) {
  try {
    const { protocol, host } = new URL(url);
    return protocol === 'http:' || protocol === 'https:' ? host : null;
  } catch {
    return null;
  }
}

function keepIcon(key, data) {
  if (keptIcons[key] === data) return;
  keptIcons[key] = data;
  // One write gathers the icons that load together, merged with what other
  // overlays kept meanwhile.
  keepingIcons ??= setTimeout(async () => {
    keepingIcons = null;
    const { icons = {} } = await chrome.storage.session.get('icons').catch(() => ({}));
    const merged = Object.entries({ ...icons, ...keptIcons }).slice(-KEPT_ICONS);
    keptIcons = Object.fromEntries(merged);
    await chrome.storage.session.set({ icons: keptIcons }).catch(() => {});
  }, 500);
}

// The icon as a data address, read off the image the browser loaded.
function iconData(image) {
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth || 32;
  canvas.height = image.naturalHeight || 32;
  canvas.getContext('2d').drawImage(image, 0, 0);
  return canvas.toDataURL('image/png');
}

function iconImage(url, favIconUrl) {
  const icon = document.createElement('img');
  icon.alt = '';
  icon.decoding = 'sync';
  if (favIconUrl?.startsWith('data:')) {
    icon.src = favIconUrl;
    return icon;
  }
  const key = iconKey(url);
  const fresh = iconFor(url);
  if (!key) {
    icon.src = fresh;
    return icon;
  }
  icon.src = keptIcons[key] ?? fresh;
  const loading = keptIcons[key] ? new Image() : icon;
  if (loading !== icon) loading.src = fresh;
  loading.addEventListener('load', () => {
    const data = iconData(loading);
    keepIcon(key, data);
    if (loading !== icon && icon.src !== data) icon.src = data;
  }, { once: true });
  return icon;
}

// The browser's own icon for the page, which it keeps for every page it has
// shown and serves from the extension's origin.
function iconFor(url) {
  return chrome.runtime.getURL(`/_favicon/?${new URLSearchParams({ pageUrl: url, size: 32 })}`);
}

// The file address of a path as a file manager or a title bar gives it, in the
// quotes of Windows' Copy as path or without: on a drive, on a network share or,
// outside Windows, from the root. A path from the root holds no spaces, since
// text like "/r/rust memes" is a search. Every character of a path is literal,
// so one like # or % is escaped.
function fileAddressOf(value) {
  const path = value.replace(/^"(.*)"$/, '$1');
  const slashed = path.replaceAll('\\', '/');
  const escaped = (text) => text.split('/').map(encodeURIComponent).join('/');
  if (/^[a-z]:\//i.test(slashed)) return `file:///${slashed.slice(0, 2)}${escaped(slashed.slice(2))}`;
  if (path.startsWith('\\\\')) return `file:${escaped(slashed)}`;
  if (path.startsWith('/') && !/\s/.test(path) && !navigator.platform.startsWith('Win')) return `file://${escaped(path)}`;
  return null;
}

// Turns typed text into an address where it reads as one: a path, a scheme, or
// one word with a dot, a port or localhost.
function addressOf(text) {
  const value = text.trim();
  if (!value) return null;
  const file = fileAddressOf(value);
  if (file) return file;
  if (/\s/.test(value)) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value) || /^(about|chrome|data|file|view-source):/i.test(value)) return value;
  const host = value.split(/[/?#]/)[0];
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?$/i.test(host)) return `http://${value}`;
  if (/^[^.:]+(\.[^.:]+)*\.[a-z]{2,}(:\d+)?$/i.test(host) || /^\[[0-9a-f:]+\](:\d+)?$/i.test(host)) return `https://${value}`;
  return null;
}

// The page's zoom leaves the overlay's size alone, also when it changes while
// the overlay is open.
if (mode === 'frame') {
  const tabId = Number(params.get('tab'));
  // A zoom change event carries no default zoom; the tab's settings hold it.
  const tellZoom = () => Promise.all([chrome.tabs.getZoom(tabId), chrome.tabs.getZoomSettings(tabId)]).then(([factor, settings]) => {
    window.parent.postMessage({ oneSearchZoom: factor / (settings.defaultZoomFactor || 1) }, '*');
  }, () => {});
  tellZoom();
  chrome.tabs.onZoomChange.addListener((change) => {
    if (change.tabId === tabId) tellZoom();
  });
}

function close() {
  if (mode === 'frame') {
    reportSteps({ closed: Date.now() });
    window.parent.postMessage('one-search:close', '*');
  }
}

// The opening's steps go to the worker once, when the box is open or, closed
// before, when it closes.
let reportSteps = () => {};

// Leaving without a choice. The overlay that took a New Tab page's place goes
// with its tab, back to the tab selected before, as long as the window keeps
// another tab.
async function dismiss() {
  // A key pressed while the overlay starts acts once it knows its own tab.
  await started;
  await keepQuery();
  if (mode === 'tab' && (params.get('newtab') === '1' || params.get('closes') === '1') && target) {
    const others = (await chrome.tabs.query({ windowId: target.windowId })).filter((tab) => tab.id !== target.id);
    if (others.length > 0) {
      const back = others.find((tab) => tab.id === Number(params.get('back')));
      if (back) await chrome.tabs.update(back.id, { active: true });
      await chrome.tabs.remove(target.id);
      return;
    }
  }
  close();
}

// Going to another tab of the window cancels the overlay, as it does the
// browser's own address bar: over a page it closes, and as a tab that stands
// for a new tab it goes with its tab. Picking something selects another tab
// too, and goes its own way.
let picking = false;
chrome.tabs.onActivated.addListener(async ({ tabId, windowId }) => {
  await started;
  if (picking || !target || windowId !== target.windowId || tabId === target.id) return;
  await keepQuery();
  if (mode === 'frame') close();
  else if (params.get('newtab') === '1' || params.get('closes') === '1') await chrome.tabs.remove(target.id).catch(() => {});
});

async function keepQuery() {
  // A search of one site is not kept: its text alone would come back as a
  // search of the web.
  const text = siteSearch ? '' : typed;
  await chrome.storage.session.set({ overlayQuery: { text, tabId: target?.id, at: Date.now() } });
}

async function forgetQuery() {
  await chrome.storage.session.remove('overlayQuery');
}

// A page picked loads in the tab being given up; elsewhere it opens in a new
// tab.
async function openAddress(address) {
  // The browser refuses a local file without its file access, so the address
  // leads to the page holding that switch.
  const url = isFileAddress(address) && !filesAllowed ? filesPage : address;
  if (inTargetTab) await chrome.tabs.update(target.id, { url });
  else await chrome.tabs.create({ windowId: target.windowId, url });
}

async function search(text) {
  if (inTargetTab) await chrome.search.query({ text, tabId: target.id });
  else await chrome.search.query({ text, disposition: 'NEW_TAB' });
}

// Switching to another tab closes the tab being given up.
async function leaveOwnTab() {
  if (replacing) await chrome.tabs.remove(target.id);
}

async function selectTab(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  if (tab.windowId !== target.windowId) await chrome.windows.update(tab.windowId, { focused: true });
  await leaveOwnTab();
}

// A browser that shows its pinned tabs in every window has one of each per
// window; a pinned page is offered once, the tab in this window first.
function tabItems(text) {
  const offered = new Set();
  return [...tabs]
    .sort((a, b) => (b.windowId === target.windowId) - (a.windowId === target.windowId))
    .filter((tab) => {
      if (!tab.pinned) return true;
      const address = withoutFragment(tab.url);
      if (offered.has(address)) return false;
      offered.add(address);
      return true;
    })
    .filter((tab) => tab.id !== target.id && !isOverlay(tab))
    .filter((tab) => containsWords(text, `${shownAs(tab).title} ${tab.url ?? ''}`))
    .slice(0, MAX_TABS)
    .map((tab) => ({ ...shownAs(tab), url: tab.url, kind: 'Switch to Tab', pick: () => selectTab(tab) }));
}

// The title and icon a tab is shown with. A pinned tab the browser has not
// loaded in this window may have only its address for a title; a loaded tab
// at that address lends it its own.
function shownAs(tab) {
  const loaded = tab.pinned && tab.status === 'unloaded'
    && tabs.find((other) => other.status !== 'unloaded' && withoutFragment(other.url) === withoutFragment(tab.url));
  const { title, favIconUrl } = loaded || tab;
  return { title: title || tab.url, favIconUrl };
}

function actionItems(text) {
  const actions = quickActions
    .filter((action) => action.available(target))
    .map((action) => ({ title: action.label, icon: action.icon, kind: 'Action', pick: () => action.run(target) }));
  const pages = browserPages()
    .map((page) => ({ title: page.label, icon: page.icon, site: page.address, kind: page.kind, pick: () => openAddress(page.address) }));
  const typedLower = text.trim().toLowerCase();
  return [...actions, ...pages]
    .map((item) => ({ item, score: matchScore(text, item.title) }))
    .filter(({ score }) => score !== null
      && (score >= ACTION_STRONG_SCORE || (text.trim().length >= ACTION_MIN_QUERY && score > ACTION_MIN_SCORE)))
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_ACTIONS)
    // Each typed word starting a word of its name, an action is what was
    // meant and comes first; met only letter by letter ("series" in Search
    // Engines), it comes after the sites and the search.
    .map(({ item, score }) => {
      const words = item.title.toLowerCase().split(/\s+/);
      const named = score >= ACTION_STRONG_SCORE || typedLower.split(/\s+/).every((typedWord) => words.some((word) => word.startsWith(typedWord)));
      return { ...item, glyph: true, named };
    });
}

function results(text) {
  if (!text.trim()) return [];
  const address = addressOf(text);
  const searchItem = { title: text.trim(), icon: chrome.runtime.getURL('src/search.svg'), glyph: true, kind: 'Search', pick: () => search(text.trim()) };
  const first = address
    ? [{ title: address, url: address, favIconUrl: null, kind: 'Open', pick: () => openAddress(address) }]
    : [searchItem];
  const { sites, pages } = recalled(text);
  // A visited site whose address starts with what is typed comes first, even
  // where the text reads as an address of its own ("photos.go" is on its way
  // to photos.google.com); otherwise a typed address opens as it is.
  const typedLower = text.trim().toLowerCase();
  const siteAhead = sites.some((site) => site.title.startsWith(typedLower) && site.title !== typedLower);
  const actions = actionItems(text);
  return [
    ...actions.filter((item) => item.named),
    ...(!address || siteAhead ? sites : []),
    ...first,
    ...(address && !siteAhead ? sites : []),
    ...actions.filter((item) => !item.named),
    ...tabItems(text),
    ...pages,
    ...(address ? [searchItem] : []),
  ];
}

// Each of the window's tabs has a key that picks it: Alt with the key, or
// the key alone in number mode. Single keys come first, 1 to 9 then a to z,
// and from the 36th tab on 0 followed by one of them.
const KEYS = '123456789abcdefghijklmnopqrstuvwxyz';

function keyOf(index) {
  if (index < KEYS.length) return KEYS[index];
  return index < 2 * KEYS.length ? `0${KEYS[index - KEYS.length]}` : '';
}

// The tab the overlay stands for: the page it is drawn over, or, as a tab of
// its own, the tab it was opened from.
function currentTabId() {
  return mode === 'frame' ? target?.id : Number(params.get('back'));
}

// The window's tabs in the order of its tab strip, pinned ones first as the
// strip has them.
function tabRows() {
  return tabs
    .filter((tab) => tab.windowId === target.windowId && !isOverlay(tab))
    .sort((a, b) => a.index - b.index)
    .map((tab, index) => {
      const current = tab.id === currentTabId();
      return {
        ...shownAs(tab),
        url: tab.pendingUrl || tab.url,
        kind: current ? 'Current' : tab.pinned ? 'Pinned' : '',
        key: keyOf(index),
        tabId: tab.id,
        current,
        pick: () => selectTab(tab),
      };
    });
}

// With nothing typed, or in number mode, the overlay lists the window's
// tabs; nothing is selected until the arrow keys move into the list.
function listingTabs() {
  return numberMode || (!siteSearch && !typed.trim());
}

// Number mode shows every tab of the window at once, each row with its site
// for as long as that fits: one column up to the window's height, then columns
// wide enough for title and site, then lower rows. Only tabs that still do not
// fit leave narrow columns of titles alone, with rows as low as it takes.
const ROW_HEIGHTS = [50, 40];
const FULL_WIDTH = 418;
const TITLE_WIDTH = 187;
const COMPACT_ROW_HEIGHT = 42;
const MIN_ROW_HEIGHT = 24;
const MAX_COLUMNS = 4;
const EDGE = 24;
const NUMBERS_PADDING = 18;

function numbersLayout(count) {
  const space = innerHeight - 2 * EDGE - NUMBERS_PADDING;
  const width = innerWidth * 0.94;
  const columnsOf = (wide) => Math.max(1, Math.min(MAX_COLUMNS, Math.floor(width / wide)));
  const placed = (columns, height, compact) => {
    const rows = Math.ceil(count / columns);
    const top = Math.max(EDGE, Math.min(Math.max(EDGE, innerHeight / 2 - 198), innerHeight - EDGE - NUMBERS_PADDING - rows * height));
    return { columns, rows, height, top, compact, width: columns === 1 ? '' : `${Math.min(width, columns * (compact ? 319 : 594))}px` };
  };
  for (const height of ROW_HEIGHTS) {
    const columns = Math.ceil(count / Math.max(1, Math.floor(space / height)));
    if (columns <= columnsOf(FULL_WIDTH)) return placed(Math.max(1, columns), height, false);
  }
  const columns = Math.min(columnsOf(TITLE_WIDTH), count);
  const height = Math.floor(space / Math.ceil(count / columns));
  return placed(columns, Math.max(MIN_ROW_HEIGHT, Math.min(COMPACT_ROW_HEIGHT, height)), true);
}

// The list fades out at an edge it continues past. The rows' own places tell
// how long it is, as rows on their way to them count as overflow too.
function showMore() {
  const bottom = Math.max(0, ...[...resultsList.children].map((element) => element.offsetTop + element.offsetHeight));
  const hidden = bottom - resultsList.offsetTop - resultsList.clientHeight;
  resultsList.classList.toggle('above', hidden > 1 && resultsList.scrollTop > 1);
  resultsList.classList.toggle('below', hidden > 1 && resultsList.scrollTop < hidden);
}

function render() {
  // The box opens out of its bar with its first rows; until then what
  // changes them is drawn with them.
  if (box.classList.contains('opening')) return;
  const text = typed;
  showFilesOffer();
  items = listingTabs() ? tabRows() : siteSearch ? siteSearchItems(text) : results(text);
  selected = Math.min(selected, Math.max(items.length - 1, 0));
  const { columns, rows, height, top, compact, width } = numberMode ? numbersLayout(items.length) : { columns: 1 };
  box.classList.toggle('numbers', numberMode);
  document.body.classList.toggle('numbers', numberMode);
  box.dataset.columns = String(columns);
  resultsList.style.gridTemplateRows = columns > 1 ? `repeat(${rows}, auto)` : '';
  box.classList.toggle('compact', compact === true);
  box.style.width = width ?? '';
  box.style.setProperty('--row', `${height ?? ROW_HEIGHTS[0]}px`);
  box.style.marginTop = top === undefined ? '' : `${top}px`;
  resultsList.replaceChildren();
  // Opened to edit an address, it shows the address alone until it changes;
  // Enter still acts on the first row.
  // Number mode lists the tabs all the same, as it hides the field.
  const untouched = editPrefill !== null && text === editPrefill && !numberMode;
  (untouched ? [] : items).forEach((item, index) => {
    const element = row(item);
    if (item.tabId !== undefined) element.dataset.key = String(item.tabId);
    const isSelected = index === selected && (!listingTabs() || keyboardOnTabs);
    element.classList.toggle('selected', isSelected);
    // The selected site that has a search of its own takes Tab to search it.
    if (isSelected && takesTab(item)) {
      const key = document.createElement('span');
      key.className = 'tabkey';
      key.append(Object.assign(document.createElement('img'), { src: 'tab.svg', alt: '', className: 'glyph' }), 'Tab');
      element.querySelector('.kind').before(key);
    }
    element.classList.toggle('current', item.current === true);
    element.addEventListener('mousedown', (event) => event.preventDefault());
    element.addEventListener('click', () => pick(index));
    resultsList.append(element);
  });
  for (const element of resultsList.children) fadeInAsOpening(element);
  resultsList.querySelector('.selected')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  showMore();
}

resultsList.addEventListener('scroll', showMore);
new ResizeObserver(showMore).observe(resultsList);

function row(item) {
  const element = document.createElement('div');
  element.className = 'row';
  element.setAttribute('role', 'option');
  const icon = item.icon ? document.createElement('img') : iconImage(item.url, item.favIconUrl);
  if (item.icon) {
    icon.src = item.icon;
    icon.alt = '';
  }
  icon.classList.toggle('glyph', Boolean(item.glyph));
  const title = document.createElement('span');
  title.className = 'title';
  title.textContent = item.title;
  const site = document.createElement('span');
  site.className = 'site';
  site.textContent = item.site ?? (item.url && item.kind !== 'Open' && item.kind !== 'Site' ? siteOf(item.url) : '');
  const kind = document.createElement('span');
  kind.className = 'kind';
  kind.textContent = item.kind;
  if (item.key !== undefined) {
    const key = document.createElement('span');
    key.className = 'key';
    key.textContent = item.key;
    element.append(key);
  }
  element.append(icon, title, site, kind);
  return element;
}

// The list of tabs takes the selection only once the arrow keys reach it.
let keyboardOnTabs = false;

async function pick(index) {
  picking = true;
  const item = items[index];
  if (!item) return;
  // Over a page the overlay is hidden, and that painted, before it acts: the
  // page left behind keeps its last picture until it is shown again.
  if (mode === 'frame') {
    // The page confirms once it has painted the overlay hidden; a frame the
    // browser no longer draws gets no animation frames of its own to wait on.
    await new Promise((resolve) => {
      const done = () => {
        window.removeEventListener('message', onHidden);
        resolve();
      };
      const onHidden = (event) => {
        if (event.source === window.parent && event.data === 'one-search:hidden') done();
      };
      window.addEventListener('message', onHidden);
      setTimeout(done, 100);
      window.parent.postMessage('one-search:hide', '*');
    });
  }
  await forgetQuery();
  try {
    await item.pick();
  } finally {
    close();
  }
}

function move(step) {
  if (items.length === 0) return;
  if (listingTabs() && !keyboardOnTabs) {
    keyboardOnTabs = true;
    // From the tab the overlay was opened over, as that is where the user is.
    const current = items.findIndex((item) => item.current);
    const from = current === -1 && step > 0 ? -1 : Math.max(current, 0);
    selected = (from + step + items.length) % items.length;
  } else {
    selected = (selected + step + items.length) % items.length;
  }
  uncomplete();
  render();
}

// What the user typed; the field can hold more, the rest of an address the
// overlay fills in and selects, as the address bar completes one.
let typed = '';
let completing = false;
const hint = document.getElementById('hint');
const measure = document.createElement('canvas').getContext('2d');

// Fills in the rest of the top row's site after what was typed, selected so
// the next key replaces it, with the icon and title of the page that opens,
// the site's front page, behind it.
function complete() {
  const top = items[0];
  if (siteSearch || !completing || selected !== 0 || !top || top.kind !== 'Site' || !typed || /\s/.test(typed)
    || !top.title.toLowerCase().startsWith(typed.toLowerCase()) || top.title.length === typed.length) {
    uncomplete();
    return;
  }
  query.value = typed + top.title.slice(typed.length);
  query.setSelectionRange(typed.length, query.value.length, 'forward');
  query.classList.add('completing');
  const style = getComputedStyle(query);
  measure.font = `${style.fontSize} ${style.fontFamily}`;
  hint.style.left = `${query.offsetLeft + measure.measureText(query.value).width + 14}px`;
  hint.replaceChildren(iconImage(top.url, null), Object.assign(document.createElement('span'), { textContent: top.page || top.title }));
  hint.hidden = false;
}

function uncomplete() {
  hint.hidden = true;
  query.classList.remove('completing');
  if (query.value !== typed) {
    query.value = typed;
    query.setSelectionRange(typed.length, typed.length);
  }
}

// Keys typed over the page before the overlay had the keyboard come from the
// page once the overlay is ready. They were typed before anything typed here,
// so they go in front of it, or in place of a kept query still selected.
let typedHere = false;
function takeTyped(text) {
  if (!text) return;
  if (typedHere) query.setRangeText(text, 0, 0, 'preserve');
  else query.setRangeText(text, query.selectionStart, query.selectionEnd, 'end');
  query.dispatchEvent(new InputEvent('input', { inputType: 'insertText', data: text }));
}
window.addEventListener('message', (event) => {
  if (event.source !== window.parent || event.data?.oneSearchStart !== undefined || typeof event.data?.oneSearchTyped !== 'string') return;
  takeTyped(event.data.oneSearchTyped);
});

query.addEventListener('input', (event) => {
  if (event.isTrusted) typedHere = true;
  typed = query.value;
  completing = event.inputType?.startsWith('insert') ?? true;
  selected = 0;
  keyboardOnTabs = false;
  render();
  complete();
});

// The filled-in rest becomes typed text with the arrow or End key.
query.addEventListener('keydown', (event) => {
  const filled = query.value !== typed && query.selectionEnd === query.value.length;
  if (filled && (event.key === 'ArrowRight' || event.key === 'End')) {
    event.preventDefault();
    typed = query.value;
    hint.hidden = true;
    query.classList.remove('completing');
    query.setSelectionRange(typed.length, typed.length);
    selected = 0;
    render();
  }
});

// Number mode: Alt pressed on its own turns typing off and the tabs' keys on
// at once, so a key picks its tab while Alt is held or, once Alt is let go,
// alone; Alt tapped again turns typing back on, with what was typed kept, and
// Escape closes the overlay as it always does.
const box = document.getElementById('box');
let numberMode = false;
// The first half of a two key label, 0, waiting for the second.
let pendingKey = '';
let altAlone = false;
// Number mode came on with this press of Alt, which shows the tabs' keys as
// soon as Alt goes down.
let altEntered = false;
// Alt held this long shows the tabs' keys only while it is down: let go, the
// field comes back to type in. A shorter press is a tap.
const ALT_HOLD_MS = 400;
let altDownAt = 0;

// A change of the box moves what stays from where it was to where it goes,
// and fades in what is new: each tab's row slides to its new place and the
// box's surface grows to its new size, so its corners and border keep their
// shape, which scaling it would squash. The surface is a layer of its own that
// nothing else is laid out by, so each frame of it costs little.
// Each animation shows its first frame from when it is made until the
// compositor starts it, rather than where it ends: started a frame apart, the
// shadow would otherwise show at the box's full size under a box still shut.
const GLIDE = { duration: 180, easing: 'cubic-bezier(0.2, 0.8, 0.2, 1)', fill: 'backwards' };
const sheet = document.getElementById('sheet');
const shade = document.getElementById('shade');

// The surface lies under the box, or while a glide runs, under every place
// the glide takes the box through, and shows only as much as its clip lets.
let gliding = null;

function placeSheet(area = null) {
  if (gliding && !area) return;
  const { left, top, width, height } = area ?? box.getBoundingClientRect();
  Object.assign(sheet.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
  if (!area) Object.assign(shade.style, { left: `${left}px`, top: `${top}px`, width: `${width}px`, height: `${height}px` });
}

function rowPlaces() {
  return new Map([...resultsList.querySelectorAll('.row[data-key]')].map((row) => [row.dataset.key, row.getBoundingClientRect()]));
}

// The box's opening out of its bar: the surface's animation, where the box's
// top lies, how tall it began and how much it grows.
let openingRun = null;

// Whether the box is still opening out of its bar. An opening ends when it
// is done, or early when the box's size changes meanwhile.
const stillOpening = () => openingRun?.surface.playState === 'running';

// A row or offer fades in as the growing edge reaches it. One a redraw puts
// in while the box still opens fades in from where the opening has got to,
// so no row shows ahead of the edge.
function fadeInAsOpening(element) {
  if (!stillOpening()) return;
  const elapsed = openingRun.surface.currentTime ?? 0;
  const reach = Math.min(Math.max((element.getBoundingClientRect().bottom - openingRun.top - openingRun.start) / openingRun.growth, 0), 1);
  element.animate([{ opacity: 0, transform: 'translateY(-6px)' }, { opacity: 1, transform: 'none' }],
    { duration: 150, delay: GLIDE.duration * glideTimeAt(reach) - elapsed, easing: 'ease-out', fill: 'backwards' });
}

// How far the glide's easing has come after this share of its time.
function glideAt(time) {
  const [x1, y1, x2, y2] = [0.2, 0.8, 0.2, 1];
  const at = (a, b, t) => 3 * a * t * (1 - t) ** 2 + 3 * b * t ** 2 * (1 - t) + t ** 3;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 24; step++) {
    const middle = (low + high) / 2;
    if (at(x1, x2, middle) < time) low = middle;
    else high = middle;
  }
  return at(y1, y2, high);
}

// The share of the glide's time after which its easing has come this share
// of the way, read off its curve.
function glideTimeAt(progress) {
  const [x1, y1, x2, y2] = [0.2, 0.8, 0.2, 1];
  const at = (a, b, t) => 3 * a * t * (1 - t) ** 2 + 3 * b * t ** 2 * (1 - t) + t ** 3;
  let low = 0;
  let high = 1;
  for (let step = 0; step < 24; step++) {
    const middle = (low + high) / 2;
    if (at(y1, y2, middle) < progress) low = middle;
    else high = middle;
  }
  return at(x1, x2, high);
}

function glide(change, { opening = false, startedAt = null, from = 0, endsAt = null } = {}) {
  let before = box.getBoundingClientRect();
  const rows = rowPlaces();
  for (const animation of [...sheet.getAnimations(), ...shade.getAnimations()]) animation.cancel();
  gliding = null;
  change();
  placeSheet();
  if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
  const after = box.getBoundingClientRect();
  // The bar the page drew opens toward the height the box had last time, and
  // this frame, unseen, takes its place once it stands open (endsAt). Where
  // this box is that tall it stands open with its rows meanwhile; otherwise
  // it waits at that height and goes on from there once it shows. Where the
  // bar had already opened all the way, it goes on from there at once.
  const elapsed = startedAt ? Math.min(Math.max(Date.now() - startedAt, 0), GLIDE.duration) : 0;
  const sameCurve = startedAt && Math.abs(from - after.height) <= 1;
  const unseen = endsAt ? Math.max(endsAt - Date.now(), 0) : 0;
  if (startedAt && !sameCurve && from > before.height) {
    const height = unseen > 0 ? from : before.height + (from - before.height) * glideAt(elapsed / GLIDE.duration);
    before = { left: before.left, right: before.right, width: before.width, top: before.top, height, bottom: before.top + height };
  }
  if (after.width > 0 && after.height > 0 && (before.width !== after.width || before.height !== after.height || before.top !== after.top)) {
    // The surface, its shadow and what the box holds all move on the
    // compositor: the surface is clipped from where the box was to where it
    // is, the shadow scaled from the one to the other, and the box, which
    // holds its content at its new size already, clipped to the surface. So
    // nothing the box holds shows past the surface, in any frame.
    const area = {
      left: Math.min(before.left, after.left),
      top: Math.min(before.top, after.top),
      right: Math.max(before.right, after.right),
      bottom: Math.max(before.bottom, after.bottom),
    };
    const run = { after };
    gliding = run;
    placeSheet({ left: area.left, top: area.top, width: area.right - area.left, height: area.bottom - area.top });
    const radius = getComputedStyle(sheet).borderRadius;
    const within = (rect) => `inset(${rect.top - area.top}px ${area.right - rect.right}px ${area.bottom - rect.bottom}px ${rect.left - area.left}px round ${radius})`;
    const surface = sheet.animate([{ clipPath: within(before) }, { clipPath: within(after) }], GLIDE);
    const shadow = shade.animate([
      { transform: `translate(${before.left - after.left}px, ${before.top - after.top}px) scale(${before.width / after.width}, ${before.height / after.height})` },
      { transform: 'none' },
    ], GLIDE);
    surface.finished.then(() => {
      if (gliding !== run) return;
      gliding = null;
      placeSheet();
    }, () => {});
    if (opening) openingRun = { surface, top: after.top, start: before.height, growth: Math.max(after.height - before.height, 1) };
    const inset = `inset(${before.top - after.top}px ${after.right - before.right}px ${after.bottom - before.bottom}px ${before.left - after.left}px round ${radius})`;
    const clip = box.animate([{ clipPath: inset }, { clipPath: `inset(0 round ${radius})` }], GLIDE);
    // An opening the bar drawn in the page began goes on from where that
    // has got to, on the same curve.
    if (sameCurve && unseen > 0) {
      // Unseen until the bar stands open, it stands open at once and draws
      // nothing new until it shows: whatever frame of it the browser drew
      // last, the page shows the open box.
      for (const animation of [surface, shadow, clip]) animation.finish();
    } else if (sameCurve) {
      for (const animation of [surface, shadow, clip]) animation.currentTime = elapsed;
    } else if (unseen > 0) {
      for (const animation of [surface, shadow, clip]) animation.currentTime = -unseen;
    }
  }
  // As the box opens out of its bar, each row and offer fades in as the
  // growing edge reaches it, so none sits against the edge; what a later
  // change adds fades in where it is.
  // Where the bar drawn in the page opens all the way before this box takes
  // its place, its rows are there at once: the box has stood open and empty
  // for as long as the opening took.
  const appearing = (element) => {
    if (opening && stillOpening() && !(sameCurve && unseen > 0)) fadeInAsOpening(element);
    else if (!opening) element.animate([{ opacity: 0 }, { opacity: 1 }], GLIDE);
  };
  for (const row of resultsList.querySelectorAll('.row')) {
    const was = rows.get(row.dataset.key);
    if (!was) {
      appearing(row);
      continue;
    }
    const now = row.getBoundingClientRect();
    if (was.left !== now.left || was.top !== now.top) {
      row.animate([{ transform: `translate(${was.left - now.left}px, ${was.top - now.top}px)` }, { transform: 'none' }], GLIDE);
    }
  }
  if (opening) {
    for (const offer of box.querySelectorAll('.offer:not([hidden])')) appearing(offer);
  }
}

// The surface follows the box whenever its size changes otherwise, as with
// each key typed. A resize of the frame, as when it learns the page's zoom,
// moves the box under a glide that still runs, which then ends where the box
// lies now.
// A change of the box's size outside a glide while one runs, as when the
// sites' searches arrive, ends the glide with the surface under the box.
new ResizeObserver(() => {
  if (gliding) {
    const { width, height } = box.getBoundingClientRect();
    if (width === gliding.after.width && height === gliding.after.height) return;
    for (const animation of [...sheet.getAnimations(), ...shade.getAnimations()]) animation.cancel();
    gliding = null;
  }
  placeSheet();
}).observe(box);
window.addEventListener('resize', () => {
  for (const animation of [...sheet.getAnimations(), ...shade.getAnimations()]) animation.cancel();
  gliding = null;
  placeSheet();
});
window.addEventListener('scroll', () => placeSheet(), true);

function setNumberMode(on) {
  numberMode = on;
  pendingKey = '';
  keyboardOnTabs = false;
  selected = 0;
  if (on) uncomplete();
  glide(render);
  if (!on) {
    // The field, hidden in number mode, lost the keyboard with it.
    query.focus();
    complete();
  }
}

// The key a keyboard event stands for as a tab's label, read from the key's
// place so Alt, which changes the character on some layouts, keeps it.
function labelKey(event) {
  const digit = /^Digit([0-9])$/.exec(event.code);
  if (digit) return digit[1];
  const letter = /^Key([A-Z])$/.exec(event.code);
  return letter ? letter[1].toLowerCase() : null;
}

function pickKey(label) {
  const index = items.findIndex((item) => item.key === label);
  if (index !== -1) pick(index);
}

// The arrows move through the list while Alt is held, and the list stays, with
// the row they reached, once it is let go.
function keepNumberMode(event) {
  if (event.altKey) altEntered = false;
}

document.addEventListener('keydown', (event) => {
  const key = event.key;
  altAlone = key === 'Alt' && !event.repeat && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  if (key === 'Alt') {
    event.preventDefault();
    if (altAlone && !numberMode) {
      altEntered = true;
      altDownAt = performance.now();
      setNumberMode(true);
    }
    return;
  }
  // Alt with a tab's key picks that tab, whatever is typed.
  const label = labelKey(event);
  if (label && label !== '0' && event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey && !navigator.platform.startsWith('Mac')) {
    event.preventDefault();
    if (!listingTabs()) {
      items = tabRows();
    }
    pickKey(label);
    return;
  }
  if (numberMode && !event.ctrlKey && !event.metaKey && !event.altKey && label) {
    event.preventDefault();
    if (pendingKey) {
      pickKey(pendingKey + label);
      pendingKey = '';
    } else if (label === '0') {
      pendingKey = '0';
    } else {
      pickKey(label);
    }
    return;
  }
  if (key === 'Tab' && !event.shiftKey && !event.ctrlKey && !event.altKey && !event.metaKey && !numberMode && !siteSearch) {
    const item = items[selected];
    if (takesTab(item)) {
      event.preventDefault();
      enterSiteSearch(item);
      return;
    }
  }
  if (key === 'Backspace' && siteSearch && !numberMode && query.value === '') {
    event.preventDefault();
    leaveSiteSearch();
    return;
  }
  if (key === 'Escape') {
    event.preventDefault();
    dismiss();
  } else if (numberMode && key.length === 1 && !event.ctrlKey && !event.metaKey) {
    // Typing is off in number mode.
    event.preventDefault();
  } else if (key === 'ArrowDown' || (event.ctrlKey && key === 'n')) {
    event.preventDefault();
    keepNumberMode(event);
    move(1);
  } else if (key === 'ArrowUp' || (event.ctrlKey && key === 'p')) {
    event.preventDefault();
    keepNumberMode(event);
    move(-1);
  } else if (key === 'Enter') {
    event.preventDefault();
    if (!listingTabs() || keyboardOnTabs) pick(selected);
  }
});

// Alt tapped alone keeps the number mode its press brought, or, pressed in
// number mode, turns typing back on; let go after being held, or after
// another key that neither picked a tab nor moved to one, typing comes back.
// The page tells a press of the shortcut from its repetitions by the release
// of a key, which reaches whichever of the two has the keyboard.
window.addEventListener('keyup', () => {
  if (mode === 'frame') window.parent.postMessage('one-search:released', '*');
}, true);

document.addEventListener('keyup', (event) => {
  if (event.key !== 'Alt') return;
  event.preventDefault();
  if (altEntered) {
    if (!altAlone || performance.now() - altDownAt >= ALT_HOLD_MS) setNumberMode(false);
  } else if (altAlone) {
    setNumberMode(!numberMode);
  }
  altAlone = false;
  altEntered = false;
});

window.addEventListener('resize', () => {
  if (!target) return;
  render();
  placeSheet();
});

// Alt let go outside the overlay is no tap.
window.addEventListener('blur', () => {
  altAlone = false;
  altEntered = false;
});

// A click beside the box over a page closes the overlay.
document.addEventListener('mousedown', (event) => {
  if (mode === 'frame' && !document.getElementById('box').contains(event.target)) {
    dismiss();
  }
});

// Focused by script, as a frame from another origin than the page it is
// drawn over may not take focus through autofocus.
query.focus();
window.addEventListener('focus', () => query.focus());

function isFileAddress(text) {
  return /^file:/i.test(addressOf(text) ?? '');
}

const filesOffer = document.getElementById('files');
const filesPage = `chrome://extensions/?id=${chrome.runtime.id}`;
let filesAllowed = true;
let filesDismissed = false;
let onFilePage = false;

// Offered while the browser keeps the extension from local files, over one or
// with one typed, until the user turns that on or dismisses the row.
function showFilesOffer() {
  filesOffer.hidden = filesAllowed || filesDismissed || !(onFilePage || isFileAddress(typed));
}

for (const button of filesOffer.querySelectorAll('button')) {
  button.addEventListener('mousedown', (event) => event.preventDefault());
}
document.getElementById('files-allow').addEventListener('click', async () => {
  await openAddress(filesPage);
  close();
});
document.getElementById('files-dismiss').addEventListener('click', async () => {
  filesDismissed = true;
  showFilesOffer();
  query.focus();
  await chrome.storage.local.set({ filesDismissed: true });
});

const setup = document.getElementById('setup');

// The row stays until the overlay is on both Ctrl+T and Ctrl+L or the row is
// dismissed. A dismissal from before Ctrl+L, kept as setupDismissed, asked
// about Ctrl+T alone, so it is asked once more.
async function offerSetup() {
  const [set, { shortcutsDismissed }] = await Promise.all([
    shortcutsSet(),
    chrome.storage.local.get('shortcutsDismissed'),
  ]);
  setup.hidden = shortcutsDismissed || set;
}

for (const button of setup.querySelectorAll('button')) {
  button.addEventListener('mousedown', (event) => event.preventDefault());
}
document.getElementById('setup-open').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'openSetup', windowId: target?.windowId });
  close();
});
document.getElementById('setup-dismiss').addEventListener('click', async () => {
  setup.hidden = true;
  query.focus();
  await chrome.storage.local.set({ shortcutsDismissed: true });
});

const pagesOffer = document.getElementById('pages');
const PAGES = { origins: ['<all_urls>'] };

// Offered where the overlay had to open as a tab for a New Tab page, until
// the user lets it draw on pages or dismisses the row.
async function offerPages() {
  if (mode !== 'tab' || params.get('newtab') !== '1') return;
  const [allowed, { pagesDismissed }] = await Promise.all([
    chrome.permissions.contains(PAGES),
    chrome.storage.local.get('pagesDismissed'),
  ]);
  pagesOffer.hidden = allowed || pagesDismissed === true;
}

for (const button of pagesOffer.querySelectorAll('button')) {
  button.addEventListener('mousedown', (event) => event.preventDefault());
}
document.getElementById('pages-allow').addEventListener('click', async () => {
  const allowed = await chrome.permissions.request(PAGES).catch(() => false);
  if (allowed) pagesOffer.hidden = true;
  query.focus();
});
document.getElementById('pages-dismiss').addEventListener('click', async () => {
  pagesOffer.hidden = true;
  query.focus();
  await chrome.storage.local.set({ pagesDismissed: true });
});

const historyOffer = document.getElementById('history');
const RECALL = { permissions: ['history', 'bookmarks'] };

// The row stays until history and bookmarks may be read or it is dismissed.
async function offerHistory() {
  const [allowed, { historyDismissed }] = await Promise.all([
    chrome.permissions.contains(RECALL),
    chrome.storage.local.get('historyDismissed'),
  ]);
  historyOffer.hidden = allowed || historyDismissed === true;
}

for (const button of historyOffer.querySelectorAll('button')) {
  button.addEventListener('mousedown', (event) => event.preventDefault());
}
document.getElementById('history-allow').addEventListener('click', async () => {
  const allowed = await chrome.permissions.request(RECALL).catch(() => false);
  if (!allowed) return;
  historyOffer.hidden = true;
  query.focus();
  await remember();
});
document.getElementById('history-dismiss').addEventListener('click', async () => {
  historyOffer.hidden = true;
  query.focus();
  await chrome.storage.local.set({ historyDismissed: true });
});

async function start() {
  const offered = Promise.all([offerSetup(), offerHistory(), offerPages()]).catch(() => {});
  // Everything the first picture needs is read at once.
  let self;
  let dismissals;
  let kept;
  [self, tabs, filesAllowed, dismissals, { overlayQuery: kept, icons: keptIcons = {} }] = await Promise.all([
    mode === 'tab' ? chrome.tabs.getCurrent() : null,
    chrome.tabs.query({ windowType: 'normal' }),
    chrome.extension.isAllowedFileSchemeAccess(),
    chrome.storage.local.get('filesDismissed'),
    chrome.storage.session.get(['overlayQuery', 'icons']),
  ]);
  const loaded = Date.now();
  filesDismissed = dismissals.filesDismissed === true;
  onFilePage = isFileAddress(tabs.find((tab) => tab.id === Number(params.get('back')))?.url ?? '');
  target = self ?? tabs.find((tab) => tab.id === Number(params.get('tab')));
  if (!target) {
    close();
    return;
  }
  box.classList.toggle('editing', editing);
  if (editing && !typedHere) {
    // The page's address, selected, or on a search results page the site's
    // search with its term, the cursor after it.
    const page = mode === 'frame' ? target : tabs.find((tab) => tab.id === Number(params.get('back')));
    const url = page?.url ?? '';
    if (!searchAddresses) await readSearchAddresses();
    const term = searchTermOf(url);
    if (term) {
      enterSiteSearch({ url });
      query.value = term;
      query.setSelectionRange(term.length, term.length);
    } else {
      query.value = url;
      query.select();
    }
    typed = query.value;
    editPrefill = typed;
  } else if (kept && !typedHere && kept.tabId === target.id && Date.now() - kept.at < KEEP_QUERY_MS) {
    query.value = kept.text;
    typed = kept.text;
    query.select();
  }
  // The box opens out from its bar, with the rows and offers in one go. Over
  // a page the bar the page drew stays until the page shows this frame,
  // which then has only its bar drawn, so the box opens once it can be seen.
  // The window's tabs' kept icons are decoded before the box opens, so its
  // first rows show with them.
  const iconsDecoded = Promise.all(tabs.filter((tab) => tab.windowId === target.windowId).map((tab) => {
    const data = keptIcons[iconKey(tab.pendingUrl || tab.url || '')];
    if (!data) return null;
    const image = new Image();
    image.src = data;
    return image.decode().catch(() => {});
  }));
  await Promise.all([offered, Promise.race([iconsDecoded, new Promise((resolve) => setTimeout(resolve, 60))])]);
  const decoded = Date.now();
  let shown;
  // History and the sites' searches are read and indexed once the box is
  // open: done while it opens, the work holds up the frames the opening is
  // drawn in.
  let markOpen;
  const isOpen = new Promise((resolve) => {
    markOpen = resolve;
  });
  const openBox = (startedAt, from, endsAt) => {
    glide(() => {
      box.classList.remove('opening');
      render();
    }, { opening: true, startedAt, from, endsAt });
    (openingRun?.surface.finished ?? Promise.resolve()).catch(() => {}).then(markOpen);
    // The height it opens to, for the bar the page draws at the next press:
    // told at once, and again once open, with what came in meanwhile.
    const tellHeight = () => chrome.runtime.sendMessage({ type: 'overlayHeight', height: box.getBoundingClientRect().height }).catch(() => {});
    if (mode === 'frame' && !editing) {
      tellHeight();
      isOpen.then(tellHeight);
    }
  };
  if (mode === 'frame') {
    // Over a page the box opens from when the bar the page drew began to,
    // and the page shows this frame once that bar stands open and this frame
    // has drawn its box.
    const onStart = (event) => {
      if (event.source !== window.parent || event.data?.oneSearchStart === undefined) return;
      window.removeEventListener('message', onStart);
      shown = Date.now();
      if (typeof event.data.oneSearchTyped === 'string') takeTyped(event.data.oneSearchTyped);
      openBox(event.data.oneSearchStart, event.data.oneSearchFrom, event.data.oneSearchEnd);
      // Told once the frame with the opening is drawn: the frame before
      // shows the box still shut.
      requestAnimationFrame(() => requestAnimationFrame(() => window.parent.postMessage('one-search:opening', '*')));
    };
    window.addEventListener('message', onStart);
    // Whether the page shows this frame and has given it the keyboard, read
    // by the tests: the box stands open unseen before that.
    window.addEventListener('message', (event) => {
      if (event.source !== window.parent || event.data !== 'one-search:shown') return;
      document.documentElement.dataset.shown = '1';
      // What the field held as the page showed the frame.
      document.documentElement.dataset.shownWith = query.value;
    });
  } else {
    openBox();
  }
  query.focus();
  let ready;
  let reported = false;
  reportSteps = (last) => {
    if (reported) return;
    reported = true;
    const steps = { frameStarted: performance.timeOrigin, scriptRan, loaded, decoded, ready, shown, ...last };
    chrome.runtime.sendMessage({ type: 'overlayReady', tabId: target.id, steps }).catch(() => {});
  };
  requestAnimationFrame(() => {
    if (mode === 'frame') {
      ready = Date.now();
      window.parent.postMessage('one-search:ready', '*');
      // A page that never shows the frame leaves it to read history all
      // the same.
      setTimeout(markOpen, 1000);
    }
  });
  // Text typed before then gets its history rows when the index is ready.
  isOpen.then(() => {
    if (mode === 'frame') reportSteps({ opened: Date.now() });
    setTimeout(remember);
    setTimeout(readSearchAddresses);
  });
}

const started = start();
