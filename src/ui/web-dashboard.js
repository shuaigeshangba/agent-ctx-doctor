import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { analyzeAgentHealth } from '../analyzers/agent-health.js';
import { analyzeHostHealth, terminateAgentProcess } from '../analyzers/host-health.js';
import { scanDeveloperCaches, revealCacheDirectory } from '../analyzers/cache-radar.js';
import { runLiveCanaryProbe } from '../analyzers/canary-probe.js';
import { runFullAutoHeal, generateCleanHandoff } from '../healers/auto-heal.js';
import { computeOverallHealth, renderMarkdownReport } from './reporter.js';

/**
 * Create the request handler & state controller for the local Visual GUI Dashboard.
 */
export function createDashboardController({ dir = process.cwd(), homeDir = os.homedir() } = {}) {
  let activeDir = path.resolve(dir);
  const resolvedHomeDir = path.resolve(homeDir);
  const csrfToken = crypto.randomBytes(24).toString('hex');
  const nativeBridgeState = {
    pinned: true,
    width: 396,
    height: 316,
    score: 100,
    urgentCount: 0,
    updatedAt: Date.now(),
  };

  async function buildSnapshot(checkNetwork = false) {
    const agent = analyzeAgentHealth(activeDir);
    const host = await analyzeHostHealth(activeDir, {
      checkNetwork,
      cpuSampleMs: 100,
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

      if (req.method === 'GET' && pathname === '/api/native-bridge') {
        sendJson(res, 200, nativeBridgeState);
        return;
      }

      if (req.method === 'GET' && pathname === '/api/report.md') {
        const data = await buildSnapshot(false);
        const md = renderMarkdownReport(activeDir, data.agent, data.host, { homeDir: resolvedHomeDir });
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Cache-Control': 'no-store',
        });
        res.end(md);
        return;
      }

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

        if (pathname === '/api/caches') {
          const report = scanDeveloperCaches({
            workspaceDir: activeDir,
            homeDir: resolvedHomeDir,
            minBytes: typeof body.minBytes === 'number' ? body.minBytes : 4 * 1024 * 1024,
          });
          sendJson(res, 200, report);
          return;
        }

        if (pathname === '/api/reveal-cache') {
          const revealed = revealCacheDirectory(body.path, {
            workspaceDir: activeDir,
            homeDir: resolvedHomeDir,
            dryRun: Boolean(body.dryRun),
          });
          sendJson(res, 200, revealed);
          return;
        }

        if (pathname === '/api/native-bridge') {
          if (body.type === 'setAlwaysOnTop' && typeof body.pinned === 'boolean') {
            nativeBridgeState.pinned = body.pinned;
          } else if (body.type === 'resize') {
            const w = Number(body.width);
            const h = Number(body.height);
            if (Number.isFinite(w) && w >= 320 && w <= 1200) nativeBridgeState.width = Math.round(w);
            if (Number.isFinite(h) && h >= 240 && h <= 1000) nativeBridgeState.height = Math.round(h);
          } else if (body.type === 'updateBadge') {
            if (typeof body.score === 'number') nativeBridgeState.score = Math.round(body.score);
            if (typeof body.urgentCount === 'number') nativeBridgeState.urgentCount = Math.round(body.urgentCount);
          }
          nativeBridgeState.updatedAt = Date.now();
          sendJson(res, 200, nativeBridgeState);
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
    { label: 'Desktop', labelZh: '🖥 桌面', path: path.join(home, 'Desktop') },
    { label: 'Home', labelZh: '🏠 主目录', path: home },
    { label: 'Documents', labelZh: '📄 文稿', path: path.join(home, 'Documents') },
    { label: 'Downloads', labelZh: '⬇️ 下载', path: path.join(home, 'Downloads') },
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
    // ignore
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
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        'Add-Type -AssemblyName System.Windows.Forms;',
        '$top = New-Object System.Windows.Forms.Form;',
        '$top.TopMost = $true;',
        '$f = New-Object System.Windows.Forms.FolderBrowserDialog;',
        '$f.Description = "Select project folder to diagnose";',
        `$f.SelectedPath = ${JSON.stringify(safeDefault)};`,
        'if ($f.ShowDialog($top) -eq "OK") { [Console]::Out.WriteLine($f.SelectedPath) };',
        '$top.Dispose()',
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
      const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
      const pf = process.env.ProgramFiles || 'C:\\Program Files';
      const localApp = process.env.LOCALAPPDATA || '';
      const chromiumCandidates = [
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        localApp ? path.join(localApp, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
        localApp ? path.join(localApp, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      ].filter(Boolean);
      const foundAppBrowser = chromiumCandidates.find((p) => {
        try {
          return fs.existsSync(p);
        } catch {
          return false;
        }
      });
      if (foundAppBrowser) {
        const child = spawn(foundAppBrowser, [`--app=${url}`, '--window-size=418,560'], {
          detached: true,
          stdio: 'ignore',
        });
        child.unref();
      } else {
        const child = spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore' });
        child.unref();
      }
    } else {
      const child = spawn('xdg-open', [url], { detached: true, stdio: 'ignore' });
      child.unref();
    }
  } catch {
    // ignore
  }
}

function renderDashboardHtml(csrfToken) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>agent-ctx-doctor — Visual AI & Host Health Cockpit</title>
<style>
  :root {
    --bg-outer: #070a12;
    --surface: rgba(16, 22, 36, 0.92);
    --surface-2: rgba(25, 34, 54, 0.78);
    --surface-3: rgba(34, 46, 72, 0.55);
    --border: rgba(148, 163, 184, 0.14);
    --border-highlight: rgba(56, 189, 248, 0.38);
    --text: #f1f5f9;
    --muted: #8b9bb4;
    --cyan: #38bdf8;
    --indigo: #818cf8;
    --green: #10b981;
    --green-bright: #34d399;
    --amber: #f59e0b;
    --red: #f43f5e;
  }
  * { box-sizing: border-box; user-select: none; -webkit-user-select: none; }
  html, body {
    margin: 0; padding: 0;
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "SF Pro Text", "PingFang SC", "Segoe UI", sans-serif;
    font-variant-numeric: tabular-nums;
    color: var(--text);
    background: var(--bg-outer);
    overflow-x: hidden;
  }
  body.is-native {
    background: transparent;
    overflow: hidden;
  }
  body.is-native.expanded {
    overflow-y: auto;
  }
  .shell {
    width: 100%;
    min-height: 100vh;
    display: flex;
    align-items: flex-start;
    justify-content: center;
    padding: 28px 16px;
    background: radial-gradient(circle at 50% -10%, rgba(56, 189, 248, 0.14), transparent 55%);
  }
  body.is-native .shell {
    min-height: auto;
    padding: 0;
    background: transparent;
  }

  .widget {
    width: 396px;
    max-width: 100%;
    background: linear-gradient(165deg, rgba(22, 30, 49, 0.96) 0%, rgba(11, 15, 26, 0.98) 100%);
    border: 1px solid var(--border);
    border-radius: 20px;
    padding: 14px 16px 15px;
    box-shadow: 0 22px 50px rgba(0, 0, 0, 0.6), inset 0 1px 0 rgba(255, 255, 255, 0.08);
    backdrop-filter: blur(24px);
    -webkit-backdrop-filter: blur(24px);
    transition: width 0.26s cubic-bezier(0.22, 1, 0.36, 1);
  }
  body.is-native .widget {
    width: 100%;
    border-radius: 18px;
    box-shadow: inset 0 1px 0 rgba(255, 255, 255, 0.1);
  }
  body.expanded .widget {
    width: 760px;
  }
  body.is-native.expanded .widget {
    width: 100%;
  }

  /* Top Micro Drag Bar */
  .topbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
    cursor: grab;
  }
  .topbar:active { cursor: grabbing; }
  .ws-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 225px;
    padding: 5px 10px;
    border-radius: 999px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    transition: all 0.15s ease;
  }
  .ws-pill:hover {
    border-color: var(--border-highlight);
    background: var(--surface-3);
  }
  .ws-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .engine-dot {
    font-size: 10px;
    padding: 1px 6px;
    border-radius: 999px;
    background: rgba(56, 189, 248, 0.16);
    color: #7dd3fc;
    font-weight: 700;
    flex-shrink: 0;
  }

  .icon-actions {
    display: flex;
    align-items: center;
    gap: 5px;
  }
  .icon-btn {
    height: 27px;
    min-width: 27px;
    padding: 0 8px;
    border-radius: 8px;
    border: 1px solid var(--border);
    background: rgba(255, 255, 255, 0.03);
    color: var(--muted);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 4px;
    transition: all 0.15s ease;
  }
  .icon-btn:hover {
    color: var(--text);
    border-color: rgba(255, 255, 255, 0.25);
    background: rgba(255, 255, 255, 0.08);
  }
  .icon-btn.active {
    color: #38bdf8;
    border-color: rgba(56, 189, 248, 0.45);
    background: rgba(56, 189, 248, 0.14);
  }

  /* Hero Compact Summary */
  .hero {
    display: flex;
    align-items: center;
    gap: 15px;
    padding: 4px 2px 12px;
  }
  .hero-ring-wrap {
    position: relative;
    width: 82px;
    height: 82px;
    flex-shrink: 0;
  }
  .hero-ring {
    width: 82px;
    height: 82px;
    filter: drop-shadow(0 0 10px rgba(16, 185, 129, 0.18));
  }
  .hero-bars {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .mini-dim {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .mini-dim-head {
    display: flex;
    justify-content: space-between;
    align-items: baseline;
    font-size: 12px;
  }
  .mini-dim-label {
    color: var(--muted);
    font-weight: 500;
  }
  .mini-dim-val {
    font-weight: 700;
    font-size: 13px;
  }
  .track {
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.07);
    overflow: hidden;
  }
  .track-fill {
    height: 100%;
    border-radius: 999px;
    transition: width 0.45s cubic-bezier(0.22, 1, 0.36, 1), background-color 0.3s ease;
  }

  /* 6-Tile Precision Micro Grid */
  .micro-grid {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    gap: 7px;
  }
  .tile {
    background: rgba(255, 255, 255, 0.03);
    border: 1px solid rgba(255, 255, 255, 0.06);
    border-radius: 12px;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 3px;
    transition: border-color 0.2s ease;
  }
  .tile.warn { border-color: rgba(245, 158, 11, 0.38); background: rgba(245, 158, 11, 0.05); }
  .tile.crit { border-color: rgba(244, 63, 94, 0.45); background: rgba(244, 63, 94, 0.07); }
  .tile-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    font-size: 11px;
    color: var(--muted);
  }
  .dot {
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--green-bright);
    box-shadow: 0 0 6px var(--green-bright);
  }
  .dot.warn { background: var(--amber); box-shadow: 0 0 6px var(--amber); }
  .dot.crit { background: var(--red); box-shadow: 0 0 7px var(--red); }
  .tile-main {
    font-size: 14px;
    font-weight: 700;
    letter-spacing: -0.2px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .tile-sub {
    font-size: 10.5px;
    color: var(--muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  /* Smart Progressive-Disclosure Footer Strip */
  .status-strip {
    margin-top: 10px;
    padding: 8px 12px;
    border-radius: 11px;
    font-size: 12px;
    font-weight: 600;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    cursor: pointer;
    transition: all 0.18s ease;
  }
  .status-strip.calm {
    background: rgba(16, 185, 129, 0.08);
    border: 1px solid rgba(16, 185, 129, 0.22);
    color: #6ee7b7;
  }
  .status-strip.urgent {
    background: linear-gradient(90deg, rgba(244, 63, 94, 0.18), rgba(245, 158, 11, 0.15));
    border: 1px solid rgba(244, 63, 94, 0.45);
    color: #fda4af;
    animation: pulseGlow 2.4s infinite ease-in-out;
  }
  @keyframes pulseGlow {
    0%, 100% { box-shadow: 0 0 0 rgba(244, 63, 94, 0); }
    50% { box-shadow: 0 0 14px rgba(244, 63, 94, 0.26); }
  }

  /* Expanded Drawer Details (Hidden in Minimal Mode!) */
  .details-drawer {
    display: none;
    margin-top: 14px;
    padding-top: 14px;
    border-top: 1px solid var(--border);
  }
  body.expanded .details-drawer {
    display: block;
  }

  .action-row {
    display: flex;
    flex-wrap: wrap;
    gap: 8px;
    margin-bottom: 14px;
  }
  .btn {
    padding: 7px 13px;
    border-radius: 10px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    color: var(--text);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    transition: all 0.15s ease;
  }
  .btn:hover { border-color: var(--cyan); transform: translateY(-1px); }
  .btn-heal {
    background: linear-gradient(135deg, #059669, #10b981);
    border-color: #34d399;
    color: #fff;
  }
  .btn-danger {
    padding: 3px 8px;
    font-size: 11px;
    border-radius: 6px;
    background: rgba(244, 63, 94, 0.14);
    border-color: rgba(244, 63, 94, 0.4);
    color: #fda4af;
  }

  .toast {
    margin-bottom: 12px;
    padding: 9px 12px;
    border-radius: 10px;
    font-size: 12px;
    display: none;
    white-space: pre-wrap;
    user-select: text;
    -webkit-user-select: text;
  }

  .detail-cols {
    display: grid;
    grid-template-columns: 1fr 1fr;
    gap: 12px;
  }
  @media (max-width: 680px) { .detail-cols { grid-template-columns: 1fr; } }

  .d-card {
    background: rgba(255, 255, 255, 0.025);
    border: 1px solid var(--border);
    border-radius: 13px;
    padding: 12px 14px;
  }
  .d-card h3 {
    margin: 0 0 10px;
    font-size: 12.5px;
    color: var(--cyan);
    letter-spacing: 0.2px;
    display: flex;
    justify-content: space-between;
  }
  .kv {
    display: flex;
    justify-content: space-between;
    font-size: 12px;
    padding: 5px 0;
    border-bottom: 1px solid rgba(255, 255, 255, 0.045);
  }
  .kv:last-child { border-bottom: none; }
  .kv span { color: var(--muted); }

  .alert-list {
    margin-bottom: 12px;
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .alert-box {
    padding: 9px 12px;
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.03);
    border-left: 3px solid var(--amber);
    font-size: 12px;
  }
  .alert-box.critical { border-left-color: var(--red); background: rgba(244, 63, 94, 0.06); }
  .alert-box strong { display: block; margin-bottom: 2px; font-size: 12.5px; }
  .alert-box div { color: var(--muted); font-size: 11.5px; line-height: 1.4; }

  /* Visual Folder Picker Drawer */
  .folder-modal {
    display: none;
    margin-bottom: 12px;
    padding: 12px;
    border-radius: 12px;
    background: rgba(8, 13, 25, 0.95);
    border: 1px solid var(--border-highlight);
  }
  .folder-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(175px, 1fr));
    gap: 6px;
    max-height: 185px;
    overflow-y: auto;
    margin-top: 8px;
  }
  .f-item {
    padding: 7px 9px;
    border-radius: 8px;
    background: var(--surface-2);
    border: 1px solid var(--border);
    font-size: 11.5px;
    font-weight: 600;
    cursor: pointer;
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 6px;
  }
  .f-item:hover { border-color: var(--cyan); }
  .f-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .f-tag {
    font-size: 10px; padding: 1px 5px; border-radius: 4px;
    background: rgba(129, 140, 248, 0.22); color: #c7d2fe; flex-shrink: 0;
  }

  table { width: 100%; border-collapse: collapse; font-size: 11.5px; margin-top: 6px; }
  th, td { text-align: left; padding: 5px 4px; border-bottom: 1px solid rgba(255,255,255,0.05); }
  th { color: var(--muted); font-weight: 500; }
  .spark-row {
    display: flex; justify-content: space-between; align-items: center;
    padding: 5px 8px; margin-bottom: 7px; border-radius: 8px;
    background: rgba(15, 23, 42, 0.55); border: 1px solid rgba(148,163,184,0.1);
    font-size: 11px; color: var(--muted); gap: 8px;
  }
  .cache-card {
    display: none; margin-top: 10px; padding: 11px 12px; border-radius: 12px;
    background: var(--surface-2); border: 1px solid var(--border-highlight);
  }
  .cache-item {
    display: flex; justify-content: space-between; align-items: center; gap: 8px;
    padding: 6px 0; border-bottom: 1px solid rgba(255,255,255,0.05); font-size: 11.5px;
  }
  .cache-item:last-child { border-bottom: none; }
</style>
</head>
<body>
<div class="shell">
  <div class="widget">
    <!-- Minimal Draggable Top Bar -->
    <div class="topbar" id="drag-bar">
      <button class="ws-pill" onclick="pickFolderSmart()" id="btn-ws" title="点击切换体检工程目录">
        <span>📁</span>
        <span class="ws-name" id="ws-short">loading...</span>
        <span class="engine-dot" id="ws-stack" style="display:none"></span>
        <span style="color:var(--muted);font-size:10px">▾</span>
      </button>

      <div class="icon-actions">
        <button class="icon-btn active" id="btn-pin" onclick="togglePin()" style="display:none" title="置顶悬浮在所有窗口最前端">📌 <span id="t-pin">置顶</span></button>
        <button class="icon-btn" onclick="toggleLang()" id="btn-lang" title="Switch Language">中</button>
        <button class="icon-btn" onclick="toggleExpand()" id="btn-expand" title="展开或收起详细面板">▾ <span id="t-exp">详情</span></button>
      </div>
    </div>

    <!-- Compact Hero Section -->
    <div class="hero">
      <div class="hero-ring-wrap">
        <svg class="hero-ring" viewBox="0 0 84 84" id="ring-overall"></svg>
      </div>
      <div class="hero-bars">
        <div class="mini-dim">
          <div class="mini-dim-head">
            <span class="mini-dim-label" id="t-dim1">🧠 AI 上下文防降智</span>
            <span class="mini-dim-val" id="val-agent">--</span>
          </div>
          <div class="track"><div class="track-fill" id="bar-agent" style="width:0%"></div></div>
        </div>
        <div class="mini-dim">
          <div class="mini-dim-head">
            <span class="mini-dim-label" id="t-dim2">⚡ 硬件与系统健康</span>
            <span class="mini-dim-val" id="val-host">--</span>
          </div>
          <div class="track"><div class="track-fill" id="bar-host" style="width:0%"></div></div>
        </div>
      </div>
    </div>

    <!-- 6-Tile Precision Micro-Telemetry -->
    <div class="micro-grid">
      <div class="tile" id="tile-cpu">
        <div class="tile-head"><span id="t-cpu">CPU / 温度</span><span class="dot" id="dot-cpu"></span></div>
        <div class="tile-main" id="m-cpu">--%</div>
        <div class="tile-sub" id="s-cpu">--</div>
      </div>
      <div class="tile" id="tile-gpu">
        <div class="tile-head"><span id="t-gpu">显卡 GPU</span><span class="dot" id="dot-gpu"></span></div>
        <div class="tile-main" id="m-gpu">--%</div>
        <div class="tile-sub" id="s-gpu">--</div>
      </div>
      <div class="tile" id="tile-mem">
        <div class="tile-head"><span id="t-mem">内存压力</span><span class="dot" id="dot-mem"></span></div>
        <div class="tile-main" id="m-mem">--%</div>
        <div class="tile-sub" id="s-mem">--</div>
      </div>
      <div class="tile" id="tile-swap">
        <div class="tile-head"><span id="t-swap">虚拟内存 Swap</span><span class="dot" id="dot-swap"></span></div>
        <div class="tile-main" id="m-swap">--</div>
        <div class="tile-sub" id="s-swap">--</div>
      </div>
      <div class="tile" id="tile-ssd">
        <div class="tile-head"><span id="t-ssd">硬盘寿命健康</span><span class="dot" id="dot-ssd"></span></div>
        <div class="tile-main" id="m-ssd">--</div>
        <div class="tile-sub" id="s-ssd">--</div>
      </div>
      <div class="tile" id="tile-ctx">
        <div class="tile-head"><span id="t-ctx">AI 信噪比</span><span class="dot" id="dot-ctx"></span></div>
        <div class="tile-main" id="m-ctx">--%</div>
        <div class="tile-sub" id="s-ctx">--</div>
      </div>
    </div>

    <!-- Progressive Disclosure Status / Urgent Alert Strip -->
    <div class="status-strip calm" id="status-strip" onclick="toggleExpand()">
      <span id="strip-text">● 正在体检硬件与上下文...</span>
      <span id="strip-arrow" style="font-size:11px;opacity:0.85">▾</span>
    </div>

    <!-- Expanded Details Drawer (Only Shown When Needed / Clicked!) -->
    <div class="details-drawer" id="details-drawer">
      <div class="action-row">
        <button class="btn btn-heal" onclick="runAutoHeal()">✨ <span id="t-heal">一键自愈工程</span></button>
        <button class="btn" onclick="runHandoff()">📋 <span id="t-handoff">生成满血重启指令</span></button>
        <button class="btn" onclick="runCacheScan(false)">🧹 <span id="t-caches">揪出大缓存</span></button>
        <button class="btn" onclick="copyMarkdownReport()">📄 <span id="t-report">复制诊断报告</span></button>
        <button class="btn" onclick="toggleFolderModal()">🗂 <span id="t-browse">列表选目录</span></button>
        <button class="btn" onclick="refreshStatus(true)">🌐 <span id="t-net">API 测速</span></button>
        <button class="btn" onclick="toggleExpand()" style="margin-left:auto">▴ <span id="t-collapse">收起极简</span></button>
      </div>

      <div id="toast" class="toast"></div>

      <!-- Visual In-Page Folder Navigator -->
      <div class="folder-modal" id="folder-modal">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap">
          <span id="fm-path" style="font-size:11.5px;color:var(--cyan);font-family:monospace"></span>
          <div style="display:flex;gap:6px">
            <button class="btn btn-heal" style="padding:4px 10px" onclick="confirmFolderModal()">✔ <span id="t-use-dir">体检此目录</span></button>
            <button class="btn" style="padding:4px 8px" onclick="toggleFolderModal()">✕</button>
          </div>
        </div>
        <div id="fm-shortcuts" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px"></div>
        <div class="folder-grid" id="fm-grid"></div>
      </div>

      <!-- Urgent Alerts (only rendered when issues exist) -->
      <div class="alert-list" id="alert-list"></div>

      <div class="detail-cols">
        <div class="d-card">
          <h3><span id="t-hw-card">硬件寿命与显卡/温度深层指标</span><span id="hw-up" style="color:var(--muted);font-weight:500"></span></h3>
          <div id="hw-sparklines"></div>
          <div id="hw-details"></div>
        </div>
        <div class="d-card">
          <h3><span id="t-ai-card">AI 上下文与后台进程明细</span><span id="ai-shields" style="color:var(--muted);font-weight:500"></span></h3>
          <div id="ai-details"></div>
        </div>
      </div>

      <!-- Read-Only Developer Disk Cache Radar (v0.5.0) -->
      <div class="cache-card" id="cache-card">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:6px">
          <strong style="font-size:12.5px;color:var(--cyan)" id="cache-head">🧹 开发缓存空间透视（只读安全扫描 · 绝不自动删文件）</strong>
          <button class="btn" style="padding:2px 8px;font-size:11px" onclick="document.getElementById('cache-card').style.display='none'">✕</button>
        </div>
        <div id="cache-list"></div>
      </div>
    </div>
  </div>
</div>

<script>
  const CSRF_TOKEN = ${JSON.stringify(csrfToken)};
  const _QP = new URLSearchParams(window.location.search);
  const IS_NATIVE = _QP.get('native') === '1';
  const IS_WIN_NATIVE = _QP.get('win') === '1';
  let lang = (navigator.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  let expanded = false;
  let pinned = true;
  let lastSnapshot = null;
  let lastCaches = null;
  let currentBrowseDir = '';
  const historyCpuTemp = [];
  const historyMemPct = [];

  if (IS_NATIVE) {
    document.body.classList.add('is-native');
    document.getElementById('btn-pin').style.display = 'inline-flex';
    document.getElementById('drag-bar').addEventListener('mousedown', (e) => {
      if (!e.target.closest('button, input, select')) {
        nativeSend({ type: 'dragWindow' });
      }
    });
  }

  function nativeSend(msg) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.nativeApp) {
        window.webkit.messageHandlers.nativeApp.postMessage(msg);
        return true;
      }
      if (IS_WIN_NATIVE && msg && (msg.type === 'setAlwaysOnTop' || msg.type === 'resize' || msg.type === 'updateBadge')) {
        apiPost('/api/native-bridge', msg).catch(() => {});
        return true;
      }
    } catch {}
    return false;
  }

  // Called back by Swift NSOpenPanel when user chooses a directory natively
  window.__onNativeFolderPicked = async function(chosenPath) {
    if (!chosenPath) return;
    try {
      const snap = await apiPost('/api/workspace', { dir: chosenPath });
      lastSnapshot = snap;
      renderSnapshot(snap);
    } catch (e) {
      showToast(e.message, true);
    }
  };

  const I18N = {
    zh: {
      pin: '置顶',
      exp: '详情',
      expClose: '收起',
      dim1: '🧠 AI 上下文防降智',
      dim2: '⚡ 硬件与系统健康',
      cpu: 'CPU / 温度',
      gpu: '显卡 GPU',
      mem: '内存压力',
      swap: '虚拟内存 Swap',
      ssd: '硬盘寿命健康',
      ctx: 'AI 信噪比',
      heal: '一键自愈工程',
      handoff: '复制满血交接指令',
      caches: '揪出大缓存',
      report: '复制诊断报告',
      browse: '列表选目录',
      net: 'API 测速',
      collapse: '收起极简',
      useDir: '体检此目录',
      hwCard: '⚡ 显卡 / 温度 / 固态硬盘寿命明细',
      aiCard: '🧠 AI 防降智与后台进程',
      calmText: '● 一切健康 · 硬件与 AI 上下文满血守护中',
      goodWord: '健康',
      warnWord: '关注',
      critWord: '告警',
      smartOk: 'SMART 正常',
      freeWord: '空闲',
      handoffAsk: '可选：输入下一阶段任务目标备注（可留空直接确定）：',
      copiedMsg: '✔ 已生成 CONTEXT_HANDOFF.md 并已将恢复指令复制到剪贴板！',
      killBtn: '结束',
    },
    en: {
      pin: 'Pin',
      exp: 'More',
      expClose: 'Less',
      dim1: '🧠 AI Anti-Degradation',
      dim2: '⚡ Hardware & OS Health',
      cpu: 'CPU & Temp',
      gpu: 'GPU Core',
      mem: 'RAM Usage',
      swap: 'SSD Swap',
      ssd: 'SSD Lifespan',
      ctx: 'Context SNR',
      heal: 'One-Click Heal',
      handoff: 'Copy Handoff Prompt',
      caches: 'Disk Caches',
      report: 'Copy Report',
      browse: 'Folder List',
      net: 'Ping APIs',
      collapse: 'Compact View',
      useDir: 'Use Folder',
      hwCard: '⚡ GPU, Thermals & SSD Lifespan',
      aiCard: '🧠 AI Context & Processes',
      calmText: '● All Healthy · Guarding AI Context & Hardware Live',
      goodWord: 'GOOD',
      warnWord: 'FAIR',
      critWord: 'ALERT',
      smartOk: 'SMART OK',
      freeWord: 'free',
      handoffAsk: 'Optional note for next fresh AI session:',
      copiedMsg: '✔ Generated CONTEXT_HANDOFF.md & copied recovery prompt!',
      killBtn: 'End',
    }
  };

  function toggleLang() {
    lang = lang === 'zh' ? 'en' : 'zh';
    applyLang();
  }

  function togglePin() {
    pinned = !pinned;
    document.getElementById('btn-pin').classList.toggle('active', pinned);
    nativeSend({ type: 'setAlwaysOnTop', pinned });
  }

  function toggleExpand() {
    expanded = !expanded;
    document.body.classList.toggle('expanded', expanded);
    applyLang();
    syncNativeWindowSize();
    if (expanded && !lastCaches && lastSnapshot && lastSnapshot.host && lastSnapshot.host.disk && lastSnapshot.host.disk.usedPct >= 88) {
      runCacheScan(true);
    }
  }

  function syncNativeWindowSize() {
    if (!IS_NATIVE) return;
    if (expanded) {
      nativeSend({ type: 'resize', width: 750, height: 610 });
    } else {
      nativeSend({ type: 'resize', width: 396, height: 316 });
    }
  }

  function applyLang() {
    const t = I18N[lang];
    document.getElementById('btn-lang').textContent = lang === 'zh' ? 'EN' : '中';
    document.getElementById('t-pin').textContent = t.pin;
    document.getElementById('t-exp').textContent = expanded ? t.expClose : t.exp;
    document.getElementById('t-dim1').textContent = t.dim1;
    document.getElementById('t-dim2').textContent = t.dim2;
    document.getElementById('t-cpu').textContent = t.cpu;
    document.getElementById('t-gpu').textContent = t.gpu;
    document.getElementById('t-mem').textContent = t.mem;
    document.getElementById('t-swap').textContent = t.swap;
    document.getElementById('t-ssd').textContent = t.ssd;
    document.getElementById('t-ctx').textContent = t.ctx;
    document.getElementById('t-heal').textContent = t.heal;
    document.getElementById('t-handoff').textContent = t.handoff;
    document.getElementById('t-caches').textContent = t.caches;
    document.getElementById('t-report').textContent = t.report;
    document.getElementById('t-browse').textContent = t.browse;
    document.getElementById('t-net').textContent = t.net;
    document.getElementById('t-collapse').textContent = t.collapse;
    document.getElementById('t-use-dir').textContent = t.useDir;
    document.getElementById('t-hw-card').textContent = t.hwCard;
    document.getElementById('t-ai-card').textContent = t.aiCard;
    if (lastSnapshot) renderSnapshot(lastSnapshot);
  }

  function scoreColor(score) {
    if (score >= 80) return '#10b981';
    if (score >= 58) return '#f59e0b';
    return '#f43f5e';
  }

  function fmtBytes(bytes) {
    if (!bytes || bytes <= 0) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return (bytes / Math.pow(1024, i)).toFixed(i >= 3 ? 1 : 0) + ' ' + units[i];
  }

  function esc(str) {
    return String(str ?? '').replace(/[&<>"']/g, (m) => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;' }[m]));
  }

  function localizeFinding(f) {
    if (lang !== 'zh') return { title: f.title, detail: f.detail };
    const paren = (f.title.match(/\\(([^)]+)\\)/) || [])[1] || '';
    const pText = paren ? ' (' + paren + ')' : '';
    const map = {
      INST_TRUNCATED: ['AGENTS.md 超过 32KB 红线已被静默截断', '超出部分会被 Codex 直接丢弃导致“失忆”，点击上方【一键自愈】可先自动备份再安全拆分。'],
      INST_BLOATED: ['指令文件偏大' + pText, '每轮对话都会固定预加载该文件；未超过 30KB 时一键自愈会保持原文件完整不动。'],
      CTX_EXPOSED_ARTIFACTS: ['未屏蔽的编译/缓存目录暴露给 AI', 'AI 全库搜索误扫进编译缓存会污染判断并狂烧额度，一键自愈可安全屏蔽。'],
      CTX_TOKEN_HOGS: ['检测到超大高噪音文件：' + (f.title.split(': ')[1] || ''), '一键自愈会自动屏蔽纯二进制大图/音频与锁文件，同时完整保留 Unity 场景与 .meta 的 GUID 引用检索能力。'],
      CTX_NO_AGENT_IGNORE: ['缺少 .codexignore / .claudeignore 防爆盾', '点击【一键自愈工程】即可在不影响 Git 和工程运行的前提下屏蔽噪音。'],
      CTX_GAME_ENGINE_HAZARD: ['游戏工程尚未配置二进制美术与缓存屏蔽盾', '屏蔽贴图/音频与引擎缓存可防止额度瞬间烧爆，且不影响 C# 脚本与场景 GUID 引用查找。'],
      DEG_LOW_REASONING_EFFORT: ['配置中推理强度被降为 low/minimal', '建议在配置中改回 medium 或 high 以恢复多文件推理准确度。'],
      DEG_CONTEXT_ROT: ['当前会话累积超过 10 万 Token 处于注意力衰减区', '点击【复制满血交接指令】开新窗口继续，可零失忆恢复满血智商。'],
      DEG_THRASHING_LOOP: ['检测到 AI 连续重复报错与道歉死循环', '历史错误正在污染后续推理，建议生成满血交接单开启新会话。'],
      HOST_CPU_SATURATED: ['电脑 CPU 瞬时排队满载' + pText, '后台编译、烘培或多软件并行正在争抢算力，可能导致命令执行变慢。'],
      HOST_CPU_WARM: ['电脑 CPU 负载偏高' + pText, '后台有任务正在持续占用处理器资源。'],
      HOST_MEM_CRITICAL: ['内存严重吃紧，虚拟内存抖动' + pText, '大量使用硬盘充当内存会拖慢编辑器与 AI，抽空重启电脑可瞬间清零 Swap。'],
      HOST_MEM_WARN: ['内存占用较高' + pText, '可关闭闲置大型软件或网页释放物理内存。'],
      HOST_DISK_CRITICAL: ['硬盘剩余空间极度吃紧' + pText, '剩余空间不足容易引发缓存写爆与掉速，建议清理腾出 50GB+ 空间。'],
      HOST_DISK_WARN: ['硬盘剩余空间偏紧' + pText, '建议适当清理旧安装包或编译缓存。'],
      HOST_THERMAL_THROTTLE: ['芯片温度过高触发降频预警' + pText, '高温会导致系统主动降低主频，拖慢构建与渲染速度。'],
      HOST_THERMAL_WARM: ['芯片温度偏高' + pText, '当前持续高负载发热中。'],
      HOST_GPU_SATURATED: ['显卡 GPU 高负载运行中' + pText, '3D 场景渲染或本地图形任务正在占用显卡带宽。'],
      HOST_SSD_SMART_ERROR: ['固态硬盘 SMART 硬件错误告警！', '检测到存储底层硬件错误，请立即备份重要工程！'],
      HOST_SSD_WEAR_AMPLIFICATION: ['固态硬盘寿命加速磨损预警' + pText, '高虚拟内存 Swap 叠加硬盘接近塞满会触发严重“写放大”，腾出硬盘空间并重启清零 Swap 可大幅延长硬盘寿命。'],
    };
    const hit = map[f.id];
    return hit ? { title: hit[0], detail: hit[1] } : { title: f.title, detail: f.detail };
  }

  function setTileState(id, level, mainText, subText) {
    const tile = document.getElementById('tile-' + id);
    const dot = document.getElementById('dot-' + id);
    tile.className = 'tile' + (level ? ' ' + level : '');
    dot.className = 'dot' + (level ? ' ' + level : '');
    document.getElementById('m-' + id).textContent = mainText;
    document.getElementById('s-' + id).textContent = subText;
  }

  function renderHeroRing(score) {
    const t = I18N[lang];
    const col = scoreColor(score);
    const word = score >= 80 ? t.goodWord : score >= 58 ? t.warnWord : t.critWord;
    const r = 34;
    const c = 2 * Math.PI * r;
    const offset = c - (Math.max(0, Math.min(100, score)) / 100) * c;
    document.getElementById('ring-overall').innerHTML =
      '<circle cx="42" cy="42" r="' + r + '" stroke="rgba(255,255,255,0.07)" stroke-width="7" fill="none"/>' +
      '<circle cx="42" cy="42" r="' + r + '" stroke="' + col + '" stroke-width="7" fill="none" ' +
      'stroke-linecap="round" transform="rotate(-90 42 42)" stroke-dasharray="' + c.toFixed(1) + '" stroke-dashoffset="' + offset.toFixed(1) + '"/>' +
      '<text x="42" y="43" text-anchor="middle" fill="#f8fafc" font-size="21" font-weight="800">' + score + '</text>' +
      '<text x="42" y="57" text-anchor="middle" fill="' + col + '" font-size="10" font-weight="700">' + esc(word) + '</text>';
  }

  function showToast(msg, isErr) {
    const el = document.getElementById('toast');
    el.style.display = 'block';
    el.style.background = isErr ? 'rgba(244,63,94,0.16)' : 'rgba(16,185,129,0.16)';
    el.style.border = '1px solid ' + (isErr ? 'rgba(244,63,94,0.45)' : 'rgba(16,185,129,0.45)');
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
    } catch {}
  }

  function renderSnapshot(data) {
    const t = I18N[lang];
    const { summary, agent, host, workspace } = data;

    // Top Workspace Pill
    const parts = workspace.split('/').filter(Boolean);
    const winParts = workspace.split('\\\\').filter(Boolean);
    const folderName = (parts.length >= winParts.length ? parts.pop() : winParts.pop()) || workspace;
    document.getElementById('ws-short').textContent = folderName;
    document.getElementById('btn-ws').title = workspace;

    const primaryTag = agent.bloat.projectStack && agent.bloat.projectStack.primaryEngine
      ? agent.bloat.projectStack.primaryEngine
      : ((agent.bloat.projectStack && agent.bloat.projectStack.tags && agent.bloat.projectStack.tags[0]) || '');
    const stackEl = document.getElementById('ws-stack');
    if (primaryTag && primaryTag !== 'Generic Workspace') {
      stackEl.style.display = 'inline-block';
      stackEl.textContent = primaryTag.replace(' Engine', '').replace(' / JS', '');
    } else {
      stackEl.style.display = 'none';
    }

    // Hero Ring + 2 Dimension Bars
    renderHeroRing(summary.overallScore);
    document.getElementById('val-agent').textContent = summary.agentScore;
    document.getElementById('val-agent').style.color = scoreColor(summary.agentScore);
    const bAgent = document.getElementById('bar-agent');
    bAgent.style.width = summary.agentScore + '%';
    bAgent.style.backgroundColor = scoreColor(summary.agentScore);

    document.getElementById('val-host').textContent = summary.hostScore;
    document.getElementById('val-host').style.color = scoreColor(summary.hostScore);
    const bHost = document.getElementById('bar-host');
    bHost.style.width = summary.hostScore + '%';
    bHost.style.backgroundColor = scoreColor(summary.hostScore);

    // 6 Micro-Tiles
    const cpuTemp = host.cpu.tempC ? host.cpu.tempC + '°C' : (host.cpu.cores + ' Cores');
    const cpuLvl = (host.cpu.activePct >= 88 || (host.cpu.tempC && host.cpu.tempC >= 90)) ? 'crit' : (host.cpu.activePct >= 70 || (host.cpu.tempC && host.cpu.tempC >= 80)) ? 'warn' : '';
    setTileState('cpu', cpuLvl, host.cpu.activePct + '%', cpuTemp);

    const gpu = host.gpu || { utilizationPct: 0, tempC: null, vramUsedBytes: 0, model: 'GPU' };
    const gpuSub = gpu.tempC ? (gpu.tempC + '°C' + (gpu.vramUsedBytes ? ' · ' + fmtBytes(gpu.vramUsedBytes) : '')) : (gpu.vramUsedBytes ? fmtBytes(gpu.vramUsedBytes) : gpu.model);
    const gpuLvl = gpu.utilizationPct >= 88 ? 'warn' : '';
    setTileState('gpu', gpuLvl, gpu.utilizationPct + '%', gpuSub);

    const memLvl = host.memory.pressurePct >= 90 ? 'crit' : host.memory.pressurePct >= 80 ? 'warn' : '';
    setTileState('mem', memLvl, host.memory.pressurePct + '%', fmtBytes(host.memory.availableBytes) + ' ' + t.freeWord);

    const swapGiB = (host.memory.swapUsedBytes || 0) / (1024 * 1024 * 1024);
    const swapLvl = swapGiB >= 6 ? 'crit' : swapGiB >= 3 ? 'warn' : '';
    setTileState('swap', swapLvl, fmtBytes(host.memory.swapUsedBytes), swapGiB >= 6 ? (lang === 'zh' ? '建议重启释放' : 'High Thrash') : 'OK');

    const ssd = host.ssd || { healthScore: 100, nandTempC: null, smartHealthy: true, dailyWriteGiB: 0 };
    const ssdLvl = (!ssd.smartHealthy || ssd.healthScore < 65) ? 'crit' : ssd.healthScore < 85 ? 'warn' : '';
    const ssdMain = (typeof ssd.lifeRemainingPct === 'number' ? ssd.lifeRemainingPct + '%' : ssd.healthScore + (lang === 'zh' ? '分' : 'pt'));
    const ssdSub = (ssd.nandTempC ? ssd.nandTempC + '°C · ' : '') + (ssd.smartHealthy ? t.smartOk : 'SMART ERR');
    setTileState('ssd', ssdLvl, ssdMain, ssdSub);

    const inst = agent.instructions.files[0];
    const ctxLvl = (agent.bloat.snrPct < 55 || (inst && inst.truncationLine)) ? 'crit' : agent.bloat.snrPct < 78 ? 'warn' : '';
    const ctxSub = inst ? (inst.truncationLine ? 'AGENTS 截断!' : inst.file + ' ' + inst.utilizationPct + '%') : (lang === 'zh' ? '无 AGENTS.md' : 'No AGENTS.md');
    setTileState('ctx', ctxLvl, agent.bloat.snrPct + '%', ctxSub);

    // Progressive Disclosure Alert Strip
    const urgent = [...agent.findings, ...host.findings].filter((f) => f.severity === 'critical' || f.severity === 'warn');
    const strip = document.getElementById('status-strip');
    const stripText = document.getElementById('strip-text');
    document.getElementById('strip-arrow').textContent = expanded ? '▴' : '▾';

    if (urgent.length === 0) {
      strip.className = 'status-strip calm';
      stripText.textContent = t.calmText;
    } else {
      strip.className = 'status-strip urgent';
      const firstLoc = localizeFinding(urgent[0]).title;
      const lead = firstLoc.length > 26 ? firstLoc.slice(0, 26) + '...' : firstLoc;
      stripText.textContent = lang === 'zh'
        ? ('🚨 ' + urgent.length + ' 项待关注（' + lead + '）· 点此查看')
        : ('🚨 ' + urgent.length + ' Urgent Issue(s): ' + lead);
    }

    // Update macOS Menu Bar Badge if running inside Native App
    nativeSend({
      type: 'updateBadge',
      score: summary.overallScore,
      urgentCount: urgent.length,
    });

    // Populate Expanded Drawer Details cleanly
    const alertEl = document.getElementById('alert-list');
    if (urgent.length === 0) {
      alertEl.innerHTML = '';
    } else {
      alertEl.innerHTML = urgent.map((f) => {
        const loc = localizeFinding(f);
        const sevLabel = lang === 'zh' ? (f.severity === 'critical' ? '严重' : '提醒') : f.severity.toUpperCase();
        return '<div class="alert-box ' + esc(f.severity) + '">' +
          '<strong>[' + sevLabel + '] ' + esc(loc.title) + '</strong>' +
          '<div>' + esc(loc.detail) + '</div></div>';
      }).join('');
    }

    document.getElementById('hw-up').textContent = 'up ' + host.uptimeHours + 'h';
    const sampleValA = typeof host.cpu.tempC === 'number' ? host.cpu.tempC : host.cpu.activePct;
    historyCpuTemp.push(sampleValA);
    if (historyCpuTemp.length > 28) historyCpuTemp.shift();
    historyMemPct.push(host.memory.pressurePct || 0);
    if (historyMemPct.length > 28) historyMemPct.shift();

    if (historyCpuTemp.length >= 2) {
      const lblA = typeof host.cpu.tempC === 'number' ? (lang === 'zh' ? '温度趋势' : 'Temp Trend') : (lang === 'zh' ? 'CPU 趋势' : 'CPU Trend');
      const lblB = lang === 'zh' ? '内存趋势' : 'RAM Trend';
      document.getElementById('hw-sparklines').innerHTML =
        '<div class="spark-row">' +
          '<span>' + lblA + ' ' + renderSparkSvg(historyCpuTemp, 100, '#38bdf8') + '</span>' +
          '<span>' + lblB + ' ' + renderSparkSvg(historyMemPct, 100, '#10b981') + '</span>' +
        '</div>';
    }

    const hwRows = [
      ['CPU', host.cpu.model + ' (' + host.cpu.cores + 'c) · ' + (host.cpu.tempC ? host.cpu.tempC + '°C' : host.cpu.thermalState || 'Nominal')],
      ['GPU', gpu.model + ' · ' + gpu.utilizationPct + '%' + (gpu.tempC ? ' · ' + gpu.tempC + '°C' : '')],
      [lang === 'zh' ? 'GPU 活跃显存' : 'Active VRAM', fmtBytes(gpu.vramUsedBytes) + (gpu.vramAllocBytes ? ' / ' + fmtBytes(gpu.vramAllocBytes) : '')],
      [lang === 'zh' ? '硬盘型号 & SMART' : 'SSD & SMART', ssd.model + ' · ' + ssd.smartStatus + ' (0 Err)'],
      [lang === 'zh' ? '硬盘温度 & 日均写入' : 'SSD Temp & Wear', (ssd.nandTempC ? ssd.nandTempC + '°C · ' : '') + '~' + ssd.dailyWriteGiB + ' GiB/day (' + fmtBytes(ssd.sessionWriteBytes) + ' boot)'],
      [lang === 'zh' ? '磁盘剩余空间' : 'Free Disk Space', fmtBytes(host.disk.freeBytes) + ' / ' + fmtBytes(host.disk.totalBytes) + ' (' + host.disk.usedPct + '% used)'],
    ];
    if (host.endpoints && host.endpoints.length > 0) {
      hwRows.push(['API Latency', host.endpoints.map((e) => e.name.replace(' API', '') + ' ' + (e.reachable ? e.latencyMs + 'ms' : 'ERR')).join(' · ')]);
    }
    document.getElementById('hw-details').innerHTML = hwRows.map((r) => '<div class="kv"><span>' + esc(r[0]) + '</span><strong>' + esc(r[1]) + '</strong></div>').join('');

    document.getElementById('ai-shields').innerHTML =
      '.codexignore ' + (agent.bloat.hasCodexIgnore ? '✅' : '⚠️') + ' · .claudeignore ' + (agent.bloat.hasClaudeIgnore ? '✅' : '⚠️');
    const burn = agent.bloat.tokenBurnEstimate || { wastedTokensPer20Turns: 0, estWastedUsdPer20Turns: 0 };
    let aiHtml =
      '<div class="kv"><span>' + (lang === 'zh' ? '有效代码 / 噪音 Token' : 'Signal / Noise') + '</span><strong>~' + agent.bloat.signalTokens.toLocaleString() + ' / ~' + agent.bloat.noiseTokens.toLocaleString() + '</strong></div>' +
      '<div class="kv"><span>' + (lang === 'zh' ? '20 轮白烧额度估算' : '20-Turn Noise Burn') + '</span><strong>~' + (burn.wastedTokensPer20Turns || 0).toLocaleString() + ' tok ($' + Number(burn.estWastedUsdPer20Turns || 0).toFixed(2) + ')</strong></div>';

    const procs = (host.processes && host.processes.topProcesses) || [];
    if (procs.length > 0) {
      aiHtml += '<table><thead><tr><th>AI / MCP / LSP</th><th>CPU</th><th>RAM</th><th></th></tr></thead><tbody>' +
        procs.slice(0, 4).map((p) =>
          '<tr><td>' + esc(p.category) + ' #' + p.pid + '</td><td>' + p.cpuPct + '%</td><td>' + fmtBytes(p.rssBytes) + '</td>' +
          '<td><button class="btn btn-danger" onclick="killProc(' + p.pid + ')">' + esc(t.killBtn) + '</button></td></tr>'
        ).join('') + '</tbody></table>';
    } else {
      aiHtml += '<div class="kv"><span>' + (lang === 'zh' ? '后台 AI 子进程' : 'AI Subprocesses') + '</span><strong>0 异常驻留</strong></div>';
    }
    document.getElementById('ai-details').innerHTML = aiHtml;
  }

  async function pickFolderSmart() {
    if (IS_NATIVE && nativeSend({ type: 'pickFolder', currentDir: (lastSnapshot && lastSnapshot.workspace) || '' })) {
      return;
    }
    try {
      const res = await apiPost('/api/pick-folder', {});
      if (!res.cancelled && res.snapshot) {
        lastSnapshot = res.snapshot;
        renderSnapshot(res.snapshot);
      }
    } catch {
      if (!expanded) toggleExpand();
      toggleFolderModal();
    }
  }

  async function toggleFolderModal() {
    const m = document.getElementById('folder-modal');
    if (m.style.display === 'block') {
      m.style.display = 'none';
      return;
    }
    m.style.display = 'block';
    await browseDir((lastSnapshot && lastSnapshot.workspace) || '');
  }

  async function browseDir(dir) {
    try {
      const data = await apiPost('/api/list-dirs', { dir });
      currentBrowseDir = data.currentDir;
      document.getElementById('fm-path').textContent = data.currentDir;
      let sc = '';
      if (data.parentDir) {
        sc += '<button class="btn" style="padding:4px 9px" onclick="browseDir(' + JSON.stringify(data.parentDir).replace(/"/g, '&quot;') + ')">⬆️ ..</button>';
      }
      for (const s of data.shortcuts || []) {
        sc += '<button class="btn" style="padding:4px 9px" onclick="browseDir(' + JSON.stringify(s.path).replace(/"/g, '&quot;') + ')">' + esc(lang === 'zh' ? s.labelZh : s.label) + '</button>';
      }
      document.getElementById('fm-shortcuts').innerHTML = sc;
      document.getElementById('fm-grid').innerHTML = (data.folders || []).map((f) => {
        const qp = JSON.stringify(f.path).replace(/"/g, '&quot;');
        return '<div class="f-item" onclick="browseDir(' + qp + ')"><span class="f-name">📁 ' + esc(f.name) + '</span>' +
          (f.badge ? '<span class="f-tag">' + esc(f.badge) + '</span>' : '') + '</div>';
      }).join('');
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function confirmFolderModal() {
    if (!currentBrowseDir) return;
    document.getElementById('folder-modal').style.display = 'none';
    const snap = await apiPost('/api/workspace', { dir: currentBrowseDir });
    lastSnapshot = snap;
    renderSnapshot(snap);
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
          ? '当前选中的是桌面/文稿总目录，建议先点击左上角文件夹切换到具体项目。确定仍在此处生成屏蔽文件吗？'
          : 'Root Desktop/Documents is selected. Proceed anyway?'
      );
      if (!ok) return;
    }
    try {
      const res = await apiPost('/api/heal', { initAgents: true });
      lastSnapshot = res.snapshot;
      renderSnapshot(res.snapshot);
      showToast(lang === 'zh' ? '✔ 一键自愈完成！已配置防爆屏蔽盾并生成满血交接锚点。' : '✔ Workspace context auto-healed!', false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function runHandoff() {
    const note = window.prompt(I18N[lang].handoffAsk, '') || '';
    try {
      const res = await apiPost('/api/handoff', { note });
      if (navigator.clipboard && res.recoveryPrompt) {
        await navigator.clipboard.writeText(res.recoveryPrompt).catch(() => {});
      }
      showToast(I18N[lang].copiedMsg, false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function killProc(pid) {
    try {
      const res = await apiPost('/api/kill-process', { pid });
      lastSnapshot = res.snapshot;
      renderSnapshot(res.snapshot);
      showToast('✔ Freed ' + fmtBytes(res.result.freedRssBytes), false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  function renderSparkSvg(arr, maxVal, colorHex) {
    if (!arr || arr.length < 2) return '';
    const w = 88;
    const h = 20;
    const cap = Math.max(1, maxVal);
    const pts = arr.map((v, idx) => {
      const x = ((idx / (arr.length - 1)) * w).toFixed(1);
      const ratio = Math.max(0, Math.min(1, v / cap));
      const y = (h - 2 - ratio * (h - 4)).toFixed(1);
      return x + ',' + y;
    }).join(' ');
    return '<svg width="' + w + '" height="' + h + '" viewBox="0 0 ' + w + ' ' + h + '" style="vertical-align:middle;margin-left:4px">' +
      '<polyline fill="none" stroke="' + colorHex + '" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" points="' + pts + '" /></svg>';
  }

  async function runCacheScan(silent) {
    const card = document.getElementById('cache-card');
    const listEl = document.getElementById('cache-list');
    card.style.display = 'block';
    if (!silent) {
      listEl.innerHTML = '<div style="font-size:11.5px;color:var(--muted)">' + (lang === 'zh' ? '正在只读扫描本机开发缓存体积...' : 'Scanning developer cache sizes (read-only)...') + '</div>';
    }
    try {
      const data = await apiPost('/api/caches', {});
      lastCaches = data;
      document.getElementById('cache-head').textContent = lang === 'zh'
        ? ('🧹 发现可按需释放开发缓存：' + data.totalReclaimableFormatted + '（只读透视 · 点右侧在访达/资源管理器打开）')
        : ('🧹 Reclaimable Dev Caches: ' + data.totalReclaimableFormatted + ' (Read-Only · Click Reveal)');
      if (!data.caches || data.caches.length === 0) {
        listEl.innerHTML = '<div style="font-size:11.5px;color:var(--green-bright)">' + (lang === 'zh' ? '✔ 未发现超过 4MB 的大型开发缓存堆积。' : '✔ No large developer caches detected.') + '</div>';
        return;
      }
      const revealWord = lang === 'zh' ? '📂 定位' : '📂 Reveal';
      listEl.innerHTML = data.caches.slice(0, 8).map((c) => {
        const qp = JSON.stringify(c.path).replace(/"/g, '&quot;');
        const title = lang === 'zh' ? c.labelZh : c.label;
        const note = lang === 'zh' ? c.safetyNoteZh : c.safetyNote;
        return '<div class="cache-item">' +
          '<div style="min-width:0;flex:1">' +
            '<div><strong style="color:#fde68a">' + esc(c.sizeFormatted) + '</strong> · <strong>' + esc(title) + '</strong> <span style="color:var(--muted);font-size:10.5px">(' + esc(c.displayPath) + ')</span></div>' +
            '<div style="color:var(--muted);font-size:10.5px;margin-top:2px">' + esc(note) + '</div>' +
          '</div>' +
          '<button class="btn" style="padding:4px 9px;flex-shrink:0" onclick="revealCache(' + qp + ')">' + revealWord + '</button>' +
        '</div>';
      }).join('');
    } catch (e) {
      if (!silent) showToast(e.message, true);
    }
  }

  async function revealCache(targetPath) {
    try {
      await apiPost('/api/reveal-cache', { path: targetPath });
      showToast(lang === 'zh' ? '📂 已在系统文件管理器中为你定位打开该缓存目录' : '📂 Opened in file manager', false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  async function copyMarkdownReport() {
    try {
      const res = await fetch('/api/report.md');
      const md = await res.text();
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(md).catch(() => {});
      }
      showToast(lang === 'zh' ? '📄 已复制隐私脱敏 Markdown 诊断报告到剪贴板！' : '📄 Copied redacted Markdown report!', false);
    } catch (e) {
      showToast(e.message, true);
    }
  }

  applyLang();
  refreshStatus(false);
  // Silent live background refresh every 4 seconds
  setInterval(() => refreshStatus(false), 4000);
</script>
</body>
</html>`;
}
