import { editShortcut, isCtrlL, isCtrlT, overlayShortcut, shortcutsSet } from './shortcut.js';

// What fails on this page goes to the worker, which reports it (report.js).
const forwardError = (error) => chrome.runtime.sendMessage({ type: 'reportError', where: 'welcome', error: { name: error?.name, message: String(error?.message ?? error), stack: error?.stack } }).catch(() => {});
window.addEventListener('error', (event) => forwardError(event.error ?? event.message));
window.addEventListener('unhandledrejection', (event) => forwardError(event.reason));

// The setup page. Opened once after installation it has each thing the
// extension can be given in one place: pages, history and bookmarks in one
// browser dialog, and Ctrl+T, Ctrl+L and local files, which only the user can
// set and the page leads to.
// As the guide (?guide) it sits beside a window with the browser's own
// shortcuts page, where most browsers take Ctrl+T and Ctrl+L for the overlay,
// and walks the user through it; for a browser whose page refuses them, the
// lines that set them are run in the console of the extensions page instead.
const params = new URLSearchParams(location.search);
const guiding = params.has('guide');
const shortcutsWindow = Number(params.get('shortcuts'));
const bind = (commandName, keybinding) => `chrome.developerPrivate.updateExtensionCommand({ extensionId: '${chrome.runtime.id}', commandName: '${commandName}', keybinding: '${keybinding}' })`;
const command = `${bind('open-overlay', 'Ctrl+T')}; ${bind('edit-address', 'Ctrl+L')}`;

function keys(element, text) {
  const parts = text ? text.split('+') : [];
  element.replaceChildren(...parts.flatMap((part, index) => {
    const key = document.createElement('kbd');
    key.textContent = part;
    return index === 0 ? [key] : [document.createTextNode(' + '), key];
  }));
}

const FULL = { permissions: ['history', 'bookmarks'], origins: ['<all_urls>'] };

// What is set can change in another window at any time, so both views show it
// afresh whenever they are looked at, and the guide also every moment while
// it waits. Only the first step still to do is drawn as the primary one.
async function showWelcome() {
  const [current, edit, full, files] = await Promise.all([
    overlayShortcut(),
    editShortcut(),
    chrome.permissions.contains(FULL),
    chrome.extension.isAllowedFileSchemeAccess(),
  ]);
  keys(document.getElementById('shortcut'), current || 'none');
  keys(document.getElementById('edit-shortcut'), edit || 'none');
  const steps = [
    { button: 'full-allow', mark: 'full-done', done: full },
    { button: 'ctrl-t', mark: 'done', done: isCtrlT(current) },
    { button: 'ctrl-l', mark: 'edit-done', done: isCtrlL(edit) },
    { button: 'files-allow', mark: 'files-done', done: files },
  ];
  const next = steps.find((step) => !step.done);
  for (const step of steps) {
    const button = document.getElementById(step.button);
    button.hidden = step.done;
    button.classList.toggle('primary', step === next);
    document.getElementById(step.mark).hidden = !step.done;
  }
}

let finished = false;
async function showGuide() {
  if (finished) return;
  const [open, edit] = await Promise.all([overlayShortcut(), editShortcut()]);
  // Each key set shows as a step done.
  document.getElementById('step-t').classList.toggle('done', isCtrlT(open));
  document.getElementById('step-l').classList.toggle('done', isCtrlL(edit));
  if (!(await shortcutsSet())) return;
  finished = true;
  for (const id of ['page-steps', 'console-steps', 'waiting', 'copy-again', 'refuses']) document.getElementById(id).hidden = true;
  document.getElementById('worked').hidden = false;
  document.getElementById('guide-done').hidden = false;
  if (shortcutsWindow) await chrome.windows.remove(shortcutsWindow).catch(() => {});
}

if (guiding) {
  document.getElementById('welcome').hidden = true;
  document.getElementById('guide').hidden = false;
  document.body.classList.add('guiding');
  // Copying needs the page focused, which a click gives; the steps change
  // either way, and the line can be copied again.
  const copy = () => navigator.clipboard.writeText(command).catch(() => {});
  document.getElementById('refuses').addEventListener('click', async () => {
    await copy();
    document.getElementById('page-steps').hidden = true;
    document.getElementById('console-steps').hidden = false;
    document.getElementById('refuses').hidden = true;
    document.getElementById('copy-again').hidden = false;
    const [tab] = await chrome.tabs.query({ windowId: shortcutsWindow }).catch(() => []);
    if (tab) await chrome.tabs.update(tab.id, { url: 'chrome://extensions' });
  });
  document.getElementById('copy-again').addEventListener('click', copy);
  setInterval(showGuide, 400);
  showGuide();
} else {
  for (const id of ['ctrl-t', 'ctrl-l']) {
    document.getElementById(id).addEventListener('click', async () => {
      const { id: windowId } = await chrome.windows.getCurrent();
      await chrome.runtime.sendMessage({ type: 'openSetup', windowId });
    });
  }
  document.getElementById('full-allow').addEventListener('click', async () => {
    await chrome.permissions.request(FULL).catch(() => false);
    await showWelcome();
  });
  document.getElementById('files-allow').addEventListener('click', async () => {
    await chrome.storage.local.set({ setupReturn: true });
    await chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
  });
  document.addEventListener('visibilitychange', showWelcome);
  window.addEventListener('focus', showWelcome);
  showWelcome();
}
