import os from 'node:os';
import path from 'node:path';
import {
  ansi,
  formatBytes,
  renderBar,
  scoreBadge,
  severityTag,
} from '../utils/format.js';

/**
 * Compute combined Dual-Dimension Health Summary.
 */
export function computeOverallHealth(agentReport, hostReport) {
  // Weighted 55% Agent Cognitive Health + 45% Host Machine Health
  const overallScore = Math.round(agentReport.score * 0.55 + hostReport.score * 0.45);
  return {
    overallScore,
    agentScore: agentReport.score,
    hostScore: hostReport.score,
    degradationRisk: agentReport.degradation.signals.degradationRiskLevel,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Render static or live-frame Dual-Dimension Terminal Report.
 */
export function renderDualReport(rootDir, agent, host, { isLive = false, intervalSec = 2 } = {}) {
  const summary = computeOverallHealth(agent, host);
  const lines = [];

  const titleBar = isLive
    ? `${ansi.bold(ansi.cyan('🩺 agent-ctx-doctor LIVE'))} ${ansi.gray(`(refreshing every ${intervalSec}s • Ctrl+C to exit)`)}`
    : `${ansi.bold(ansi.cyan('🩺 agent-ctx-doctor'))} ${ansi.gray('— Dual-Dimension AI Agent & Host Health Diagnostic')}`;

  lines.push('');
  lines.push(titleBar);
  lines.push(ansi.gray(`Workspace: ${rootDir}`));
  lines.push(`${ansi.bold('Overall Synergy Health:')} ${scoreBadge(summary.overallScore)}`);
  lines.push('');

  // ================= DIMENSION 1: AGENT COGNITIVE & ANTI-DEGRADATION =================
  lines.push(
    `${ansi.bold(ansi.magenta('┌── Dimension 1: Agent Cognitive & Anti-Degradation Health'))}  ${scoreBadge(agent.score)}`
  );
  lines.push(
    `${ansi.magenta('│')}  Degradation ("Dumb-Down") Risk : ${formatRiskBadge(agent.degradation.signals.degradationRiskLevel)}`
  );
  if (agent.bloat.projectStack?.tags?.length) {
    lines.push(
      `${ansi.magenta('│')}  Detected Workspace Stack       : ${ansi.cyan(agent.bloat.projectStack.tags.join(' • '))}`
    );
  }
  lines.push(
    `${ansi.magenta('│')}  Context Signal-to-Noise (SNR)  : ${renderBar(agent.bloat.snrPct, 18)} ${ansi.bold(`${agent.bloat.snrPct}%`)} ${ansi.gray(`(Signal ~${agent.bloat.signalTokens.toLocaleString()} tok / Noise ~${agent.bloat.noiseTokens.toLocaleString()} tok)`)}`
  );
  if (agent.bloat.tokenBurnEstimate?.wastedTokensPer20Turns > 5000) {
    lines.push(
      `${ansi.magenta('│')}  Est. 20-Turn Noise Burn        : ${ansi.yellow(`~${agent.bloat.tokenBurnEstimate.wastedTokensPer20Turns.toLocaleString()} wasted tok (~$${agent.bloat.tokenBurnEstimate.estWastedUsdPer20Turns.toFixed(2)}/session)`)}`
    );
  }
  lines.push(
    `${ansi.magenta('│')}  Context Shields                : .codexignore ${agent.bloat.hasCodexIgnore ? ansi.green('✔') : ansi.yellow('✘')}  |  .claudeignore ${agent.bloat.hasClaudeIgnore ? ansi.green('✔') : ansi.yellow('✘')}`
  );

  if (agent.instructions.files.length > 0) {
    for (const inst of agent.instructions.files) {
      const bar = renderBar(inst.utilizationPct, 14, { invertColor: true });
      const truncNote = inst.truncationLine
        ? ansi.red(` ⚠ TRUNCATED at line ${inst.truncationLine}!`)
        : ansi.green(' OK');
      lines.push(
        `${ansi.magenta('│')}  Instruction [${inst.file.padEnd(16)}] : ${bar} ${formatBytes(inst.bytes)} / ${formatBytes(inst.hardLimit)} (${inst.utilizationPct}%)${truncNote}`
      );
    }
  } else {
    lines.push(`${ansi.magenta('│')}  Instruction Files              : ${ansi.yellow('None found (run `agent-ctx-doctor fix --init-agents`)')}`);
  }

  if (agent.degradation.signals.estimatedSessionTokens > 0) {
    lines.push(
      `${ansi.magenta('│')}  Active Session Transcript      : ~${agent.degradation.signals.estimatedSessionTokens.toLocaleString()} tokens | Loop Thrashing: ${
        agent.degradation.signals.loopDetected ? ansi.red('DETECTED') : ansi.green('None')
      }`
    );
  }
  lines.push(ansi.magenta('└──────────────────────────────────────────────────────────────────────────'));
  lines.push('');

  // ================= DIMENSION 2: HOST MACHINE REAL-TIME HEALTH =================
  lines.push(
    `${ansi.bold(ansi.blue('┌── Dimension 2: Host Machine Real-Time Health'))}              ${scoreBadge(host.score)}`
  );
  lines.push(
    `${ansi.blue('│')}  OS & Uptime                    : ${host.platform} • up ${host.uptimeHours}h (${host.cpu.cores} cores)`
  );
  lines.push(
    `${ansi.blue('│')}  CPU Instant Load               : ${renderBar(host.cpu.activePct, 18, { invertColor: true })} ${ansi.bold(`${host.cpu.activePct}%`)}${host.cpu.tempC ? ansi.cyan(` • ${host.cpu.tempC}°C`) : ''} ${ansi.gray(`(loadavg: ${host.cpu.load1}, ${host.cpu.load5}, ${host.cpu.load15})`)}`
  );
  if (host.gpu) {
    lines.push(
      `${ansi.blue('│')}  GPU Core & VRAM                : ${renderBar(host.gpu.utilizationPct, 18, { invertColor: true })} ${ansi.bold(`${host.gpu.utilizationPct}%`)}${host.gpu.tempC ? ansi.cyan(` • ${host.gpu.tempC}°C`) : ''} ${ansi.gray(`(${host.gpu.model}${host.gpu.vramUsedBytes ? ` • ${formatBytes(host.gpu.vramUsedBytes)} VRAM` : ''})`)}`
    );
  }
  lines.push(
    `${ansi.blue('│')}  Memory Pressure & Swap         : ${renderBar(host.memory.pressurePct, 18, { invertColor: true })} ${ansi.bold(`${host.memory.pressurePct}%`)} ${ansi.gray(`(${formatBytes(host.memory.availableBytes)} avail / ${formatBytes(host.memory.totalBytes)} • Swap ${formatBytes(host.memory.swapUsedBytes)})`)}`
  );
  if (host.disk.totalBytes > 0) {
    lines.push(
      `${ansi.blue('│')}  Workspace Disk Headroom        : ${renderBar(host.disk.usedPct, 18, { invertColor: true })} ${ansi.bold(`${host.disk.usedPct}%`)} ${ansi.gray(`(${formatBytes(host.disk.freeBytes)} free)`)}`
    );
  }
  if (host.ssd) {
    lines.push(
      `${ansi.blue('│')}  SSD Health & Wear Index        : ${renderBar(host.ssd.healthScore, 18)} ${ansi.bold(`${host.ssd.healthScore}/100`)}${host.ssd.nandTempC ? ansi.cyan(` • ${host.ssd.nandTempC}°C`) : ''} ${ansi.gray(`(${host.ssd.summaryLabel})`)}`
    );
  }
  lines.push(
    `${ansi.blue('│')}  AI / MCP / LSP Process Footprint: ${host.processes.totalCount} active (${host.processes.mcpCount} MCP) • ${formatBytes(host.processes.totalRssBytes)} RAM`
  );
  if (host.processes.topProcesses.length > 0) {
    const topStr = host.processes.topProcesses
      .slice(0, 2)
      .map((p) => `${p.category}[PID ${p.pid}: ${p.cpuPct}% CPU, ${formatBytes(p.rssBytes)}]`)
      .join(' | ');
    lines.push(`${ansi.blue('│')}  Top AI/Tool Processes          : ${ansi.gray(topStr)}`);
  }
  if (host.endpoints.length > 0) {
    const epStr = host.endpoints
      .map((e) =>
        e.reachable
          ? `${e.name}: ${e.latencyMs <= 500 ? ansi.green(`${e.latencyMs}ms`) : ansi.yellow(`${e.latencyMs}ms`)}`
          : `${e.name}: ${ansi.red('UNREACHABLE')}`
      )
      .join('  •  ');
    lines.push(`${ansi.blue('│')}  AI Gateway Latency             : ${epStr}`);
  }
  lines.push(ansi.blue('└──────────────────────────────────────────────────────────────────────────'));
  lines.push('');

  // ================= DIAGNOSTIC FINDINGS & AUTO-HEAL PRESCRIPTIONS =================
  const allFindings = [...agent.findings, ...host.findings];
  if (allFindings.length === 0) {
    lines.push(ansi.green('✔ Zero degradation triggers or host bottlenecks detected! Both agent context and machine are in peak shape.'));
  } else {
    lines.push(ansi.bold(`Diagnostic Findings (${allFindings.length}):`));
    for (const f of allFindings.slice(0, isLive ? 6 : 15)) {
      lines.push(`  ${severityTag(f.severity)} ${ansi.bold(f.title)}`);
      if (!isLive) {
        lines.push(`             ${ansi.gray(f.detail)}`);
      }
    }

    const hasFixable = allFindings.some((f) => f.fixable);
    lines.push('');
    if (hasFixable) {
      lines.push(
        `${ansi.bold(ansi.cyan('💡 Quick Cure:'))} Run ${ansi.bold('`npx agent-ctx-doctor fix`')} to auto-shield context bloat, modularize truncated AGENTS.md, and generate a fresh zero-amnesia session handoff.`
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

function formatRiskBadge(level) {
  switch (level) {
    case 'SEVERE':
      return ansi.red(ansi.bold('SEVERE (Immediate Context Reset Recommended)'));
    case 'HIGH':
      return ansi.red(ansi.bold('HIGH (Truncation or Bloat Active)'));
    case 'MODERATE':
      return ansi.yellow(ansi.bold('MODERATE (Early Attention Decay)'));
    default:
      return ansi.green(ansi.bold('LOW (Sharp & Clean)'));
  }
}

function redactHomePath(targetPath, homeDir = os.homedir()) {
  if (!targetPath) return '';
  const resolvedTarget = path.resolve(String(targetPath));
  const resolvedHome = path.resolve(String(homeDir));
  if (resolvedTarget === resolvedHome) return '~';
  if (resolvedTarget.startsWith(resolvedHome + path.sep)) {
    return '~' + resolvedTarget.slice(resolvedHome.length);
  }
  return resolvedTarget;
}

/**
 * Render a privacy-redacted GitHub-Flavored Markdown diagnostic summary suitable for CI step summaries, PRs, and issue reports.
 */
export function renderMarkdownReport(rootDir, agent, host, { homeDir = os.homedir() } = {}) {
  const summary = computeOverallHealth(agent, host);
  const safeWorkspace = redactHomePath(rootDir, homeDir);
  const lines = [];

  lines.push('## agent-ctx-doctor Diagnostic Summary');
  lines.push('');
  lines.push(`- **Workspace**: \`${safeWorkspace}\``);
  lines.push(`- **Overall Health Score**: **${summary.overallScore} / 100** (Risk: \`${summary.degradationRisk}\`)`);
  lines.push(`- **Generated At**: \`${summary.timestamp}\``);
  lines.push('');
  lines.push('| Metric | Value | Status |');
  lines.push('| :--- | :--- | :--- |');
  lines.push(
    `| Agent Context Score | **${agent.score} / 100** | SNR ${agent.bloat.snrPct}% (.codexignore: ${agent.bloat.hasCodexIgnore ? 'yes' : 'no'}, .claudeignore: ${agent.bloat.hasClaudeIgnore ? 'yes' : 'no'}) |`
  );

  if (agent.instructions.files.length > 0) {
    for (const inst of agent.instructions.files) {
      const status = inst.truncationLine
        ? `TRUNCATED at line ${inst.truncationLine}`
        : `${inst.utilizationPct}% of 32 KiB limit`;
      lines.push(`| Instruction \`${inst.file}\` | ${formatBytes(inst.bytes)} | ${status} |`);
    }
  } else {
    lines.push('| Instruction Files | None detected | Run `npx agent-ctx-doctor fix --init-agents` |');
  }

  lines.push(
    `| Host Hardware Score | **${host.score} / 100** | ${host.platform}, up ${host.uptimeHours}h, ${host.cpu.cores} CPU cores |`
  );
  lines.push(
    `| CPU & Thermals | ${host.cpu.activePct}% active | ${host.cpu.tempC ? `${host.cpu.tempC} C` : host.cpu.thermalState || 'Nominal'} |`
  );
  if (host.gpu) {
    lines.push(
      `| GPU | ${host.gpu.utilizationPct}% active | ${host.gpu.model}${host.gpu.tempC ? ` (${host.gpu.tempC} C)` : ''} |`
    );
  }
  lines.push(
    `| Memory & Swap | ${host.memory.pressurePct}% used (${formatBytes(host.memory.availableBytes)} free) | Swap ${formatBytes(host.memory.swapUsedBytes)} |`
  );
  if (host.disk.totalBytes > 0) {
    lines.push(
      `| Disk & SSD Health | ${host.disk.usedPct}% used (${formatBytes(host.disk.freeBytes)} free) | SSD Score ${host.ssd ? `${host.ssd.healthScore}/100 (${host.ssd.smartStatus})` : 'N/A'} |`
    );
  }

  const allFindings = [...agent.findings, ...host.findings];
  lines.push('');
  lines.push(`### Findings (${allFindings.length})`);
  lines.push('');
  if (allFindings.length === 0) {
    lines.push('No context truncation, high-noise files, or host bottlenecks detected.');
  } else {
    for (const f of allFindings) {
      lines.push(`- **[${f.severity.toUpperCase()}]** ${f.title} (${f.detail})`);
    }
  }
  lines.push('');

  return lines.join('\n');
}
