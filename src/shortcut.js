// Whether a command is on Ctrl and a letter, read from chrome.commands.getAll.
// The browser names the keys in its own language there ("Strg+T" in German,
// "⌘T" on a Mac), so the text is never compared with "Ctrl+T" itself. An
// extension's shortcut has Ctrl or Alt as its only modifier, or Command on a
// Mac, and Alt keeps its name across languages, so one modifier other than Alt
// with the letter is Ctrl and the letter.
function isCtrl(letter, shortcut = '') {
  const text = shortcut.replace(/\s/g, '');
  if (new RegExp(`^⌘${letter}$`, 'i').test(text)) return true;
  const parts = text.split('+');
  return parts.length === 2 && parts[1].toUpperCase() === letter && parts[0] !== '' && parts[0].toLowerCase() !== 'alt';
}

export const isCtrlT = (shortcut) => isCtrl('T', shortcut);
export const isCtrlL = (shortcut) => isCtrl('L', shortcut);

async function shortcutOf(name) {
  return (await chrome.commands.getAll()).find((command) => command.name === name)?.shortcut ?? '';
}

// The key that opens the overlay, and the one that opens it to edit the
// page's address.
export const overlayShortcut = () => shortcutOf('open-overlay');
export const editShortcut = () => shortcutOf('edit-address');

// Whether both keys are where the overlay wants them.
export async function shortcutsSet() {
  const [open, edit] = await Promise.all([overlayShortcut(), editShortcut()]);
  return isCtrlT(open) && isCtrlL(edit);
}
