/** Prepare the explicitly internal-use Windows bundle. Public releases do not run this script. */
import { cpSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve, join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const option = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error('This internal bundle requires Windows x64');
const source = resolve(option('--runtime-dir') ?? join(root, '.build-tmp/hypit-runtime'));
const dest = join(root, 'src-tauri/resources/hypit-runtime');
const manifest = JSON.parse(readFileSync(join(source, 'node_modules/@hypit/hypit/package.json'), 'utf8'));
if (manifest.version !== '0.3.8') throw new Error('Expected the verified Hypit 0.3.8 distribution');
const ffmpeg = option('--ffmpeg');
const ffprobe = option('--ffprobe');
if (!ffmpeg || !ffprobe || !existsSync(ffmpeg) || !existsSync(ffprobe)) throw new Error('Provide --ffmpeg and --ffprobe executable paths');
mkdirSync(join(dest, 'tools'), { recursive: true });
cpSync(join(source, 'node_modules'), join(dest, 'node_modules'), { recursive: true });
for (const name of ['package.json', 'package-lock.json']) copyFileSync(join(source, name), join(dest, name));
copyFileSync(process.execPath, join(dest, 'node.exe'));
copyFileSync(ffmpeg, join(dest, 'tools/ffmpeg.exe'));
copyFileSync(ffprobe, join(dest, 'tools/ffprobe.exe'));
copyFileSync(join(source, 'node_modules/@hypit/hypit/LICENSE'), join(dest, 'LICENSE-Hypit.txt'));
const licensePath = option('--node-license');
if (licensePath) copyFileSync(licensePath, join(dest, 'LICENSE-Node.txt'));
else {
  const response = await fetch(`https://raw.githubusercontent.com/nodejs/node/${process.version}/LICENSE`);
  if (!response.ok) throw new Error(`Node license download failed: ${response.status}`);
  writeFileSync(join(dest, 'LICENSE-Node.txt'), await response.text());
}
writeFileSync(join(dest, 'INTERNAL-USE.txt'), 'Powered by Hypit. Personal / internal organization use. See LICENSE-Hypit.txt.\nNode.js license: LICENSE-Node.txt. Dependency licenses remain beside their packages.\nFFmpeg/FFprobe are GPL builds. Source: https://ffmpeg.org/ and https://github.com/eugeneware/ffmpeg-static\n');
const hashes = Object.fromEntries(['node.exe', 'tools/ffmpeg.exe', 'tools/ffprobe.exe'].map(name => [name, createHash('sha256').update(readFileSync(join(dest, name))).digest('hex')]));
writeFileSync(join(dest, 'runtime-manifest.json'), JSON.stringify({ hypit: manifest.version, node: process.version, hashes }, null, 2));
const result = spawnSync(join(dest, 'node.exe'), [join(dest, 'node_modules/@hypit/hypit/bin/hypit.mjs'), '--version'], { encoding: 'utf8', windowsHide: true });
if (result.status !== 0 || result.stdout.trim() !== '0.3.8') throw new Error(result.stderr || 'Bundled runtime validation failed');
console.log(`Prepared Hypit ${manifest.version} internal runtime at ${dest}`);
