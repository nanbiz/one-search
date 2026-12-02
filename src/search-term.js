// The term a search results page was asked for, read off its address by its
// site's search address ({{{s}}} standing for the search), or null. Shared by
// the overlay and the worker, which shows the term in the bar it draws in the
// page at the press of Ctrl+L.

function hostOf(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function searchTermIn(url, addresses) {
  const host = hostOf(url ?? '');
  const address = host && addresses ? addresses[host] || null : null;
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
