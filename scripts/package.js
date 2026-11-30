// Writes dist/one-search-<version>.zip holding exactly what the extension
// ships: manifest.json, src/ and the PNG icons. With the signing key in
// CRX_KEY it also writes dist/one-search-<version>.crx, packed by the browser
// at CHROME_PATH (google-chrome by default): a browser that installs
// extensions from outside the store, such as Helium with "Handling of
// extension MIME type requests" set to always prompt, installs it on opening.
// With CRX_UPDATE_URL and CRX_CODEBASE it names that address as the one it
// updates from, and writes dist/updates.xml for it, offering this version at
// CRX_CODEBASE/one-search-<version>.crx. The zip names none: the store refuses
// one.
//
// The service worker script is named after the version. Chromium keeps
// running the worker it registered for an unpacked extension when the same
// extension is loaded again from a new folder with a new version, as long as
// the worker's script name is unchanged, so with a fixed name an update
// loaded unpacked would keep the old code. A new name is a new script, which
// Chromium registers afresh, modules it imports included.
import { execFileSync } from 'node:child_process';
import { createHash, createPublicKey } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const manifest = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'));
const { version } = manifest;
const archive = join(root, 'dist', `one-search-${version}.zip`);
const stage = join(root, 'dist', 'stage');
const worker = `src/background-${version}.js`;

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, 'icons'), { recursive: true });
cpSync(join(root, 'src'), join(stage, 'src'), { recursive: true });
renameSync(join(stage, manifest.background.service_worker), join(stage, worker));
writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify({ ...manifest, background: { ...manifest.background, service_worker: worker } }, null, 2)}\n`);
for (const icon of readdirSync(join(root, 'icons')).filter((name) => name.endsWith('.png'))) {
  cpSync(join(root, 'icons', icon), join(stage, 'icons', icon));
}

rmSync(archive, { force: true });
execFileSync('zip', ['-r', '-X', archive, 'manifest.json', 'src', 'icons'], { cwd: stage, stdio: 'inherit' });
console.log(archive);

// The key signs the CRX and gives it its extension id, the same for every
// version packed with it.
if (process.env.CRX_KEY) {
  const { CRX_UPDATE_URL: updateUrl, CRX_CODEBASE: codebase } = process.env;
  if (updateUrl && codebase) {
    const packed = JSON.parse(readFileSync(join(stage, 'manifest.json'), 'utf8'));
    writeFileSync(join(stage, 'manifest.json'), `${JSON.stringify({ ...packed, update_url: updateUrl }, null, 2)}\n`);
    // The extension id: the first half of the key's SHA-256, written a to p.
    const der = createPublicKey(process.env.CRX_KEY).export({ type: 'spki', format: 'der' });
    const id = createHash('sha256').update(der).digest('hex').slice(0, 32).replace(/[0-9a-f]/g, (digit) => String.fromCharCode(97 + parseInt(digit, 16)));
    writeFileSync(join(root, 'dist', 'updates.xml'), `<?xml version='1.0' encoding='UTF-8'?>
<gupdate xmlns='http://www.google.com/update2/response' protocol='2.0'>
  <app appid='${id}'>
    <updatecheck codebase='${codebase}/one-search-${version}.crx' version='${version}' />
  </app>
</gupdate>
`);
  }
  const scratch = mkdtempSync(join(tmpdir(), 'one-search-crx-'));
  const key = join(scratch, 'key.pem');
  writeFileSync(key, process.env.CRX_KEY, { mode: 0o600 });
  try {
    execFileSync(process.env.CHROME_PATH || 'google-chrome', [
      '--headless=new', `--user-data-dir=${join(scratch, 'profile')}`, `--pack-extension=${stage}`, `--pack-extension-key=${key}`,
    ], { stdio: 'inherit' });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  const packed = join(root, 'dist', `one-search-${version}.crx`);
  renameSync(`${stage}.crx`, packed);
  console.log(packed);
}
rmSync(stage, { recursive: true });
