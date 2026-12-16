import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { analyzeAgentHealth } from '../analyzers/agent-health.js';
import { analyzeHostHealth, terminateAgentProcess } from '../analyzers/host-health.js';
import { runLiveCanaryProbe } from '../analyzers/canary-probe.js';
import { runFullAutoHeal, generateCleanHandoff } from '../healers/auto-heal.js';
import { computeOverallHealth } from './reporter.js';

/**
 * Create the request handler & state controller for the local Visual GUI Dashboard.
 */
export function createDashboardController({ dir = process.cwd() } = {}) {
  let activeDir = path.resolve(dir);
  const csrfToken = crypto.randomBytes(24).toString('hex');

  async function buildSnapshot(checkNetwork = false) {
    const agent = analyzeAgentHealth(activeDir);
    const host = await analyzeHostHealth(activeDir, {
      checkNetwork,
      cpuSampleMs: 110,
    });
    const summary = computeOverallHealth(agent, host);
    return {
      workspace: activeDir,
      nearbyWorkspaces: discoverNearbyWorkspaces(activeDir),
      summary,
      agent,
      host,
    };
  }

  async function handleRequest(req, res) {
    try {
      const hostHeader = req.headers.host || '';
      if (hostHeader && !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(hostHeader)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Forbidden host');
        return;
      }

      const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = urlObj.pathname;

      if (req.method === 'GET' && pathname === '/') {
        const html = renderDashboardHtml(csrfToken);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/status') {
        const checkNet = urlObj.searchParams.get('net') === '1';
        const data = await buildSnapshot(checkNet);
        sendJson(res, 200, data);
        return;
      }

      // All POST routes require per-launch CSRF token
      if (req.method === 'POST') {
        const clientToken = req.headers['x-doctor-token'];
        if (clientToken !== csrfToken) {
          sendJson(res, 403, { error: 'Invalid session security token.' });
          return;
        }

        const body = await readJsonBody(req);

        if (pathname === '/api/workspace') {
          const nextDir = body.dir ? path.resolve(String(body.dir).replace(/^~(?=$|\/|\\)/, os.homedir())) : '';
          if (!nextDir || !fs.existsSync(nextDir) || !fs.statSync(nextDir).isDirectory()) {
            sendJson(res, 400, { error: `Directory does not exist: ${body.dir || ''}` });
            return;
          }
          activeDir = nextDir;
          const snapshot = await buildSnapshot(false);
          sendJson(res, 200, snapshot);
          return;
        }

        if (pathname === '/api/pick-folder') {
          const picked = await openNativeFolderDialog(activeDir);
          if (!picked) {
            sendJson(res, 200, { cancelled: true });
            return;
          }
          activeDir = path.resolve(picked);
          const snapshot = await buildSnapshot(false);
          sendJson(res, 200, { cancelled: false, snapshot });
          return;
        }

        if (pathname === '/api/list-dirs') {
          const rawTarget = body.dir
            ? path.resolve(String(body.dir).replace(/^~(?=$|\/|\\)/, os.homedir()))
            : activeDir;
          const safeTarget =
            fs.existsSync(rawTarget) && fs.statSync(rawTarget).isDirectory() ? rawTarget : os.homedir();
          sendJson(res, 200, listSubdirectoriesForBrowser(safeTarget));
          return;
        }

        if (pathname === '/api/heal') {
          const heal = runFullAutoHeal(activeDir, {
            dryRun: Boolean(body.dryRun),
            initAgents: body.initAgents !== false,
            withHandoff: true,
          });
          const snapshot = await buildSnapshot(false);
          sendJson(res, 200, { heal, snapshot });
          return;
        }

        if (pathname === '/api/handoff') {
          const handoff = generateCleanHandoff(activeDir, {
            taskNote: body.note ? String(body.note).slice(0, 800) : '',
          });
          const recoveryPrompt = `Read ${handoff.outputFile} and AGENTS.md (if present) first, then resume cleanly from the current workspace state.`;
          sendJson(res, 200, { handoff, recoveryPrompt });
          return;
        }

        if (pathname === '/api/probe') {
          const agent = analyzeAgentHealth(activeDir);
          const liveProbe = await runLiveCanaryProbe({ model: body.model || null });
          sendJson(res, 200, { localDegradation: agent.degradation, liveProbe });
          return;
        }

        if (pathname === '/api/kill-process') {
          const result = terminateAgentProcess(body.pid);
          const snapshot = await buildSnapshot(false);
          sendJson(res, 200, { result, snapshot });
          return;
        }
      }

      sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      sendJson(res, 500, { error: err.message || 'Internal server error' });
    }
  }

  return {
    csrfToken,
    handleRequest,
  };
}

/**
 * Launch the 100% local-only (127.0.0.1) Visual GUI Dashboard server.
 * Zero external dependencies, zero cloud telemetry, CSRF-hardened.
 */
export async function startGuiDashboard({
  dir = process.cwd(),
  port = 4789,
  openBrowser = true,
} = {}) {
  const controller = createDashboardController({ dir });
  const server = http.createServer(controller.handleRequest);

  const actualPort = await listenWithFallback(server, port);
  const url = `http://127.0.0.1:${actualPort}`;

  if (openBrowser) {
    openLocalUrl(url);
  }

  return {
    server,
    url,
    port: actualPort,
    csrfToken: controller.csrfToken,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function listenWithFallback(server, preferredPort) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      if (err.code === 'EADDRINUSE' && preferredPort !== 0) {
        server.removeListener('error', onError);
        server.listen(0, '127.0.0.1');
        server.once('listening', () => resolve(server.address().port));
        server.once('error', reject);
      } else {
        reject(err);
      }
    };
    server.once('error', onError);
    server.listen(preferredPort, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve(server.address().port);
    });
  });
}

function sendJson(res, status, payload) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 128 * 1024) {
        req.destroy();
        reject(new Error('Payload too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON payload'));
      }
    });
    req.on('error', reject);
  });
}

function discoverNearbyWorkspaces(currentDir) {
  const candidates = new Set([currentDir]);
  const parent = path.dirname(currentDir);
  try {
    const siblings = fs.readdirSync(parent, { withFileTypes: true });
    for (const s of siblings) {
      if (!s.isDirectory() || s.name.startsWith('.')) continue;
      const full = path.join(parent, s.name);
      candidates.add(full);
      if (candidates.size >= 12) break;
    }
  } catch {
    // ignore
  }
  return Array.from(candidates);
}

function listSubdirectoriesForBrowser(currentDir) {
  const home = os.homedir();
  const shortcuts = [
    { label: 'Desktop', labelZh: '🖥 桌面 (Desktop)', path: path.join(home, 'Desktop') },
    { label: 'Home', labelZh: '🏠 主目录 (Home)', path: home },
    { label: 'Documents', labelZh: '📄 文稿 (Documents)', path: path.join(home, 'Documents') },
    { label: 'Downloads', labelZh: '⬇️ 下载 (Downloads)', path: path.join(home, 'Downloads') },
  ].filter((s) => {
    try {
      return fs.existsSync(s.path) && fs.statSync(s.path).isDirectory();
    } catch {
      return false;
    }
  });

  const parentDir = path.dirname(currentDir) !== currentDir ? path.dirname(currentDir) : null;
  const folders = [];
  try {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(currentDir, e.name);
      let badge = '';
      try {
        if (fs.existsSync(path.join(full, 'ProjectSettings', 'ProjectVersion.txt'))) badge = 'Unity';
        else if (fs.existsSync(path.join(full, 'project.godot'))) badge = 'Godot';
        else if (fs.existsSync(path.join(full, 'package.json'))) badge = 'Node';
        else if (fs.existsSync(path.join(full, 'Cargo.toml'))) badge = 'Rust';
        else if (fs.existsSync(path.join(full, 'pyproject.toml'))) badge = 'Python';
        else if (fs.existsSync(path.join(full, '.git'))) badge = 'Git';
      } catch {
        // ignore
      }
      folders.push({ name: e.name, path: full, badge });
    }
  } catch {
    // ignore permission errors on system folders
  }

  folders.sort((a, b) => (b.badge ? 1 : 0) - (a.badge ? 1 : 0) || a.name.localeCompare(b.name));

  return {
    currentDir,
    parentDir,
    isProtectedRoot: currentDir === home || currentDir === path.join(home, 'Desktop'),
    shortcuts,
    folders: folders.slice(0, 120),
  };
}

function openNativeFolderDialog(startDir) {
  return new Promise((resolve) => {
    const plat = os.platform();
    const safeDefault = fs.existsSync(startDir) ? startDir : os.homedir();

    if (plat === 'darwin') {
      const escaped = safeDefault.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      const script = [
        'activate',
        `set chosenFolder to choose folder with prompt "请选择要体检的工程或游戏项目文件夹：" default location (POSIX file "${escaped}")`,
        'POSIX path of chosenFolder',
      ].join('\n');
      execFile('osascript', ['-e', script], { timeout: 120_000 }, (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve(null);
          return;
        }
        resolve(stdout.trim());
      });
      return;
    }

    if (plat === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$f = New-Object System.Windows.Forms.FolderBrowserDialog;',
        '$f.Description = "Select project folder to diagnose";',
        `$f.SelectedPath = ${JSON.stringify(safeDefault)};`,
        'if ($f.ShowDialog() -eq "OK") { [Console]::Out.WriteLine($f.SelectedPath) }',
      ].join(' ');
      execFile('powershell', ['-NoProfile', '-Sta', '-Command', ps], { timeout: 120_000 }, (err, stdout) => {
        if (err || !stdout || !stdout.trim()) {
          resolve(null);
          return;
        }
        resolve(stdout.trim());
      });
      return;
    }

    execFile('zenity', ['--file-selection', '--directory', `--filename=${safeDefault}/`], { timeout: 120_000 }, (err, stdout) => {
      if (err || !stdout || !stdout.trim()) {
        resolve(null);
        return;
      }
      resolve(stdout.trim());
    });
  });
}

function openLocalUrl(url) {
  try {
    const plat = os.platform();
    if (plat === 'darwin') {
      const child = spawn('open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else if (plat === 'win32') {
      const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
      child.unref();
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // non-fatal in headless environments
  }
}

function renderDashboardHtml(csrfToken) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>agent-ctx-doctor — Visual AI & Host Health Cockpit</title>
<style>
  :root {
    --bg: #090d16;
    --panel: #111827;
    --panel-2: #172033;
    --border: #25324a;
    --text: #e6edf7;
    --muted: #8ea0bc;
    --cyan: #38bdf8;
    --purple: #a855f7;
    --green: #22c55e;
    --amber: #f59e0b;
    --red: #ef4444;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    background: radial-gradient(circle at 15% 0%, #152238 0%, var(--bg) 55%);
    color: var(--text);
    min-height: 100vh;
  }
  .wrap { max-width: 1260px; margin: 0 auto; padding: 20px 24px 42px; }
  header {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between;
    gap: 14px; padding-bottom: 16px; border-bottom: 1px solid var(--border);
  }
  .brand { display: flex; align-items: center; gap: 12px; }
  .logo {
    width: 40px; height: 40px; border-radius: 11px;
    background: linear-gradient(135deg, #38bdf8, #818cf8);
    display: grid; place-items: center; font-size: 21px; font-weight: 700; color: #09111e;
    box-shadow: 0 6px 20px rgba(56, 189, 248, 0.28);
  }
  .brand h1 { margin: 0; font-size: 19px; letter-spacing: -0.2px; }
  .brand p { margin: 2px 0 0; font-size: 12.5px; color: var(--muted); }
  .privacy-pill {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 5px 11px; border-radius: 999px; font-size: 12px;
    background: rgba(34, 197, 94, 0.12); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.3);
  }
  .top-controls { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  button, select, input {
    font-family: inherit; font-size: 13px; color: var(--text);
  }
  .btn {
    padding: 8px 14px; border-radius: 9px; border: 1px solid var(--border);
    background: var(--panel-2); cursor: pointer; font-weight: 600;
    transition: all 0.16s ease; display: inline-flex; align-items: center; gap: 6px;
  }
  .btn:hover { border-color: var(--cyan); transform: translateY(-1px); }
  .btn-primary {
    background: linear-gradient(135deg, #0284c7, #2563eb);
    border-color: #38bdf8; color: #fff;
    box-shadow: 0 6px 18px rgba(37, 99, 235, 0.35);
  }
  .btn-heal {
    background: linear-gradient(135deg, #059669, #16a34a);
    border-color: #4ade80; color: #fff;
    box-shadow: 0 6px 18px rgba(22, 163, 74, 0.32);
  }
  .btn-danger {
    padding: 4px 10px; font-size: 12px; border-radius: 7px;
    background: rgba(239, 68, 68, 0.14); border: 1px solid rgba(239, 68, 68, 0.4); color: #fca5a5;
  }
  .ws-bar {
    margin-top: 16px; padding: 14px 16px; border-radius: 13px;
    background: var(--panel); border: 1px solid var(--border);
    display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
  }
  .ws-input {
    flex: 1; min-width: 240px; padding: 8px 12px; border-radius: 8px;
    border: 1px solid var(--border); background: #0b111d;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12.5px;
  }
  .stack-tags { display: flex; gap: 6px; flex-wrap: wrap; }
  .tag {
    padding: 4px 9px; border-radius: 6px; font-size: 11.5px; font-weight: 600;
    background: rgba(56, 189, 248, 0.13); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.28);
  }

  .score-row {
    display: grid; grid-template-columns: repeat(3, 1fr); gap: 16px; margin-top: 18px;
  }
  @media (max-width: 900px) { .score-row, .dual-grid { grid-template-columns: 1fr !important; } }
  .score-card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px 20px; display: flex; align-items: center; gap: 18px;
  }
  .ring { width: 76px; height: 76px; flex-shrink: 0; }
  .score-meta h3 { margin: 0; font-size: 13px; color: var(--muted); font-weight: 600; }
  .score-meta .big { font-size: 28px; font-weight: 800; margin: 4px 0; }
  .score-meta .sub { font-size: 12px; color: var(--muted); }

  .action-dock {
    margin-top: 16px; padding: 14px 18px; border-radius: 14px;
    background: linear-gradient(90deg, rgba(16, 185, 129, 0.1), rgba(56, 189, 248, 0.08));
    border: 1px solid rgba(56, 189, 248, 0.3);
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  }
  .dock-buttons { display: flex; flex-wrap: wrap; gap: 10px; }

  .dual-grid {
    display: grid; grid-template-columns: 1fr 1fr; gap: 16px; margin-top: 18px;
  }
  .card {
    background: var(--panel); border: 1px solid var(--border); border-radius: 14px; padding: 18px 20px;
  }
  .card h2 {
    margin: 0 0 14px; font-size: 15.5px; display: flex; align-items: center; justify-content: space-between;
  }
  .metric { margin-bottom: 13px; }
  .metric-top { display: flex; justify-content: space-between; font-size: 12.5px; margin-bottom: 5px; }
  .bar-bg {
    height: 9px; border-radius: 999px; background: #1e293b; overflow: hidden;
  }
  .bar-fill { height: 100%; border-radius: 999px; transition: width 0.35s ease; }

  table { width: 100%; border-collapse: collapse; font-size: 12.5px; margin-top: 8px; }
  th, td { text-align: left; padding: 7px 6px; border-bottom: 1px solid rgba(255,255,255,0.06); }
  th { color: var(--muted); font-weight: 600; }

  .findings { margin-top: 18px; }
  .finding-item {
    padding: 12px 14px; border-radius: 10px; background: var(--panel-2);
    border-left: 4px solid var(--cyan); margin-bottom: 10px;
  }
  .finding-item.critical { border-left-color: var(--red); }
  .finding-item.warn { border-left-color: var(--amber); }
  .finding-title { font-weight: 700; font-size: 13.5px; margin-bottom: 4px; }
  .finding-detail { font-size: 12.5px; color: var(--muted); }

  .toast {
    margin-top: 14px; padding: 12px 16px; border-radius: 10px;
    background: rgba(34, 197, 94, 0.14); border: 1px solid rgba(34, 197, 94, 0.4);
    font-size: 13px; display: none; white-space: pre-wrap;
  }
  .browser-drawer {
    margin-top: 12px; padding: 16px 18px; border-radius: 13px;
    background: #0d1424; border: 1px solid #38bdf8;
    display: none;
  }
  .shortcut-row {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 12px;
  }
  .folder-grid {
    display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 8px; max-height: 290px; overflow-y: auto; padding-right: 4px;
  }
  .folder-card {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    padding: 9px 11px; border-radius: 9px; background: var(--panel);
    border: 1px solid var(--border); cursor: pointer; transition: all 0.14s ease;
  }
  .folder-card:hover { border-color: var(--cyan); background: var(--panel-2); }
  .folder-name {
    font-size: 12.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .folder-badge {
    font-size: 10.5px; padding: 2px 6px; border-radius: 5px; font-weight: 700;
    background: rgba(168, 85, 247, 0.2); color: #d8b4fe; flex-shrink: 0;
  }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div class="brand">
      <div class="logo">🩺</div>
      <div>
        <h1>agent-ctx-doctor <span style="font-size:12px;color:var(--cyan);font-weight:600">v0.2.0 GUI</span></h1>
        <p id="t-subtitle">Dual-Dimension AI Coding Agent Anti-Degradation & Host Health Cockpit</p>
      </div>
    </div>
    <div class="top-controls">
      <span class="privacy-pill" id="t-privacy">🔒 100% Local Offline • Zero Code Upload</span>
      <button class="btn" id="btn-live" onclick="toggleLive()">⏱ <span id="t-live">Live: OFF</span></button>
      <button class="btn" onclick="refreshStatus(true)">🌐 <span id="t-net">Probe Latency</span></button>
      <button class="btn" onclick="toggleLang()">🌍 <span id="t-lang">中文 / EN</span></button>
    </div>
  </header>

  <div class="ws-bar">
    <strong style="font-size:13px" id="t-ws-label">Workspace:</strong>
    <button class="btn btn-primary" onclick="pickNativeFolder()" id="btn-native-pick">📂 <span id="t-pick-native">Choose Folder...</span></button>
    <button class="btn" onclick="toggleFolderDrawer()" id="btn-drawer">🗂 <span id="t-pick-visual">Visual Browser</span></button>
    <input id="ws-input" class="ws-input" placeholder="/path/to/your/project" onkeydown="if(event.key==='Enter')switchWorkspace()" />
    <button class="btn" onclick="switchWorkspace()" id="t-scan-btn">Scan Path</button>
    <div class="stack-tags" id="stack-tags"></div>
  </div>

  <div id="folder-drawer" class="browser-drawer">
    <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:10px">
      <div>
        <strong id="t-drawer-title" style="font-size:13.5px;color:var(--cyan)">Visual Project Folder Picker</strong>
        <span id="drawer-cur-path" style="font-size:12px;color:var(--muted);margin-left:8px;font-family:monospace"></span>
      </div>
      <div style="display:flex;gap:8px">
        <button class="btn btn-heal" onclick="selectCurrentBrowseDir()">✔ <span id="t-use-this-dir">Diagnose This Folder</span></button>
        <button class="btn" onclick="toggleFolderDrawer()">✕</button>
      </div>
    </div>
    <div class="shortcut-row" id="drawer-shortcuts"></div>
    <div class="folder-grid" id="drawer-folders"></div>
  </div>

  <div id="toast" class="toast"></div>

  <div class="score-row">
    <div class="score-card">
      <svg class="ring" viewBox="0 0 80 80" id="ring-overall"></svg>
      <div class="score-meta">
        <h3 id="t-overall-title">Overall Synergy Health</h3>
        <div class="big" id="val-overall">--</div>
        <div class="sub" id="sub-overall">Scanning...</div>
      </div>
    </div>
    <div class="score-card">
      <svg class="ring" viewBox="0 0 80 80" id="ring-agent"></svg>
      <div class="score-meta">
        <h3 id="t-agent-title">Dim 1: AI Cognitive Anti-Rot</h3>
        <div class="big" id="val-agent">--</div>
        <div class="sub" id="sub-agent">--</div>
      </div>
    </div>
    <div class="score-card">
      <svg class="ring" viewBox="0 0 80 80" id="ring-host"></svg>
      <div class="score-meta">
        <h3 id="t-host-title">Dim 2: Host Machine Health</h3>
        <div class="big" id="val-host">--</div>
        <div class="sub" id="sub-host">--</div>
      </div>
    </div>
  </div>

  <div class="action-dock">
    <div>
      <strong id="t-cure-heading" style="font-size:14px">One-Click Anti-Degradation Actions</strong>
      <div id="t-cure-desc" style="font-size:12.5px;color:var(--muted);margin-top:2px">
        Auto-shield build/game caches (.codexignore / .claudeignore), modularize >20KiB AGENTS.md, and create a fresh session handoff.
      </div>
    </div>
    <div class="dock-buttons">
      <button class="btn btn-heal" onclick="runAutoHeal()">✨ <span id="t-btn-heal">One-Click Auto-Heal</span></button>
      <button class="btn" onclick="runHandoff()">📋 <span id="t-btn-handoff">Generate Fresh Handoff</span></button>
      <button class="btn" onclick="runCanary()">🧪 <span id="t-btn-probe">Canary Sanity Probe</span></button>
    </div>
  </div>

  <div class="dual-grid">
    <div class="card">
      <h2>
        <span id="t-panel1">🧠 Dimension 1 — Context & Anti-Degradation</span>
        <span id="shields-badge" style="font-size:12px;font-weight:600"></span>
      </h2>
      <div id="agent-metrics"></div>
    </div>

    <div class="card">
      <h2>
        <span id="t-panel2">💻 Dimension 2 — Host CPU / Swap / AI Processes</span>
        <span id="uptime-badge" style="font-size:12px;color:var(--muted);font-weight:500"></span>
      </h2>
      <div id="host-metrics"></div>
    </div>
  </div>

  <div class="card findings">
    <h2 id="t-findings-title">Diagnostic Findings & Prescriptions</h2>
    <div id="findings-list"></div>
  </div>
</div>

<script>
  const CSRF_TOKEN = ${JSON.stringify(csrfToken)};
  let lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  let liveTimer = null;
  let lastSnapshot = null;

  const I18N = {
    en: {
      subtitle: 'Dual-Dimension AI Coding Agent Anti-Degradation & Host Health Cockpit',
      privacy: '🔒 100% Local Offline • Zero Code Upload',
      liveOff: 'Live: OFF',
      liveOn: 'Live: 3s ON',
      net: 'Probe Latency',
      wsLabel: 'Workspace:',
      pickNative: 'Choose Folder...',
      pickVisual: 'Folder Navigator',
      drawerTitle: 'Click a folder to open it, then click "Diagnose This Folder":',
      useThisDir: 'Diagnose This Folder',
      upDir: '⬆️ Up One Level',
      scanBtn: 'Scan Path',
      overallTitle: 'Overall Synergy Health',
      agentTitle: 'Dim 1: AI Cognitive Anti-Rot',
      hostTitle: 'Dim 2: Host Machine Health',
      cureHeading: 'One-Click Anti-Degradation Actions',
      cureDesc: 'Auto-shield build & game caches (.codexignore / .claudeignore), modularize >20KiB AGENTS.md, and build a fresh handoff.',
      btnHeal: 'One-Click Auto-Heal',
      btnHandoff: 'Generate Fresh Handoff',
      btnProbe: 'Canary Sanity Probe',
      panel1: '🧠 Dimension 1 — Context & Anti-Degradation',
      panel2: '💻 Dimension 2 — Host CPU / Swap / AI Processes',
      findingsTitle: 'Diagnostic Findings & Prescriptions',
      snr: 'Context Signal-to-Noise Ratio (SNR)',
      burn: 'Est. 20-Turn Unshielded Noise Waste',
      cpu: 'CPU Instant Load',
      mem: 'Memory Pressure & SSD Swap',
      disk: 'Workspace Disk Headroom',
      noFindings: '✔ Zero degradation triggers or host bottlenecks detected! Workspace and machine are in peak shape.',
      killBtn: 'Terminate',
      handoffPromptAsk: 'Optional note for your next fresh AI session (leave blank for default):',
      copiedMsg: '✔ Generated CONTEXT_HANDOFF.md and copied fresh-session recovery prompt to clipboard!',
    },
    zh: {
      subtitle: 'AI 编程助手「防降智上下文 + 电脑宿主机算力」双维度可视化体检自愈中心',
      privacy: '🔒 100% 纯本地离线运行 • 绝不上传任何代码',
      liveOff: '实时刷新: 关',
      liveOn: '实时刷新: 3秒',
      net: '测速 API 网关',
      wsLabel: '当前体检工程:',
      pickNative: '选择文件夹(访达弹窗)...',
      pickVisual: '网页内点选目录',
      drawerTitle: '点击下方文件夹逐层进入（自动标注 Unity/Git/Node 项目），选好后点右上角「体检此目录」：',
      useThisDir: '体检当前打开的这个目录',
      upDir: '⬆️ 返回上一级目录',
      scanBtn: '按路径扫描',
      overallTitle: '综合协同健康总分',
      agentTitle: '维度一：AI 认知与防降智健康度',
      hostTitle: '维度二：电脑宿主机实时健康度',
      cureHeading: '一键防降智自愈工具箱',
      cureDesc: '自动生成 .codexignore/.claudeignore（含 Unity/Godot/构建缓存防爆屏蔽）、无损拆分超 20KiB AGENTS.md 并生成满血交接文档。',
      btnHeal: '一键自愈工程上下文',
      btnHandoff: '生成满血重启交接文档',
      btnProbe: '真假降智金丝雀探针',
      panel1: '🧠 维度一：上下文信噪比与指令截断雷达',
      panel2: '💻 维度二：CPU / 内存 Swap / 后台 AI 进程雷达',
      findingsTitle: '诊断详情与修复处方',
      snr: '代码上下文信噪比 (SNR)',
      burn: '预计每 20 轮对话被噪音白烧的 Token',
      cpu: 'CPU 瞬时核心负载',
      mem: '内存压力与 SSD Swap 换页',
      disk: '磁盘使用率与剩余空间',
      noFindings: '✔ 未检测到任何降智诱因或电脑瓶颈！当前 AI 上下文与宿主机均处于满血状态。',
      killBtn: '安全结束',
      handoffPromptAsk: '输入下一阶段任务目标备注（可留空直接点确定）：',
      copiedMsg: '✔ 已生成 CONTEXT_HANDOFF.md，并已将「新开满血会话恢复指令」复制到剪贴板！',
    }
  };

  function applyLang() {
    const t = I18N[lang];
    document.getElementById('t-subtitle').textContent = t.subtitle;
    document.getElementById('t-privacy').textContent = t.privacy;
    document.getElementById('t-live').textContent = liveTimer ? t.liveOn : t.liveOff;
    document.getElementById('t-net').textContent = t.net;
    document.getElementById('t-ws-label').textContent = t.wsLabel;
    document.getElementById('t-pick-native').textContent = t.pickNative;
    document.getElementById('t-pick-visual').textContent = t.pickVisual;
    document.getElementById('t-drawer-title').textContent = t.drawerTitle;
    document.getElementById('t-use-this-dir').textContent = t.useThisDir;
    document.getElementById('t-scan-btn').textContent = t.scanBtn;
    document.getElementById('t-overall-title').textContent = t.overallTitle;
    document.getElementById('t-agent-title').textContent = t.agentTitle;
    document.getElementById('t-host-title').textContent = t.hostTitle;
    document.getElementById('t-cure-heading').textContent = t.cureHeading;
    document.getElementById('t-cure-desc').textContent = t.cureDesc;
    document.getElementById('t-btn-heal').textContent = t.btnHeal;
    document.getElementById('t-btn-handoff').textContent = t.btnHandoff;
    document.getElementById('t-btn-probe').textContent = t.btnProbe;
    document.getElementById('t-panel1').textContent = t.panel1;
    document.getElementById('t-panel2').textContent = t.panel2;
    document.getElementById('t-findings-title').textContent = t.findingsTitle;
    if (lastSnapshot) renderSnapshot(lastSnapshot);
  }

  function toggleLang() {
    lang = lang === 'zh' ? 'en' : 'zh';
    applyLang();
  }

  function toggleLive() {
    if (liveTimer) {
      clearInterval(liveTimer);
      liveTimer = null;
    } else {
      liveTimer = setInterval(() => refreshStatus(false), 3000);
    }
    applyLang();
  }

  function scoreColor(score) {
    if (score >= 82) return '#22c55e';
    if (score >= 60) return '#f59e0b';
    return '#ef4444';
  }

  function renderRing(elId, score) {
    const col = scoreColor(score);
    const r = 31;
    const c = 2 * Math.PI * r;
    const offset = c - (Math.max(0, Math.min(100, score)) / 100) * c;
    document.getElementById(elId).innerHTML =
      '<circle cx="40" cy="40" r="' + r + '" stroke="#1e293b" stroke-width="8" fill="none"/>' +
      '<circle cx="40" cy="40" r="' + r + '" stroke="' + col + '" stroke-width="8" fill="none" ' +
      'stroke-linecap="round" transform="rotate(-90 40 40)" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/>' +
      '<text x="40" y="45" text-anchor="middle" fill="' + col + '" font-size="16" font-weight="800">' + score + '</text>';
  }

  function fmtBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (m) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
  }

  function barRow(label, rightText, pct, invert) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    let col = '#22c55e';
    if (invert) {
      col = clamped >= 88 ? '#ef4444' : clamped >= 70 ? '#f59e0b' : '#22c55e';
    } else {
      col = clamped < 55 ? '#ef4444' : clamped < 78 ? '#f59e0b' : '#22c55e';
    }
    return '<div class="metric"><div class="metric-top"><span>' + esc(label) + '</span><strong>' + esc(rightText) +
      '</strong></div><div class="bar-bg"><div class="bar-fill" style="width:' + clamped + '%;background:' + col + '"></div></div></div>';
  }

  function showToast(msg, isErr) {
    const el = document.getElementById('toast');
    el.style.display = 'block';
    el.style.background = isErr ? 'rgba(239,68,68,0.16)' : 'rgba(34,197,94,0.15)';
    el.style.borderColor = isErr ? 'rgba(239,68,68,0.45)' : 'rgba(34,197,94,0.45)';
    el.textContent = msg;
  }

  async function apiPost(route, payload) {
    const res = await fetch(route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Doctor-Token': CSRF_TOKEN },
      body: JSON.stringify(payload || {})
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Request failed');
    return data;
  }

  async function refreshStatus(withNet) {
    try {
      const res = await fetch('/api/status' + (withNet ? '?net=1' : ''));
      const data = await res.json();
      lastSnapshot = data;
      renderSnapshot(data);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  function renderSnapshot(data) {
    const t = I18N[lang];
    const { summary, agent, host, workspace } = data;
    document.getElementById('ws-input').value = workspace;

    const tags = (agent.bloat.projectStack && agent.bloat.projectStack.tags) || [];
    document.getElementById('stack-tags').innerHTML = tags.map((tg) => '<span class="tag">' + esc(tg) + '</span>').join('');

    renderRing('ring-overall', summary.overallScore);
    renderRing('ring-agent', summary.agentScore);
    renderRing('ring-host', summary.hostScore);

    document.getElementById('val-overall').textContent = summary.overallScore + ' / 100';
    document.getElementById('sub-overall').textContent = 'Risk: ' + summary.degradationRisk;
    document.getElementById('val-agent').textContent = summary.agentScore + ' / 100';
    document.getElementById('sub-agent').textContent = 'SNR ' + agent.bloat.snrPct + '% • ' + agent.bloat.scannedFiles + ' files';
    document.getElementById('val-host').textContent = summary.hostScore + ' / 100';
    document.getElementById('sub-host').textContent = 'CPU ' + host.cpu.activePct + '% • Swap ' + fmtBytes(host.memory.swapUsedBytes);

    document.getElementById('shields-badge').innerHTML =
      '.codexignore ' + (agent.bloat.hasCodexIgnore ? '✅' : '⚠️') + ' &nbsp;|&nbsp; .claudeignore ' + (agent.bloat.hasClaudeIgnore ? '✅' : '⚠️');
    document.getElementById('uptime-badge').textContent = host.platform + ' • up ' + host.uptimeHours + 'h';

    let aHtml = barRow(
      t.snr,
      agent.bloat.snrPct + '% (Signal ~' + agent.bloat.signalTokens.toLocaleString() + ' / Noise ~' + agent.bloat.noiseTokens.toLocaleString() + ' tok)',
      agent.bloat.snrPct,
      false
    );

    if (agent.instructions.files.length > 0) {
      for (const f of agent.instructions.files) {
        const right = fmtBytes(f.bytes) + ' / ' + fmtBytes(f.hardLimit) + (f.truncationLine ? ' (TRUNCATED @ L' + f.truncationLine + '!)' : ' (OK)');
        aHtml += barRow('Instruction: ' + f.file, right, f.utilizationPct, true);
      }
    } else {
      aHtml += '<div style="font-size:12.5px;color:var(--amber);margin:10px 0">⚠ No AGENTS.md / CLAUDE.md anchor found (click One-Click Auto-Heal to initialize).</div>';
    }

    const burn = agent.bloat.tokenBurnEstimate || { wastedTokensPer20Turns: 0, estWastedUsdPer20Turns: 0 };
    aHtml += '<div style="font-size:12.5px;color:var(--muted);margin-top:8px">' + esc(t.burn) + ': <strong style="color:var(--text)">~' +
      (burn.wastedTokensPer20Turns || 0).toLocaleString() + ' tok</strong> (~$' + Number(burn.estWastedUsdPer20Turns || 0).toFixed(2) + ')</div>';

    if (agent.bloat.topTokenHogs && agent.bloat.topTokenHogs.length > 0) {
      aHtml += '<table><thead><tr><th>Top Noise / Token Hogs</th><th>Est. Tokens</th></tr></thead><tbody>' +
        agent.bloat.topTokenHogs.slice(0, 4).map((h) => '<tr><td>' + esc(h.path) + '</td><td>~' + h.estTokens.toLocaleString() + '</td></tr>').join('') +
        '</tbody></table>';
    }
    document.getElementById('agent-metrics').innerHTML = aHtml;

    let hHtml = '';
    hHtml += barRow(t.cpu, host.cpu.activePct + '% (loadavg ' + host.cpu.load1 + ' / ' + host.cpu.cores + ' cores)', host.cpu.activePct, true);
    hHtml += barRow(t.mem, host.memory.pressurePct + '% (' + fmtBytes(host.memory.availableBytes) + ' free • Swap ' + fmtBytes(host.memory.swapUsedBytes) + ')', host.memory.pressurePct, true);
    if (host.disk.totalBytes > 0) {
      hHtml += barRow(t.disk, host.disk.usedPct + '% (' + fmtBytes(host.disk.freeBytes) + ' free)', host.disk.usedPct, true);
    }

    if (host.endpoints && host.endpoints.length > 0) {
      hHtml += '<div style="font-size:12px;margin:8px 0;color:var(--cyan)">' +
        host.endpoints.map((e) => esc(e.name) + ': ' + (e.reachable ? e.latencyMs + 'ms' : 'UNREACHABLE')).join('  •  ') + '</div>';
    }

    const procs = (host.processes && host.processes.topProcesses) || [];
    if (procs.length > 0) {
      hHtml += '<table><thead><tr><th>Active AI / MCP / LSP Process</th><th>CPU</th><th>RAM</th><th></th></tr></thead><tbody>' +
        procs.slice(0, 5).map((p) =>
          '<tr><td title="' + esc(p.command) + '">' + esc(p.category) + ' <span style="color:var(--muted)">#' + p.pid + '</span></td>' +
          '<td>' + p.cpuPct + '%</td><td>' + fmtBytes(p.rssBytes) + '</td>' +
          '<td><button class="btn btn-danger" onclick="killProc(' + p.pid + ')">' + esc(t.killBtn) + '</button></td></tr>'
        ).join('') + '</tbody></table>';
    } else {
      hHtml += '<div style="font-size:12.5px;color:var(--muted);margin-top:10px">AI / MCP / LSP Processes: 0 high-footprint background instances</div>';
    }
    document.getElementById('host-metrics').innerHTML = hHtml;

    const allFindings = [...agent.findings, ...host.findings];
    if (allFindings.length === 0) {
      document.getElementById('findings-list').innerHTML = '<div style="color:var(--green);font-weight:600">' + esc(t.noFindings) + '</div>';
    } else {
      document.getElementById('findings-list').innerHTML = allFindings.map((f) =>
        '<div class="finding-item ' + esc(f.severity) + '">' +
        '<div class="finding-title">[' + esc(f.severity.toUpperCase()) + '] ' + esc(f.title) + '</div>' +
        '<div class="finding-detail">' + esc(f.detail) + '</div></div>'
      ).join('');
    }
  }

  async function switchWorkspace() {
    const dir = document.getElementById('ws-input').value.trim();
    if (!dir) return;
    try {
      const snap = await apiPost('/api/workspace', { dir });
      lastSnapshot = snap;
      renderSnapshot(snap);
      showToast('✔ Switched workspace to: ' + snap.workspace, false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  let currentBrowseDir = '';

  async function pickNativeFolder() {
    const btn = document.getElementById('btn-native-pick');
    const oldHtml = btn.innerHTML;
    btn.disabled = true;
    btn.textContent = lang === 'zh' ? '📂 请在弹出的系统窗口中选择文件夹...' : '📂 Waiting for OS folder dialog...';
    try {
      const res = await apiPost('/api/pick-folder', {});
      if (!res.cancelled && res.snapshot) {
        lastSnapshot = res.snapshot;
        renderSnapshot(res.snapshot);
        document.getElementById('folder-drawer').style.display = 'none';
        showToast((lang === 'zh' ? '✔ 已切换并体检项目：' : '✔ Switched workspace to: ') + res.snapshot.workspace, false);
      }
    } catch (e) {
      showToast(e.message, true);
    } finally {
      btn.disabled = false;
      btn.innerHTML = oldHtml;
      applyLang();
    }
  }

  async function toggleFolderDrawer() {
    const drawer = document.getElementById('folder-drawer');
    if (drawer.style.display === 'block') {
      drawer.style.display = 'none';
      return;
    }
    drawer.style.display = 'block';
    await browseToDir(document.getElementById('ws-input').value.trim() || '');
  }

  async function browseToDir(targetDir) {
    try {
      const data = await apiPost('/api/list-dirs', { dir: targetDir });
      currentBrowseDir = data.currentDir;
      document.getElementById('drawer-cur-path').textContent = data.currentDir;

      const t = I18N[lang];
      let scHtml = '';
      if (data.parentDir) {
        scHtml += '<button class="btn" onclick="browseToDir(' + JSON.stringify(data.parentDir).replace(/"/g, '&quot;') + ')">' + esc(t.upDir) + '</button>';
      }
      for (const sc of data.shortcuts || []) {
        const lbl = lang === 'zh' ? sc.labelZh : '📁 ' + sc.label;
        scHtml += '<button class="btn" onclick="browseToDir(' + JSON.stringify(sc.path).replace(/"/g, '&quot;') + ')">' + esc(lbl) + '</button>';
      }
      document.getElementById('drawer-shortcuts').innerHTML = scHtml;

      if (!data.folders || data.folders.length === 0) {
        document.getElementById('drawer-folders').innerHTML =
          '<div style="color:var(--muted);font-size:12.5px;padding:8px">' +
          (lang === 'zh' ? '此目录下没有子文件夹，可直接点击右上角「体检当前打开的这个目录」。' : 'No subfolders here — click "Diagnose This Folder" above.') +
          '</div>';
      } else {
        document.getElementById('drawer-folders').innerHTML = data.folders.map((f) => {
          const qPath = JSON.stringify(f.path).replace(/"/g, '&quot;');
          const badgeHtml = f.badge ? '<span class="folder-badge">' + esc(f.badge) + '</span>' : '';
          return '<div class="folder-card" onclick="browseToDir(' + qPath + ')" title="' + esc(f.path) + '">' +
            '<span class="folder-name">📁 ' + esc(f.name) + '</span>' +
            badgeHtml +
            '</div>';
        }).join('');
      }
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function selectCurrentBrowseDir() {
    if (!currentBrowseDir) return;
    document.getElementById('ws-input').value = currentBrowseDir;
    document.getElementById('folder-drawer').style.display = 'none';
    await switchWorkspace();
  }

  async function runAutoHeal() {
    const curWs = (lastSnapshot && lastSnapshot.workspace) || '';
    const isRootDesktopOrDocs =
      curWs.endsWith('/Desktop') ||
      curWs.endsWith('/Documents') ||
      curWs.endsWith('\\\\Desktop') ||
      curWs.endsWith('\\\\Documents');
    if (isRootDesktopOrDocs) {
      const ok = window.confirm(
        lang === 'zh'
          ? '提示：当前选中的是「桌面/文稿」总目录而非单个项目文件夹。确定要在该总目录下直接生成屏蔽文件吗？（建议先点「选择文件夹」进入具体的游戏或代码工程）'
          : 'Notice: You currently have your root Desktop/Documents folder selected rather than a single project. Proceed anyway?'
      );
      if (!ok) return;
    }
    try {
      const res = await apiPost('/api/heal', { initAgents: true });
      lastSnapshot = res.snapshot;
      renderSnapshot(res.snapshot);
      const shieldCount = (res.heal.shieldActions || []).length;
      const instAct = res.heal.instructionAction ? res.heal.instructionAction.action : 'none';
      showToast('✔ Auto-Heal complete! Context shields updated (' + shieldCount + ' files), AGENTS.md: ' + instAct + ', and CONTEXT_HANDOFF.md written.', false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function runHandoff() {
    const note = window.prompt(I18N[lang].handoffPromptAsk, '') || '';
    try {
      const res = await apiPost('/api/handoff', { note });
      if (navigator.clipboard && res.recoveryPrompt) {
        await navigator.clipboard.writeText(res.recoveryPrompt).catch(() => {});
      }
      showToast(I18N[lang].copiedMsg + '\\nPrompt: "' + res.recoveryPrompt + '"', false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function runCanary() {
    try {
      const res = await apiPost('/api/probe', {});
      const lp = res.liveProbe;
      if (!lp.executedLive) {
        showToast('🧪 Canary Offline Diagnosis: Local Risk = ' + res.localDegradation.signals.degradationRiskLevel + ' | ' + lp.offlineVerdict, false);
      } else {
        showToast('🧪 Live Endpoint Canary [' + lp.provider + ' / ' + lp.model + ']: Score ' + lp.score + '% (' + lp.latencyMs + 'ms)', !lp.passedAll);
      }
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function killProc(pid) {
    try {
      const res = await apiPost('/api/kill-process', { pid });
      lastSnapshot = res.snapshot;
      renderSnapshot(res.snapshot);
      showToast('✔ Terminated ' + res.result.category + ' (PID ' + res.result.pid + '), freed ' + fmtBytes(res.result.freedRssBytes), false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  applyLang();
  refreshStatus(false);
</script>
</body>
</html>`;
}
