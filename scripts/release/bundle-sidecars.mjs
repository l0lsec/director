#!/usr/bin/env node
// Copy the sidecar executables into apps/desktop/build/sidecars/bin together with every non-system
// dynamic library they load (recursively), rewrite their load commands to point inside the bundle,
// and ad-hoc sign every Mach-O file. The result runs on a Mac without Homebrew.
//
// ffmpeg, ffprobe and whisper-cli come from scripts/release/build-sidecars.mjs (built from source for the app's
// minimum macOS), director-native from native/DirectorKit. Their licenses are copied to sidecars/licenses.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, copyFileSync, chmodSync, realpathSync, readdirSync, statSync, writeFileSync, readFileSync, cpSync } from 'node:fs';
import { join, basename, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const out = join(root, 'apps', 'desktop', 'build', 'sidecars');
const BIN = join(out, 'bin');
const LIB = join(out, 'lib');

const WORK = resolve(process.env.DIRECTOR_SIDECAR_WORK ?? join(root, 'apps', 'desktop', 'build', 'sidecars-src'));
const built = join(WORK, 'sidecars.json');
if (!existsSync(built)) { console.error(`BUNDLE FAIL: ${built} is missing; run node scripts/release/build-sidecars.mjs first`); process.exit(1); }
const BUILT = JSON.parse(readFileSync(built, 'utf8'));
const native = join(root, 'native', 'DirectorKit', '.build', 'release', 'director-native');
if (!existsSync(native)) { console.error('BUNDLE FAIL: build native/DirectorKit first (swift build -c release)'); process.exit(1); }
const SOURCES = { ...BUILT.binaries, 'director-native': realpathSync(native) };

const run = (cmd, args) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20 });
const isSystem = (p) => p.startsWith('/usr/lib/') || p.startsWith('/System/');

function rpaths(file) {
  const lines = run('otool', ['-l', file]).split('\n');
  const out = [];
  for (let i = 0; i < lines.length; i++) if (/cmd LC_RPATH/.test(lines[i])) { const m = /path (\S+)/.exec(lines[i + 2] ?? ''); if (m) out.push(m[1]); }
  return out;
}

/** Resolve a load command (absolute, @rpath, @loader_path, @executable_path) for a given Mach-O file. */
function resolveDep(dep, file, exe) {
  const fileDir = dirname(realpathSync(file));
  if (dep.startsWith('@loader_path/')) return join(fileDir, dep.slice('@loader_path/'.length));
  if (dep.startsWith('@executable_path/')) return join(dirname(exe), dep.slice('@executable_path/'.length));
  if (dep.startsWith('@rpath/')) {
    const rest = dep.slice('@rpath/'.length);
    for (const rp of [...rpaths(file), ...rpaths(exe)]) {
      const base = rp.replace('@loader_path', fileDir).replace('@executable_path', dirname(exe));
      const p = join(base, rest);
      if (existsSync(p)) return p;
    }
    for (const dir of BUILT.libDirs) if (existsSync(join(dir, rest))) return join(dir, rest);
    throw new Error(`cannot resolve ${dep} for ${file}`);
  }
  return dep;
}

function deps(file) {
  return run('otool', ['-L', file]).split('\n').slice(1).map((l) => l.trim().split(' (')[0]).filter(Boolean);
}

rmSync(out, { recursive: true, force: true });
mkdirSync(BIN, { recursive: true });
mkdirSync(LIB, { recursive: true });

const copied = new Map(); // real source path -> bundled file name
const queue = [];
for (const [name, src] of Object.entries(SOURCES)) {
  const dest = join(BIN, name);
  copyFileSync(src, dest);
  chmodSync(dest, 0o755);
  queue.push({ src, dest, exe: src, kind: 'bin' });
}

// ggml (whisper) loads its CPU (one per Apple Silicon generation), BLAS and Metal backends at runtime from the
// executable's directory, so they ship next to whisper-cli.
for (const src of BUILT.plugins) {
  const dest = join(BIN, basename(src));
  copyFileSync(src, dest);
  chmodSync(dest, 0o755);
  queue.push({ src, dest, exe: SOURCES['whisper-cli'], kind: 'plugin' });
}

const work = [];
while (queue.length) {
  const item = queue.shift();
  const changes = [];
  const id = item.kind !== 'bin' ? run('otool', ['-D', item.src]).split('\n')[1]?.trim() : null;
  for (const dep of deps(item.src)) {
    if (dep === id) continue;
    if (isSystem(dep)) continue;
    const real = realpathSync(resolveDep(dep, item.src, item.exe));
    let name = copied.get(real);
    if (!name) {
      name = basename(dep.startsWith('@') ? dep : real);
      // Keep the name the binary asks for (often a versioned symlink name).
      if (dep.startsWith('/')) name = basename(dep);
      copied.set(real, name);
      const dest = join(LIB, name);
      copyFileSync(real, dest);
      chmodSync(dest, 0o755);
      queue.push({ src: real, dest, exe: item.exe, kind: 'lib' });
    }
    changes.push([dep, item.kind === 'bin' ? `@executable_path/../lib/${name}` : item.kind === 'plugin' ? `@loader_path/../lib/${name}` : `@loader_path/${name}`]);
  }
  work.push({ ...item, changes, id });
}

for (const w of work) {
  const args = [];
  for (const [from, to] of w.changes) args.push('-change', from, to);
  if (w.kind !== 'bin') args.push('-id', `@rpath/${basename(w.dest)}`);
  if (args.length) execFileSync('install_name_tool', [...args, w.dest], { stdio: 'pipe' });
  // Old rpaths would point back into Homebrew or the build tree.
  for (const rp of rpaths(w.dest)) execFileSync('install_name_tool', ['-delete_rpath', rp, w.dest], { stdio: 'pipe' });
}
for (const w of work) execFileSync('codesign', ['--force', '--sign', '-', w.dest], { stdio: 'pipe' });

// Any library still pointing outside the bundle or the OS is a packaging bug, and so is a compiled-in path into the
// build directory or Homebrew (a search path that would load or leak something from this Mac).
const leaks = [];
const needles = [BUILT.work, '/opt/homebrew/'].map((s) => Buffer.from(s));
for (const dir of [BIN, LIB]) for (const f of readdirSync(dir)) {
  for (const d of deps(join(dir, f))) if (!isSystem(d) && !d.startsWith('@executable_path/../lib/') && !d.startsWith('@loader_path/') && !d.startsWith('@rpath/')) leaks.push(`${f} -> ${d}`);
  const buf = readFileSync(join(dir, f));
  for (const n of needles) if (buf.includes(n)) leaks.push(`${f} names ${n}`);
}
if (leaks.length) { console.error(`BUNDLE FAIL: external references remain:\n${leaks.join('\n')}`); process.exit(1); }

// Licenses, and which bundled files each built component is in (statically linked ones are inside FFmpeg's libraries).
const LICENSES = join(out, 'licenses');
const bundledFrom = [...Object.entries(SOURCES).map(([name, src]) => [src, name]), ...BUILT.plugins.map((p) => [p, basename(p)]), ...copied.entries()];
const components = BUILT.components.map((c) => {
  cpSync(c.licenses, join(LICENSES, c.id), { recursive: true });
  const files = bundledFrom.filter(([src]) => src.startsWith(c.prefix + '/')).map(([, name]) => name).sort();
  return { name: c.name, version: c.version, license: c.license, source: c.url, sha256: c.sha256, files, linked: c.linked ?? null, vendored: c.vendored ?? null, licenses: `licenses/${c.id}` };
});
const size = [...readdirSync(BIN).map((f) => join(BIN, f)), ...readdirSync(LIB).map((f) => join(LIB, f))].reduce((n, p) => n + statSync(p).size, 0);
writeFileSync(join(out, 'manifest.json'), JSON.stringify({ sources: SOURCES, libs: [...copied.values()].sort(), bytes: size, minimumMacOS: BUILT.target, components, ffmpegConfiguration: BUILT.ffmpegConfiguration }, null, 2));
console.log(`bundled ${Object.keys(SOURCES).length} sidecars and ${copied.size} libraries (${(size / 1e6).toFixed(1)} MB) into ${out}`);
