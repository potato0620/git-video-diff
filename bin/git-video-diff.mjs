#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_PORT = 4177
const MAX_PORT_TRIES = 40
const POLL_INTERVAL_MS = 1200

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.m4v', '.ogv', '.ogg', '.mkv'])

const MIME_MAP = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.ogg': 'video/ogg',
  '.mkv': 'video/x-matroska',
}

function isVideoFile(filePath) {
  return VIDEO_EXTS.has(path.extname(filePath).toLowerCase())
}

function getMime(filePath) {
  return MIME_MAP[path.extname(filePath).toLowerCase()] || 'video/mp4'
}

function git(args, options = {}) {
  return execFileSync('git', args, {
    cwd: options.cwd,
    encoding: options.encoding ?? 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: options.maxBuffer ?? 256 * 1024 * 1024,
  })
}

function getRepoRoot() {
  try {
    return git(['rev-parse', '--show-toplevel']).trim()
  } catch {
    return null
  }
}

function getGitHead(repoRoot) {
  try {
    return git(['rev-parse', '--short', 'HEAD'], { cwd: repoRoot }).trim()
  } catch {
    return 'NO_HEAD'
  }
}

function getGitBranch(repoRoot) {
  try {
    return git(['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: repoRoot }).trim()
  } catch {
    return ''
  }
}

function getFileStat(filePath) {
  if (!filePath || filePath === '/dev/null') return null
  try {
    const st = fs.statSync(filePath)
    return { size: st.size, mtimeMs: Math.round(st.mtimeMs) }
  } catch {
    return null
  }
}

function hashKey(str) {
  return crypto.createHash('sha1').update(str).digest('hex').slice(0, 12)
}

function extractFromGitCached(repoRoot, headSha, relPath, tempDir, cacheMap) {
  const cacheKey = `${headSha}:${relPath}`
  if (cacheMap.has(cacheKey)) return cacheMap.get(cacheKey)

  try {
    const buf = git(['show', `HEAD:${relPath}`], { cwd: repoRoot, encoding: 'buffer' })
    const ext = path.extname(relPath) || '.mp4'
    const outPath = path.join(tempDir, `${hashKey(cacheKey)}${ext}`)
    fs.writeFileSync(outPath, buf)
    cacheMap.set(cacheKey, outPath)
    return outPath
  } catch {
    cacheMap.set(cacheKey, null)
    return null
  }
}

function scanSnapshot(modeConfig, tempDir, headCache) {
  // Direct 2-file compare mode
  if (modeConfig.type === 'pair') {
    const oldStat = getFileStat(modeConfig.oldPath)
    const newStat = getFileStat(modeConfig.newPath)
    const id = 'pair-0'
    const entry = {
      id,
      label: modeConfig.label,
      oldLabel: '更新前',
      newLabel: '更新后',
      oldPath: oldStat ? modeConfig.oldPath : null,
      newPath: newStat ? modeConfig.newPath : null,
      oldSize: oldStat?.size ?? null,
      newSize: newStat?.size ?? null,
      oldVer: oldStat ? `${oldStat.size}-${oldStat.mtimeMs}` : 'none',
      newVer: newStat ? `${newStat.size}-${newStat.mtimeMs}` : 'none',
    }
    const entries = [entry]
    const signature = `pair|${entry.oldVer}|${entry.newVer}`
    return {
      repoName: path.basename(process.cwd()),
      branch: '',
      head: '',
      signature,
      entries,
    }
  }

  // Git repository mode (all changed videos or single specified path)
  const { repoRoot, singleRel } = modeConfig
  const head = getGitHead(repoRoot)
  const branch = getGitBranch(repoRoot)

  let relPaths = []
  if (singleRel) {
    relPaths = [singleRel]
  } else {
    const changed = new Set()
    for (const cmd of [
      ['diff', '--name-only', '--diff-filter=ACDMR'],
      ['diff', '--cached', '--name-only', '--diff-filter=ACDMR'],
      ['ls-files', '--others', '--exclude-standard'],
    ]) {
      try {
        const out = git(cmd, { cwd: repoRoot })
        for (const line of out.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed && isVideoFile(trimmed)) changed.add(trimmed)
        }
      } catch {
        // ignore
      }
    }
    relPaths = Array.from(changed).sort()
  }

  const entries = relPaths.map((rel) => {
    const oldPath = extractFromGitCached(repoRoot, head, rel, tempDir, headCache)
    const absNew = path.join(repoRoot, rel)
    const oldStat = getFileStat(oldPath)
    const newStat = getFileStat(absNew)
    const id = hashKey(rel)
    return {
      id,
      label: rel,
      oldLabel: `更新前 · HEAD (${head})`,
      newLabel: '更新后 · 工作区',
      oldPath: oldStat ? oldPath : null,
      newPath: newStat ? absNew : null,
      oldSize: oldStat?.size ?? null,
      newSize: newStat?.size ?? null,
      oldVer: oldStat ? `${head}-${oldStat.size}` : 'none',
      newVer: newStat ? `${newStat.size}-${newStat.mtimeMs}` : 'none',
    }
  })

  const signature = [
    head,
    branch,
    ...entries.map((e) => `${e.label}:${e.oldVer}:${e.newVer}`),
  ].join('|')

  return {
    repoName: path.basename(repoRoot),
    branch,
    head,
    signature,
    entries,
  }
}

function toPublicManifest(snapshot) {
  return {
    repoName: snapshot.repoName,
    branch: snapshot.branch,
    head: snapshot.head,
    signature: snapshot.signature,
    updatedAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    entries: snapshot.entries.map((e) => ({
      id: e.id,
      label: e.label,
      oldLabel: e.oldLabel,
      newLabel: e.newLabel,
      oldSize: e.oldSize,
      newSize: e.newSize,
      oldVer: e.oldVer,
      newVer: e.newVer,
      hasOld: Boolean(e.oldPath),
      hasNew: Boolean(e.newPath),
    })),
  }
}

function streamVideo(req, res, filePath) {
  if (!filePath || !fs.existsSync(filePath)) {
    res.writeHead(404)
    res.end('Not Found')
    return
  }
  const stat = fs.statSync(filePath)
  const total = stat.size
  const contentType = getMime(filePath)
  const range = req.headers.range

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/)
    const start = match && match[1] ? Number.parseInt(match[1], 10) : 0
    const end = match && match[2] ? Math.min(Number.parseInt(match[2], 10), total - 1) : total - 1
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` })
      res.end()
      return
    }
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    })
    fs.createReadStream(filePath, { start, end }).pipe(res)
  } else {
    res.writeHead(200, {
      'Accept-Ranges': 'bytes',
      'Content-Length': total,
      'Content-Type': contentType,
      'Cache-Control': 'no-store',
    })
    fs.createReadStream(filePath).pipe(res)
  }
}

function openBrowser(url) {
  const platform = process.platform
  if (platform === 'darwin') {
    spawn('open', [url], { stdio: 'ignore', detached: true }).unref()
  } else if (platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { stdio: 'ignore', detached: true }).unref()
  } else {
    spawn('xdg-open', [url], { stdio: 'ignore', detached: true }).unref()
  }
}

async function probeExistingServer(port, expectedScopeKey) {
  try {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 500)
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal })
    clearTimeout(timer)
    if (!res.ok) return null
    const data = await res.json()
    if (data?.app === 'git-video-diff' && data?.scopeKey === expectedScopeKey) {
      return `http://127.0.0.1:${port}/`
    }
    return null
  } catch {
    return null
  }
}

function listenOnAvailablePort(server, preferredPort, strictPort) {
  return new Promise((resolve, reject) => {
    let port = preferredPort
    let attempts = 0

    const tryListen = () => {
      server.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && !strictPort && attempts < MAX_PORT_TRIES) {
          attempts += 1
          port += 1
          tryListen()
        } else {
          reject(err)
        }
      })
      server.listen(port, '127.0.0.1', () => {
        resolve(port)
      })
    }

    tryListen()
  })
}

function buildHtml(initialManifest, onceMode) {
  const dataJson = JSON.stringify(initialManifest).replace(/</g, '\\u003c')
  return /* html */ `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Git Video Diff</title>
  <style>
    :root {
      --bg: #14161b;
      --card: #1c1f26;
      --panel: #232732;
      --border: rgba(255, 255, 255, 0.08);
      --text: #eef1f6;
      --muted: #8b94a6;
      --accent: #4c8dff;
      --old: #f06a6a;
      --new: #45c486;
      --warn: #f6c453;
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      min-height: 100%;
      background: var(--bg);
      color: var(--text);
      font: 13px/1.5 -apple-system, BlinkMacSystemFont, "SF Pro Text", "PingFang SC", sans-serif;
    }
    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 12px;
      padding: 12px 24px;
      background: rgba(28, 31, 38, 0.92);
      backdrop-filter: blur(12px);
      border-bottom: 1px solid var(--border);
    }
    .brand {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 14px;
      font-weight: 600;
      flex-wrap: wrap;
    }
    .live-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: var(--new);
      box-shadow: 0 0 8px rgba(69, 196, 134, 0.7);
    }
    .live-dot.is-off {
      background: var(--muted);
      box-shadow: none;
    }
    .repo-chip {
      font-size: 12px;
      font-weight: 500;
      color: var(--muted);
    }
    .count-badge {
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(76, 141, 255, 0.16);
      color: #8cb7ff;
      font-size: 12px;
      font-weight: 500;
    }
    .live-label {
      font-size: 11px;
      font-weight: 500;
      color: var(--muted);
      font-variant-numeric: tabular-nums;
    }
    .top-actions {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
    }
    .filter-group {
      display: inline-flex;
      align-items: center;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 3px;
      gap: 2px;
    }
    .filter-btn {
      border: 0;
      background: transparent;
      color: var(--muted);
      border-radius: 6px;
      padding: 4px 10px;
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: background 0.15s, color 0.15s;
    }
    .filter-btn:hover { color: var(--text); }
    .filter-btn.is-active {
      background: var(--panel);
      color: #fff;
      box-shadow: 0 1px 2px rgba(0, 0, 0, 0.3);
    }
    .filter-btn.is-zero { opacity: 0.45; }
    .filter-count {
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      opacity: 0.85;
    }
    .btn {
      border: 1px solid var(--border);
      background: var(--panel);
      color: var(--text);
      border-radius: 7px;
      padding: 6px 12px;
      cursor: pointer;
      font: inherit;
      font-size: 12px;
      font-weight: 500;
      transition: background 0.15s, border-color 0.15s;
    }
    .btn:hover { background: #2c3140; }
    .list {
      max-width: 1520px;
      margin: 0 auto;
      padding: 20px 24px 48px;
      display: flex;
      flex-direction: column;
      gap: 24px;
    }
    .empty-list {
      text-align: center;
      color: var(--muted);
      padding: 72px 20px;
      font-size: 14px;
    }
    .card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
      box-shadow: 0 8px 28px rgba(0, 0, 0, 0.24);
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      flex-wrap: wrap;
      gap: 10px;
      padding: 12px 16px;
      background: rgba(255, 255, 255, 0.02);
      border-bottom: 1px solid var(--border);
    }
    .card-title {
      display: flex;
      align-items: center;
      gap: 8px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 13px;
      font-weight: 600;
      word-break: break-all;
    }
    .card-index {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      min-width: 22px;
      height: 22px;
      padding: 0 6px;
      border-radius: 6px;
      background: var(--panel);
      color: var(--muted);
      font-size: 11px;
    }
    .status-chip {
      padding: 2px 8px;
      border-radius: 5px;
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif;
      font-size: 11px;
      font-weight: 600;
    }
    .status-chip--mod { background: rgba(76, 141, 255, 0.16); color: #8cb7ff; }
    .status-chip--add { background: rgba(69, 196, 134, 0.18); color: #7be8b1; }
    .status-chip--del { background: rgba(240, 106, 106, 0.18); color: #ff9c9c; }
    .summary-deltas {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      font-size: 12px;
    }
    .delta-pill {
      padding: 3px 9px;
      border-radius: 6px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      background: var(--panel);
      color: var(--muted);
    }
    .delta-pill--up { background: rgba(246, 196, 83, 0.16); color: var(--warn); }
    .delta-pill--down { background: rgba(69, 196, 134, 0.16); color: #7be8b1; }
    .delta-pill--changed { background: rgba(76, 141, 255, 0.18); color: #99c0ff; }
    .delta-pill--same { background: rgba(255, 255, 255, 0.05); color: var(--muted); font-weight: 500; }

    .compare-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 1px;
      background: var(--border);
    }
    @media (max-width: 820px) {
      .compare-grid { grid-template-columns: 1fr; }
    }
    .side {
      background: var(--card);
      display: flex;
      flex-direction: column;
      min-width: 0;
    }
    .side-header {
      padding: 12px 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      border-bottom: 1px solid var(--border);
      background: rgba(0, 0, 0, 0.12);
    }
    .side-tag {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      font-weight: 600;
      width: fit-content;
      padding: 2px 8px;
      border-radius: 5px;
    }
    .side-tag--old { background: rgba(240, 106, 106, 0.16); color: #ff9c9c; }
    .side-tag--new { background: rgba(69, 196, 134, 0.16); color: #7be8b1; }

    .stats-row {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 8px;
    }
    .stat-box {
      background: var(--panel);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      min-width: 0;
    }
    .stat-box.is-diff {
      border-color: rgba(246, 196, 83, 0.45);
      background: rgba(246, 196, 83, 0.08);
    }
    .stat-box.is-better {
      border-color: rgba(69, 196, 134, 0.45);
      background: rgba(69, 196, 134, 0.08);
    }
    .stat-label {
      font-size: 11px;
      color: var(--muted);
      margin-bottom: 2px;
    }
    .stat-val {
      font-size: 15px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      color: var(--text);
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .stat-sub {
      font-size: 11px;
      font-weight: 600;
      margin-left: 4px;
    }
    .stat-sub--up { color: var(--warn); }
    .stat-sub--down { color: #7be8b1; }

    .video-stage {
      position: relative;
      height: clamp(280px, 50vh, 560px);
      display: flex;
      align-items: center;
      justify-content: center;
      background: #0d0f13;
      overflow: hidden;
    }
    .video-stage[data-bg="checker"] {
      background-color: #1c1f26;
      background-image:
        linear-gradient(45deg, #2b303b 25%, transparent 25%),
        linear-gradient(-45deg, #2b303b 25%, transparent 25%),
        linear-gradient(45deg, transparent 75%, #2b303b 75%),
        linear-gradient(-45deg, transparent 75%, #2b303b 75%);
      background-size: 20px 20px;
      background-position: 0 0, 0 10px, 10px -10px, -10px 0;
    }
    .video-stage[data-bg="light"] {
      background: #e9ecf1;
    }
    .video-stage video {
      max-width: 100%;
      max-height: 100%;
      width: auto;
      height: auto;
      display: block;
    }
    .empty-msg {
      color: var(--muted);
      font-size: 13px;
      text-align: center;
      padding: 0 20px;
    }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="brand">
      <span class="live-dot" id="liveDot" title="已连接实时监听"></span>
      <span>Git Video Diff</span>
      <span class="repo-chip" id="repoChip"></span>
      <span class="count-badge" id="totalBadge">共 0 个视频</span>
      <span class="live-label" id="liveLabel">实时监听中</span>
    </div>
    <div class="top-actions">
      <div class="filter-group" id="filterGroup" role="tablist" aria-label="按变更状态筛选">
        <button class="filter-btn is-active" data-filter="all">全部 <span class="filter-count" data-count="all">0</span></button>
        <button class="filter-btn" data-filter="mod">已修改 <span class="filter-count" data-count="mod">0</span></button>
        <button class="filter-btn" data-filter="add">新增 <span class="filter-count" data-count="add">0</span></button>
        <button class="filter-btn" data-filter="del">已删除 <span class="filter-count" data-count="del">0</span></button>
      </div>
      <button class="btn" id="refreshBtn" title="重新扫描 Git 视频变更">刷新</button>
      <button class="btn" id="bgBtn" title="切换画布背景（暗底 / 透明 / 浅底）">背景：暗底</button>
    </div>
  </header>

  <main class="list" id="list"></main>
  <div class="empty-list" id="emptyList" hidden>当前工作区没有检测到改动中的视频</div>

  <script>
    const ONCE_MODE = ${onceMode ? 'true' : 'false'};
    const listEl = document.getElementById('list');
    const emptyListEl = document.getElementById('emptyList');
    const filterGroup = document.getElementById('filterGroup');
    const totalBadge = document.getElementById('totalBadge');
    const repoChip = document.getElementById('repoChip');
    const liveDot = document.getElementById('liveDot');
    const liveLabel = document.getElementById('liveLabel');
    const refreshBtn = document.getElementById('refreshBtn');
    const bgBtn = document.getElementById('bgBtn');

    const BGS = [
      { id: 'dark', label: '背景：暗底' },
      { id: 'checker', label: '背景：透明' },
      { id: 'light', label: '背景：浅底' },
    ];
    let bgIdx = 0;
    let activeFilter = 'all';
    let currentSignature = '';

    const fmtBytes = (b) => {
      if (b == null) return '—';
      if (b < 1024) return b + ' B';
      if (b < 1024 * 1024) return (b / 1024).toFixed(1) + ' KB';
      return (b / (1024 * 1024)).toFixed(2) + ' MB';
    };

    const fmtDur = (d) => (Number.isFinite(d) && d > 0 ? d.toFixed(2) + 's' : '—');
    const fmtRes = (v) => (v && v.videoWidth ? v.videoWidth + ' × ' + v.videoHeight : '—');

    function createCard(entry, idx) {
      const card = document.createElement('section');
      card.className = 'card';

      const statusKey =
        entry.hasOld && entry.hasNew ? 'mod' : entry.hasNew ? 'add' : 'del';
      card.dataset.status = statusKey;

      const statusClass =
        statusKey === 'mod'
          ? 'status-chip--mod'
          : statusKey === 'add'
            ? 'status-chip--add'
            : 'status-chip--del';
      const statusText =
        statusKey === 'mod' ? '已修改' : statusKey === 'add' ? '新增' : '已删除';
      const bgId = BGS[bgIdx].id;

      card.innerHTML =
        '<div class="card-head">' +
          '<div class="card-title">' +
            '<span class="card-index">' + (idx + 1) + '</span>' +
            '<span>' + entry.label + '</span>' +
            '<span class="status-chip ' + statusClass + '">' + statusText + '</span>' +
          '</div>' +
          '<div class="summary-deltas" data-deltas></div>' +
        '</div>' +
        '<div class="compare-grid">' +
          '<div class="side">' +
            '<div class="side-header">' +
              '<span class="side-tag side-tag--old">' + entry.oldLabel + '</span>' +
              '<div class="stats-row">' +
                '<div class="stat-box" data-old-size-box><div class="stat-label">文件大小</div><div class="stat-val" data-old-size>' + fmtBytes(entry.oldSize) + '</div></div>' +
                '<div class="stat-box" data-old-res-box><div class="stat-label">视频尺寸</div><div class="stat-val" data-old-res>—</div></div>' +
                '<div class="stat-box" data-old-dur-box><div class="stat-label">视频时长</div><div class="stat-val" data-old-dur>—</div></div>' +
              '</div>' +
            '</div>' +
            '<div class="video-stage" data-stage data-bg="' + bgId + '">' +
              (entry.hasOld
                ? '<video data-old autoplay muted loop controls playsinline preload="auto" src="/video/' + entry.id + '/old?v=' + encodeURIComponent(entry.oldVer) + '"></video>'
                : '') +
              '<span class="empty-msg" data-old-empty' + (entry.hasOld ? ' hidden' : '') + '>（新增视频，更新前不存在）</span>' +
            '</div>' +
          '</div>' +
          '<div class="side">' +
            '<div class="side-header">' +
              '<span class="side-tag side-tag--new">' + entry.newLabel + '</span>' +
              '<div class="stats-row">' +
                '<div class="stat-box" data-new-size-box><div class="stat-label">文件大小</div><div class="stat-val" data-new-size>' + fmtBytes(entry.newSize) + '</div></div>' +
                '<div class="stat-box" data-new-res-box><div class="stat-label">视频尺寸</div><div class="stat-val" data-new-res>—</div></div>' +
                '<div class="stat-box" data-new-dur-box><div class="stat-label">视频时长</div><div class="stat-val" data-new-dur>—</div></div>' +
              '</div>' +
            '</div>' +
            '<div class="video-stage" data-stage data-bg="' + bgId + '">' +
              (entry.hasNew
                ? '<video data-new autoplay muted loop controls playsinline preload="auto" src="/video/' + entry.id + '/new?v=' + encodeURIComponent(entry.newVer) + '"></video>'
                : '') +
              '<span class="empty-msg" data-new-empty' + (entry.hasNew ? ' hidden' : '') + '>（已删除，更新后不存在）</span>' +
            '</div>' +
          '</div>' +
        '</div>';

      const vOld = card.querySelector('[data-old]');
      const vNew = card.querySelector('[data-new]');
      const vids = [vOld, vNew].filter(Boolean);
      const deltasEl = card.querySelector('[data-deltas]');

      const refreshStats = () => {
        const oldResStr = fmtRes(vOld);
        const newResStr = fmtRes(vNew);
        const oldDur = vOld && Number.isFinite(vOld.duration) ? vOld.duration : null;
        const newDur = vNew && Number.isFinite(vNew.duration) ? vNew.duration : null;

        card.querySelector('[data-old-res]').textContent = oldResStr;
        card.querySelector('[data-new-res]').textContent = newResStr;
        card.querySelector('[data-old-dur]').textContent = fmtDur(oldDur);
        card.querySelector('[data-new-dur]').textContent = fmtDur(newDur);

        const sizeBoxNew = card.querySelector('[data-new-size-box]');
        const resBoxNew = card.querySelector('[data-new-res-box]');
        const durBoxNew = card.querySelector('[data-new-dur-box]');
        sizeBoxNew.classList.remove('is-diff', 'is-better');
        resBoxNew.classList.remove('is-diff');
        durBoxNew.classList.remove('is-diff');

        const pills = [];

        if (entry.oldSize != null && entry.newSize != null && entry.oldSize > 0) {
          const diff = entry.newSize - entry.oldSize;
          const pct = ((diff / entry.oldSize) * 100).toFixed(1);
          const sign = diff > 0 ? '+' : '';
          const subClass = diff > 0 ? 'stat-sub--up' : diff < 0 ? 'stat-sub--down' : '';
          card.querySelector('[data-new-size]').innerHTML =
            fmtBytes(entry.newSize) +
            (diff !== 0 ? '<span class="stat-sub ' + subClass + '">(' + sign + pct + '%)</span>' : '');
          if (diff > 0) {
            sizeBoxNew.classList.add('is-diff');
            pills.push('<span class="delta-pill delta-pill--up">体积 ↑ ' + sign + pct + '%</span>');
          } else if (diff < 0) {
            sizeBoxNew.classList.add('is-better');
            pills.push('<span class="delta-pill delta-pill--down">体积 ↓ ' + pct + '%</span>');
          } else {
            pills.push('<span class="delta-pill delta-pill--same">体积不变</span>');
          }
        }

        if (oldResStr !== '—' && newResStr !== '—') {
          if (oldResStr !== newResStr) {
            resBoxNew.classList.add('is-diff');
            pills.push('<span class="delta-pill delta-pill--changed">尺寸 ' + oldResStr + ' → ' + newResStr + '</span>');
          } else {
            pills.push('<span class="delta-pill delta-pill--same">尺寸一致</span>');
          }
        }

        if (oldDur != null && newDur != null) {
          const dDiff = newDur - oldDur;
          if (Math.abs(dDiff) >= 0.05) {
            durBoxNew.classList.add('is-diff');
            const dSign = dDiff > 0 ? '+' : '';
            pills.push('<span class="delta-pill delta-pill--changed">时长 ' + dSign + dDiff.toFixed(2) + 's</span>');
          } else {
            pills.push('<span class="delta-pill delta-pill--same">时长一致</span>');
          }
        }

        deltasEl.innerHTML = pills.join('');
      };

      for (const v of vids) {
        v.addEventListener('loadedmetadata', refreshStats);
        v.addEventListener('error', () => {
          const emptyEl = card.querySelector(v === vOld ? '[data-old-empty]' : '[data-new-empty]');
          if (emptyEl) {
            emptyEl.textContent = '当前浏览器不支持解码此视频编码格式（建议用 Chrome / Dia 打开）';
            emptyEl.hidden = false;
          }
        });
      }

      refreshStats();
      return card;
    }

    function applyFilter() {
      const cards = Array.from(listEl.querySelectorAll('.card'));
      let visible = 0;
      cards.forEach((c) => {
        const show = activeFilter === 'all' || c.dataset.status === activeFilter;
        c.hidden = !show;
        if (show) {
          visible += 1;
          c.querySelectorAll('video').forEach((v) => v.play().catch(() => {}));
        } else {
          c.querySelectorAll('video').forEach((v) => v.pause());
        }
      });
      if (cards.length === 0) {
        emptyListEl.textContent = '当前工作区没有检测到改动中的视频（替换或新增视频后会自动刷新）';
        emptyListEl.hidden = false;
      } else if (visible === 0) {
        emptyListEl.textContent = '当前筛选条件下没有视频';
        emptyListEl.hidden = false;
      } else {
        emptyListEl.hidden = true;
      }
    }

    function renderManifest(manifest, force = false) {
      if (!force && manifest.signature === currentSignature) return;
      currentSignature = manifest.signature;

      document.title = 'Git Video Diff (' + manifest.entries.length + ')';
      totalBadge.textContent = '共 ' + manifest.entries.length + ' 个视频';
      repoChip.textContent = manifest.branch
        ? manifest.repoName + ' · ' + manifest.branch
        : manifest.repoName;
      liveLabel.textContent = '已同步 ' + manifest.updatedAt;

      listEl.innerHTML = '';
      manifest.entries.forEach((entry, idx) => listEl.appendChild(createCard(entry, idx)));

      const cards = Array.from(listEl.querySelectorAll('.card'));
      const counts = { all: cards.length, mod: 0, add: 0, del: 0 };
      cards.forEach((c) => {
        if (counts[c.dataset.status] != null) counts[c.dataset.status] += 1;
      });

      filterGroup.querySelectorAll('[data-filter]').forEach((btn) => {
        const key = btn.dataset.filter;
        const num = counts[key] ?? 0;
        const countEl = btn.querySelector('[data-count]');
        if (countEl) countEl.textContent = String(num);
        btn.classList.toggle('is-zero', key !== 'all' && num === 0);
        btn.classList.toggle('is-active', key === activeFilter);
      });

      applyFilter();
    }

    async function fetchAndRender(force = false) {
      try {
        const res = await fetch('/api/diff', { cache: 'no-store' });
        if (!res.ok) return;
        const manifest = await res.json();
        renderManifest(manifest, force);
      } catch {
        // ignore
      }
    }

    filterGroup.querySelectorAll('[data-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeFilter = btn.dataset.filter;
        filterGroup.querySelectorAll('[data-filter]').forEach((b) => {
          b.classList.toggle('is-active', b === btn);
        });
        applyFilter();
      });
    });

    refreshBtn.addEventListener('click', () => fetchAndRender(true));

    bgBtn.addEventListener('click', () => {
      bgIdx = (bgIdx + 1) % BGS.length;
      const next = BGS[bgIdx];
      bgBtn.textContent = next.label;
      document.querySelectorAll('[data-stage]').forEach((el) => {
        el.dataset.bg = next.id;
      });
    });

    // Initial render
    renderManifest(${dataJson}, true);

    // Live SSE auto-refresh
    const es = new EventSource('/api/events');
    es.addEventListener('open', () => {
      liveDot.classList.remove('is-off');
    });
    es.addEventListener('change', (ev) => {
      try {
        const manifest = JSON.parse(ev.data);
        renderManifest(manifest, false);
      } catch {
        fetchAndRender(true);
      }
    });
    es.addEventListener('error', () => {
      liveDot.classList.add('is-off');
      liveLabel.textContent = '监听已断开';
    });

    if (ONCE_MODE) {
      window.addEventListener('pagehide', () => {
        navigator.sendBeacon('/__close');
      });
    }
  </script>
</body>
</html>`
}

// --- CLI parsing ---
const rawArgs = process.argv.slice(2)
let noOpen = false
let onceMode = false
let preferredPort = DEFAULT_PORT
let strictPort = false
const positional = []

for (let i = 0; i < rawArgs.length; i += 1) {
  const a = rawArgs[i]
  if (a === '--no-open') {
    noOpen = true
  } else if (a === '--once') {
    onceMode = true
  } else if (a === '-p' || a === '--port') {
    const val = Number.parseInt(rawArgs[i + 1], 10)
    if (!Number.isInteger(val) || val < 1 || val > 65535) {
      console.error('错误：--port 需要传入 1–65535 之间的端口号')
      process.exit(1)
    }
    preferredPort = val
    strictPort = true
    i += 1
  } else if (a.startsWith('--port=')) {
    const val = Number.parseInt(a.slice('--port='.length), 10)
    if (!Number.isInteger(val) || val < 1 || val > 65535) {
      console.error('错误：--port 需要传入 1–65535 之间的端口号')
      process.exit(1)
    }
    preferredPort = val
    strictPort = true
  } else if (a === '-h' || a === '--help') {
    console.log('git-video-diff — 本地浏览器并排对比 Git 视频改动（支持实时自动刷新）')
    console.log('')
    console.log('用法：')
    console.log('  git video-diff                          固定端口 4177 监听当前仓库所有视频改动')
    console.log('  git video-diff <video-path>             只对比指定视频与 HEAD 版本')
    console.log('  git video-diff <old> <new> [label]      直接对比两个本地视频文件')
    console.log('  git difftool -t video-diff <file>       配合 git difftool 使用')
    console.log('')
    console.log('选项：')
    console.log('  -p, --port <number>   指定端口（默认 4177，被占用时自动顺延）')
    console.log('  --no-open             仅输出 URL，不自动拉起浏览器')
    console.log('  --once                关闭浏览器标签页后自动退出进程')
    process.exit(0)
  } else {
    positional.push(a)
  }
}

let modeConfig
if (positional.length >= 2) {
  const oldArg = positional[0]
  const newArg = positional[1]
  modeConfig = {
    type: 'pair',
    oldPath: oldArg && oldArg !== '/dev/null' ? path.resolve(oldArg) : null,
    newPath: newArg && newArg !== '/dev/null' ? path.resolve(newArg) : null,
    label: positional[2] || path.basename(newArg !== '/dev/null' ? newArg : oldArg),
  }
} else {
  const repoRoot = getRepoRoot()
  if (!repoRoot) {
    console.error('错误：当前目录不是 Git 仓库。也可直接传入两个视频路径：git video-diff <旧视频> <新视频>')
    process.exit(1)
  }
  const singleRel =
    positional.length === 1
      ? path.relative(repoRoot, path.resolve(positional[0])).split(path.sep).join('/')
      : null
  modeConfig = { type: 'repo', repoRoot, singleRel }
}

const scopeKey =
  modeConfig.type === 'pair'
    ? `pair:${modeConfig.oldPath || ''}:${modeConfig.newPath || ''}`
    : `repo:${modeConfig.repoRoot}:${modeConfig.singleRel || '*'}`

// Reuse already-running server for the exact same repo/scope on preferred port
if (!strictPort) {
  const existingUrl = await probeExistingServer(preferredPort, scopeKey)
  if (existingUrl) {
    console.log(`已复用正在运行的 Git Video Diff 服务：${existingUrl}`)
    if (!noOpen) openBrowser(existingUrl)
    process.exit(0)
  }
}

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'git-video-diff-'))
const headCache = new Map()

const cleanup = () => {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true })
  } catch {
    // ignore
  }
}

let latestSnapshot = scanSnapshot(modeConfig, tempDir, headCache)
const sseClients = new Set()
let closeTimer = null

function refreshSnapshotAndBroadcast() {
  const next = scanSnapshot(modeConfig, tempDir, headCache)
  if (next.signature !== latestSnapshot.signature) {
    latestSnapshot = next
    const payload = `event: change\ndata: ${JSON.stringify(toPublicManifest(latestSnapshot))}\n\n`
    for (const res of sseClients) {
      res.write(payload)
    }
  }
}

const pollTimer = setInterval(() => {
  if (sseClients.size > 0) refreshSnapshotAndBroadcast()
}, POLL_INTERVAL_MS)
pollTimer.unref()

const server = http.createServer((req, res) => {
  const urlObj = new URL(req.url || '/', 'http://127.0.0.1')
  const pathname = urlObj.pathname

  if (pathname === '/api/health') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(JSON.stringify({ app: 'git-video-diff', scopeKey }))
    return
  }

  if (pathname === '/' || pathname === '/index.html') {
    if (closeTimer) {
      clearTimeout(closeTimer)
      closeTimer = null
    }
    latestSnapshot = scanSnapshot(modeConfig, tempDir, headCache)
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(buildHtml(toPublicManifest(latestSnapshot), onceMode))
    return
  }

  if (pathname === '/api/diff') {
    latestSnapshot = scanSnapshot(modeConfig, tempDir, headCache)
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(toPublicManifest(latestSnapshot)))
    return
  }

  if (pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    })
    res.write(': connected\n\n')
    sseClients.add(res)
    req.on('close', () => {
      sseClients.delete(res)
    })
    return
  }

  if (pathname === '/__close') {
    res.writeHead(204)
    res.end()
    if (onceMode) {
      closeTimer = setTimeout(() => {
        shutdown()
      }, 1200)
    }
    return
  }

  const m = pathname.match(/^\/video\/([a-zA-Z0-9_-]+)\/(old|new)$/)
  if (m) {
    const entry = latestSnapshot.entries.find((e) => e.id === m[1])
    const filePath = entry ? (m[2] === 'old' ? entry.oldPath : entry.newPath) : null
    streamVideo(req, res, filePath)
    return
  }

  res.writeHead(404)
  res.end('Not Found')
})

function shutdown() {
  clearInterval(pollTimer)
  for (const res of sseClients) res.end()
  sseClients.clear()
  server.close(() => {
    cleanup()
    process.exit(0)
  })
}

process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)

try {
  const actualPort = await listenOnAvailablePort(server, preferredPort, strictPort)
  const url = `http://127.0.0.1:${actualPort}/`
  console.log(`Git Video Diff 已启动（实时监听中）：${url}`)
  if (latestSnapshot.entries.length > 0) {
    console.log(
      `当前改动视频（${latestSnapshot.entries.length} 个）：${latestSnapshot.entries.map((e) => e.label).join(', ')}`,
    )
  } else {
    console.log('当前暂无改动中的视频；替换或新增视频后页面会自动更新。')
  }
  console.log('按 Ctrl+C 退出服务。')
  if (!noOpen) openBrowser(url)
} catch (err) {
  cleanup()
  console.error(`启动失败：${err.message}`)
  process.exit(1)
}
