# Director

A desktop video studio for talking-head content on the Mac: write the script, read it off a teleprompter that sits under your webcam while you record, and let the app cut, caption, frame and export the video. Short-form reels and long-form YouTube episodes both work. Everything runs on your Mac; no subscription, no upload.

Director is also built to be driven by AI. Chat with Claude in the app's Assistant panel, or plug in Claude Code, Claude Desktop or any MCP client: either way it can run every editing operation (107 tools), with your approval or on its own, and every change is one undo step.

## What it does

Five workspaces, in the order you work:

- **Swipe**: a library of reference reels per brand. Import a reel (file or link), and Director measures its pacing (shots, cuts per minute, words per second) and labels its structure (hook, setup, payoff, call to action).
- **Script**: write or draft scripts, keep versions, pick hooks, and see the runtime at your own reading speed.
- **Record**: a desktop teleprompter in its own always-on-top window, placed under the camera so your eyes stay on the lens. It follows your voice as you read. Records camera, microphone and optionally the screen.
- **Edit**: a lane-based timeline (camera, screen, b-roll, titles, captions, voice, music, sound effects) with text-based editing on the transcript:
  - **Files**: open the folder you keep your footage, music, sound effects and images in, browse it with thumbnails, previews and search, and put files on the timeline with a double-click, Enter, a drag or a right-click. Files in category folders go to the matching lane (Music, SFX, B-roll, Screen recordings, A-roll), and new files show up as they land.
  - **Cutting**: AutoCut removes pauses, fillers and retakes; one-click Make Reel builds a first cut from a recording.
  - **Shorts**: turn a long video (a podcast, talk or YouTube episode) into several shorts. Director finds the stretches that stand on their own (a hook in the first line, a complete ending, no mid-thought start), scored on your Mac or picked by Claude, with every score broken down into its reasons. Pick the ones you want and edit their titles, and each becomes its own vertical project with pauses and fillers cut, captions, the title over the first seconds and the speaker kept in frame by face tracking, ready to open or export. With two or more people on camera, each short cuts to whoever is talking and stacks both people top and bottom in quick exchanges. The long project does not change.
  - **Ship and learn**: after you post your shorts, type in their views, watched % and likes under Results in the Shorts panel (or have an agent log them). From five posts on, Director shows what your audience watched, each finding opening the posts behind it, and scores new moments by how the posts most like them did.
  - **Speaker layout**: for interviews and podcasts, including split-screen remote recordings. It cuts to whoever is talking from lip movement, shows both people during quick exchanges and reactions, and alternates framing in long answers.
  - **Motion graphics**: animated stats that count up, lists that build point by point, kinetic titles, bar charts that grow to their values and step-by-step flows with arrows. Type or paste plain text ("73% of people never save", "Rent: 1400" lines, "Idea -> Edit -> Post") and Director picks the graphic and fills it in, or start from a template; edit the words, numbers, colors and size in the inspector. They are drawn by the same renderer as everything else, so preview and export match. The Motion panel also lists ideas from what was said (a number, a list, steps, a comparison) and adds one at the moment it is said.
  - **Look and sound**: captions with styles; titles, lower thirds and shapes; colour, LUTs, zoom, shake, blur, masks, chroma key and background removal; speed ramps; transitions; keyframes; music ducking under the voice; beat markers; voice clean-up; separating the voice from the music (on your Mac, with Apple's voice isolation) onto their own lanes; and upscaling low-resolution clips to a sharper 1.5x, 2x or 4x copy with Apple's super resolution (4x, the sharpest, after a one-time download from Apple that Director asks for first).
- **Export**: H.264 or HEVC presets for Reels, Shorts and YouTube, loudness-normalised to -14 LUFS, plus SRT/VTT subtitles, stills and a YouTube chapter list.

## Requirements

- A Mac with Apple Silicon, running macOS 26 or later.
- Xcode 26 (Swift 6) to build the native helper.
- Node 22 or later (24 recommended) and pnpm 11.
- From Homebrew: `ffmpeg` and `whisper-cpp`; optionally `yt-dlp` to import reference reels from links.

```bash
brew install ffmpeg whisper-cpp yt-dlp
```

To check that everything is in place:

```bash
node scripts/probe-toolchain.mjs
```

## Build and run

```bash
pnpm install
```

```bash
cd native/DirectorKit && swift build -c release && cd ../..
```

```bash
pnpm dev
```

The first time you transcribe, Director offers to download a whisper.cpp model (Settings > Transcription). It also finds models already in `~/.cache/whisper`. Large v3 Turbo gives the best transcripts; Small (English) is faster and smaller.

Claude features (script drafting, the Director edit pass) need your own Anthropic API key, entered in Settings and stored in the macOS Keychain. Everything else works without one.

## Package a standalone app

```bash
node scripts/release/package.mjs
```

This builds `apps/desktop/release/mac-arm64/Director.app` with ffmpeg, whisper.cpp and the native helper bundled inside, so it runs on a Mac without Homebrew. The first run builds FFmpeg (with only the codecs and filters Director uses) and whisper.cpp (with Metal) from pinned source releases for macOS 26.0 (`scripts/release/build-sidecars.mjs`, about 10 minutes; later runs reuse the build), so the packaged app runs on macOS 26 or later. Building needs Xcode's command line tools, `cmake` and `pkg-config`; meson and ninja for dav1d are installed into a private virtualenv under `apps/desktop/build/sidecars-src`. It is signed ad hoc, which is enough for the Mac that built it. With a Developer ID Application certificate in your keychain, the same command signs it with the hardened runtime. If a `notarytool` keychain profile named `director-notary` exists, it also notarizes the app.

A downloaded, unsigned copy is blocked by Gatekeeper the first time. Right-click it and choose Open, or run:

```bash
xattr -dr com.apple.quarantine Director.app
```

## Edit by chatting

Open the **Assistant** panel in the Edit workspace (Cmd+J) and say what you want in your own words: "remove the long pauses", "cut to whoever is talking", "add a title over the hook and captions for the whole thing". Claude reads the timeline and transcript, makes the edits with the same tools external assistants use, and tells you what changed. It uses your Anthropic API key from Settings. Chats are saved with each project after every reply, so the last one is there when you open the project again; **Chats** lists the earlier ones to reopen or delete.

The Ask and Auto modes below apply here too, and every change is one undo step. Pictures, file paths and file names stay on your Mac, so the built-in assistant cannot look at frames or import files. Add files from the Files panel yourself, or connect Claude Desktop or Claude Code if you want an assistant that can see frames.

## Connect an AI assistant

In Director, open Settings (Cmd+,), turn on **Connect an AI**, and copy the setup for your app: a one-line command for Claude Code, a config entry for Claude Desktop, or an HTTP endpoint for other MCP clients and plain REST. It listens on 127.0.0.1 only, behind a token.

In Ask mode every change waits for your approval. In Auto mode changes apply at once, and the Agent panel can revert all of an assistant's changes in one step. The full tool reference is in [docs/AGENTS.md](docs/AGENTS.md).

## Develop

```bash
pnpm typecheck
```

```bash
pnpm test
```

```bash
pnpm fixtures
```

```bash
node scripts/verify/run.mjs node-8-e2e
```

`pnpm fixtures` generates the synthetic test media (ffmpeg test patterns and macOS speech synthesis) into `fixtures/media`. The end-to-end checks in `scripts/verify/checks` launch the real app under Playwright. They use a temporary profile and a mock keychain, so they never touch your projects or your Keychain.

The code keeps to TypeScript that Node can run by stripping types (`erasableSyntaxOnly`), so scripts run under plain `node` without a build step. [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the pieces fit together and the rules the code keeps to.

| Path | What it is |
|---|---|
| `apps/desktop` | The Electron app: main process (media jobs, transcription, MCP server, storage) and React renderer |
| `packages/engine` | Project model, edit operations with exact undo, effect and export catalogs |
| `packages/media` | Decoding, WebGL compositor, audio mixing, export |
| `packages/analysis` | Transcript timing, AutoCut, captions, pacing, script alignment, speaker detection |
| `packages/ai` | Claude client with a privacy guard and the Director edit pass |
| `packages/agent` | The tool catalog AI assistants use (MCP, REST) |
| `packages/library` | SQLite library: brands, references, scripts, hooks, takes |
| `native/DirectorKit` | Swift helper for Apple-only features: capture devices, on-device speech, face and lip tracking, person segmentation, screen recording |

## Privacy

Media never leaves your Mac. Transcription, face tracking and background removal run on device. When Claude features are used, including the Assistant chat, only text goes to Anthropic (script text, your chat messages, transcript words, timings and a text description of the timeline). A privacy guard blocks file paths, file names and media from every request, and Settings shows a usage log of each call (task, tokens, cost).

## Licenses of bundled tools

A packaged Director.app includes FFmpeg 8.0.1 built with `--enable-gpl`, because stabilize uses libvidstab and the speaker layout uses FFmpeg's cropdetect filter, both GPL-only. No x264, x265 or other GPL codec libraries are linked, but FFmpeg in a distributed build is still under the GPL v2 or later. If you share packaged builds, include the license texts (the app carries them in `Contents/Resources/licenses`) and offer the source. dav1d is BSD licensed and whisper.cpp is MIT licensed. [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md) lists every bundled component with its version, license and source.

## License

Director is released under the [MIT License](LICENSE). Bundled tools in packaged builds keep their own licenses (see above).
