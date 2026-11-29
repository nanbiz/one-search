// Runs before the overlay's first frame: as a tab over a picture of a busy
// page, it shows the colour the picture averages to until the picture is
// drawn, rather than its own surface.
const tint = new URLSearchParams(location.search).get('tint');
if (new URLSearchParams(location.search).get('picture') === '1') {
  document.documentElement.classList.add('picture-tab');
  if (/^#[0-9a-f]{6}$/.test(tint ?? '')) document.documentElement.style.setProperty('--tint', tint);
}
