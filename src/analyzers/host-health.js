import os from 'node:os';
import fs from 'node:fs';
import https from 'node:https';
import { execSync } from 'node:child_process';
import { formatBytes } from '../utils/format.js';
import { inspectGpuAndThermals, inspectSsdHealth } from './hardware-health.js';

const AI_PROCESS_PATTERNS = [
  { label: 'Codex CLI', rx: /\bcodex\b/i },
  { label: 'Claude Code', rx: /\bclaude\b/i },
  { label: 'MCP Server', rx: /\bmcp[-_/\s]|modelcontextprotocol/i },
  { label: 'TypeScript LSP', rx: /\btsserver\b/i },
  { label: 'Python LSP', rx: /\bpyright|pylance|pylsp\b/i },
  { label: 'Rust Analyzer', rx: /\brust-analyzer\b/i },
  { label: 'Headless Browser', rx: /\bplaywright|puppeteer|chromedriver|--headless\b/i },
  { label: 'Cursor / VSCode Helper', rx: /\bCursor Helper|Code Helper\b/i },
  { label: 'Unity / C# LSP', rx: /\bOmniSharp|Roslyn|Unity\.Licensing|UnityShaderCompiler\b/i },
];

/**
 * Sample true instantaneous CPU utilization across all cores over sampleMs.
 */
export async function sampleCpuUsage(sampleMs = 180) {
  const start = readCpuTotals();
  await new Promise((r) => setTimeout(r, sampleMs));
  const end = readCpuTotals();

  const idleDelta = end.idle - start.idle;
  const totalDelta = end.total - start.total;
  const activePct =
    totalDelta <= 0 ? 0 : Math.max(0, Math.min(100, Math.round(((totalDelta - idleDelta) / totalDelta) * 100)));

  const cores = os.cpus().length || 1;
  const [load1, load5, load15] = os.loadavg();
  const normalizedLoadPct = Math.round((load1 / cores) * 100);

  return {
    cores,
    model: os.cpus()[0]?.model?.trim() || 'Unknown CPU',
    activePct,
    load1: Number(load1.toFixed(2)),
    load5: Number(load5.toFixed(2)),
    load15: Number(load15.toFixed(2)),
    normalizedLoadPct,
  };
}

function readCpuTotals() {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    for (const type of Object.keys(cpu.times)) {
      total += cpu.times[type];
    }
    idle += cpu.times.idle;
  }
  return { idle, total };
}

/**
 * Cross-platform accurate memory pressure & swap thrashing inspection.
 * On macOS, os.freemem() ignores reclaimable inactive/purgeable cache, so we parse `vm_stat` & `sysctl vm.swapusage`.
 */
export function inspectMemoryAndSwap() {
  const totalBytes = os.totalmem();
  let availableBytes = os.freemem();
  let compressedBytes = 0;
  let swapUsedBytes = 0;
  let swapTotalBytes = 0;
  const platform = os.platform();

  if (platform === 'darwin') {
    try {
      const vmOut = execSync('vm_stat', {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const pageSizeMatch = vmOut.match(/page size of (\d+) bytes/i);
      const pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 16384;

      const parsePages = (key) => {
        const m = vmOut.match(new RegExp(`${key}:\\s+(\\d+)`, 'i'));
        return m ? Number(m[1]) * pageSize : 0;
      };

      const free = parsePages('Pages free');
      const inactive = parsePages('Pages inactive');
      const speculative = parsePages('Pages speculative');
      const purgeable = parsePages('Pages purgeable');
      compressedBytes = parsePages('Pages occupied by compressor');

      const darwinAvailable = free + inactive + speculative + Math.round(purgeable * 0.5);
      if (darwinAvailable > 0) {
        availableBytes = Math.min(totalBytes, darwinAvailable);
      }
    } catch {
      // Fallback to os.freemem()
    }

    try {
      const swapOut = execSync('sysctl -n vm.swapusage', {
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      // Example: total = 2048.00M  used = 612.50M  free = 1435.50M
      const totalM = swapOut.match(/total\s*=\s*([0-9.]+)([MG])/i);
      const usedM = swapOut.match(/used\s*=\s*([0-9.]+)([MG])/i);
      if (totalM) {
        swapTotalBytes = Number(totalM[1]) * (totalM[2].toUpperCase() === 'G' ? 1024 ** 3 : 1024 ** 2);
      }
      if (usedM) {
        swapUsedBytes = Number(usedM[1]) * (usedM[2].toUpperCase() === 'G' ? 1024 ** 3 : 1024 ** 2);
      }
    } catch {
      // Ignore if restricted
    }
  } else if (platform === 'linux') {
    try {
      const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
      const parseKb = (key) => {
        const m = meminfo.match(new RegExp(`^${key}:\\s+(\\d+)\\s+kB`, 'mi'));
        return m ? Number(m[1]) * 1024 : null;
      };
      const avail = parseKb('MemAvailable');
      if (avail !== null) availableBytes = avail;
      const st = parseKb('SwapTotal');
      const sf = parseKb('SwapFree');
      if (st !== null && sf !== null) {
        swapTotalBytes = st;
        swapUsedBytes = Math.max(0, st - sf);
      }
    } catch {
      // Fallback to os.freemem()
    }
  } else if (platform === 'win32') {
    try {
      const psSwap = [
        '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8;',
        '$pf = Get-CimInstance Win32_PageFileUsage -ErrorAction SilentlyContinue | Measure-Object -Property AllocatedBaseSize,CurrentUsage -Sum;',
        '$alloc = 0; $used = 0;',
        'if ($pf) { foreach ($item in $pf) { if ($item.Property -eq "AllocatedBaseSize" -and $item.Sum) { $alloc = [int64]$item.Sum } elseif ($item.Property -eq "CurrentUsage" -and $item.Sum) { $used = [int64]$item.Sum } } };',
        '@{ swapTotalMiB = $alloc; swapUsedMiB = $used } | ConvertTo-Json -Compress',
      ].join(' ');
      const rawSwap = execSync(`powershell -NoProfile -Command "${psSwap.replace(/"/g, '\\"')}"`, {
        encoding: 'utf8',
        timeout: 2200,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      if (rawSwap) {
        const parsedSwap = JSON.parse(rawSwap);
        swapTotalBytes = Math.max(0, (Number(parsedSwap.swapTotalMiB) || 0) * 1024 * 1024);
        swapUsedBytes = Math.max(0, (Number(parsedSwap.swapUsedMiB) || 0) * 1024 * 1024);
      }
    } catch {
      // ignore if restricted
    }
  }

  const usedBytes = Math.max(0, totalBytes - availableBytes);
  const pressurePct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;

  return {
    totalBytes,
    usedBytes,
    availableBytes,
    compressedBytes,
    pressurePct,
    swapUsedBytes,
    swapTotalBytes,
  };
}

/**
 * Check workspace filesystem disk space headroom via fs.statfsSync.
 */
export function inspectDiskSpace(targetDir) {
  try {
    const stat = fs.statfsSync(targetDir);
    const blockSize = stat.bsize || 4096;
    const totalBytes = stat.blocks * blockSize;
    const freeBytes = stat.bavail * blockSize;
    const usedBytes = Math.max(0, totalBytes - freeBytes);
    const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
    return {
      totalBytes,
      freeBytes,
      usedBytes,
      usedPct,
    };
  } catch {
    return {
      totalBytes: 0,
      freeBytes: 0,
      usedBytes: 0,
      usedPct: 0,
    };
  }
}

/**
 * Scan running processes for runaway AI agents, duplicate MCP servers, hung LSPs, or zombie headless browsers.
 * Supports macOS, Linux, and Windows (`tasklist`).
 */
export function inspectAgentRelatedProcesses() {
  if (os.platform() === 'win32') {
    return inspectWindowsAgentProcesses();
  }

  let out = '';
  try {
    out = execSync('ps -axo pid,pcpu,rss,etime,command', {
      encoding: 'utf8',
      timeout: 2000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { totalCount: 0, totalRssBytes: 0, mcpCount: 0, runaway: [], topProcesses: [] };
  }

  const lines = out.trim().split(/\r?\n/).slice(1);
  const matched = [];
  let mcpCount = 0;

  for (const line of lines) {
    const m = line.trim().match(/^(\d+)\s+([0-9.]+)\s+(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]);
    if (pid === process.pid) continue;

    const cpuPct = Number(m[2]);
    const rssBytes = Number(m[3]) * 1024;
    const elapsed = m[4];
    const cmd = m[5];

    // Ignore our own ps invocation
    if (cmd.startsWith('ps -axo')) continue;

    const hit = AI_PROCESS_PATTERNS.find((p) => p.rx.test(cmd));
    if (!hit) continue;

    if (hit.label === 'MCP Server') mcpCount++;

    matched.push({
      pid,
      category: hit.label,
      cpuPct,
      rssBytes,
      elapsed,
      command: cmd.length > 90 ? `${cmd.slice(0, 87)}...` : cmd,
    });
  }

  matched.sort((a, b) => b.cpuPct - a.cpuPct || b.rssBytes - a.rssBytes);

  const totalRssBytes = matched.reduce((acc, p) => acc + p.rssBytes, 0);
  const runaway = matched.filter((p) => p.cpuPct >= 85 || p.rssBytes >= 2.5 * 1024 ** 3);

  return {
    totalCount: matched.length,
    totalRssBytes,
    mcpCount,
    runaway,
    topProcesses: matched.slice(0, 8),
  };
}

function inspectWindowsAgentProcesses() {
  let out = '';
  try {
    out = execSync('tasklist /FO CSV /NH', {
      encoding: 'utf8',
      timeout: 2500,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return { totalCount: 0, totalRssBytes: 0, mcpCount: 0, runaway: [], topProcesses: [] };
  }

  const winPatterns = [
    { label: 'Codex CLI', rx: /codex/i },
    { label: 'Claude Code', rx: /claude/i },
    { label: 'MCP Server', rx: /\bmcp\b/i },
    { label: 'Node / MCP / LSP', rx: /tsserver|pyright|pylance|rust-analyzer|omnisharp/i },
    { label: 'Unity / Shader Compiler', rx: /UnityShaderCompiler|Unity\.Licensing/i },
    { label: 'Headless Browser', rx: /chromedriver|playwright/i },
  ];

  const matched = [];
  for (const line of out.trim().split(/\r?\n/)) {
    const parts = line.split('","').map((s) => s.replace(/^"|"$/g, ''));
    if (parts.length < 5) continue;
    const [imageName, pidStr, , , memStr] = parts;
    const pid = Number(pidStr);
    if (!pid || pid === process.pid) continue;
    const hit = winPatterns.find((p) => p.rx.test(imageName));
    if (!hit) continue;
    const kb = Number(memStr.replace(/[^0-9]/g, '')) || 0;
    matched.push({
      pid,
      category: hit.label,
      cpuPct: 0,
      rssBytes: kb * 1024,
      elapsed: '-',
      command: imageName,
    });
  }
  matched.sort((a, b) => b.rssBytes - a.rssBytes);
  const totalRssBytes = matched.reduce((acc, p) => acc + p.rssBytes, 0);
  const runaway = matched.filter((p) => p.rssBytes >= 2.5 * 1024 ** 3);
  return {
    totalCount: matched.length,
    totalRssBytes,
    mcpCount: 0,
    runaway,
    topProcesses: matched.slice(0, 8),
  };
}

/**
 * Safely terminate an orphaned/runaway AI, MCP, LSP, or headless browser subprocess by PID.
 * Verifies against live process list first so arbitrary system/user PIDs can never be killed.
 */
export function terminateAgentProcess(pid) {
  const numericPid = Number(pid);
  if (!Number.isInteger(numericPid) || numericPid <= 1 || numericPid === process.pid) {
    throw new Error('Refusing to terminate invalid or protected PID.');
  }

  const current = inspectAgentRelatedProcesses();
  const target =
    current.topProcesses.find((p) => p.pid === numericPid) ||
    current.runaway.find((p) => p.pid === numericPid);

  if (!target) {
    throw new Error(`PID ${numericPid} is not an active AI/MCP/LSP process managed by agent-ctx-doctor.`);
  }

  process.kill(numericPid, 'SIGTERM');
  return {
    terminated: true,
    pid: numericPid,
    category: target.category,
    freedRssBytes: target.rssBytes,
  };
}

/**
 * Optional non-intrusive HTTPS HEAD latency probe to AI API gateways.
 */
export async function probeEndpointLatencies(timeoutMs = 2200) {
  const targets = [
    { name: 'OpenAI API', url: 'https://api.openai.com/v1/models' },
    { name: 'Anthropic API', url: 'https://api.anthropic.com/' },
    { name: 'GitHub', url: 'https://api.github.com/' },
  ];

  const results = await Promise.all(
    targets.map(
      (t) =>
        new Promise((resolve) => {
          const started = performance.now();
          const req = https.request(t.url, { method: 'HEAD', timeout: timeoutMs }, (res) => {
            res.resume();
            const latencyMs = Math.round(performance.now() - started);
            resolve({ name: t.name, reachable: true, statusCode: res.statusCode, latencyMs });
          });
          req.on('timeout', () => {
            req.destroy();
            resolve({ name: t.name, reachable: false, latencyMs: null, error: 'timeout' });
          });
          req.on('error', (err) => {
            resolve({ name: t.name, reachable: false, latencyMs: null, error: err.code || 'unreachable' });
          });
          req.end();
        })
    )
  );

  return results;
}

/**
 * Full Dimension 2 Analysis: Host Machine Real-Time Health (0-100)
 */
export async function analyzeHostHealth(targetDir, { checkNetwork = false, cpuSampleMs = 150 } = {}) {
  const [cpu, endpoints] = await Promise.all([
    sampleCpuUsage(cpuSampleMs),
    checkNetwork ? probeEndpointLatencies() : Promise.resolve([]),
  ]);

  const memory = inspectMemoryAndSwap();
  const disk = inspectDiskSpace(targetDir);
  const processes = inspectAgentRelatedProcesses();
  const uptimeHours = Number((os.uptime() / 3600).toFixed(1));
  const { gpu, thermals } = inspectGpuAndThermals();
  const ssd = inspectSsdHealth({
    disk,
    memory,
    uptimeHours,
    nandTempC: thermals.nandTempC,
  });
  if (thermals.nandTempC === null && typeof ssd.nandTempC === 'number') {
    thermals.nandTempC = ssd.nandTempC;
  }

  const findings = [];
  let score = 100;

  // CPU health evaluation
  if (cpu.activePct >= 90 || cpu.normalizedLoadPct >= 140) {
    score -= 22;
    findings.push({
      id: 'HOST_CPU_SATURATED',
      severity: 'critical',
      title: `Host CPU saturated (${cpu.activePct}% active, load ${cpu.load1} on ${cpu.cores} cores)`,
      detail: `Severe CPU contention causes agent tool timeouts, test runner flakiness, and thermal throttling.`,
      fixable: false,
    });
  } else if (cpu.activePct >= 72 || cpu.normalizedLoadPct >= 95) {
    score -= 10;
    findings.push({
      id: 'HOST_CPU_WARM',
      severity: 'warn',
      title: `Elevated CPU load (${cpu.activePct}% active, 1m load ${cpu.load1})`,
      detail: `Background builds or watchers are competing with local agent command execution.`,
      fixable: false,
    });
  }

  // Memory & Swap evaluation
  const swapGiB = memory.swapUsedBytes / 1024 ** 3;
  if (memory.pressurePct >= 90 || swapGiB >= 6) {
    score -= 25;
    findings.push({
      id: 'HOST_MEM_CRITICAL',
      severity: 'critical',
      title: `Severe memory pressure (${memory.pressurePct}% used, ${formatBytes(memory.availableBytes)} free, Swap ${formatBytes(memory.swapUsedBytes)})`,
      detail: `Heavy SSD swap thrashing stalls LSP indexing and makes coding agents time out mid-edit.`,
      fixable: false,
    });
  } else if (memory.pressurePct >= 80 || swapGiB >= 3) {
    score -= 10;
    findings.push({
      id: 'HOST_MEM_WARN',
      severity: 'warn',
      title: `High memory utilization (${memory.pressurePct}% used, Swap ${formatBytes(memory.swapUsedBytes)})`,
      detail: `Consider closing idle browser tabs or orphaned language servers to free RAM.`,
      fixable: false,
    });
  }

  // Disk headroom evaluation
  const freeGiB = disk.freeBytes / 1024 ** 3;
  if (disk.totalBytes > 0 && (freeGiB < 5 || disk.usedPct >= 95)) {
    score -= 22;
    findings.push({
      id: 'HOST_DISK_CRITICAL',
      severity: 'critical',
      title: `Critically low disk space (${formatBytes(disk.freeBytes)} remaining, ${disk.usedPct}% full)`,
      detail: `Low disk headroom causes sudden build cache corruption, Git write failures, and OS swap stalls.`,
      fixable: false,
    });
  } else if (disk.totalBytes > 0 && (freeGiB < 15 || disk.usedPct >= 88)) {
    score -= 8;
    findings.push({
      id: 'HOST_DISK_WARN',
      severity: 'warn',
      title: `Tight disk headroom (${formatBytes(disk.freeBytes)} free)`,
      detail: `Clean stale package/build caches soon to keep workspace I/O fast.`,
      fixable: false,
    });
  }

  // Runaway AI/LSP/MCP process evaluation
  if (processes.runaway.length > 0) {
    score -= 15;
    const desc = processes.runaway
      .slice(0, 2)
      .map((p) => `${p.category} [PID ${p.pid}: ${p.cpuPct}% CPU, ${formatBytes(p.rssBytes)}]`)
      .join('; ');
    findings.push({
      id: 'HOST_RUNAWAY_PROC',
      severity: 'warn',
      title: `Runaway AI / LSP / Headless process detected: ${desc}`,
      detail: `Hung language servers or zombie headless browsers drain battery and stall agent tool loops.`,
      fixable: false,
    });
  }

  if (processes.mcpCount > 12) {
    score -= 8;
    findings.push({
      id: 'HOST_MCP_SPRAWL',
      severity: 'warn',
      title: `${processes.mcpCount} concurrent MCP server processes running (${formatBytes(processes.totalRssBytes)} total AI tool RSS)`,
      detail: `Too many active MCP servers inflate tool schema tokens in every prompt AND consume host RAM.`,
      fixable: false,
    });
  }

  // Network latency evaluation (when requested)
  for (const ep of endpoints) {
    if (!ep.reachable) {
      score -= 12;
      findings.push({
        id: 'HOST_NET_UNREACHABLE',
        severity: 'warn',
        title: `${ep.name} endpoint unreachable (${ep.error})`,
        detail: `Network/proxy drops force agent streaming retries and corrupted tool-call states.`,
        fixable: false,
      });
    } else if (ep.latencyMs > 1200) {
      score -= 6;
      findings.push({
        id: 'HOST_NET_HIGH_LATENCY',
        severity: 'info',
        title: `High network latency to ${ep.name} (${ep.latencyMs} ms)`,
        detail: `High proxy jitter slows down multi-step agent tool turns.`,
        fixable: false,
      });
    }
  }

  // GPU & Thermal health evaluation
  if (thermals.throttled || (thermals.cpuTempC && thermals.cpuTempC >= 92)) {
    score -= 15;
    findings.push({
      id: 'HOST_THERMAL_THROTTLE',
      severity: 'critical',
      title: `CPU/SoC thermal throttling risk (${thermals.cpuTempC ? `${thermals.cpuTempC}°C` : thermals.thermalState})`,
      detail: `High die temperatures trigger OS clock throttling and slow down local builds, shaders, and agent tool execution.`,
      fixable: false,
    });
  } else if (thermals.cpuTempC && thermals.cpuTempC >= 82) {
    score -= 6;
    findings.push({
      id: 'HOST_THERMAL_WARM',
      severity: 'warn',
      title: `Elevated CPU temperature (${thermals.cpuTempC}°C)`,
      detail: `Sustained thermal load detected across CPU/GPU sensors.`,
      fixable: false,
    });
  }

  if (gpu.utilizationPct >= 88) {
    score -= 8;
    findings.push({
      id: 'HOST_GPU_SATURATED',
      severity: 'warn',
      title: `High GPU load (${gpu.utilizationPct}% on ${gpu.model})`,
      detail: `Active 3D viewport rendering or local GPU workloads are competing for unified memory bandwidth.`,
      fixable: false,
    });
  }

  // SSD Lifespan & Write-Amplification evaluation
  if (!ssd.smartHealthy || ssd.mediaErrors > 0) {
    score -= 30;
    findings.push({
      id: 'HOST_SSD_SMART_ERROR',
      severity: 'critical',
      title: `SSD hardware health alert (SMART: ${ssd.smartStatus}, Media Errors: ${ssd.mediaErrors})`,
      detail: `Back up critical repositories immediately—hardware storage errors were reported by the block driver.`,
      fixable: false,
    });
  } else if (ssd.swapAmplificationActive || ssd.dailyWriteGiB >= 300) {
    score -= 8;
    findings.push({
      id: 'HOST_SSD_WEAR_AMPLIFICATION',
      severity: 'warn',
      title: `Accelerated SSD lifespan wear (~${ssd.dailyWriteGiB} GiB/day written; ${formatBytes(ssd.sessionWriteBytes)} this boot)`,
      detail: `Heavy SSD Swap (${formatBytes(memory.swapUsedBytes)}) combined with ${disk.usedPct}% full disk triggers severe NAND write amplification. Rebooting and freeing 30+ GiB protects SSD longevity.`,
      fixable: false,
    });
  }

  score = Math.max(0, Math.min(100, score));

  return {
    score,
    platform: `${os.type()} ${os.release()} (${os.arch()})`,
    uptimeHours,
    cpu: {
      ...cpu,
      tempC: thermals.cpuTempC,
      thermalState: thermals.thermalState,
    },
    gpu,
    thermals,
    memory,
    disk,
    ssd,
    processes,
    endpoints,
    findings,
  };
}
