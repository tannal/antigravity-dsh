import { cp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve from the repository root: the pinned DSH dependency is installed
// there for both daemon and Android builds.
const mobileDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(join(mobileDir, '..', 'package.json'));
const packageFile = require.resolve('@deepseek-ai/dsh-web-frontend/package.json');
const frontendDir = dirname(packageFile);
const metadata = JSON.parse(await readFile(packageFile, 'utf8'));
const destination = join(mobileDir, 'ui', 'bundled-dsh');
await rm(destination, { recursive: true, force: true });
await mkdir(destination, { recursive: true });
await cp(join(frontendDir, 'dist', 'assets'), join(destination, 'assets'), {
  recursive: true,
  filter: path => !path.endsWith('.map'),
});
async function listFiles(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = await Promise.all(entries.map(entry => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? listFiles(join(dir, entry.name), name) : [name];
  }));
  return files.flat();
}
const assets = (await listFiles(join(destination, 'assets'), 'assets')).sort();
await writeFile(join(destination, 'manifest.json'), JSON.stringify({ package: metadata.name, version: metadata.version, assets }) + '\n');
console.log(`Bundled ${metadata.name} ${metadata.version} frontend assets`);
