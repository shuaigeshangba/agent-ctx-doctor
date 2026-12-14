import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CODEX_AGENTS_HARD_LIMIT_BYTES,
  analyzeAgentHealth,
  analyzeHostHealth,
  buildCanarySuite,
  runFullAutoHeal,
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
  assert.equal(listRes.tools.length, 3);

  const callRes = await handleRpcMethod('tools/call', {
    name: 'check_dual_health',
    arguments: { workspacePath: process.cwd(), checkNetwork: false },
  });
  const payload = JSON.parse(callRes.content[0].text);
  assert.ok(typeof payload.summary.overallScore === 'number');
  assert.ok(typeof payload.agent.score === 'number');
  assert.ok(typeof payload.host.score === 'number');
});
