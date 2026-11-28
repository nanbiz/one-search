// Picks how the overlay's list appears as the box opens, for trying the ways
// on real pages; the overlay reads it each time it opens.
const { openStyle = 'clip' } = await chrome.storage.local.get('openStyle');
for (const input of document.querySelectorAll('input[name="style"]')) {
  input.checked = input.value === openStyle;
  input.addEventListener('change', () => chrome.storage.local.set({ openStyle: input.value }));
}
