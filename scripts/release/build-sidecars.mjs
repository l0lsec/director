#!/usr/bin/env node
// Build ffmpeg, ffprobe and whisper-cli from pinned source releases for the oldest macOS Director supports.
//
// Homebrew bottles target the macOS they were built on, so bundling them pins the app to that release. This builds
// the same tools with MACOSX_DEPLOYMENT_TARGET matching native/DirectorKit (.macOS("26.0")), into a private work
// directory (never Homebrew's), and writes a manifest that scripts/release/bundle-sidecars.mjs reads.
//
//   node scripts/release/build-sidecars.mjs [--force] [--work <dir>]
//
// FFmpeg is configured with only what Director calls (see FFMPEG_* below; the audit is in the commit that added this
// file): VideoToolbox H.264/HEVC encode, AAC, the decoders and demuxers for the file types the importer accepts, and
// the filters the main process runs. It still needs --enable-gpl, because two Director features use GPL-only parts
// of FFmpeg: stabilize (libvidstab) and the speaker layout's letterbox detection (cropdetect). No x264, x265 or
// other external codec libraries are linked; dav1d (BSD) decodes AV1. whisper.cpp is built with Metal, Accelerate
// BLAS and runtime-loaded CPU backends for each Apple Silicon generation.
//
// Each step is cached by a key over its recipe and the steps before it; --force rebuilds everything.
// The work directory (default apps/desktop/build/sidecars-src, ignored by git) holds downloads, sources, build trees,
// one install prefix per component and sidecars.json.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, realpathSync, statSync, cpSync, renameSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cpus } from 'node:os';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const WORK = resolve(arg('--work') ?? process.env.DIRECTOR_SIDECAR_WORK ?? join(root, 'apps', 'desktop', 'build', 'sidecars-src'));
const FORCE = process.argv.includes('--force');
/** Matches native/DirectorKit/Package.swift. */
export const TARGET = '26.0';
/** Source paths compiled into binaries (assert messages, __FILE__) are rewritten to this, so no local path ships. */
const MAPPED = '/director-build';

const TOOLS = { meson: '1.8.2', ninja: '1.13.0' };
const COMPONENTS = {
  dav1d: { name: 'dav1d', version: '1.5.5', license: 'BSD-2-Clause', url: 'https://code.videolan.org/videolan/dav1d/-/archive/1.5.5/dav1d-1.5.5.tar.bz2', sha256: 'afc5378daba30eafd11d7b4f0ec863270d7b175f38393a2e1e0ff76f3a45c8b9', licenseFiles: ['COPYING'], linked: 'statically into libavcodec' },
  vidstab: { name: 'vid.stab', version: '1.1.2', license: 'GPL-2.0-or-later', url: 'https://github.com/georgmartius/vid.stab/archive/refs/tags/v1.1.2.tar.gz', sha256: '96db34d48a9e3aa13736a48744b56dfb76731ac9bb5193c716de8534c9fd709d', licenseFiles: ['LICENSE'], linked: 'statically into libavfilter' },
  ffmpeg: { name: 'FFmpeg', version: '8.0.1', license: 'GPL-2.0-or-later', url: 'https://ffmpeg.org/releases/ffmpeg-8.0.1.tar.xz', sha256: '05ee0b03119b45c0bdb4df654b96802e909e0a752f72e4fe3794f487229e5a41', licenseFiles: ['LICENSE.md', 'COPYING.GPLv2', 'COPYING.LGPLv2.1'] },
  whisper: { name: 'whisper.cpp', version: '1.9.6', license: 'MIT', url: 'https://github.com/ggml-org/whisper.cpp/archive/refs/tags/v1.9.6.tar.gz', sha256: '7ab15dc88022d2425ad94dcffd8abbf1b6d7018089b4e48d6b40780738e0b445', licenseFiles: ['LICENSE'], vendored: 'ggml (MIT, covered by the whisper.cpp LICENSE)' },
};

// What Director's main process asks of ffmpeg and ffprobe (apps/desktop/src/main, packages/analysis/src/shots),
// plus what the ffmpeg CLI inserts on its own (format negotiation, autorotate, -ss/-t trimming, container cropping).
const FFMPEG_DECODERS = [
  // video and stills: MEDIA_EXTS in apps/desktop/src/main/media/importer.ts, screen and camera recordings, mattes
  'h264', 'hevc', 'prores', 'dnxhd', 'mpeg4', 'mpeg2video', 'mpeg1video', 'h263', 'mjpeg', 'vp8', 'vp9', 'libdav1d', 'theora',
  'rawvideo', 'v210', 'qtrle', 'dvvideo', 'png', 'apng', 'webp', 'gif', 'bmp', 'tiff',
  // audio
  'aac', 'aac_fixed', 'aac_latm', 'mp3', 'mp3float', 'mp2', 'mp2float', 'mp1', 'mp1float', 'flac', 'alac', 'vorbis', 'opus', 'ac3', 'eac3',
  'pcm_*', 'adpcm_ima_qt', 'adpcm_ima_wav', 'adpcm_ms',
  // frames from the lavfi device (test sources)
  'wrapped_avframe',
];
const FFMPEG_ENCODERS = ['h264_videotoolbox', 'hevc_videotoolbox', 'aac', 'pcm_s16le', 'pcm_f32le', 'mjpeg', 'png', 'rawvideo', 'wrapped_avframe'];
const FFMPEG_DEMUXERS = ['mov', 'matroska', 'wav', 'aiff', 'mp3', 'aac', 'flac', 'ogg', 'gif', 'apng', 'image2',
  'image_png_pipe', 'image_jpeg_pipe', 'image_webp_pipe', 'image_bmp_pipe', 'image_tiff_pipe', 'image_gif_pipe'];
// Raw PCM muxers are named after the codec (pcm_s16le is `-f s16le`).
const FFMPEG_MUXERS = ['mp4', 'mov', 'ipod', 'wav', 'null', 'image2', 'pcm_s16le', 'pcm_f32le', 'rawvideo'];
const FFMPEG_FILTERS = [
  // graph plumbing and what the CLI inserts
  'buffer', 'buffersink', 'abuffer', 'abuffersink', 'format', 'aformat', 'null', 'anull', 'copy', 'acopy', 'split', 'asplit',
  'scale', 'aresample', 'transpose', 'hflip', 'vflip', 'rotate', 'crop', 'pad', 'overlay', 'trim', 'atrim', 'setpts', 'asetpts',
  'settb', 'asettb', 'setsar', 'setdar', 'apad', 'anullsrc', 'color', 'testsrc2',
  // thumbnails, proxies, shots, stabilize, speaker letterbox
  'fps', 'tile', 'scdet', 'metadata', 'ametadata', 'cropdetect', 'vidstabdetect', 'vidstabtransform', 'unsharp',
  // metadata=print:file= writes through libavformat but FFmpeg 8.0.1's configure does not declare it; movie does,
  // which makes libavfilter link libavformat.
  'movie',
  // loudness and voice enhance
  'loudnorm', 'ebur128', 'highpass', 'equalizer', 'acompressor', 'deesser', 'alimiter', 'volume',
];

const log = (m) => console.log(`[build-sidecars] ${m}`);
const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const realBin = (name) => {
  for (const d of ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin']) if (existsSync(join(d, name))) return realpathSync(join(d, name));
  throw new Error(`${name} not found; it is needed to build the sidecars`);
};

const DL = join(WORK, 'downloads'), SRC = join(WORK, 'src'), BUILD = join(WORK, 'build'), PREFIX = join(WORK, 'prefix'), STAMPS = join(WORK, 'stamps'), VENV = join(WORK, 'tools', 'venv');
for (const d of [DL, SRC, BUILD, PREFIX, STAMPS]) mkdirSync(d, { recursive: true });
const SDK = execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' }).trim();
const JOBS = String(cpus().length);

// A clean environment: build tools by their own directories only (never all of /opt/homebrew/bin), no inherited
// compiler or pkg-config search paths, and the deployment target on every compile and link.
const FLAGS = `-arch arm64 -mmacosx-version-min=${TARGET} -ffile-prefix-map=${WORK}=${MAPPED}`;
const LDFLAGS = `-arch arm64 -mmacosx-version-min=${TARGET}`;
const ENV = {
  // cmake and pkg-config are only needed when a step builds; a fully cached run works without them.
  PATH: [join(VENV, 'bin'), ...['cmake', 'pkg-config'].map((n) => { try { return dirname(realBin(n)); } catch { return null; } }).filter(Boolean), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
  HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? '/tmp', LANG: 'C', LC_ALL: 'C',
  ...(process.env.DEVELOPER_DIR ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR } : {}),
  SDKROOT: SDK, MACOSX_DEPLOYMENT_TARGET: TARGET,
  CC: 'clang', CXX: 'clang++', OBJC: 'clang',
  CFLAGS: FLAGS, CXXFLAGS: FLAGS, OBJCFLAGS: FLAGS, OBJCXXFLAGS: FLAGS, LDFLAGS,
  PKG_CONFIG_LIBDIR: '',
};
const sh = (cmd, args, cwd, extraEnv = {}) => execFileSync(cmd, args, { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: { ...ENV, ...extraEnv } });
const CMAKE_COMMON = (prefix) => [
  '-DCMAKE_BUILD_TYPE=Release', `-DCMAKE_INSTALL_PREFIX=${prefix}`, '-DCMAKE_OSX_ARCHITECTURES=arm64', `-DCMAKE_OSX_DEPLOYMENT_TARGET=${TARGET}`,
  `-DCMAKE_OSX_SYSROOT=${SDK}`, '-DCMAKE_IGNORE_PREFIX_PATH=/opt/homebrew;/usr/local', '-DCMAKE_FIND_FRAMEWORK=LAST',
  '-DCMAKE_POLICY_VERSION_MINIMUM=3.5', `-DCMAKE_INSTALL_RPATH=${prefix}/lib`, '-DCMAKE_INSTALL_LIBDIR=lib',
];

async function fetchSource(c) {
  const file = join(DL, basename(new URL(c.url).pathname).replace(/^v(?=\d)/, `${c.name}-`));
  if (!existsSync(file) || sha256(readFileSync(file)) !== c.sha256) {
    log(`downloading ${c.url}`);
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', `${file}.part`, c.url], { stdio: 'inherit' });
    const got = sha256(readFileSync(`${file}.part`));
    if (got !== c.sha256) { rmSync(`${file}.part`); throw new Error(`${c.name}: sha256 ${got} does not match the pinned ${c.sha256}`); }
    renameSync(`${file}.part`, file);
  }
  const dir = join(SRC, `${c.name}-${c.version}`);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  execFileSync('tar', ['-xf', file, '-C', dir, '--strip-components', '1']);
  return dir;
}

function ensureTools() {
  const ok = () => { try { return execFileSync(join(VENV, 'bin', 'meson'), ['--version'], { encoding: 'utf8' }).trim() === TOOLS.meson && existsSync(join(VENV, 'bin', 'ninja')); } catch { return false; } };
  if (ok()) return;
  log(`installing meson ${TOOLS.meson} and ninja ${TOOLS.ninja} into ${VENV}`);
  rmSync(VENV, { recursive: true, force: true });
  execFileSync(realBin('python3'), ['-m', 'venv', VENV], { stdio: 'inherit' });
  execFileSync(join(VENV, 'bin', 'pip'), ['install', '-q', '--disable-pip-version-check', `meson==${TOOLS.meson}`, `ninja==${TOOLS.ninja}`], { stdio: 'inherit' });
  if (!ok()) throw new Error('meson/ninja did not install');
}

const STEPS = [
  {
    id: 'dav1d',
    build(src, b, p) {
      sh('meson', ['setup', b, src, `--prefix=${p}`, '--libdir=lib', '--buildtype=release', '-Db_ndebug=true', '--default-library=static',
        '-Denable_tools=false', '-Denable_tests=false', '-Denable_examples=false', '-Denable_docs=false'], src);
      sh('ninja', ['-C', b, 'install'], src);
    },
  },
  {
    id: 'vidstab',
    build(src, b, p) {
      sh('cmake', ['-S', src, '-B', b, ...CMAKE_COMMON(p), '-DBUILD_SHARED_LIBS=OFF', '-DUSE_OMP=OFF', '-DSSE2_FOUND=FALSE'], src);
      sh('cmake', ['--build', b, '-j', JOBS], src);
      sh('cmake', ['--install', b], src);
    },
  },
  {
    id: 'ffmpeg',
    deps: ['dav1d', 'vidstab'],
    build(src, b, p) {
      const list = (opt, xs) => `--enable-${opt}=${xs.join(',')}`;
      mkdirSync(b, { recursive: true });
      sh(join(src, 'configure'), [
        `--prefix=${p}`, '--cc=clang', '--arch=aarch64', '--target-os=darwin', '--enable-neon',
        '--enable-shared', '--disable-static', '--disable-debug', '--disable-doc', '--disable-ffplay', '--disable-network',
        '--enable-gpl', '--disable-autodetect', '--enable-pthreads', '--enable-zlib', '--enable-bzlib',
        '--enable-videotoolbox', '--enable-audiotoolbox', '--enable-libdav1d', '--enable-libvidstab',
        '--disable-everything',
        list('decoder', FFMPEG_DECODERS), list('encoder', FFMPEG_ENCODERS), list('demuxer', FFMPEG_DEMUXERS), list('muxer', FFMPEG_MUXERS),
        list('filter', FFMPEG_FILTERS), '--enable-parsers', '--enable-bsfs', '--enable-protocol=file,pipe', '--enable-indev=lavfi',
        '--enable-hwaccel=*_videotoolbox',
        '--pkg-config-flags=--static', `--extra-cflags=${FLAGS}`, `--extra-ldflags=${LDFLAGS}`,
      ], b, { PKG_CONFIG_LIBDIR: [join(PREFIX, 'dav1d', 'lib', 'pkgconfig'), join(PREFIX, 'vidstab', 'lib', 'pkgconfig')].join(':') });
      // The configure line is compiled into every library (ffmpeg -version prints it); keep local paths out of it.
      const cfg = join(b, 'config.h');
      writeFileSync(cfg, readFileSync(cfg, 'utf8').split(WORK).join(MAPPED));
      sh('make', ['-j', JOBS], b);
      sh('make', ['install'], b);
    },
  },
  {
    id: 'whisper',
    build(src, b, p) {
      sh('cmake', ['-S', src, '-B', b, ...CMAKE_COMMON(p), '-DBUILD_SHARED_LIBS=ON',
        '-DGGML_NATIVE=OFF', '-DGGML_BACKEND_DL=ON', '-DGGML_CPU_ALL_VARIANTS=ON', '-DGGML_OPENMP=OFF',
        '-DGGML_METAL=ON', '-DGGML_METAL_EMBED_LIBRARY=ON', '-DGGML_BLAS=ON', '-DGGML_BLAS_VENDOR=Apple', '-DGGML_ACCELERATE=ON',
        '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_SERVER=OFF', '-DWHISPER_BUILD_EXAMPLES=ON', '-DWHISPER_SDL2=OFF', '-DWHISPER_CURL=OFF', '-DWHISPER_FFMPEG=OFF'], src);
      sh('cmake', ['--build', b, '-j', JOBS], src);
      sh('cmake', ['--install', b], src);
      // Runtime-loaded ggml backends: ggml looks for them next to the executable.
      for (const dir of [join(b, 'bin'), join(p, 'bin'), join(p, 'lib')]) {
        if (!existsSync(dir)) continue;
        for (const f of readdirSync(dir)) if (/^libggml-.*\.so$/.test(f) && !existsSync(join(p, 'bin', f))) cpSync(join(dir, f), join(p, 'bin', f));
      }
    },
  },
];

// Mach-O checks on what was built: everything targets TARGET and links only the OS and this build.
const machO = (f) => { try { return /Mach-O/.test(execFileSync('file', ['-b', f], { encoding: 'utf8' })); } catch { return false; } };
const minos = (f) => /minos (\S+)/.exec(execFileSync('vtool', ['-show-build', f], { encoding: 'utf8' }))?.[1];
const deps = (f) => execFileSync('otool', ['-L', f], { encoding: 'utf8' }).split('\n').slice(1).map((l) => l.trim().split(' (')[0]).filter(Boolean);
function verify(p) {
  const bad = [];
  for (const sub of ['bin', 'lib']) {
    const dir = join(p, sub);
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      const path = join(dir, f);
      if (statSync(path).isDirectory() || f.endsWith('.a') || !machO(path)) continue;
      const v = minos(path);
      if (v !== TARGET) bad.push(`${sub}/${f}: minos ${v}`);
      for (const d of deps(path)) if (!d.startsWith('/usr/lib/') && !d.startsWith('/System/') && !d.startsWith('@rpath/') && !d.startsWith(PREFIX)) bad.push(`${sub}/${f} -> ${d}`);
    }
  }
  if (bad.length) throw new Error(`built binaries are not self-contained for macOS ${TARGET}:\n${bad.join('\n')}`);
}

ensureTools();
// A step's key covers the shared flags, its component pin, its recipe, the FFmpeg component lists, and the keys of
// the steps it links (a rebuilt dependency rebuilds what links it).
const base = sha256(JSON.stringify({ TARGET, TOOLS, FLAGS, LDFLAGS, SDK, MAPPED, CMAKE: CMAKE_COMMON('').join(' ') }));
const keys = {};
for (const step of STEPS) {
  const c = COMPONENTS[step.id];
  const lists = step.id === 'ffmpeg' ? { FFMPEG_DECODERS, FFMPEG_ENCODERS, FFMPEG_DEMUXERS, FFMPEG_MUXERS, FFMPEG_FILTERS } : {};
  const chain = keys[step.id] = sha256(base + JSON.stringify(c) + step.build.toString() + JSON.stringify(lists) + (step.deps ?? []).map((d) => keys[d]).join());
  const p = join(PREFIX, step.id), b = join(BUILD, step.id), stamp = join(STAMPS, step.id);
  if (!FORCE && existsSync(stamp) && readFileSync(stamp, 'utf8') === chain && existsSync(p)) { log(`${c.name} ${c.version}: up to date`); continue; }
  log(`${c.name} ${c.version}: building`);
  realBin('cmake'); realBin('pkg-config');
  rmSync(stamp, { force: true });
  rmSync(p, { recursive: true, force: true });
  rmSync(b, { recursive: true, force: true });
  const src = await fetchSource(c);
  step.build(src, b, p);
  const lic = join(p, 'licenses');
  mkdirSync(lic, { recursive: true });
  for (const f of c.licenseFiles) cpSync(join(src, f), join(lic, f.replaceAll('/', '-')));
  verify(p);
  writeFileSync(stamp, chain);
}

const ff = join(PREFIX, 'ffmpeg'), wh = join(PREFIX, 'whisper');
const manifest = {
  target: TARGET,
  work: WORK,
  mapped: MAPPED,
  binaries: { ffmpeg: join(ff, 'bin', 'ffmpeg'), ffprobe: join(ff, 'bin', 'ffprobe'), 'whisper-cli': join(wh, 'bin', 'whisper-cli') },
  plugins: readdirSync(join(wh, 'bin')).filter((f) => /^libggml-.*\.so$/.test(f)).map((f) => join(wh, 'bin', f)),
  libDirs: [join(ff, 'lib'), join(wh, 'lib')],
  components: STEPS.map((s) => ({ ...COMPONENTS[s.id], id: s.id, prefix: join(PREFIX, s.id), licenses: join(PREFIX, s.id, 'licenses') })),
  ffmpegConfiguration: execFileSync(join(ff, 'bin', 'ffmpeg'), ['-hide_banner', '-buildconf'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } }).split('\n').map((l) => l.trim()).filter((l) => l.startsWith('--')),
};
for (const f of Object.values(manifest.binaries)) if (!existsSync(f)) throw new Error(`missing ${f}`);
if (!manifest.plugins.some((f) => f.includes('metal'))) throw new Error('whisper.cpp built without its Metal backend');
writeFileSync(join(WORK, 'sidecars.json'), JSON.stringify(manifest, null, 2));
log(`done: ${join(WORK, 'sidecars.json')} (minimum macOS ${TARGET})`);
