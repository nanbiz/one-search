import { reportError, reportTimings } from './report.js';
import { shortcutsSet } from './shortcut.js';
import { closeOtherTabs, overlayHeight, overlayReady, replaceNewTab, toggleOverlay } from './tools.js';
import { learnTextBox, pageLoaded, tabGone, typeInto } from './type-into-worker.js';
import { keepLearningSearch, learnFromPage, learnSearch, retryUnfound } from './site-search.js';

const normalWindows = { windowTypes: ['normal'] };

// The right-click menu of the toolbar button switches the extension off and on.
// Off, Ctrl+T opens the browser's New Tab page, the button does nothing and
// turns grey. Until the stored setting is read, presses wait.
let on = null;
const switchRead = chrome.storage.local.get('off').then(({ off }) => {
  on = !off;
  return on;
});

// What the button shows over its icon for a while, as an icon of Lucide
// (lucide.dev, 24 units square) on a round badge in its lower right corner.
const MARKS = {
  checking: { color: '#2563eb', spins: true, paths: ['M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8', 'M21 3v5h-5', 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16', 'M8 16H3v5'] },
  current: { color: '#16a34a', paths: ['M20 6 9 17l-5-5'] },
  updating: { color: '#2563eb', paths: ['M12 5v14', 'm19 12-7 7-7-7'] },
  waiting: { color: '#d97706', paths: ['M12 8v4', 'M12 16h.01'] },
  failed: { color: '#dc2626', paths: ['M12 8v4', 'M12 16h.01'] },
};

const iconBitmaps = {};

// The button's icon as image data, greyed while switched off, with a mark
// turned by angle where it has one.
async function buttonIcon(grey, mark = null, angle = 0) {
  const imageData = {};
  for (const size of [16, 32]) {
    iconBitmaps[size] ??= await createImageBitmap(await (await fetch(chrome.runtime.getURL(`icons/icon-${size}.png`))).blob());
    const canvas = new OffscreenCanvas(size, size);
    const context = canvas.getContext('2d');
    context.drawImage(iconBitmaps[size], 0, 0, size, size);
    const image = context.getImageData(0, 0, size, size);
    for (let index = 0; grey && index < image.data.length; index += 4) {
      const [red, green, blue] = image.data.slice(index, index + 3);
      const level = Math.round(0.3 * red + 0.59 * green + 0.11 * blue);
      image.data.set([level, level, level, Math.round(image.data[index + 3] * 0.55)], index);
    }
    if (mark) {
      context.putImageData(image, 0, 0);
      const radius = size * 0.3;
      const centre = size - radius;
      context.fillStyle = mark.color;
      context.beginPath();
      context.arc(centre, centre, radius, 0, 2 * Math.PI);
      context.fill();
      context.translate(centre, centre);
      context.rotate(angle);
      context.scale((radius * 1.3) / 24, (radius * 1.3) / 24);
      context.translate(-12, -12);
      context.strokeStyle = '#fff';
      context.lineWidth = 3;
      context.lineCap = 'round';
      context.lineJoin = 'round';
      for (const path of mark.paths) context.stroke(new Path2D(path));
      imageData[size] = context.getImageData(0, 0, size, size);
    } else {
      imageData[size] = image;
    }
  }
  return imageData;
}

let markSpin = null;
let markEnd = null;

// Shows a mark on the button and its words when hovered, until clearMark.
async function showMark(name, title) {
  clearInterval(markSpin);
  clearTimeout(markEnd);
  const mark = MARKS[name];
  const draw = (angle) => buttonIcon(on === false, mark, angle).then((imageData) => chrome.action.setIcon({ imageData })).catch(() => {});
  await chrome.action.setTitle({ title }).catch(() => {});
  await draw(0);
  if (mark.spins) {
    let angle = 0;
    markSpin = setInterval(() => draw(angle += Math.PI / 6), 80);
  }
}

function clearMark(after) {
  clearTimeout(markEnd);
  markEnd = setTimeout(() => {
    clearInterval(markSpin);
    showSwitch();
  }, after);
}

async function showSwitch() {
  const { name, action } = chrome.runtime.getManifest();
  await chrome.contextMenus.update('on', { checked: on }).catch(() => {});
  await chrome.contextMenus.update('close-others', { enabled: on }).catch(() => {});
  await chrome.action.setTitle({ title: on ? action.default_title : `${name} is off` });
  try {
    await chrome.action.setIcon({ imageData: await buttonIcon(!on) });
  } catch (error) {
    // Without the drawn icon the button keeps its own from the manifest.
    console.warn('The extension could not draw its button', error);
    await chrome.action.setIcon({ path: action.default_icon }).catch(() => {});
  }
}

// The menu writes the setting, and every change of it is applied here.
async function applySwitch(next) {
  await switchRead;
  if (next === on) return;
  on = next;
  await showSwitch();
}

function createSwitchMenu() {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: 'close-others', title: 'Close other tabs', enabled: on !== false, contexts: ['action'] });
    chrome.contextMenus.create({ id: 'on', type: 'checkbox', title: 'On', checked: on !== false, contexts: ['action'] });
    updatable.then((yes) => yes && chrome.contextMenus.create({ id: 'check-updates', title: 'Check for updates', contexts: ['action'] }));
  });
}
chrome.runtime.onStartup.addListener(createSwitchMenu);
chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  if (info.menuItemId === 'close-others' && tab && await switchRead && on) closeOtherTabs(tab);
  if (info.menuItemId === 'on') chrome.storage.local.set({ off: !info.checked });
  if (info.menuItemId === 'check-updates') checkForUpdate();
});
chrome.storage.local.onChanged.addListener(({ off }) => {
  if (off) applySwitch(!off.newValue);
});
switchRead.then(() => (on ? null : showSwitch())).catch(() => {});

// Once after installation the page that puts the overlay on Ctrl+T and Ctrl+L
// opens, unless both are there already. The browser can report the
// installation before it has a window to open the page in, so the page waits
// for the first one.
const setupPage = chrome.runtime.getURL('src/welcome.html');

async function promptSetupNow() {
  const { setupPending } = await chrome.storage.local.get('setupPending');
  if (!setupPending) return;
  const set = await shortcutsSet();
  const [window] = await chrome.windows.getAll(normalWindows);
  if (!set && !window) return;
  // Pending until the page is open, so whoever reads it as done finds the
  // page there.
  if (!set) await chrome.tabs.create({ windowId: window.id, url: setupPage });
  await chrome.storage.local.set({ setupPending: false });
}

// One check at a time, so a window opening during the installation does not
// open the page twice.
let prompting = Promise.resolve();
function promptSetup() {
  prompting = prompting.then(promptSetupNow).catch(() => {});
  return prompting;
}

// The browser reloads the extension when its file access is turned on, which
// closes the setup page the user went there from, so the page comes back in
// place of the tab holding the switch.
async function returnToSetup() {
  const { setupReturn } = await chrome.storage.local.get('setupReturn');
  if (!setupReturn || !await chrome.extension.isAllowedFileSchemeAccess()) return;
  await chrome.storage.local.remove('setupReturn');
  const switchPage = new RegExp(`^[a-z]+://extensions/\\?id=${chrome.runtime.id}$`);
  const tab = (await chrome.tabs.query({})).find((other) => switchPage.test(other.url));
  await chrome.tabs.create({ windowId: tab?.windowId, url: setupPage });
  if (tab) await chrome.tabs.remove(tab.id);
}
returnToSetup();

// The guide to putting the overlay on Ctrl+T opens beside the browser's own
// shortcuts page, both in the space of the window it was asked from: the page
// on the left, the guide on the right, so its steps stay in view.
async function openSetup(windowId) {
  const from = await chrome.windows.get(windowId).catch(() => null);
  const { left = 0, top = 0, width = 1280, height = 800 } = from ?? {};
  const pageWidth = Math.round(width * 0.6);
  const shortcuts = await chrome.windows.create({ url: 'chrome://extensions/shortcuts', left, top, width: pageWidth, height, focused: true });
  await chrome.windows.create({
    url: chrome.runtime.getURL(`src/welcome.html?guide&shortcuts=${shortcuts.id}`),
    type: 'popup',
    left: left + pageWidth,
    top,
    width: width - pageWidth,
    height,
  });
  await chrome.windows.update(shortcuts.id, { focused: true });
}

chrome.runtime.onInstalled.addListener(async ({ reason }) => {
  createSwitchMenu();
  if (reason === 'update') retryUnfound().catch(() => {});
  if (reason !== 'install') return;
  const { setupPending } = await chrome.storage.local.get('setupPending');
  if (setupPending === undefined) await chrome.storage.local.set({ setupPending: true });
  await promptSetup();
});
chrome.windows.onCreated.addListener(() => promptSetup(), normalWindows);
// The browser stops an idle worker after half a minute and starts it again
// for the next event, which a shortcut arriving then waits for; an alarm as
// often as the browser allows keeps it running, so the overlay opens without
// that start.
// What fails in the worker reaches Sentry from the test builds (report.js).
self.addEventListener('error', (event) => reportError(event.error ?? event.message, 'worker'));
self.addEventListener('unhandledrejection', (event) => reportError(event.reason, 'worker'));

chrome.alarms.create('keep-warm', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(({ name }) => {
  if (name === 'keep-warm') reloadIntoNewerBuild();
});

// A browser that loads the extension unpacked from a folder reads the files in
// it once, at its start or a reload, and keeps running them while the system
// writes a newer build into that folder, as one whose configuration installs
// the extension does. The worker reads the version on disk when it starts
// and with every alarm, and reloads into a newer build once no overlay is
// open, so nothing typed in one is lost.
// Each open overlay holds a connection to the worker, which every browser
// reports, overlays drawn in pages included.
const runningVersion = chrome.runtime.getManifest().version;
const openOverlays = new Set();
// A new version the browser has ready, from the update address below.
let updateReady = false;
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'overlay') return;
  openOverlays.add(port);
  port.onDisconnect.addListener(() => {
    openOverlays.delete(port);
    if (openOverlays.size === 0) reloadIntoNewerBuild();
  });
});
async function reloadIntoNewerBuild() {
  if (openOverlays.size > 0) return;
  if (updateReady) {
    chrome.runtime.reload();
    return;
  }
  const onDisk = await fetch(chrome.runtime.getURL('manifest.json'), { cache: 'no-store' })
    .then((response) => response.json()).then(({ version }) => version, () => null);
  if (!onDisk || onDisk === runningVersion) return;
  chrome.runtime.reload();
}
reloadIntoNewerBuild();

// An extension installed from a package or the store updates from its update
// address. The browser checks it every few hours and has a new version ready,
// which runs once the extension reloads; it reloads once no overlay is open.
// The button's menu checks at once. An unpacked extension updates from its
// folder (above).
const updatable = chrome.management.getSelf().then((self) => self.installType === 'normal', () => false);
chrome.runtime.onUpdateAvailable.addListener(() => {
  updateReady = true;
  setTimeout(reloadIntoNewerBuild, updateAsked ? 1500 : 0);
});
// Versions up to 1.2.0.212 checked every hour themselves, which spent the
// one check the browser allows every few hours (below) before a click could.
chrome.alarms.clear('update-check').catch(() => {});

// A check from the menu shows on the button: turning arrows while it runs,
// then what it found, with the version, for a few seconds; a new version
// shows a moment before the extension switches to it. The menu entry says
// the same until it is checked again.
// The browser answers one check every five hours, counted from the last
// that reached the update address, and forgets that when it restarts, as
// session storage does; until then it refuses, and the menu says when the
// next check can go.
const CHECK_TITLE = 'Check for updates';
const CHECK_PAUSE_MS = 5 * 60 * 60 * 1000;
let updateAsked = false;
async function checkForUpdate() {
  updateAsked = true;
  showMark('checking', 'Checking for updates');
  // A check asked again soon after the last one can stay without an answer.
  const { status, version } = await Promise.race([
    chrome.runtime.requestUpdateCheck().catch(() => ({ status: 'failed' })),
    new Promise((resolve) => setTimeout(resolve, 15_000, { status: 'unanswered' })),
  ]);
  if (status === 'no_update' || status === 'update_available') await chrome.storage.session.set({ updateCheckedAt: Date.now() });
  const { updateCheckedAt } = await chrome.storage.session.get('updateCheckedAt');
  const next = updateCheckedAt && new Date(updateCheckedAt + CHECK_PAUSE_MS).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const [mark, title] = {
    update_available: ['updating', `Updating to ${version}`],
    no_update: ['current', `Up to date (${runningVersion})`],
    throttled: ['waiting', next ? `Checked already; next check from ${next} (${runningVersion})` : `Checked already; try again in a few hours (${runningVersion})`],
    unanswered: ['waiting', `The browser has not answered yet (${runningVersion})`],
  }[status] ?? ['failed', `Could not check for updates (${runningVersion})`];
  await showMark(mark, title);
  if (status !== 'update_available') clearMark(5000);
  chrome.contextMenus.update('check-updates', { title }).catch(() => {});
  setTimeout(() => chrome.contextMenus.update('check-updates', { title: CHECK_TITLE }).catch(() => {}), 60_000);
}

// Versions up to 1.1.14 kept a list of pinned tabs and a log about it.
chrome.storage.local.remove(['pins', 'trace']).catch(() => {});

// Versions that listed the tabs while Alt was held registered a page script
// for it, which outlives an update.
chrome.scripting.unregisterContentScripts({ ids: ['tab-switcher'] }).catch(() => {});
chrome.permissions.onAdded.addListener(() => keepLearningSearch().catch(() => {}));
chrome.permissions.onRemoved.addListener(() => keepLearningSearch().catch(() => {}));
keepLearningSearch().catch(() => {});
chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'reportError' && sender.id === chrome.runtime.id) reportError(message.error, message.where ?? 'page');
  if (message?.type === 'openSearch' && sender.tab && sender.frameId === 0 && typeof message.href === 'string') {
    learnSearch(sender.url, message.href).then(respond, () => respond(null));
    return true;
  }
  if (message?.type === 'openSearchText' && sender.tab && sender.frameId === 0) learnFromPage(sender.url, message.text).catch(() => {});
  if (message?.type === 'textBox' && sender.tab && sender.frameId === 0) learnTextBox(sender.url).catch(() => {});
  if (message?.type === 'typeInto' && sender.id === chrome.runtime.id && sender.url?.startsWith('chrome-extension://')) typeInto(message).catch(() => {});
  if (message?.type === 'openSetup') openSetup(message.windowId);
  if (message?.type === 'overlayReady') {
    overlayReady(message.tabId, message.steps);
    reportTimings();
  }
  if (message?.type === 'overlayHeight') overlayHeight(message.height);
  if (message?.type === 'closeOtherTabs') {
    chrome.tabs.get(message.tabId).then((tab) => closeOtherTabs(tab)).catch(() => {});
  }
});

// The overlay opens on the extension's shortcut, which the user can put on
// Ctrl+T, and on a click on the toolbar button.
chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'edit-address') {
    if (await switchRead && on) toggleOverlay(tab, { shortcut: true, edit: true });
    return;
  }
  if (command !== 'open-overlay') return;
  if (await switchRead && on) toggleOverlay(tab, { shortcut: true });
  else await chrome.tabs.create({ windowId: tab?.windowId });
});
chrome.action.onClicked.addListener(async (tab) => {
  if (await switchRead && on) toggleOverlay(tab);
});

// A New Tab page becomes the overlay. The selected tab of each window and the
// one before it are kept, so the overlay's Escape can go back to where the
// user was.
const selection = new Map();
chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
  const [now] = selection.get(windowId) ?? [];
  if (now !== tabId) selection.set(windowId, [tabId, now]);
});
const selectedBefore = (tab) => {
  const [now, before] = selection.get(tab.windowId) ?? [];
  return now === tab.id ? before : now;
};
chrome.tabs.onCreated.addListener((tab) => {
  if (on) replaceNewTab(tab, tab.pendingUrl || tab.url, selectedBefore(tab));
});
chrome.tabs.onUpdated.addListener((tabId, { url, pinned }, tab) => {
  if (on && (url || pinned === false)) replaceNewTab(tab, tab.pendingUrl || tab.url, selectedBefore(tab));
});
chrome.tabs.onUpdated.addListener((tabId, { status }, tab) => {
  if (status === 'complete') pageLoaded(tabId, tab.url).catch(() => {});
});
chrome.tabs.onRemoved.addListener((tabId) => tabGone(tabId));
// New Tab pages opened while the worker was not running, as when the browser
// starts or the extension reloads, are turned once it runs.
switchRead.then(async () => {
  if (!on) return;
  for (const tab of await chrome.tabs.query({})) replaceNewTab(tab, tab.pendingUrl || tab.url, undefined, { found: true });
});
