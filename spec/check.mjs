// Counts the gaps of the spec tables in this folder, each as its own number:
// state and event cells nobody covers or several rows cover, cells still
// undecided, decided rows no test checks, bounds without a source, outside-call
// cases without an answer, and real examples no test replays. The counts are
// meant to fall; there is no single completeness score. With --strict it fails
// on an uncovered or doubly covered cell, which is a fault of the table itself
// rather than an open question.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const load = (name) => {
  const path = join(here, name);
  return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
};

const counts = {};
const notes = [];

const table = load('state-event.json');
if (table) {
  const names = Object.keys(table.modes);
  const combos = names.reduce((all, name) => all.flatMap((combo) => table.modes[name].map((value) => ({ ...combo, [name]: value }))), [{}]);
  const matches = (when, combo) => Object.entries(when).every(([name, value]) => combo[name] === value);
  const reachable = combos.filter((combo) => !(table.impossible ?? []).some((rule) => matches(Object.fromEntries(Object.entries(rule).filter(([key]) => key !== 'why')), combo)));
  let uncovered = 0;
  let overlapping = 0;
  let undecided = 0;
  for (const combo of reachable) {
    for (const event of table.events) {
      const rows = table.rows.filter((row) => row.event === event && matches(row.when, combo));
      const cell = `${Object.values(combo).join('/')} + ${event}`;
      if (rows.length === 0) {
        uncovered++;
        notes.push(`uncovered: ${cell}`);
      } else if (rows.length > 1) {
        overlapping++;
        notes.push(`covered twice: ${cell}`);
      } else if (rows[0].then === 'undecided') {
        undecided++;
      }
    }
  }
  counts['state and event cells'] = reachable.length * table.events.length;
  counts['cells uncovered'] = uncovered;
  counts['cells covered twice'] = overlapping;
  counts['cells undecided'] = undecided;
  counts['decided rows without a test'] = table.rows.filter((row) => row.then !== 'undecided' && !row.test).length;
  if (table.openings) {
    const { modes, rows } = table.openings;
    const names = Object.keys(modes);
    const all = names.reduce((acc, name) => acc.flatMap((combo) => modes[name].map((value) => ({ ...combo, [name]: value }))), [{}]);
    let open = 0;
    for (const combo of all) {
      const found = rows.filter((row) => matches(row.when, combo));
      if (found.length !== 1) {
        open++;
        notes.push(`opening ${found.length ? 'covered twice' : 'uncovered'}: ${Object.values(combo).join('/')}`);
      }
    }
    counts['opening cells'] = all.length;
    counts['opening cells uncovered or twice'] = open;
    counts['opening rows without a test'] = rows.filter((row) => row.then !== 'undecided' && !row.test).length;
    counts['opening rows where the code differs'] = rows.filter((row) => row.code).length;
  }
}

const bounds = load('bounds.json');
if (bounds) {
  counts.bounds = bounds.rows.length;
  counts['bounds without a source'] = bounds.rows.filter((row) => !row.source).length;
}

const outside = load('outside-calls.json');
if (outside) {
  const cases = outside.cases;
  counts['outside calls'] = outside.rows.length;
  counts['outside-call cases unanswered'] = outside.rows.reduce((sum, row) => sum + cases.filter((name) => !row.cases?.[name] || row.cases[name] === 'undecided').length, 0);
}

const examples = load('examples.json');
if (examples) {
  counts['real examples'] = examples.rows.length;
  counts['real examples without a test'] = examples.rows.filter((row) => !row.test).length;
}

const width = Math.max(...Object.keys(counts).map((key) => key.length));
for (const [key, value] of Object.entries(counts)) console.log(`${key.padEnd(width)}  ${value}`);
for (const note of notes) console.log(note);

if (process.argv.includes('--strict') && (counts['cells uncovered'] || counts['cells covered twice'])) process.exit(1);
