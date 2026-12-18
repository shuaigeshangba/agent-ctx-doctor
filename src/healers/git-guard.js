import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  CODEX_AGENTS_HARD_LIMIT_BYTES,
  INSTRUCTION_WARN_BYTES,
  inspectInstructionFiles,
} from '../analyzers/agent-health.js';
import { formatBytes } from '../utils/format.js';

export const GUARD_HOOK_START = '# >>> agent-ctx-doctor pre-commit guard >>>';
export const GUARD_HOOK_END = '# <<< agent-ctx-doctor pre-commit guard <<<';

/**
 * Locate the Git repository root and hooks directory starting from startDir.
 * Supports both standard `.git/` directories and worktree/submodule `.git` pointer files.
 */
export function resolveGitHooksLocation(startDir) {
  let curr = path.resolve(startDir);
  while (true) {
    const dotGit = path.join(curr, '.git');
    if (fs.existsSync(dotGit)) {
      const stat = fs.statSync(dotGit);
      let gitDir = dotGit;
      if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, 'utf8').trim();
        const match = raw.match(/^gitdir:\s*(.+)$/i);
        if (match) {
          gitDir = path.resolve(curr, match[1].trim());
        }
      }
      // Respect custom core.hooksPath when configured inside .git/config if simple, else standard hooks/
      let hooksDir = path.join(gitDir, 'hooks');
      const configPath = path.join(gitDir, 'config');
      if (fs.existsSync(configPath)) {
        try {
          const cfg = fs.readFileSync(configPath, 'utf8');
          const hp = cfg.match(/^\s*hooksPath\s*=\s*(.+)$/m);
          if (hp && hp[1].trim()) {
            const cleaned = hp[1].trim().replace(/^["']|["']$/g, '');
            hooksDir = path.resolve(curr, cleaned);
          }
        } catch {
          // fallback to .git/hooks
        }
      }
      return {
        isGitRepo: true,
        repoRoot: curr,
        gitDir,
        hooksDir,
        preCommitPath: path.join(hooksDir, 'pre-commit'),
      };
    }

    const parent = path.dirname(curr);
    if (parent === curr) break;
    curr = parent;
  }

  return {
    isGitRepo: false,
    repoRoot: path.resolve(startDir),
    gitDir: null,
    hooksDir: null,
    preCommitPath: null,
  };
}

function findLineForCutoff(content, limitBytes) {
  const lines = content.split(/\r?\n/);
  let acc = 0;
  for (let i = 0; i < lines.length; i++) {
    acc += Buffer.byteLength(lines[i], 'utf8') + 1;
    if (acc > limitBytes) return i + 1;
  }
  return lines.length;
}

/**
 * Fast (<5ms) pre-commit guard check for instruction files (AGENTS.md, CLAUDE.md, etc.).
 * Blocks silent >32 KiB truncation cutoffs, contradictory rules, and unclosed Markdown code fences.
 */
export function runGitGuardCheck(
  targetDir,
  { maxBytes = CODEX_AGENTS_HARD_LIMIT_BYTES, strict = false } = {}
) {
  const t0 = performance.now();
  const gitInfo = resolveGitHooksLocation(targetDir);
  const rootDir = gitInfo.isGitRepo ? gitInfo.repoRoot : path.resolve(targetDir);

  const inspected = inspectInstructionFiles(rootDir);
  const blocking = [];
  const warnings = [];
  const seenTruncationFiles = new Set();

  for (const f of inspected.findings) {
    if (f.id === 'INST_MISSING') continue;

    if (f.id === 'INST_TRUNCATED') {
      const fileMatch = inspected.files.find((item) => f.title.startsWith(item.file));
      if (fileMatch) seenTruncationFiles.add(fileMatch.file);
      blocking.push(f);
    } else if (f.id === 'INST_CONTRADICTION' || f.id === 'INST_UNCLOSED_FENCE') {
      blocking.push(f);
    } else if (f.id === 'INST_BLOATED' && strict) {
      blocking.push(f);
    } else {
      warnings.push(f);
    }
  }

  // Enforce universal maxBytes ceiling (default 32 KiB) across all instruction files (including CLAUDE.md / GEMINI.md)
  for (const fileMeta of inspected.files) {
    const effectiveLimit = Math.min(fileMeta.hardLimit, maxBytes);
    if (fileMeta.bytes > effectiveLimit && !seenTruncationFiles.has(fileMeta.file)) {
      const fullPath = path.join(rootDir, fileMeta.file);
      const raw = fs.existsSync(fullPath) ? fs.readFileSync(fullPath, 'utf8') : '';
      const cutoffLine = raw ? findLineForCutoff(raw, effectiveLimit) : 1;
      blocking.push({
        id: 'INST_TRUNCATED',
        severity: 'critical',
        title: `${fileMeta.file} exceeds ${formatBytes(effectiveLimit)} guard cutoff (${formatBytes(fileMeta.bytes)})`,
        detail: `Lines ${cutoffLine}+ risk silent truncation or cross-agent rule amnesia when shared across Codex CLI / Claude Code.`,
        fixable: true,
      });
    } else if (
      strict &&
      fileMeta.bytes > INSTRUCTION_WARN_BYTES &&
      !blocking.some((b) => b.title.startsWith(fileMeta.file) && b.id === 'INST_BLOATED')
    ) {
      blocking.push({
        id: 'INST_BLOATED',
        severity: 'warn',
        title: `${fileMeta.file} exceeds strict ${formatBytes(INSTRUCTION_WARN_BYTES)} budget (${formatBytes(fileMeta.bytes)})`,
        detail: 'Strict guard mode blocks bloated monolithic instruction files.',
        fixable: true,
      });
    }
  }

  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  return {
    passed: blocking.length === 0,
    rootDir,
    checkedFiles: inspected.files.map((f) => ({
      file: f.file,
      bytes: f.bytes,
      lines: f.lines,
      tokens: f.tokens,
      utilizationPct: Math.round((f.bytes / Math.min(f.hardLimit, maxBytes)) * 100),
    })),
    maxBytes,
    strict,
    blocking,
    warnings,
    elapsedMs,
  };
}

function buildHookSnippet({ cliPath = null, strict = false } = {}) {
  const strictArg = strict ? ' --strict' : '';
  const nodeBinDir = path.dirname(process.execPath).replace(/\\/g, '/');
  const normalizedCli = cliPath ? path.resolve(cliPath).replace(/\\/g, '/') : '';

  const lines = [GUARD_HOOK_START];
  if (!nodeBinDir.includes(':')) {
    lines.push(`PATH="$PATH:${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin"`, 'export PATH');
  }

  lines.push(
    'if [ -f "./node_modules/agent-ctx-doctor/bin/cli.js" ] && command -v node >/dev/null 2>&1; then',
    `  node "./node_modules/agent-ctx-doctor/bin/cli.js" guard${strictArg}`
  );

  if (normalizedCli) {
    lines.push(
      `elif [ -f "${normalizedCli}" ] && command -v node >/dev/null 2>&1; then`,
      `  node "${normalizedCli}" guard${strictArg}`
    );
  }

  lines.push(
    'elif command -v agent-ctx-doctor >/dev/null 2>&1; then',
    `  agent-ctx-doctor guard${strictArg}`,
    'elif command -v npx >/dev/null 2>&1; then',
    `  npx --yes agent-ctx-doctor guard${strictArg}`,
    'fi',
    'ctx_doctor_guard_rc=$?',
    'if [ "$ctx_doctor_guard_rc" -ne 0 ]; then',
    '  exit "$ctx_doctor_guard_rc"',
    'fi',
    GUARD_HOOK_END
  );

  return lines.join('\n');
}

function stripGuardBlock(raw) {
  const escapedStart = GUARD_HOOK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const escapedEnd = GUARD_HOOK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const blockRx = new RegExp(`\\n?${escapedStart}[\\s\\S]*?${escapedEnd}\\n?`, 'g');
  return raw.replace(blockRx, '\n');
}

/**
 * Install or update the non-destructive `agent-ctx-doctor guard` block inside `.git/hooks/pre-commit`.
 */
export function installGitGuardHook(targetDir, { cliPath = null, strict = false } = {}) {
  const gitInfo = resolveGitHooksLocation(targetDir);
  if (!gitInfo.isGitRepo || !gitInfo.hooksDir || !gitInfo.preCommitPath) {
    throw new Error(`Not a Git repository: ${path.resolve(targetDir)} (run "git init" first)`);
  }

  fs.mkdirSync(gitInfo.hooksDir, { recursive: true });
  const snippet = buildHookSnippet({ cliPath, strict });
  const hookPath = gitInfo.preCommitPath;

  let action = 'created';
  let nextContent = `#!/bin/sh\n${snippet}\n`;

  if (fs.existsSync(hookPath)) {
    const existing = fs.readFileSync(hookPath, 'utf8');
    if (existing.includes(GUARD_HOOK_START) && existing.includes(GUARD_HOOK_END)) {
      const escapedStart = GUARD_HOOK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const escapedEnd = GUARD_HOOK_END.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const replaceRx = new RegExp(`${escapedStart}[\\s\\S]*?${escapedEnd}`);
      nextContent = `${existing.replace(replaceRx, snippet).trimEnd()}\n`;
      action = 'updated';
    } else {
      const trimmed = existing.trimEnd();
      const withShebang = trimmed.startsWith('#!') ? trimmed : `#!/bin/sh\n${trimmed}`;
      nextContent = `${withShebang}\n\n${snippet}\n`;
      action = 'appended';
    }
  }

  fs.writeFileSync(hookPath, nextContent, { encoding: 'utf8', mode: 0o755 });
  try {
    fs.chmodSync(hookPath, 0o755);
  } catch {
    // Windows filesystems may ignore POSIX chmod
  }

  return {
    installed: true,
    action,
    repoRoot: gitInfo.repoRoot,
    hookPath,
    strict,
  };
}

/**
 * Safely remove only the `agent-ctx-doctor guard` block from `.git/hooks/pre-commit`,
 * preserving any other existing user or Husky hook commands.
 */
export function uninstallGitGuardHook(targetDir) {
  const gitInfo = resolveGitHooksLocation(targetDir);
  if (!gitInfo.isGitRepo || !gitInfo.preCommitPath) {
    throw new Error(`Not a Git repository: ${path.resolve(targetDir)}`);
  }

  const hookPath = gitInfo.preCommitPath;
  if (!fs.existsSync(hookPath)) {
    return {
      uninstalled: false,
      reason: 'not_installed',
      repoRoot: gitInfo.repoRoot,
      hookPath,
      removedFile: false,
    };
  }

  const existing = fs.readFileSync(hookPath, 'utf8');
  if (!existing.includes(GUARD_HOOK_START)) {
    return {
      uninstalled: false,
      reason: 'not_installed',
      repoRoot: gitInfo.repoRoot,
      hookPath,
      removedFile: false,
    };
  }

  const remaining = stripGuardBlock(existing);
  const meaningfulLines = remaining
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^#!\/((usr\/)?bin\/(env\s+)?)?(sh|bash|zsh)$/.test(l));

  if (meaningfulLines.length === 0) {
    fs.rmSync(hookPath, { force: true });
    return {
      uninstalled: true,
      repoRoot: gitInfo.repoRoot,
      hookPath,
      removedFile: true,
      preservedExistingHook: false,
    };
  }

  fs.writeFileSync(hookPath, `${remaining.trimEnd()}\n`, { encoding: 'utf8', mode: 0o755 });
  return {
    uninstalled: true,
    repoRoot: gitInfo.repoRoot,
    hookPath,
    removedFile: false,
    preservedExistingHook: true,
  };
}

/**
 * Inspect whether the Git pre-commit guard hook is currently installed.
 */
export function inspectGitGuardStatus(targetDir) {
  const gitInfo = resolveGitHooksLocation(targetDir);
  if (!gitInfo.isGitRepo || !gitInfo.preCommitPath) {
    return {
      isGitRepo: false,
      installed: false,
      repoRoot: path.resolve(targetDir),
      hookPath: null,
    };
  }
  const installed =
    fs.existsSync(gitInfo.preCommitPath) &&
    fs.readFileSync(gitInfo.preCommitPath, 'utf8').includes(GUARD_HOOK_START);

  return {
    isGitRepo: true,
    installed,
    repoRoot: gitInfo.repoRoot,
    hookPath: gitInfo.preCommitPath,
  };
}
