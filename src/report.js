// Errors and a daily summary of opening times, sent to Sentry from the test
// builds only (those carry an update_url; the store's build sends nothing).
// Reports are built here rather than by Sentry's SDK, so they hold only what
// is put in: no page addresses, and any address inside an error text is
// replaced, since the pages open on a work machine are the company's.

// The project's public client key; it only allows sending events.
const DSN = 'https://633d4781957593638e7f1451163c972c@o4512527392440320.ingest.de.sentry.io/4512527396896848';
// Sentry's free plan takes 5,000 events a month; a loop of errors must not
// use them up.
const PER_HOUR = 20;
const SUMMARY_EVERY_MS = 24 * 60 * 60 * 1000;

let target;
async function endpoint() {
  if (target !== undefined) return target;
  // Tests point reports at their own server through storage.
  const { reportDsn } = await chrome.storage.local.get('reportDsn').catch(() => ({}));
  const dsn = reportDsn || (chrome.runtime.getManifest().update_url ? DSN : '');
  const match = /^(https?):\/\/([^@]+)@([^/]+)\/(\d+)$/.exec(dsn);
  target = match ? { url: `${match[1]}://${match[3]}/api/${match[4]}/envelope/?sentry_key=${match[2]}&sentry_version=7`, dsn } : null;
  return target;
}

chrome.storage.onChanged.addListener((changes) => {
  if (changes.reportDsn) target = undefined;
});

export function scrub(text) {
  return String(text ?? '').replace(/\b(?!chrome-extension:)[a-z][a-z0-9+.-]*:\/\/[^\s'"`<>)]+/gi, '<address>');
}

function frames(stack) {
  return String(stack ?? '').split('\n').map((line) => /at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line.trim())).filter(Boolean)
    .map(([, fn, file, line, col]) => ({ function: fn || '?', filename: scrub(file), lineno: Number(line), colno: Number(col), in_app: file.startsWith('chrome-extension:') }))
    .reverse();
}

const sentRecently = new Map();
async function allowed(key) {
  const now = Date.now();
  if (now - (sentRecently.get(key) ?? 0) < 60 * 60 * 1000) return false;
  const { reportsSent = [] } = await chrome.storage.session.get('reportsSent').catch(() => ({}));
  const lastHour = reportsSent.filter((at) => now - at < 60 * 60 * 1000);
  if (lastHour.length >= PER_HOUR) return false;
  sentRecently.set(key, now);
  await chrome.storage.session.set({ reportsSent: [...lastHour, now] }).catch(() => {});
  return true;
}

async function send(event) {
  const to = await endpoint();
  if (!to) return;
  const id = crypto.randomUUID().replaceAll('-', '');
  const body = { event_id: id, timestamp: Date.now() / 1000, platform: 'javascript', release: chrome.runtime.getManifest().version, environment: 'test-build', ...event, tags: { browser: navigator.userAgentData?.brands?.map((b) => `${b.brand} ${b.version}`).join(', ') ?? '', ...event.tags } };
  const envelope = `${JSON.stringify({ event_id: id, dsn: to.dsn, sent_at: new Date().toISOString() })}\n${JSON.stringify({ type: 'event' })}\n${JSON.stringify(body)}`;
  await fetch(to.url, { method: 'POST', body: envelope }).catch(() => {});
}

export async function reportError(error, where) {
  try {
    const type = error?.name ?? 'Error';
    const value = scrub(error?.message ?? error);
    if (!(await allowed(`${where}:${type}:${value}`))) return;
    await send({ level: 'error', tags: { where }, exception: { values: [{ type, value, stacktrace: { frames: frames(error?.stack) } }] } });
  } catch {}
}

// Once a day, how long the last openings took, step by step: the median and
// the slowest. The sites they opened over stay out.
export async function reportTimings() {
  try {
    const { overlayTimings = [], timingsReportedAt = 0 } = await chrome.storage.local.get(['overlayTimings', 'timingsReportedAt']);
    if (!overlayTimings.length || Date.now() - timingsReportedAt < SUMMARY_EVERY_MS || !(await endpoint())) return;
    await chrome.storage.local.set({ timingsReportedAt: Date.now() });
    const steps = {};
    for (const timing of overlayTimings) {
      for (const [step, ms] of Object.entries(timing)) {
        if (typeof ms === 'number' && step !== 'key') (steps[step] ??= []).push(ms);
      }
    }
    const summary = Object.fromEntries(Object.entries(steps).map(([step, values]) => {
      const sorted = values.sort((a, b) => a - b);
      return [step, { median: sorted[Math.floor(sorted.length / 2)], slowest: sorted.at(-1) }];
    }));
    await send({ level: 'info', message: { formatted: 'opening times' }, extra: { openings: overlayTimings.length, steps: summary, pagesLoading: overlayTimings.filter((t) => t.loading).length } });
  } catch {}
}
