// Keys and pastes that reached the page with nothing of the page taking them,
// kept for a moment: the overlay's shortcut is answered some time after it is
// pressed, and what was typed or pasted meanwhile belongs in the overlay, which
// takes it from here (tools.js, toggleInPage) when it opens. What a field of
// the page took stays the page's.
// The browser keeps a shortcut's key from the page, but not its release: a key
// let go with Ctrl, Alt or Command held whose press the page never saw marks
// when a shortcut was pressed, so the overlay takes only what came after it.
// Where no release came, the press of the modifier that began it marks it.
(() => {
  if (globalThis.oneSearchEarly) return;
  const KEEP_MS = 2000;
  const early = [];
  globalThis.oneSearchEarly = early;
  const pressed = new Set();
  const editable = (target) => target instanceof Element
    && (target.isContentEditable || target.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"]') !== null);
  const note = (entry) => {
    const now = Date.now();
    while (early.length > 0 && now - early[0].at > KEEP_MS) early.shift();
    early.push({ at: now, ...entry });
  };
  window.addEventListener('keydown', (event) => {
    pressed.add(event.code);
    // A shortcut starts with its modifier going down, which the page sees.
    if (/^(Control|Alt|Meta)/.test(event.code) && !event.repeat) note({ modifier: true });
    if (event.ctrlKey || event.metaKey || event.altKey || event.isComposing || editable(event.target)) return;
    if (event.key.length === 1) note({ text: event.key });
    else if (event.key === 'Backspace') note({ backspace: true });
  }, true);
  window.addEventListener('keyup', (event) => {
    const seen = pressed.delete(event.code);
    if (!seen && (event.ctrlKey || event.metaKey || event.altKey) && !/^(Control|Alt|Meta|Shift)/.test(event.code)) note({ shortcut: true });
  }, true);
  window.addEventListener('blur', () => pressed.clear());
  window.addEventListener('paste', (event) => {
    if (editable(event.target)) return;
    note({ text: event.clipboardData?.getData('text/plain') ?? '' });
  }, true);
})();
