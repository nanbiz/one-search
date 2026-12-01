// Draws the spec tables of this folder as one self-contained page: the gap
// counts as gauges, the state and event table as a grid per mode combination,
// and every open cell, bound and outside-call case as a question card with the
// code's current behaviour as the first choice. Usage: node spec/view.mjs [out.html]
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => (existsSync(join(here, name)) ? JSON.parse(readFileSync(join(here, name), 'utf8')) : null);
const esc = (text) => String(text ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const table = load('state-event.json');
const bounds = load('bounds.json');
const outside = load('outside-calls.json');
const examples = load('examples.json');

const names = Object.keys(table.modes);
const combos = names.reduce((all, name) => all.flatMap((combo) => table.modes[name].map((value) => ({ ...combo, [name]: value }))), [{}]);
const matches = (when, combo) => Object.entries(when).every(([key, value]) => combo[key] === value);
const impossible = (combo) => (table.impossible ?? []).some((rule) => matches(Object.fromEntries(Object.entries(rule).filter(([key]) => key !== 'why')), combo));
const rowFor = (combo, event) => table.rows.filter((row) => row.event === event && matches(row.when, combo));

const questions = [];
const cells = combos.map((combo) => {
  const blocked = impossible(combo);
  return {
    combo,
    blocked,
    cells: table.events.map((event) => {
      if (blocked) return { state: 'blocked' };
      const rows = rowFor(combo, event);
      if (rows.length !== 1) return { state: 'fault', text: rows.length ? 'covered twice' : 'no row' };
      const [row] = rows;
      if (row.then === 'undecided') {
        const key = `${JSON.stringify(row.when)}:${event}`;
        let q = questions.find((item) => item.key === key);
        if (!q) {
          q = { key, kind: 'state and event', title: `${Object.entries(row.when).map(([k, v]) => `${k} ${v}`).join(', ') || 'any state'} · ${event}`, current: row.code };
          questions.push(q);
        }
        return { state: 'undecided', text: row.code, q: questions.indexOf(q) + 1 };
      }
      return { state: row.test ? 'tested' : 'decided', text: row.then, test: row.test };
    }),
  };
});
for (const row of bounds?.rows ?? []) if (!row.source) questions.push({ kind: 'bound', title: `${row.name}: ${row.value} ${row.unit}`, current: row.means });
for (const row of outside?.rows ?? []) {
  for (const name of outside.cases) {
    if (!row.cases?.[name] || row.cases[name] === 'undecided') questions.push({ kind: 'outside call', title: `${row.call} · ${name}`, current: null });
  }
}

const count = (state) => cells.reduce((sum, group) => sum + group.cells.filter((cell) => cell.state === state).length, 0);
const gauges = [
  ['state and event cells decided', count('tested') + count('decided'), count('tested') + count('decided') + count('undecided') + count('fault')],
  ['decided cells with a test', count('tested'), count('tested') + count('decided')],
  ['bounds with a source', (bounds?.rows ?? []).filter((row) => row.source).length, bounds?.rows.length ?? 0],
  ['outside-call cases answered', (outside?.rows ?? []).reduce((sum, row) => sum + outside.cases.filter((name) => row.cases?.[name] && row.cases[name] !== 'undecided').length, 0), (outside?.rows.length ?? 0) * (outside?.cases.length ?? 0)],
  ['real examples with a test', (examples?.rows ?? []).filter((row) => row.test).length, examples?.rows.length ?? 0],
];

const colour = { tested: '#1f6f4a', decided: '#2b4f7a', undecided: '#7a5a12', fault: '#7a2020', blocked: '#1b1f25' };
const gauge = ([label, done, total]) => {
  const share = total ? done / total : 0;
  const r = 34;
  const length = 2 * Math.PI * r;
  return `<div class="gauge"><svg viewBox="0 0 90 90"><circle cx="45" cy="45" r="${r}" fill="none" stroke="#2a313b" stroke-width="9"/><circle cx="45" cy="45" r="${r}" fill="none" stroke="${share > 0.8 ? '#3ecf8e' : share > 0.5 ? '#4da3ff' : '#f5b942'}" stroke-width="9" stroke-linecap="round" stroke-dasharray="${(share * length).toFixed(1)} ${length.toFixed(1)}" transform="rotate(-90 45 45)"/><text x="45" y="50" text-anchor="middle" font-size="17" fill="#e6e9ee">${done}/${total}</text></svg><span>${esc(label)}</span></div>`;
};
const grid = cells.map((group) => `<tr><th>${names.map((name) => `<span class="m">${esc(group.combo[name])}</span>`).join(' ')}</th>${group.cells.map((cell) => `<td style="background:${colour[cell.state]}" title="${esc(cell.text ?? (cell.state === 'blocked' ? 'cannot happen' : ''))}${cell.test ? `\n\ntest: ${esc(cell.test)}` : ''}">${cell.q ? `<b>${cell.q}</b>` : cell.state === 'tested' ? '✓' : ''}</td>`).join('')}</tr>`).join('');
const cards = questions.map((q, i) => `<div class="card"><div class="qn">${i + 1}</div><div><div class="qt"><span class="k">${esc(q.kind)}</span> ${esc(q.title)}</div><div class="opts"><div class="opt">${q.current ? `keep what the code does: ${esc(q.current)}` : 'decide what should happen'}</div></div></div></div>`).join('');

writeFileSync(process.argv[2] ?? join(here, 'view.html'), `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Spec</title><style>
body{margin:0;background:#0f1216;color:#e6e9ee;font:14px/1.45 system-ui,sans-serif}main{max-width:1100px;margin:0 auto;padding:22px 14px 50px}
h1{font-size:20px;margin:0 0 14px}h2{font-size:15px;margin:28px 0 10px}
.gauges{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px}.gauge{background:#171b21;border:1px solid #2a313b;border-radius:10px;padding:10px;text-align:center;font-size:12px;color:#8b95a3}.gauge svg{width:90px;display:block;margin:0 auto 4px}
.wrap{overflow-x:auto;background:#171b21;border:1px solid #2a313b;border-radius:10px;padding:10px}table{border-collapse:separate;border-spacing:3px}th{font-weight:500;text-align:left;white-space:nowrap;padding-right:8px;color:#8b95a3;font-size:12px}
thead th{writing-mode:vertical-rl;transform:rotate(180deg);height:70px;text-align:left;color:#e6e9ee}td{width:30px;height:26px;border-radius:5px;text-align:center;font-size:12px;cursor:default}
.m{display:inline-block;min-width:46px;padding:1px 6px;margin-right:2px;border-radius:4px;background:#222832}
.legend{display:flex;gap:14px;flex-wrap:wrap;font-size:12px;color:#8b95a3;margin-top:8px}.legend i{display:inline-block;width:12px;height:12px;border-radius:3px;margin-right:5px;vertical-align:-2px}
.card{display:grid;grid-template-columns:32px 1fr;gap:10px;background:#171b21;border:1px solid #2a313b;border-radius:10px;padding:10px 12px;margin-bottom:8px}.qn{width:28px;height:28px;border-radius:7px;background:#33290f;color:#f5b942;display:grid;place-items:center;font-weight:600}
.qt{font-weight:600}.k{font-size:11px;color:#8b95a3;border:1px solid #2a313b;border-radius:999px;padding:0 7px;margin-right:6px;font-weight:400}.opts{margin-top:6px}.opt{font-size:13px;color:#8b95a3}
</style></head><body><main><h1>One Search · spec</h1>
<div class="gauges">${gauges.map(gauge).join('')}</div>
<h2>State × event</h2><div class="wrap"><table><thead><tr><th>${names.join(' · ')}</th>${table.events.map((event) => `<th>${esc(event)}</th>`).join('')}</tr></thead><tbody>${grid}</tbody></table>
<div class="legend"><span><i style="background:${colour.tested}"></i>decided, tested</span><span><i style="background:${colour.decided}"></i>decided, no test</span><span><i style="background:${colour.undecided}"></i>open question (number = card)</span><span><i style="background:${colour.blocked};border:1px solid #2a313b"></i>cannot happen</span></div></div>
<h2>Open questions · ${questions.length}</h2>${cards}
</main></body></html>`);
