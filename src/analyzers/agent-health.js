import fs from 'node:fs';
import path from 'node:path';
import {
  estimateTokensFromBytes,
  estimateTokensFromText,
  formatBytes,
} from '../utils/format.js';

/**
 * OpenAI Codex CLI silently truncates AGENTS.md at 32 KiB (32,768 bytes).
 * Rules past ~24 KiB also suffer severe "Lost-in-the-Middle" attention decay.
 */
export const CODEX_AGENTS_HARD_LIMIT_BYTES = 32 * 1024; // 32,768 B
export const INSTRUCTION_WARN_BYTES = 20 * 1024; // 20,480 B

const INSTRUCTION_CANDIDATES = [
  { file: 'AGENTS.md', agent: 'OpenAI Codex / Universal', hardLimit: CODEX_AGENTS_HARD_LIMIT_BYTES },
  { file: 'AGENTS.override.md', agent: 'OpenAI Codex Override', hardLimit: CODEX_AGENTS_HARD_LIMIT_BYTES },
  { file: 'CLAUDE.md', agent: 'Claude Code', hardLimit: 48 * 1024 },
  { file: '.cursorrules', agent: 'Cursor', hardLimit: 40 * 1024 },
  { file: '.windsurfrules', agent: 'Windsurf', hardLimit: 40 * 1024 },
  { file: 'GEMINI.md', agent: 'Gemini CLI', hardLimit: 48 * 1024 },
  { file: '.github/copilot-instructions.md', agent: 'GitHub Copilot', hardLimit: 32 * 1024 },
];

function discoverInstructionCandidates(rootDir) {
  const candidates = [...INSTRUCTION_CANDIDATES];
  const cursorRulesDir = path.join(rootDir, '.cursor', 'rules');
  try {
    if (fs.existsSync(cursorRulesDir) && fs.statSync(cursorRulesDir).isDirectory()) {
      const ruleEntries = fs
        .readdirSync(cursorRulesDir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.(mdc|md)$/i.test(entry.name))
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 25);
      for (const entry of ruleEntries) {
        candidates.push({
          file: `.cursor/rules/${entry.name}`,
          agent: 'Cursor Project Rule',
          hardLimit: 40 * 1024,
        });
      }
    }
  } catch {
    // ignore unreadable .cursor/rules
  }
  return candidates;
}

const ALWAYS_SKIP_DIRS = new Set([
  '.git',
  '.hg',
  '.svn',
]);

const KNOWN_HEAVY_ARTIFACT_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  'out',
  '.next',
  '.nuxt',
  '.turbo',
  'coverage',
  'target',
  'vendor',
  '__pycache__',
  '.venv',
  'venv',
  'Library',            // Unity massive cache
  'Temp',               // Unity temp
  'Obj',                // Unity/C# build
  'Logs',               // Game/App logs
  'UserSettings',       // Unity user settings cache
  'MemoryCaptures',     // Unity profiler captures
  'Recordings',         // Unity recorder output
  'Builds',             // Game build output
  '.godot',             // Godot 4 imported cache
  '.import',            // Godot 3 imported cache
  'Intermediate',       // Unreal Engine build cache
  'Saved',              // Unreal Engine autosaves/logs
  'DerivedDataCache',   // Unreal Engine DDC
  'Binaries',           // Unreal Engine binaries
  'DerivedData',        // Xcode
  'Pods',
]);

const NOISE_EXTENSIONS = new Set([
  '.lock',
  '.log',
  '.map',
  '.min.js',
  '.min.css',
  '.bundle.js',
  '.wasm',
  '.sqlite',
  '.db',
  '.bin',
  '.onnx',
  '.safetensors',
  '.pt',
  '.zip',
  '.tar',
  '.gz',
  '.tgz',
  '.mp4',
  '.mov',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.psd',
  '.fbx',
  '.glb',
  '.blend',
  '.unitypackage',
  '.pck',
  '.uasset',
  '.umap',
  '.tga',
  '.exr',
  '.wav',
  '.ogg',
  '.mp3',
]);

const CODE_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx',
  '.py', '.rs', '.go', '.java', '.kt', '.cs', '.cpp', '.c', '.h', '.hpp',
  '.swift', '.rb', '.php', '.vue', '.svelte', '.sh', '.sql', '.graphql',
  '.gd', '.shader', '.hlsl', '.glsl',
  '.toml', '.yaml', '.yml', '.md',
]);

/**
 * Detect workspace technology & game engine stack (Unity, Godot, Unreal, Node, Python, Rust, etc.).
 */
export function detectProjectStack(rootDir) {
  const tags = [];
  let isGameEngine = false;
  let primaryEngine = null;

  const hasUnity =
    fs.existsSync(path.join(rootDir, 'ProjectSettings', 'ProjectVersion.txt')) ||
    (fs.existsSync(path.join(rootDir, 'Assets')) && fs.existsSync(path.join(rootDir, 'Packages', 'manifest.json')));
  if (hasUnity) {
    tags.push('Unity Engine');
    isGameEngine = true;
    primaryEngine = 'Unity';
  }

  if (fs.existsSync(path.join(rootDir, 'project.godot'))) {
    tags.push('Godot Engine');
    isGameEngine = true;
    primaryEngine = primaryEngine || 'Godot';
  }

  try {
    const rootEntries = fs.readdirSync(rootDir);
    if (rootEntries.some((f) => f.toLowerCase().endsWith('.uproject'))) {
      tags.push('Unreal Engine');
      isGameEngine = true;
      primaryEngine = primaryEngine || 'Unreal';
    }
  } catch {
    // ignore
  }

  if (fs.existsSync(path.join(rootDir, 'package.json'))) tags.push('Node.js / JS');
  if (fs.existsSync(path.join(rootDir, 'tsconfig.json'))) tags.push('TypeScript');
  if (fs.existsSync(path.join(rootDir, 'Cargo.toml'))) tags.push('Rust');
  if (fs.existsSync(path.join(rootDir, 'pyproject.toml')) || fs.existsSync(path.join(rootDir, 'requirements.txt'))) {
    tags.push('Python');
  }
  if (fs.existsSync(path.join(rootDir, 'go.mod'))) tags.push('Go');

  return {
    tags: tags.length > 0 ? tags : ['Generic Workspace'],
    isGameEngine,
    primaryEngine,
  };
}

const CONTRADICTION_RULES = [
  {
    name: 'Package Manager Conflict',
    patterns: [
      /\b(always use|must use|only use)\s+pnpm\b/i,
      /\b(always use|must use|only use)\s+(npm|yarn|bun)\b/i,
    ],
    detail: 'Conflicting strict package manager directives detected in instruction file.',
  },
  {
    name: 'Mocking Strategy Conflict',
    patterns: [
      /\b(never|do not|don't)\s+(use\s+)?mock/i,
      /\b(always|must)\s+mock\b/i,
    ],
    detail: 'Contradictory mocking rules ("never mock" vs "always mock") confuse model planning.',
  },
  {
    name: 'TypeScript Strictness Conflict',
    patterns: [
      /\bnever\s+use\s+any\b/i,
      /\buse\s+any\s+(for|when|to)\b/i,
    ],
    detail: 'Conflicting rules around TypeScript `any` usage.',
  },
];

/**
 * Simple .gitignore / .codexignore / .claudeignore matcher for top-level & wildcard patterns.
 */
function loadIgnoreMatchers(rootDir, filename) {
  const fullPath = path.join(rootDir, filename);
  if (!fs.existsSync(fullPath)) return { exists: false, patterns: [], matches: () => false };

  const raw = fs.readFileSync(fullPath, 'utf8');
  const lines = raw
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith('#') && !l.startsWith('!'));

  const regexes = [];
  for (const pat of lines) {
    const clean = pat.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!clean) continue;
    const escaped = clean
      .replace(/[.+^${}()|[\]\\]/g, '\\$&')
      .replace(/\*\*/g, '.*')
      .replace(/\*/g, '[^/]*');
    regexes.push(new RegExp(`(^|/)${escaped}($|/)`));
  }

  return {
    exists: true,
    patterns: lines,
    matches: (relPath) => {
      const normalized = relPath.split(path.sep).join('/');
      return regexes.some((rx) => rx.test(normalized));
    },
  };
}

/**
 * Find the exact 1-based line number where byte budget overflows limitBytes.
 */
function findTruncationLine(content, limitBytes) {
  const lines = content.split(/\r?\n/);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    acc += Buffer.byteLength(lines[i], 'utf8') + 1;
    if (acc > limitBytes) return i + 1;
  }
  return lines.length;
}

/**
 * Parse CommonMark fenced code blocks (backticks ```+ or tildes ~~~+) so nested
 * fences (e.g. ````markdown wrapping ``` examples) and `#` shell comments inside
 * code blocks do not trigger false unclosed-fence or duplicate-heading warnings.
 */
export function scanMarkdownStructure(lines) {
  let openChar = null;
  let openLen = 0;
  let openLine = null;
  const headings = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx];
    if (openChar === null) {
      const openMatch = line.match(/^[ ]{0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const fence = openMatch[1];
        const info = openMatch[2] || '';
        if (fence[0] === '`' && info.includes('`')) continue;
        openChar = fence[0];
        openLen = fence.length;
        openLine = idx + 1;
        continue;
      }
      if (/^#{1,3}\s+/.test(line)) {
        headings.push(line.replace(/^#{1,3}\s+/, '').trim().toLowerCase());
      }
    } else {
      const closeRx = new RegExp(`^[ ]{0,3}${openChar}{${openLen},}[ \\t]*$`);
      if (closeRx.test(line)) {
        openChar = null;
        openLen = 0;
        openLine = null;
      }
    }
  }

  return {
    hasUnclosedFence: openChar !== null,
    unclosedFenceLine: openLine,
    headings,
  };
}

/**
 * Analyze instruction files for truncation, unclosed code fences, duplicate headings, and contradictions.
 */
export function inspectInstructionFiles(rootDir) {
  const files = [];
  const findings = [];

  for (const item of discoverInstructionCandidates(rootDir)) {
    const fullPath = path.join(rootDir, item.file);
    if (!fs.existsSync(fullPath)) continue;
    const stat = fs.statSync(fullPath);
    if (!stat.isFile()) continue;

    const content = fs.readFileSync(fullPath, 'utf8');
    const bytes = Buffer.byteLength(content, 'utf8');
    const tokens = estimateTokensFromText(content);
    const lines = content.split(/\r?\n/);

    // CommonMark-aware fence and heading scan (ignores `#` comments and shorter inner fences inside code blocks)
    const { hasUnclosedFence, unclosedFenceLine, headings } = scanMarkdownStructure(lines);
    const seenHeadings = new Set();
    const duplicateHeadings = [];
    for (const h of headings) {
      if (seenHeadings.has(h)) duplicateHeadings.push(h);
      seenHeadings.add(h);
    }

    // Check contradictory rules
    const contradictions = [];
    for (const rule of CONTRADICTION_RULES) {
      if (rule.patterns.every((rx) => rx.test(content))) {
        contradictions.push(rule);
      }
    }

    let truncationLine = null;
    if (bytes > item.hardLimit) {
      truncationLine = findTruncationLine(content, item.hardLimit);
      findings.push({
        id: 'INST_TRUNCATED',
        severity: 'critical',
        title: `${item.file} exceeds ${formatBytes(item.hardLimit)} silent truncation limit (${formatBytes(bytes)})`,
        detail: `Everything from line ${truncationLine} onward (~${lines.length - truncationLine + 1} lines) is silently dropped or ignored by ${item.agent}, causing sudden rule amnesia ("degradation").`,
        fixable: true,
      });
    } else if (bytes > INSTRUCTION_WARN_BYTES) {
      findings.push({
        id: 'INST_BLOATED',
        severity: 'warn',
        title: `${item.file} is heavy (${formatBytes(bytes)} / ~${tokens.toLocaleString()} tokens)`,
        detail: `Large monolithic instruction files suffer "Lost-in-the-Middle" attention decay and burn context budget on every turn.`,
        fixable: true,
      });
    }

    if (hasUnclosedFence) {
      findings.push({
        id: 'INST_UNCLOSED_FENCE',
        severity: 'warn',
        title: `${item.file} contains an unclosed Markdown code fence (opened at line ${unclosedFenceLine})`,
        detail: `Unclosed fences make coding agents misinterpret active instructions as passive code literals.`,
        fixable: false,
      });
    }

    if (duplicateHeadings.length > 0) {
      findings.push({
        id: 'INST_DUP_HEADINGS',
        severity: 'info',
        title: `${item.file} has duplicate section headings (${duplicateHeadings.slice(0, 2).join(', ')})`,
        detail: `Fragmented duplicate sections dilute instruction priority.`,
        fixable: true,
      });
    }

    for (const c of contradictions) {
      findings.push({
        id: 'INST_CONTRADICTION',
        severity: 'critical',
        title: `${item.file}: ${c.name}`,
        detail: c.detail,
        fixable: false,
      });
    }

    files.push({
      file: item.file,
      agent: item.agent,
      bytes,
      tokens,
      lines: lines.length,
      hardLimit: item.hardLimit,
      utilizationPct: Math.round((bytes / item.hardLimit) * 100),
      truncationLine,
      hasUnclosedFence,
      contradictions: contradictions.map((c) => c.name),
    });
  }

  if (files.length === 0) {
    findings.push({
      id: 'INST_MISSING',
      severity: 'info',
      title: 'No AGENTS.md or CLAUDE.md instruction anchor found',
      detail: 'Without a concise AGENTS.md (< 8 KiB), agents waste turns rediscovering build/test commands and architecture constraints.',
      fixable: true,
    });
  }

  return { files, findings };
}

/**
 * Scan workspace for context bloat, unignored heavy directories, and Signal-to-Noise Ratio (SNR).
 */
export function scanWorkspaceContextBloat(rootDir, { maxFiles = 6000 } = {}) {
  const projectStack = detectProjectStack(rootDir);
  const gitignore = loadIgnoreMatchers(rootDir, '.gitignore');
  const codexignore = loadIgnoreMatchers(rootDir, '.codexignore');
  const claudeignore = loadIgnoreMatchers(rootDir, '.claudeignore');

  const isIgnoredByAgent = (relPath) =>
    gitignore.matches(relPath) || codexignore.matches(relPath) || claudeignore.matches(relPath);

  let signalBytes = 0;
  let noiseBytes = 0;
  let scannedFiles = 0;
  let unshieldedMetaCount = 0;
  let unshieldedMetaBytes = 0;
  const exposedHeavyDirs = [];
  const topTokenHogs = [];

  function walk(currentDir, depth = 0) {
    if (scannedFiles >= maxFiles || depth > 8) return;
    let entries;
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (scannedFiles >= maxFiles) break;
      if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;

      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(rootDir, fullPath);

      if (isIgnoredByAgent(relPath)) continue;

      if (entry.isDirectory()) {
        if (KNOWN_HEAVY_ARTIFACT_DIRS.has(entry.name)) {
          // Sample size of exposed heavy dir quickly without deep full crawl
          const dirBytes = quickDirBytes(fullPath, 400);
          noiseBytes += dirBytes;
          exposedHeavyDirs.push({
            dir: relPath,
            bytes: dirBytes,
            estTokens: estimateTokensFromBytes(dirBytes),
          });
          continue;
        }
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        scannedFiles++;
        let stat;
        try {
          stat = fs.statSync(fullPath);
        } catch {
          continue;
        }
        const bytes = stat.size;
        const ext = getCompoundExt(entry.name);
        if (ext === '.meta') {
          unshieldedMetaCount++;
          unshieldedMetaBytes += bytes;
          noiseBytes += bytes;
          continue;
        }
        const isEngineSerializedScene =
          (ext === '.unity' || ext === '.prefab' || ext === '.asset' || ext === '.tscn' || ext === '.tres') &&
          bytes > 96 * 1024;
        const isLockOrGenerated =
          entry.name === 'package-lock.json' ||
          entry.name === 'pnpm-lock.yaml' ||
          entry.name === 'yarn.lock' ||
          entry.name === 'Cargo.lock' ||
          entry.name === 'poetry.lock' ||
          isEngineSerializedScene ||
          NOISE_EXTENSIONS.has(ext);

        if (isLockOrGenerated || bytes > 256 * 1024) {
          noiseBytes += bytes;
          if (bytes >= 48 * 1024) {
            topTokenHogs.push({
              path: relPath,
              bytes,
              estTokens: estimateTokensFromBytes(bytes),
              reason: isLockOrGenerated ? 'Generated/Lock/Binary noise' : 'Oversized file (>256 KiB)',
            });
          }
        } else if (CODE_EXTENSIONS.has(ext) || bytes < 128 * 1024) {
          signalBytes += bytes;
        } else {
          noiseBytes += bytes;
        }
      }
    }
  }

  walk(rootDir, 0);

  topTokenHogs.sort((a, b) => b.bytes - a.bytes);
  exposedHeavyDirs.sort((a, b) => b.bytes - a.bytes);

  const totalBytes = signalBytes + noiseBytes;
  const snrPct = totalBytes === 0 ? 100 : Math.round((signalBytes / totalBytes) * 100);

  const findings = [];
  if (exposedHeavyDirs.length > 0) {
    const names = exposedHeavyDirs.slice(0, 4).map((d) => `${d.dir}/ (${formatBytes(d.bytes)})`).join(', ');
    findings.push({
      id: 'CTX_EXPOSED_ARTIFACTS',
      severity: 'critical',
      title: `Unignored build/cache directories pollute agent search (${names})`,
      detail: `Agents indexing or grepping across unignored artifact directories suffer massive context pollution and hallucinate stale build outputs.`,
      fixable: true,
    });
  }

  if (topTokenHogs.length > 0 && topTokenHogs[0].bytes > 150 * 1024) {
    const topNames = topTokenHogs
      .slice(0, 3)
      .map((f) => `${f.path} (~${f.estTokens.toLocaleString()} tok)`)
      .join(', ');
    findings.push({
      id: 'CTX_TOKEN_HOGS',
      severity: snrPct < 55 ? 'critical' : 'warn',
      title: `High-noise files exposed to agent context: ${topNames}`,
      detail: `A single accidental read of lockfiles or minified bundles burns tens of thousands of tokens and triggers mid-session degradation.`,
      fixable: true,
    });
  }

  if (!codexignore.exists && !claudeignore.exists && (exposedHeavyDirs.length > 0 || topTokenHogs.length > 0)) {
    findings.push({
      id: 'CTX_NO_AGENT_IGNORE',
      severity: 'warn',
      title: 'Missing .codexignore / .claudeignore context shield',
      detail: 'Lockfiles and large data fixtures belong in Git, so .gitignore will not block them—use .codexignore and .claudeignore to shield agent context.',
      fixable: true,
    });
  }

  if (projectStack.isGameEngine && !codexignore.exists && !claudeignore.exists) {
    findings.push({
      id: 'CTX_GAME_ENGINE_HAZARD',
      severity: 'warn',
      title: `${projectStack.primaryEngine} game project lacks binary/cache AI context shields (.codexignore / .claudeignore)`,
      detail: `Shielding binary textures/audio/meshes and engine caches protects token quota while keeping .cs, .meta GUIDs, and scene references searchable.`,
      fixable: true,
    });
  }

  const signalTokens = estimateTokensFromBytes(signalBytes);
  const noiseTokens = estimateTokensFromBytes(noiseBytes);
  // Estimate wasted tokens over a 20-turn coding session when ~18% of unshielded noise gets pulled into search/grep/read context per turn
  const wastedTokensPer20Turns = Math.round(noiseTokens * 0.18 * 20);
  // Standard flagship coding agent input rate benchmark (~$2.50 / 1M input tokens)
  const estWastedUsdPer20Turns = Number(((wastedTokensPer20Turns / 1_000_000) * 2.5).toFixed(2));

  return {
    projectStack,
    scannedFiles,
    signalBytes,
    noiseBytes,
    signalTokens,
    noiseTokens,
    snrPct,
    unshieldedMetaCount,
    unshieldedMetaBytes,
    tokenBurnEstimate: {
      wastedTokensPer20Turns,
      estWastedUsdPer20Turns,
    },
    hasCodexIgnore: codexignore.exists,
    hasClaudeIgnore: claudeignore.exists,
    exposedHeavyDirs: exposedHeavyDirs.slice(0, 6),
    topTokenHogs: topTokenHogs.slice(0, 6),
    findings,
  };
}

/**
 * Inspect agent configs and optional session transcripts for "Degradation / Dumb-Down" signals:
 * 1. Low reasoning effort / downgraded model settings in workspace agent configs
 * 2. Session context saturation (>64k / >120k tokens)
 * 3. Repeated tool/edit error loops ("thrashing")
 * 4. Instruction amnesia / apology loops
 */
export function detectDegradationSignals(rootDir, { sessionLogPath = null } = {}) {
  const findings = [];
  const signals = {
    configDowngrades: [],
    loopDetected: false,
    repeatedErrorCount: 0,
    apologySpiralCount: 0,
    estimatedSessionTokens: 0,
    degradationRiskLevel: 'LOW', // LOW | MODERATE | HIGH | SEVERE
  };

  // 1. Check workspace-level agent config files (.codex/config.toml, .codex.json, .claude/settings.json)
  const configCandidates = [
    path.join(rootDir, '.codex', 'config.toml'),
    path.join(rootDir, 'codex.toml'),
    path.join(rootDir, '.claude', 'settings.json'),
    path.join(rootDir, '.claude', 'settings.local.json'),
  ];

  for (const cfgPath of configCandidates) {
    if (!fs.existsSync(cfgPath)) continue;
    let raw = '';
    try {
      raw = fs.readFileSync(cfgPath, 'utf8');
    } catch {
      continue;
    }
    const rel = path.relative(rootDir, cfgPath);

    if (/reasoning[_-]?effort\s*[:=]\s*["']?(low|minimal)["']?/i.test(raw)) {
      signals.configDowngrades.push(`${rel}: reasoning_effort set to low/minimal`);
      findings.push({
        id: 'DEG_LOW_REASONING_EFFORT',
        severity: 'critical',
        title: `Reasoning effort downgraded to "low/minimal" in ${rel}`,
        detail: `Low reasoning effort severely reduces multi-file planning accuracy and feels like sudden model "dumb-down". Switch to medium or high for complex tasks.`,
        fixable: false,
      });
    }

    const tempMatch = raw.match(/temperature\s*[:=]\s*([0-9.]+)/i);
    if (tempMatch && Number(tempMatch[1]) > 0.75) {
      signals.configDowngrades.push(`${rel}: high temperature (${tempMatch[1]})`);
      findings.push({
        id: 'DEG_HIGH_TEMP',
        severity: 'warn',
        title: `High sampling temperature (${tempMatch[1]}) in ${rel}`,
        detail: `Temperatures above 0.75 increase syntax hallucinations and inconsistent tool calls in coding agents.`,
        fixable: false,
      });
    }
  }

  // 2. Analyze session transcript/log if provided or auto-discovered in workspace (.agent-session.log / codex-session.jsonl)
  const resolvedLog =
    sessionLogPath ||
    [
      path.join(rootDir, '.codex-session.log'),
      path.join(rootDir, 'session.jsonl'),
      path.join(rootDir, '.agent-ctx-session.log'),
    ].find((p) => fs.existsSync(p));

  if (resolvedLog && fs.existsSync(resolvedLog)) {
    try {
      const logContent = fs.readFileSync(resolvedLog, 'utf8');
      signals.estimatedSessionTokens = estimateTokensFromText(logContent);

      // Detect apology / confusion spirals ("You're right, I apologize", "Let me try again", etc.)
      const apologyMatches =
        logContent.match(
          /\b(you(?:'re| are) absolutely right|i apologize for the (?:confusion|mistake|oversight)|my apologies, let me fix|sorry about that, let's try again)\b/gi
        ) || [];
      signals.apologySpiralCount = apologyMatches.length;

      // Detect repeated identical error signatures (Edit/Test thrashing loop)
      const errorLines = logContent
        .split(/\r?\n/)
        .filter((l) => /\b(error|exception|failed|syntaxerror|typeerror|command failed)\b/i.test(l))
        .map((l) => l.replace(/\d+/g, '#').trim().slice(0, 120));

      const freq = new Map();
      for (const err of errorLines) {
        if (err.length < 15) continue;
        freq.set(err, (freq.get(err) || 0) + 1);
      }
      let maxRepeat = 0;
      for (const count of freq.values()) {
        if (count > maxRepeat) maxRepeat = count;
      }
      signals.repeatedErrorCount = maxRepeat;
      signals.loopDetected = maxRepeat >= 3 || signals.apologySpiralCount >= 4;

      if (signals.estimatedSessionTokens > 100_000) {
        findings.push({
          id: 'DEG_CONTEXT_ROT',
          severity: 'critical',
          title: `Severe Session Context Rot (~${signals.estimatedSessionTokens.toLocaleString()} tokens accumulated)`,
          detail: `Beyond ~100k tokens of mixed tool outputs and failed diffs, transformer attention degrades sharply. Run \`agent-ctx-doctor handoff\` to start a clean session with zero amnesia.`,
          fixable: true,
        });
      } else if (signals.estimatedSessionTokens > 55_000) {
        findings.push({
          id: 'DEG_CONTEXT_WARM',
          severity: 'warn',
          title: `Session context approaching attention decay threshold (~${signals.estimatedSessionTokens.toLocaleString()} tokens)`,
          detail: `Compact your session or generate a clean handoff snapshot before starting the next feature.`,
          fixable: true,
        });
      }

      if (signals.loopDetected) {
        findings.push({
          id: 'DEG_THRASHING_LOOP',
          severity: 'critical',
          title: `Agent Thrashing / "Dumb-Down" Loop Detected (${maxRepeat}x repeated error, ${signals.apologySpiralCount}x apology spiral)`,
          detail: `Failed attempts sitting in history poison subsequent reasoning steps. Stop prompting in-place—generate a clean handoff anchor and reset the session.`,
          fixable: true,
        });
      }
    } catch {
      // Ignore unreadable session log
    }
  }

  const critCount = findings.filter((f) => f.severity === 'critical').length;
  const warnCount = findings.filter((f) => f.severity === 'warn').length;
  if (critCount >= 2 || signals.loopDetected) signals.degradationRiskLevel = 'SEVERE';
  else if (critCount === 1) signals.degradationRiskLevel = 'HIGH';
  else if (warnCount >= 1) signals.degradationRiskLevel = 'MODERATE';

  return { signals, findings };
}

/**
 * Full Dimension 1 Analysis: Agent Cognitive & Anti-Degradation Health (0-100)
 */
export function analyzeAgentHealth(rootDir, options = {}) {
  const instructions = inspectInstructionFiles(rootDir);
  const bloat = scanWorkspaceContextBloat(rootDir, options);
  const degradation = detectDegradationSignals(rootDir, options);

  const allFindings = [
    ...instructions.findings,
    ...bloat.findings,
    ...degradation.findings,
  ];

  let score = 100;
  for (const f of allFindings) {
    if (f.severity === 'critical') score -= 22;
    else if (f.severity === 'warn') score -= 10;
    else if (f.severity === 'info') score -= 3;
  }

  // Factor SNR directly if noisy
  if (bloat.snrPct < 75) {
    score -= Math.round((75 - bloat.snrPct) * 0.35);
  }

  score = Math.max(0, Math.min(100, score));

  return {
    score,
    instructions,
    bloat,
    degradation,
    findings: allFindings,
  };
}

function quickDirBytes(dirPath, maxEntries = 300) {
  let total = 0;
  let seen = 0;
  function step(p, depth) {
    if (seen >= maxEntries || depth > 4) return;
    let list;
    try {
      list = fs.readdirSync(p, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of list) {
      if (seen >= maxEntries) break;
      seen++;
      const fp = path.join(p, item.name);
      if (item.isDirectory()) {
        step(fp, depth + 1);
      } else if (item.isFile()) {
        try {
          total += fs.statSync(fp).size;
        } catch {
          // ignore
        }
      }
    }
  }
  step(dirPath, 0);
  return total;
}

function getCompoundExt(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith('.min.js')) return '.min.js';
  if (lower.endsWith('.min.css')) return '.min.css';
  if (lower.endsWith('.bundle.js')) return '.bundle.js';
  return path.extname(lower);
}
