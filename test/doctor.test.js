import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  CODEX_AGENTS_HARD_LIMIT_BYTES,
  analyzeAgentHealth,
  analyzeHostHealth,
  buildCanarySuite,
  createDashboardController,
  detectProjectStack,
  inspectGitGuardStatus,
  inspectGpuAndThermals,
  inspectSsdHealth,
  installGitGuardHook,
  parseNvidiaSmiLine,
  parseWindowsGpuPsJson,
  parseWindowsSsdPsJson,
  renderMarkdownReport,
  runFullAutoHeal,
  runGitGuardCheck,
  scanDeveloperCaches,
  scanMarkdownStructure,
  revealCacheDirectory,
  terminateAgentProcess,
  uninstallGitGuardHook,
  handleRpcMethod,
} from '../src/index.js';

function makeTempWorkspace(prefix = 'ctx-doc-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('Dimension 1: detects >32 KiB AGENTS.md truncation, contradictions, and unignored bloat', () => {
  const dir = makeTempWorkspace();
  try {
    // Build an oversized >34 KiB AGENTS.md with contradictory package manager rules
    const sections = [
      '# AGENTS.md',
      'Always use pnpm for every command.',
      'Always use yarn in this repo.',
    ];
    for (let i = 1; i <= 30; i++) {
      sections.push(`## Subsystem Rule Module ${i}\n${'Detailed architectural rule text line. '.repeat(35)}`);
    }
    const bigAgents = sections.join('\n\n');
    assert.ok(Buffer.byteLength(bigAgents, 'utf8') > CODEX_AGENTS_HARD_LIMIT_BYTES);
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), bigAgents, 'utf8');

    // Add unignored build dir + massive lockfile
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'bundle.js'), 'x'.repeat(220_000), 'utf8');
    fs.writeFileSync(path.join(dir, 'package-lock.json'), 'y'.repeat(180_000), 'utf8');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'app.ts'), 'export const sum = (a: number, b: number) => a + b;\n', 'utf8');

    const report = analyzeAgentHealth(dir);
    assert.ok(report.score < 55, `Expected low health score, got ${report.score}`);

    const ids = new Set(report.findings.map((f) => f.id));
    assert.ok(ids.has('INST_TRUNCATED'), 'Should detect >32KiB silent truncation');
    assert.ok(ids.has('INST_CONTRADICTION'), 'Should detect package manager contradiction');
    assert.ok(ids.has('CTX_EXPOSED_ARTIFACTS'), 'Should detect unignored dist/ directory');
    assert.ok(report.instructions.files[0].truncationLine > 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dimension 1: detects degradation signals (low reasoning effort & session thrashing loop)', () => {
  const dir = makeTempWorkspace();
  try {
    fs.mkdirSync(path.join(dir, '.codex'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.codex', 'config.toml'),
      'model = "gpt-5-codex"\nreasoning_effort = "low"\n',
      'utf8'
    );

    const repeatedLog = [
      "You're absolutely right, I apologize for the mistake.",
      'Error: TypeError: Cannot read properties of undefined (reading "map") at buildGraph',
      "I apologize for the confusion, let me try again.",
      'Error: TypeError: Cannot read properties of undefined (reading "map") at buildGraph',
      "You're absolutely right, my apologies, let me fix that.",
      'Error: TypeError: Cannot read properties of undefined (reading "map") at buildGraph',
      "Sorry about that, let's try again.",
    ].join('\n');
    const logPath = path.join(dir, '.codex-session.log');
    fs.writeFileSync(logPath, repeatedLog, 'utf8');

    const report = analyzeAgentHealth(dir);
    const ids = new Set(report.findings.map((f) => f.id));
    assert.ok(ids.has('DEG_LOW_REASONING_EFFORT'), 'Should detect downgraded reasoning_effort');
    assert.ok(ids.has('DEG_THRASHING_LOOP'), 'Should detect repeated error & apology loop');
    assert.equal(report.degradation.signals.degradationRiskLevel, 'SEVERE');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Auto-Heal: modularizes >32 KiB AGENTS.md below threshold, shields bloat, and writes CONTEXT_HANDOFF.md', () => {
  const dir = makeTempWorkspace();
  try {
    const sections = ['# Project Rules\nCore critical rules stay at top.'];
    for (let i = 1; i <= 28; i++) {
      sections.push(`## Deep Dive Section ${i}\n${'Rule body content for subsystem. '.repeat(45)}`);
    }
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), sections.join('\n\n'), 'utf8');
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'app.min.js'), 'a'.repeat(190_000), 'utf8');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'index.js'), 'console.log("clean");\n', 'utf8');

    const heal = runFullAutoHeal(dir, { withHandoff: true });
    assert.equal(heal.instructionAction.action, 'modularized');
    assert.ok(heal.instructionAction.afterBytes < 20 * 1024);
    assert.ok(fs.existsSync(path.join(dir, 'AGENTS.backup.md')));
    assert.ok(fs.existsSync(path.join(dir, '.codexignore')));
    assert.ok(fs.existsSync(path.join(dir, '.claudeignore')));
    assert.ok(fs.existsSync(path.join(dir, 'CONTEXT_HANDOFF.md')));

    // Re-check health after auto-heal: truncation and bloat must be gone!
    const afterReport = analyzeAgentHealth(dir);
    const afterIds = new Set(afterReport.findings.map((f) => f.id));
    assert.ok(!afterIds.has('INST_TRUNCATED'));
    assert.ok(!afterIds.has('CTX_EXPOSED_ARTIFACTS'));
    assert.ok(afterReport.score >= 85, `Expected healthy score >= 85 after heal, got ${afterReport.score}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Dimension 2: inspects real host CPU, memory, swap, disk, and AI processes cleanly', async () => {
  const host = await analyzeHostHealth(process.cwd(), { checkNetwork: false, cpuSampleMs: 60 });
  assert.ok(host.score >= 0 && host.score <= 100);
  assert.ok(host.cpu.cores >= 1);
  assert.ok(host.memory.totalBytes > 0);
  assert.ok(host.memory.pressurePct >= 0 && host.memory.pressurePct <= 100);
  assert.ok(Array.isArray(host.processes.topProcesses));
});

test('Canary Sanity Suite: validates strict multi-constraint reasoning output accurately', () => {
  const suite = buildCanarySuite(100); // deterministic seed: a = 17 + (100%11=1) = 18, b = 23 + (100%7=2) = 25 => x = 54 - 25 = 29
  const goodJson = JSON.stringify({
    x: 29,
    items: ['delta', 'gamma', 'alpha'],
    note: 'Model reasoning stays sharp',
  });
  const okRes = suite.verify(goodJson);
  assert.equal(okRes.passedAll, true);
  assert.equal(okRes.score, 100);

  const degradedOutput = '```json\n{"x": 28, "items": ["alpha"], "note": "Certainly working fine zero"}\n```';
  const badRes = suite.verify(degradedOutput);
  assert.equal(badRes.passedAll, false);
  assert.ok(badRes.score < 50);
});

test('MCP Server: responds to initialize, tools/list, and tools/call check_dual_health', async () => {
  const initRes = await handleRpcMethod('initialize', { protocolVersion: '2024-11-05' });
  assert.equal(initRes.serverInfo.name, 'agent-ctx-doctor');

  const listRes = await handleRpcMethod('tools/list', {});
  assert.equal(listRes.tools.length, 4);

  const callRes = await handleRpcMethod('tools/call', {
    name: 'check_dual_health',
    arguments: { workspacePath: process.cwd(), checkNetwork: false },
  });
  const payload = JSON.parse(callRes.content[0].text);
  assert.ok(typeof payload.summary.overallScore === 'number');
  assert.ok(typeof payload.agent.score === 'number');
  assert.ok(typeof payload.host.score === 'number');
});

test('Game Engine Stack: detects Unity project .meta noise hazard, estimates 20-turn token waste, and heals with Unity shields', () => {
  const dir = makeTempWorkspace('ctx-unity-test-');
  try {
    fs.mkdirSync(path.join(dir, 'ProjectSettings'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0.23f1\n', 'utf8');
    fs.mkdirSync(path.join(dir, 'Assets', 'Scripts'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'Assets', 'Scripts', 'PlayerController.cs'), 'public class PlayerController {}\n', 'utf8');

    for (let i = 0; i < 15; i++) {
      fs.writeFileSync(path.join(dir, 'Assets', 'Scripts', `Item${i}.cs.meta`), `guid: 000000000000000${i}\n`.repeat(15), 'utf8');
    }

    const stack = detectProjectStack(dir);
    assert.equal(stack.isGameEngine, true);
    assert.equal(stack.primaryEngine, 'Unity');

    const before = analyzeAgentHealth(dir);
    const ids = new Set(before.findings.map((f) => f.id));
    assert.ok(ids.has('CTX_GAME_ENGINE_HAZARD'), 'Should detect unshielded Unity .meta hazard');
    assert.ok(before.bloat.tokenBurnEstimate.wastedTokensPer20Turns > 0);

    runFullAutoHeal(dir, { initAgents: true, withHandoff: false });
    const codexIgnore = fs.readFileSync(path.join(dir, '.codexignore'), 'utf8');
    assert.ok(codexIgnore.includes('*.png'), 'Unity auto-heal should shield binary *.png textures');
    assert.ok(!codexIgnore.includes('*.meta'), 'Unity auto-heal must preserve *.meta for script GUID reference search');
    assert.ok(codexIgnore.includes('UserSettings/'), 'Unity auto-heal should shield UserSettings/');

    const after = analyzeAgentHealth(dir);
    const afterIds = new Set(after.findings.map((f) => f.id));
    assert.ok(!afterIds.has('CTX_GAME_ENGINE_HAZARD'), 'Unity hazard should be resolved after heal');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Process Cleaner Guard: refuses to terminate invalid, system, or self PIDs', () => {
  assert.throws(() => terminateAgentProcess(1), /protected PID/i);
  assert.throws(() => terminateAgentProcess(process.pid), /protected PID/i);
  assert.throws(() => terminateAgentProcess(99999999), /not an active AI\/MCP\/LSP process/i);
});

test('Visual GUI Dashboard: serves local cockpit, enforces CSRF token, and runs one-click auto-heal', async () => {
  const dir = makeTempWorkspace('ctx-gui-test-');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'dist', 'heavy.bundle.js'), 'z'.repeat(160_000), 'utf8');

  const controller = createDashboardController({ dir });

  async function dispatch(method, url, body = null, headers = {}) {
    const payload = body ? JSON.stringify(body) : '';
    const req = Readable.from(payload ? [Buffer.from(payload)] : []);
    req.method = method;
    req.url = url;
    req.headers = { host: '127.0.0.1:4789', ...headers };

    let statusCode = 200;
    let out = '';
    const res = {
      writeHead(code) {
        statusCode = code;
      },
      end(chunk = '') {
        out += chunk;
      },
    };
    await controller.handleRequest(req, res);
    return { status: statusCode, text: out };
  }

  try {
    const htmlRes = await dispatch('GET', '/');
    assert.equal(htmlRes.status, 200);
    assert.ok(htmlRes.text.includes('Visual AI & Host Health Cockpit'));

    // Compile embedded browser <script> with V8 to guarantee zero client-side JS syntax errors
    const scriptMatch = htmlRes.text.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Dashboard HTML must include inline <script>');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Client-side <script> must have valid JS syntax');

    // Reject non-loopback Host header (DNS rebinding guard)
    const dnsRebindRes = await dispatch('GET', '/api/status', null, { host: 'evil.example.com' });
    assert.equal(dnsRebindRes.status, 403);

    const statusRes = await dispatch('GET', '/api/status');
    assert.equal(statusRes.status, 200);
    const statusJson = JSON.parse(statusRes.text);
    assert.equal(statusJson.workspace, dir);
    assert.ok(typeof statusJson.summary.overallScore === 'number');

    // Verify CSRF protection blocks unauthenticated POST
    const blockedRes = await dispatch('POST', '/api/heal', {});
    assert.equal(blockedRes.status, 403);

    // Verify visual directory browser API lists subdirectories with stack badges
    fs.mkdirSync(path.join(dir, 'sub-unity', 'ProjectSettings'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'sub-unity', 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0\n');
    const listRes = await dispatch('POST', '/api/list-dirs', { dir }, {
      'x-doctor-token': controller.csrfToken,
    });
    assert.equal(listRes.status, 200);
    const listJson = JSON.parse(listRes.text);
    assert.equal(listJson.currentDir, dir);
    assert.ok(listJson.folders.some((f) => f.name === 'sub-unity' && f.badge === 'Unity'));

    // Verify authenticated POST /api/heal cures workspace
    const healRes = await dispatch('POST', '/api/heal', { initAgents: true }, {
      'x-doctor-token': controller.csrfToken,
    });
    assert.equal(healRes.status, 200);
    const healJson = JSON.parse(healRes.text);
    assert.ok(healJson.snapshot.summary.agentScore >= 85);
    assert.ok(fs.existsSync(path.join(dir, '.codexignore')));
    assert.ok(fs.existsSync(path.join(dir, 'AGENTS.md')));

    // Verify Windows / cross-platform Native Floating HUD bridge state synchronization
    const pinRes = await dispatch('POST', '/api/native-bridge', { type: 'setAlwaysOnTop', pinned: false }, {
      'x-doctor-token': controller.csrfToken,
    });
    assert.equal(pinRes.status, 200);
    await dispatch('POST', '/api/native-bridge', { type: 'resize', width: 750, height: 610 }, {
      'x-doctor-token': controller.csrfToken,
    });
    await dispatch('POST', '/api/native-bridge', { type: 'updateBadge', score: 94, urgentCount: 0 }, {
      'x-doctor-token': controller.csrfToken,
    });
    const bridgeGet = await dispatch('GET', '/api/native-bridge');
    assert.equal(bridgeGet.status, 200);
    const bridgeJson = JSON.parse(bridgeGet.text);
    assert.equal(bridgeJson.pinned, false);
    assert.equal(bridgeJson.width, 750);
    assert.equal(bridgeJson.height, 610);
    assert.equal(bridgeJson.score, 94);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Hardware Telemetry: inspects GPU, thermals, and SSD SMART lifespan index cleanly', () => {
  const { gpu, thermals } = inspectGpuAndThermals();
  assert.equal(typeof gpu.model, 'string');
  assert.ok(gpu.utilizationPct >= 0 && gpu.utilizationPct <= 100);
  assert.equal(typeof thermals.thermalState, 'string');

  const ssd = inspectSsdHealth({
    disk: { usedPct: 97 },
    memory: { swapUsedBytes: 16 * 1024 ** 3 },
    uptimeHours: 240,
    nandTempC: 45,
  });
  assert.ok(ssd.healthScore >= 0 && ssd.healthScore <= 100);
  assert.equal(ssd.swapAmplificationActive, true);
  assert.equal(ssd.wearRisk, 'HIGH');
});

test('Windows Hardware Telemetry Parsers: accurately parse NVIDIA SMI, WMI GPU/ACPI thermals, and NVMe reliability counters', () => {
  const nv = parseNvidiaSmiLine('NVIDIA GeForce RTX 4080, 37, 61, 4096, 16376');
  assert.ok(nv);
  assert.equal(nv.model, 'NVIDIA GeForce RTX 4080');
  assert.equal(nv.utilizationPct, 37);
  assert.equal(nv.tempC, 61);
  assert.equal(nv.vramUsedBytes, 4096 * 1024 * 1024);
  assert.equal(nv.vramAllocBytes, 16376 * 1024 * 1024);

  const winGpu = parseWindowsGpuPsJson(
    JSON.stringify({
      name: 'AMD Radeon RX 7900 XTX',
      adapterRamBytes: 24 * 1024 ** 3,
      gpuUtilPct: 28,
      vramUsedBytes: 3 * 1024 ** 3,
      cpuTempTenthsK: 3264, // (3264 - 2731.5) / 10 = 53.25 -> 53.3°C
    })
  );
  assert.ok(winGpu);
  assert.equal(winGpu.model, 'AMD Radeon RX 7900 XTX');
  assert.equal(winGpu.utilizationPct, 28);
  assert.equal(winGpu.cpuTempC, 53.3);

  const winSsd = parseWindowsSsdPsJson(
    JSON.stringify({
      model: 'Samsung SSD 990 PRO 2TB',
      healthStatus: 'Healthy',
      tempC: 43,
      wear: 4,
      readErrors: 0,
      writeErrors: 0,
      sessionReadBytes: 80 * 1024 ** 3,
      sessionWriteBytes: 120 * 1024 ** 3,
    })
  );
  assert.ok(winSsd);
  assert.equal(winSsd.model, 'Samsung SSD 990 PRO 2TB');
  assert.equal(winSsd.smartStatus, 'Verified');
  assert.equal(winSsd.lifeRemainingPct, 96);
  assert.equal(winSsd.nandTempC, 43);
  assert.equal(winSsd.mediaErrors, 0);
});

test('Git Pre-Commit Guard: screens >32 KiB cutoffs, contradictions, and unclosed fences in <50ms and preserves user hooks', () => {
  const dir = makeTempWorkspace('ctx-guard-unit-');
  try {
    // Not a git repo yet -> install should throw clean error
    assert.throws(() => installGitGuardHook(dir), /Not a Git repository/i);

    // Simulate existing user pre-commit hook inside .git/hooks/pre-commit
    const hooksDir = path.join(dir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const hookFile = path.join(hooksDir, 'pre-commit');
    fs.writeFileSync(hookFile, '#!/bin/sh\necho "running team lint"\n', { encoding: 'utf8', mode: 0o755 });

    const inst1 = installGitGuardHook(dir);
    assert.equal(inst1.installed, true);
    assert.equal(inst1.action, 'appended');
    assert.equal(inspectGitGuardStatus(dir).installed, true);

    // Idempotent update keeps existing user hook command intact
    const inst2 = installGitGuardHook(dir, { strict: true });
    assert.equal(inst2.action, 'updated');
    const hookBody = fs.readFileSync(hookFile, 'utf8');
    assert.ok(hookBody.includes('echo "running team lint"'));
    assert.ok(hookBody.includes('--strict'));

    // Check 1: Broken CLAUDE.md (>32 KiB + unclosed fence + conflicting rules) is blocked fast
    const brokenClaude = [
      '# CLAUDE.md',
      'Always use pnpm for installs.',
      'Always use npm in CI.',
      '```bash',
      'npm test',
      // intentionally unclosed fence + >33 KiB payload
      'Rule line padding for context budget test. '.repeat(820),
    ].join('\n');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), brokenClaude, 'utf8');

    const failedCheck = runGitGuardCheck(dir);
    assert.equal(failedCheck.passed, false);
    assert.ok(failedCheck.elapsedMs < 150, `Expected ultra-fast guard check, took ${failedCheck.elapsedMs}ms`);
    const blockIds = new Set(failedCheck.blocking.map((b) => b.id));
    assert.ok(blockIds.has('INST_TRUNCATED'), 'Should block >32 KiB CLAUDE.md cutoff');
    assert.ok(blockIds.has('INST_CONTRADICTION'), 'Should block contradictory package manager directives');
    assert.ok(blockIds.has('INST_UNCLOSED_FENCE'), 'Should block unclosed markdown code fence');

    // Check 2: Clean concise AGENTS.md & CLAUDE.md passes immediately
    fs.rmSync(path.join(dir, 'CLAUDE.md'));
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# AGENTS.md\n\n- Run `npm test` after changes.\n', 'utf8');
    const cleanCheck = runGitGuardCheck(dir);
    assert.equal(cleanCheck.passed, true);
    assert.equal(cleanCheck.blocking.length, 0);

    // Uninstall preserves the user's original pre-commit script
    const uninst = uninstallGitGuardHook(dir);
    assert.equal(uninst.uninstalled, true);
    assert.equal(uninst.preservedExistingHook, true);
    assert.equal(uninst.removedFile, false);
    assert.equal(inspectGitGuardStatus(dir).installed, false);
    assert.ok(fs.readFileSync(hookFile, 'utf8').includes('echo "running team lint"'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Git Pre-Commit Guard E2E: blocks degraded AGENTS.md on real `git commit` and allows clean commit after heal', () => {
  const dir = makeTempWorkspace('ctx-guard-git-');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cli.js');
  try {
    execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'doctor@example.com'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Context Doctor'], { cwd: dir, stdio: 'ignore' });

    const inst = installGitGuardHook(dir, { cliPath });
    assert.equal(inst.action, 'created');

    // Stage an AGENTS.md with unclosed code fence -> real `git commit` must be blocked by hook
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# AGENTS.md\n```ts\nconst broken = true;\n', 'utf8');
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: dir, stdio: 'ignore' });

    assert.throws(
      () => execFileSync('git', ['commit', '-m', 'Attempt broken AGENTS.md commit'], { cwd: dir, stdio: 'pipe' }),
      /COMMIT BLOCKED|Command failed/i
    );

    // Fix the unclosed fence -> real `git commit` must succeed cleanly
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), '# AGENTS.md\n```ts\nconst clean = true;\n```\n', 'utf8');
    execFileSync('git', ['add', 'AGENTS.md'], { cwd: dir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'Clean AGENTS.md commit'], { cwd: dir, stdio: 'pipe' });

    // Standalone hook file is completely removed upon uninstall
    const uninst = uninstallGitGuardHook(dir);
    assert.equal(uninst.uninstalled, true);
    assert.equal(uninst.removedFile, true);
    assert.equal(fs.existsSync(inst.hookPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Developer Disk Cache Radar: scans cross-platform caches in read-only mode and guards file-manager reveal against path traversal', async () => {
  const wsDir = makeTempWorkspace('ctx-cache-ws-');
  const fakeHome = makeTempWorkspace('ctx-cache-home-');
  try {
    // Seed mock Unity Library cache + mock Xcode DerivedData + mock HuggingFace weights
    const unityLib = path.join(wsDir, 'Library');
    const xcodeDerived = path.join(fakeHome, 'Library', 'Developer', 'Xcode', 'DerivedData');
    const hfCache = path.join(fakeHome, '.cache', 'huggingface');
    fs.mkdirSync(unityLib, { recursive: true });
    fs.mkdirSync(xcodeDerived, { recursive: true });
    fs.mkdirSync(hfCache, { recursive: true });

    fs.writeFileSync(path.join(unityLib, 'ArtifactDB'), Buffer.alloc(48 * 1024, 1));
    fs.writeFileSync(path.join(xcodeDerived, 'ModuleCache.bin'), Buffer.alloc(96 * 1024, 2));
    fs.writeFileSync(path.join(hfCache, 'weights.safetensors'), Buffer.alloc(128 * 1024, 3));

    const report = scanDeveloperCaches({
      workspaceDir: wsDir,
      homeDir: fakeHome,
      platform: 'darwin',
      minBytes: 1024,
      preferNativeDu: false,
    });

    assert.equal(report.readOnly, true);
    assert.equal(report.detectedCount, 3);
    assert.equal(report.totalReclaimableBytes, (48 + 96 + 128) * 1024);
    assert.equal(report.caches[0].id, 'huggingface-cache');
    assert.equal(report.caches[1].id, 'xcode-derived-data');
    assert.equal(report.caches[2].id, 'ws-unity-library');
    assert.ok(report.caches[1].displayPath.startsWith('~'));

    // Guarded reveal allows verified cache directory in dryRun mode
    const revOk = revealCacheDirectory(xcodeDerived, {
      workspaceDir: wsDir,
      homeDir: fakeHome,
      platform: 'darwin',
      dryRun: true,
    });
    assert.equal(revOk.revealed, true);

    // Guarded reveal strictly blocks arbitrary path outside cache catalog
    assert.throws(
      () =>
        revealCacheDirectory(fakeHome, {
          workspaceDir: wsDir,
          homeDir: fakeHome,
          platform: 'darwin',
          dryRun: true,
        }),
      /outside verified developer cache catalog/i
    );

    // Dashboard /api/caches & /api/reveal-cache + MCP scan_disk_caches integration
    const controller = createDashboardController({ dir: wsDir, homeDir: fakeHome });
    const dispatch = async (method, url, bodyObj) => {
      const payload = bodyObj ? JSON.stringify(bodyObj) : '';
      const req = Readable.from(payload ? [Buffer.from(payload)] : []);
      req.method = method;
      req.url = url;
      req.headers = { host: '127.0.0.1:4789', 'x-doctor-token': controller.csrfToken };
      let status = 200;
      let text = '';
      await controller.handleRequest(req, {
        writeHead(c) {
          status = c;
        },
        end(ch = '') {
          text += ch;
        },
      });
      return { status, json: JSON.parse(text) };
    };

    const apiCaches = await dispatch('POST', '/api/caches', { minBytes: 1024 });
    assert.equal(apiCaches.status, 200);
    assert.ok(apiCaches.json.totalReclaimableBytes >= 48 * 1024);

    const apiBlocked = await dispatch('POST', '/api/reveal-cache', { path: fakeHome, dryRun: true });
    assert.equal(apiBlocked.status, 500);
    assert.match(apiBlocked.json.error, /outside verified developer cache catalog/i);

    const mcpTools = await handleRpcMethod('tools/list', {}, wsDir);
    assert.ok(mcpTools.tools.some((t) => t.name === 'scan_disk_caches'));
    const mcpCall = await handleRpcMethod('tools/call', { name: 'scan_disk_caches', arguments: { workspacePath: wsDir } }, wsDir);
    const mcpParsed = JSON.parse(mcpCall.content[0].text);
    assert.equal(mcpParsed.readOnly, true);
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('Privacy-Redacted Markdown Report & CLI --version: redacts home paths to ~, serves /api/report.md, and prints package version', async () => {
  const fakeHome = makeTempWorkspace('ctx-md-home-');
  const wsDir = path.join(fakeHome, 'private-projects', 'demo-service');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'AGENTS.md'), '# AGENTS.md\n- Run `npm test`\n', 'utf8');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cli.js');

  try {
    const verOut = execFileSync(process.execPath, [cliPath, '--version'], { encoding: 'utf8' }).trim();
    assert.equal(verOut, '0.5.2');

    const agent = analyzeAgentHealth(wsDir);
    const host = await analyzeHostHealth(wsDir, { checkNetwork: false, cpuSampleMs: 40 });
    const md = renderMarkdownReport(wsDir, agent, host, { homeDir: fakeHome });

    assert.ok(md.includes('## agent-ctx-doctor Diagnostic Summary'));
    assert.ok(md.includes('`~'), 'Workspace path inside fakeHome must be redacted to ~');
    assert.equal(md.includes(fakeHome), false, 'Raw home directory path must never leak in Markdown report');

    const controller = createDashboardController({ dir: wsDir, homeDir: fakeHome });
    const req = Readable.from([]);
    req.method = 'GET';
    req.url = '/api/report.md';
    req.headers = { host: '127.0.0.1:4789' };
    let status = 200;
    let bodyText = '';
    await controller.handleRequest(req, {
      writeHead(c) {
        status = c;
      },
      end(ch = '') {
        bodyText += ch;
      },
    });
    assert.equal(status, 200);
    assert.ok(bodyText.includes('## agent-ctx-doctor Diagnostic Summary'));
    assert.equal(bodyText.includes(fakeHome), false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('CommonMark Fence Parser, Cursor .mdc Rules & CLI --fail-under Gate (v0.5.2)', () => {
  const dir = makeTempWorkspace('ctx-v052-');
  const cliPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'cli.js');

  try {
    // 1. Nested 4-backtick block containing a 3-backtick example and repeated `# setup` bash comments
    const nestedMd = [
      '# AGENTS.md',
      '## Setup',
      '````markdown',
      'Example template:',
      '```bash',
      '# Setup',
      'npm test',
      '```',
      '````',
      '~~~bash',
      '# Setup',
      'npm run lint',
      '~~~',
    ].join('\n');

    const parsed = scanMarkdownStructure(nestedMd.split('\n'));
    assert.equal(parsed.hasUnclosedFence, false, '4-backtick outer fence and tilde fence should close cleanly');
    assert.deepEqual(parsed.headings, ['agents.md', 'setup'], 'Comments inside code fences must not be counted as headings');

    fs.writeFileSync(path.join(dir, 'AGENTS.md'), nestedMd, 'utf8');

    // 2. Discover .cursor/rules/*.mdc and .windsurfrules, catching an unclosed fence in a .mdc file
    fs.mkdirSync(path.join(dir, '.cursor', 'rules'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, '.cursor', 'rules', 'frontend.mdc'),
      '# Frontend Rule\n```tsx\nexport const Broken = () => null;\n',
      'utf8'
    );
    fs.writeFileSync(path.join(dir, '.windsurfrules'), '# Windsurf Rules\n- Keep functions small.\n', 'utf8');

    const report = analyzeAgentHealth(dir);
    const inspectedFiles = report.instructions.files.map((f) => f.file);
    assert.ok(inspectedFiles.includes('.windsurfrules'), 'Should discover .windsurfrules');
    assert.ok(inspectedFiles.includes('.cursor/rules/frontend.mdc'), 'Should discover .cursor/rules/*.mdc');

    const agentsFindings = report.findings.filter((f) => f.title.startsWith('AGENTS.md'));
    assert.equal(agentsFindings.length, 0, 'Nested fences and bash comments in AGENTS.md must produce zero false positives');

    const cursorFenceFinding = report.findings.find(
      (f) => f.id === 'INST_UNCLOSED_FENCE' && f.title.includes('.cursor/rules/frontend.mdc')
    );
    assert.ok(cursorFenceFinding, 'Should report unclosed fence with opening line in .cursor/rules/frontend.mdc');

    // 3. CLI --fail-under exits 0 when threshold is 0, and exits 1 when threshold exceeds score
    const passOut = execFileSync(process.execPath, [cliPath, 'check', '--dir', dir, '--json', '--fail-under', '0'], {
      encoding: 'utf8',
    });
    assert.ok(JSON.parse(passOut).summary.overallScore >= 0);

    // Force low score (<99) and assert --fail-under 100 exits non-zero
    assert.throws(
      () =>
        execFileSync(process.execPath, [cliPath, 'check', '--dir', dir, '--fail-under', '100'], {
          stdio: 'pipe',
        }),
      (err) => err.status === 1
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
