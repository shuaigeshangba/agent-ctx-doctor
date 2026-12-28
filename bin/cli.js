#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeAgentHealth } from '../src/analyzers/agent-health.js';
import { analyzeHostHealth } from '../src/analyzers/host-health.js';
import { scanDeveloperCaches } from '../src/analyzers/cache-radar.js';
import { runLiveCanaryProbe } from '../src/analyzers/canary-probe.js';
import {
  runFullAutoHeal,
  generateCleanHandoff,
} from '../src/healers/auto-heal.js';
import {
  runGitGuardCheck,
  installGitGuardHook,
  uninstallGitGuardHook,
  inspectGitGuardStatus,
} from '../src/healers/git-guard.js';
import {
  computeOverallHealth,
  renderDualReport,
  renderMarkdownReport,
} from '../src/ui/reporter.js';
import { startGuiDashboard } from '../src/ui/web-dashboard.js';
import { startMcpServer } from '../src/mcp/server.js';
import { ansi, formatBytes } from '../src/utils/format.js';

function parseArgs(argv) {
  const args = argv.slice(2);
  let command = 'check';
  const flags = {
    dir: process.cwd(),
    json: false,
    net: false,
    dryRun: false,
    initAgents: false,
    interval: 2,
    frames: 0, // 0 = infinite until Ctrl+C (useful for --frames 1 in CI tests)
    port: 4789,
    openBrowser: true,
    sessionLog: null,
    model: null,
    note: '',
    install: false,
    uninstall: false,
    status: false,
    strict: false,
    maxKb: 32,
    markdown: false,
    reportFile: null,
    failUnder: null,
    version: false,
    help: false,
  };

  let i = 0;
  if (args[0] && !args[0].startsWith('-')) {
    command = args[0];
    i = 1;
  }

  for (; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') flags.help = true;
    else if (a === '-v' || a === '--version') flags.version = true;
    else if (a === '--json') flags.json = true;
    else if (a === '--markdown' || a === '--md') flags.markdown = true;
    else if (a === '--report' && args[i + 1]) flags.reportFile = path.resolve(args[++i]);
    else if (a === '--fail-under' && args[i + 1]) {
      const parsed = Number(args[++i]);
      if (!Number.isNaN(parsed)) flags.failUnder = Math.max(0, Math.min(100, parsed));
    }
    else if (a === '--net') flags.net = true;
    else if (a === '--dry-run') flags.dryRun = true;
    else if (a === '--init-agents') flags.initAgents = true;
    else if (a === '--install' || (command === 'guard' && a === 'install')) flags.install = true;
    else if (a === '--uninstall' || (command === 'guard' && a === 'uninstall')) flags.uninstall = true;
    else if (a === '--status' || (command === 'guard' && a === 'status')) flags.status = true;
    else if (a === '--strict') flags.strict = true;
    else if (a === '--max-kb' && args[i + 1]) flags.maxKb = Math.max(4, Number(args[++i]) || 32);
    else if (a === '--watch' || a === '-w') command = 'live';
    else if ((a === '-d' || a === '--dir') && args[i + 1]) flags.dir = path.resolve(args[++i]);
    else if (a === '--interval' && args[i + 1]) flags.interval = Math.max(1, Number(args[++i]) || 2);
    else if (a === '--frames' && args[i + 1]) flags.frames = Math.max(0, Number(args[++i]) || 0);
    else if (a === '--port' && args[i + 1]) flags.port = Math.max(0, Number(args[++i]) || 4789);
    else if (a === '--no-open') flags.openBrowser = false;
    else if (a === '--session-log' && args[i + 1]) flags.sessionLog = path.resolve(args[++i]);
    else if (a === '--model' && args[i + 1]) flags.model = args[++i];
    else if (a === '--note' && args[i + 1]) flags.note = args[++i];
  }

  return { command, flags };
}

function printHelp() {
  console.log(`
${ansi.bold(ansi.cyan('🩺 agent-ctx-doctor'))} — Dual-Dimension Real-Time Health & Anti-Degradation Toolkit

${ansi.bold('USAGE:')}
  npx agent-ctx-doctor [command] [options]

${ansi.bold('COMMANDS:')}
  check      Run dual-dimension diagnostic (Agent Cognitive/Anti-Rot + Host Machine Health) [default]
  ui         Launch local Visual GUI Application Dashboard in browser (100% offline 127.0.0.1 cockpit)
  live       Launch real-time dual-dimension terminal monitor (live CPU/RAM/Swap + Context Rot radar)
  fix        Auto-cure degradation: shield token hogs (.codexignore/.claudeignore), modularize >32KiB AGENTS.md, create handoff
  caches     Read-only scan of heavy developer/engine/AI caches (Xcode, Unity, npm, HuggingFace, etc.) to stop SSD write amplification
  guard      Fast (<0.05s) Git pre-commit anti-rot guard (--install / --uninstall) blocking >32KiB cutoffs, contradictions & unclosed fences
  probe      Run anti-degradation Canary Sanity Probe (offline session loop check + optional live API reasoning check)
  handoff    Generate a compact ~1.2k-token CONTEXT_HANDOFF.md to restart a degraded session with zero amnesia
  mcp        Start built-in JSON-RPC 2.0 MCP server over stdio for Codex CLI / Claude Code / Cursor

${ansi.bold('OPTIONS:')}
  -d, --dir <path>         Target workspace directory (default: current directory)
  --net                    Include live HTTPS latency probe to OpenAI / Anthropic / GitHub gateways
  --session-log <file>     Analyze an agent session transcript for thrashing & context saturation
  --init-agents            Initialize a clean starter AGENTS.md during \`fix\` if none exists
  --dry-run                Preview \`fix\` actions without writing files
  --install / --uninstall  Install or remove non-destructive Git \`pre-commit\` hook during \`guard\`
  --strict                 Also block >20 KiB bloated instruction files during \`guard\`
  --interval <sec>         Refresh interval in seconds for \`live\` monitor (default: 2)
  --port <port>            Local port for \`ui\` visual dashboard (default: 4789)
  --no-open                Do not auto-open browser window when starting \`ui\`
  --model <name>           Override model name during \`probe\`
  --note <text>            Attach custom objective note to \`handoff\`
  --markdown               Emit privacy-redacted Markdown diagnostic report (ideal for CI summaries)
  --report <file.md>       Save privacy-redacted Markdown diagnostic report to disk
  --fail-under <score>     Exit with code 1 if overall health score is below <score> (0-100, for CI gates)
  --json                   Emit machine-readable JSON output
  -v, --version            Print package version
  -h, --help               Show this help message
`);
}

function readPackageVersion() {
  try {
    const pkgPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function main() {
  const { command, flags } = parseArgs(process.argv);

  if (flags.version || command === 'version') {
    console.log(readPackageVersion());
    return;
  }

  if (flags.help || command === 'help') {
    printHelp();
    return;
  }

  if (command === 'mcp') {
    startMcpServer(flags.dir);
    return;
  }

  if (command === 'caches' || command === 'cache') {
    const report = scanDeveloperCaches({ workspaceDir: flags.dir });
    if (flags.json) {
      console.log(JSON.stringify(report, null, 2));
      return;
    }
    console.log(`\n${ansi.bold(ansi.cyan('🧹 Developer Disk Cache Radar (100% Read-Only Scan)'))}`);
    console.log(
      `   Scanned ${report.scannedTargets} cache locations in ${report.elapsedMs}ms • Found ${ansi.bold(
        ansi.yellow(report.totalReclaimableFormatted)
      )} across ${report.detectedCount} directory/directories.\n`
    );
    if (report.caches.length === 0) {
      console.log(ansi.green('   ✔ No large (>4 MiB) developer caches detected.'));
    } else {
      for (const c of report.caches.slice(0, 12)) {
        console.log(
          `   ${ansi.bold(ansi.yellow(c.sizeFormatted.padStart(10)))}  ${ansi.bold(c.label)} ${ansi.gray(`[${c.category}]`)}`
        );
        console.log(`               ${ansi.cyan(c.displayPath)} — ${ansi.gray(c.safetyNote)}`);
      }
      console.log(
        `\n   ${ansi.gray('Tip: Freeing 30+ GiB on >90% full SSDs eliminates severe NAND write amplification and protects SSD lifespan.')}\n`
      );
    }
    return;
  }

  if (command === 'ui' || command === 'gui' || command === 'app') {
    const app = await startGuiDashboard({
      dir: flags.dir,
      port: flags.port,
      openBrowser: flags.openBrowser,
    });
    console.log(`\n${ansi.bold(ansi.cyan('🩺 agent-ctx-doctor Visual GUI Cockpit'))} running locally at: ${ansi.bold(ansi.green(app.url))}`);
    console.log(ansi.gray(`   Workspace : ${flags.dir}`));
    console.log(ansi.gray('   Privacy   : Bound strictly to 127.0.0.1 (100% offline, zero cloud upload)'));
    console.log(ansi.gray('   Press Ctrl+C to stop.\n'));
    process.on('SIGINT', async () => {
      await app.close();
      console.log(ansi.gray('\nClosed visual GUI dashboard.'));
      process.exit(0);
    });
    return;
  }

  if (command === 'check') {
    const agent = analyzeAgentHealth(flags.dir, { sessionLogPath: flags.sessionLog });
    const host = await analyzeHostHealth(flags.dir, { checkNetwork: flags.net });
    const summary = computeOverallHealth(agent, host);

    if (flags.reportFile) {
      const md = renderMarkdownReport(flags.dir, agent, host);
      fs.writeFileSync(flags.reportFile, md, 'utf8');
    }

    if (flags.json) {
      console.log(JSON.stringify({ summary, agent, host }, null, 2));
    } else if (flags.markdown) {
      console.log(renderMarkdownReport(flags.dir, agent, host));
    } else {
      console.log(renderDualReport(flags.dir, agent, host));
      if (flags.reportFile) {
        console.log(ansi.green(`✔ Saved privacy-redacted Markdown report to: ${flags.reportFile}\n`));
      }
    }

    if (flags.failUnder !== null && summary.overallScore < flags.failUnder) {
      if (!flags.json) {
        console.error(
          ansi.red(`✖ Health gate failed: score ${summary.overallScore}/100 is below --fail-under ${flags.failUnder}.`)
        );
      }
      process.exitCode = 1;
    }
    return;
  }

  if (command === 'live') {
    let renderedFrames = 0;
    let timer = null;
    let running = false;

    const tick = async () => {
      if (running) return;
      running = true;
      try {
        const agent = analyzeAgentHealth(flags.dir, { sessionLogPath: flags.sessionLog });
        const host = await analyzeHostHealth(flags.dir, {
          checkNetwork: flags.net,
          cpuSampleMs: 160,
        });
        const output = renderDualReport(flags.dir, agent, host, {
          isLive: true,
          intervalSec: flags.interval,
        });

        if (process.stdout.isTTY) {
          process.stdout.write('\x1b[2J\x1b[H');
        }
        process.stdout.write(output);
        renderedFrames++;

        if (flags.frames > 0 && renderedFrames >= flags.frames) {
          if (timer) clearInterval(timer);
          return;
        }
      } finally {
        running = false;
      }
    };

    await tick();
    if (flags.frames === 0 || renderedFrames < flags.frames) {
      timer = setInterval(tick, flags.interval * 1000);
      process.on('SIGINT', () => {
        clearInterval(timer);
        console.log(ansi.gray('\nExited live health monitor.'));
        process.exit(0);
      });
    }
    return;
  }

  if (command === 'fix') {
    const res = runFullAutoHeal(flags.dir, {
      dryRun: flags.dryRun,
      initAgents: flags.initAgents,
      withHandoff: true,
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      return;
    }

    console.log(`\n${ansi.bold(ansi.cyan('🩺 agent-ctx-doctor Auto-Heal Report'))}${flags.dryRun ? ansi.yellow(' (DRY RUN)') : ''}\n`);

    if (res.shieldActions.length === 0) {
      console.log(`  ${ansi.green('✔')} Context shields (.codexignore / .claudeignore) already up to date.`);
    } else {
      for (const act of res.shieldActions) {
        console.log(`  ${ansi.green('✔')} ${act.type.toUpperCase()} ${ansi.bold(act.file)} (+${act.addedRulesCount} anti-bloat rules)`);
      }
    }

    if (res.instructionAction) {
      const ia = res.instructionAction;
      if (ia.action === 'modularized') {
        console.log(
          `  ${ansi.green('✔')} MODULARIZED ${ansi.bold(ia.file)}: shrunk from ${formatBytes(ia.beforeBytes)} -> ${formatBytes(ia.afterBytes)} (backed up to ${ia.backupFile}, extracted ${ia.archivedCount} modules into docs/agent-rules/)`
        );
      } else if (ia.action === 'initialized') {
        console.log(`  ${ansi.green('✔')} INITIALIZED clean starter ${ansi.bold('AGENTS.md')} (${formatBytes(ia.afterBytes)})`);
      } else {
        console.log(`  ${ansi.green('✔')} ${ia.file} is already compact (${formatBytes(ia.afterBytes)} <= 20 KiB budget).`);
      }
    } else {
      console.log(`  ${ansi.cyan('ℹ')} No AGENTS.md present (pass \`--init-agents\` to generate a starter contract).`);
    }

    if (res.handoffAction) {
      console.log(
        `  ${ansi.green('✔')} GENERATED ${ansi.bold(res.handoffAction.outputFile)} (~${res.handoffAction.tokens} tokens on branch \`${res.handoffAction.gitBranch}\`) for instant fresh-session recovery.`
      );
    }
    console.log('');
    return;
  }

  if (command === 'handoff') {
    const handoff = generateCleanHandoff(flags.dir, { taskNote: flags.note });
    if (flags.json) {
      console.log(JSON.stringify(handoff, null, 2));
    } else {
      console.log(
        `\n${ansi.green('✔')} Created ${ansi.bold(handoff.outputFile)} (${formatBytes(handoff.bytes)} / ~${handoff.tokens} tokens).\n  Open a fresh Codex / Claude session and paste:\n  ${ansi.cyan(`"Read ${handoff.outputFile} and AGENTS.md first, then resume cleanly."`)}\n`
      );
    }
    return;
  }

  if (command === 'probe') {
    const agent = analyzeAgentHealth(flags.dir, { sessionLogPath: flags.sessionLog });
    const liveProbe = await runLiveCanaryProbe({ model: flags.model });

    if (flags.json) {
      console.log(JSON.stringify({ localDegradation: agent.degradation, liveProbe }, null, 2));
      return;
    }

    console.log(`\n${ansi.bold(ansi.cyan('🧪 Anti-Degradation ("Dumb-Down") Canary Probe'))}\n`);
    console.log(
      `  Local Degradation Risk : ${ansi.bold(agent.degradation.signals.degradationRiskLevel)} (SNR: ${agent.bloat.snrPct}%, Findings: ${agent.findings.length})`
    );

    if (!liveProbe.executedLive) {
      console.log(`  Live Endpoint Canary   : ${ansi.yellow('SKIPPED')} (${liveProbe.reason})`);
      console.log(`  Diagnosis              : ${ansi.gray(liveProbe.offlineVerdict)}\n`);
    } else {
      console.log(
        `  Live Endpoint Canary   : ${liveProbe.passedAll ? ansi.green('PASSED 100%') : ansi.red(`DEGRADED (${liveProbe.score}%)`)} [${liveProbe.provider} • ${liveProbe.model} • ${liveProbe.latencyMs}ms]`
      );
      for (const c of liveProbe.checks) {
        console.log(`    ${c.passed ? ansi.green('✔') : ansi.red('✘')} ${c.name}`);
      }
      console.log('');
    }
    return;
  }

  if (command === 'guard') {
    const cliScriptPath = path.resolve(process.argv[1]);

    if (flags.install) {
      const res = installGitGuardHook(flags.dir, {
        cliPath: cliScriptPath,
        strict: flags.strict,
      });
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        console.log(
          `\n${ansi.green('✔')} Installed ${ansi.bold('agent-ctx-doctor guard')} (${res.action}) into ${ansi.cyan(res.hookPath)}\n  ${ansi.gray('Every git commit will now screen AGENTS.md / CLAUDE.md in <0.05s against 32 KiB silent truncation, contradictions, and unclosed fences.')}\n`
        );
      }
      return;
    }

    if (flags.uninstall) {
      const res = uninstallGitGuardHook(flags.dir);
      if (flags.json) {
        console.log(JSON.stringify(res, null, 2));
      } else if (res.uninstalled) {
        console.log(
          `\n${ansi.green('✔')} Uninstalled ${ansi.bold('agent-ctx-doctor guard')} from ${ansi.cyan(res.hookPath)}${res.preservedExistingHook ? ' (existing user hook commands preserved)' : ''}.\n`
        );
      } else {
        console.log(`\n${ansi.cyan('ℹ')} No agent-ctx-doctor pre-commit guard found in ${res.hookPath}.\n`);
      }
      return;
    }

    if (flags.status) {
      const st = inspectGitGuardStatus(flags.dir);
      const check = runGitGuardCheck(flags.dir, {
        maxBytes: flags.maxKb * 1024,
        strict: flags.strict,
      });
      if (flags.json) {
        console.log(JSON.stringify({ hook: st, check }, null, 2));
      } else {
        console.log(
          `\n${ansi.bold(ansi.cyan('🛡️ agent-ctx-doctor Git Pre-Commit Guard Status'))}\n` +
            `  Hook Installed : ${st.installed ? ansi.green('YES') : ansi.yellow('NO')} ${st.hookPath ? ansi.gray(`(${st.hookPath})`) : ''}\n` +
            `  Current Check  : ${check.passed ? ansi.green('PASS') : ansi.red('BLOCKED')} (${check.checkedFiles.length} file(s) screened in ${check.elapsedMs}ms)\n`
        );
      }
      return;
    }

    const res = runGitGuardCheck(flags.dir, {
      maxBytes: flags.maxKb * 1024,
      strict: flags.strict,
    });

    if (flags.json) {
      console.log(JSON.stringify(res, null, 2));
      if (!res.passed) process.exit(1);
      return;
    }

    if (res.passed) {
      const filesSummary =
        res.checkedFiles.length > 0
          ? res.checkedFiles.map((f) => `${f.file} (${formatBytes(f.bytes)})`).join(', ')
          : 'no instruction files modified/present';
      console.log(
        `${ansi.green('✔')} ${ansi.bold('agent-ctx-doctor guard')}: PASS in ${res.elapsedMs}ms — ${filesSummary}`
      );
      for (const w of res.warnings) {
        console.log(`  ${ansi.yellow('⚠')} ${w.title}`);
      }
      return;
    }

    console.error(
      `\n${ansi.red('✖')} ${ansi.bold('agent-ctx-doctor guard: COMMIT BLOCKED')} (${res.blocking.length} context-rot hazard${res.blocking.length > 1 ? 's' : ''} detected in ${res.elapsedMs}ms)\n`
    );
    for (const b of res.blocking) {
      console.error(`  ${ansi.red('●')} [${b.id}] ${ansi.bold(b.title)}`);
      console.error(`    ${ansi.gray(b.detail)}`);
    }
    console.error(
      `\n  ${ansi.cyan('Fix')}: Run ${ansi.bold('npx agent-ctx-doctor fix')} to auto-modularize oversized AGENTS.md, or resolve contradictions / unclosed \`\`\` fences before committing.`
    );
    console.error(`  ${ansi.gray('Bypass once with: git commit --no-verify')}\n`);
    process.exit(1);
  }

  console.error(ansi.red(`Unknown command: ${command}`));
  printHelp();
  process.exit(1);
}

main().catch((err) => {
  console.error(ansi.red(`Fatal error: ${err.message}`));
  process.exit(1);
});
