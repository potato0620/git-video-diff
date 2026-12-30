---
name: git-video-diff
description: Launch a local side-by-side browser diff viewer for modified, staged, or newly added video assets (MP4, WebM, MOV, MKV) in a Git repository. Use when the user asks to compare before/after videos, verify video compression or replacement results, or inspect Git video diffs visually in editors that lack native video diff support (such as Winc or Zed).
---

# Git Video Diff Skill

Use `git-video-diff` whenever you need to help the user visually compare video file changes (`HEAD` vs working tree, or two arbitrary local video files) with clear before/after metrics (file size delta, resolution, and duration).

## Prerequisites

- Node.js >= 18 and Git installed.
- `git-video-diff` available on `$PATH` (installed globally via `pnpm add -g git-video-diff` / `npm i -g git-video-diff`, or run on demand via `pnpx git-video-diff` / `npx git-video-diff`).

## Commands

```bash
# Default: watch all modified, staged, and untracked videos in the current Git repo
# Runs on fixed port 4177 (reuses existing instance for the same repo) and live-refreshes via SSE
git video-diff

# Compare one specific tracked video against HEAD
git video-diff path/to/video.mp4

# Compare two arbitrary local video files (works outside Git)
git video-diff old.webm new.webm

# Options
git video-diff --port 4200   # Bind a specific port
git video-diff --no-open     # Start server without opening the browser
git video-diff --once        # Auto-exit when the browser tab closes
```

## Workflow Guidelines for AI Agents

1. **When to run**:
   - After compressing, re-encoding, or replacing `.mp4` / `.webm` / `.mov` assets in a repo, offer or launch `git video-diff` so the user can visually verify visual quality, transparency edges (via the checkerboard backdrop toggle), file size savings, dimensions, and duration side-by-side.
2. **Avoid spawning duplicate servers**:
   - `git video-diff` defaults to fixed port `4177` and automatically reuses an existing instance running for the same repository. If a live instance is already open, you do **not** need to restart it after overwriting a video file — the open browser tab auto-refreshes within ~1.2 seconds via SSE.
3. **Background / daemon execution**:
   - Because `git video-diff` stays running in live-watch mode until `Ctrl+C`, start it as a daemon/background process if you launch it on the user's behalf, or run with `--once` when only a single review pass is needed.
4. **Supported formats**:
   - `.mp4`, `.webm`, `.mov`, `.m4v`, `.ogv`, `.ogg`, `.mkv` (browser decoding depends on codec; H.264 MP4 and VP8/VP9 WebM work best across Chrome/Dia/Safari/Firefox).
5. **Key UI features to mention when helpful**:
   - Status filters: `全部` / `已修改` / `新增` / `已删除`
   - Backdrop toggle: `暗底` / `透明`（for inspecting transparent WebM alpha edges）/ `浅底`
   - Independent muted autoplay `<video controls>` on each side so the user can scrub or pause either version freely.
