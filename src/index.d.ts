export const CODEX_AGENTS_HARD_LIMIT_BYTES: number;
export const INSTRUCTION_WARN_BYTES: number;

export interface DiagnosticFinding {
  id: string;
  severity: 'critical' | 'warn' | 'info';
  title: string;
  detail: string;
  fixable: boolean;
}

export function analyzeAgentHealth(rootDir: string, options?: { maxFiles?: number; sessionLogPath?: string | null }): {
  score: number;
  instructions: Record<string, unknown>;
  bloat: Record<string, unknown>;
  degradation: Record<string, unknown>;
  findings: DiagnosticFinding[];
};

export function analyzeHostHealth(targetDir: string, options?: { checkNetwork?: boolean; cpuSampleMs?: number }): Promise<{
  score: number;
  platform: string;
  uptimeHours: number;
  cpu: Record<string, unknown>;
  memory: Record<string, unknown>;
  disk: Record<string, unknown>;
  processes: Record<string, unknown>;
  endpoints: Array<Record<string, unknown>>;
  findings: DiagnosticFinding[];
}>;

export function runFullAutoHeal(rootDir: string, options?: { dryRun?: boolean; initAgents?: boolean; withHandoff?: boolean }): Record<string, unknown>;
export function generateCleanHandoff(rootDir: string, options?: { outputFile?: string; taskNote?: string }): Record<string, unknown>;
export function runLiveCanaryProbe(options?: { apiKey?: string; provider?: 'openai' | 'anthropic' | null; model?: string | null }): Promise<Record<string, unknown>>;
export function detectProjectStack(rootDir: string): { tags: string[]; isGameEngine: boolean; primaryEngine: string | null };
export function scanMarkdownStructure(lines: string[]): {
  hasUnclosedFence: boolean;
  unclosedFenceLine: number | null;
  headings: string[];
};
export function terminateAgentProcess(pid: number): { terminated: boolean; pid: number; category: string; freedRssBytes: number };
export function startGuiDashboard(options?: { dir?: string; port?: number; openBrowser?: boolean }): Promise<{
  url: string;
  port: number;
  csrfToken: string;
  close: () => Promise<void>;
}>;
export function startMcpServer(defaultWorkspaceDir?: string): void;

export function runGitGuardCheck(
  targetDir: string,
  options?: { maxBytes?: number; strict?: boolean }
): {
  passed: boolean;
  rootDir: string;
  checkedFiles: Array<{ file: string; bytes: number; lines: number; tokens: number; utilizationPct: number }>;
  maxBytes: number;
  strict: boolean;
  blocking: DiagnosticFinding[];
  warnings: DiagnosticFinding[];
  elapsedMs: number;
};

export function installGitGuardHook(
  targetDir: string,
  options?: { cliPath?: string | null; strict?: boolean }
): {
  installed: boolean;
  action: 'created' | 'updated' | 'appended';
  repoRoot: string;
  hookPath: string;
  strict: boolean;
};

export function uninstallGitGuardHook(targetDir: string): {
  uninstalled: boolean;
  reason?: string;
  repoRoot: string;
  hookPath: string;
  removedFile: boolean;
  preservedExistingHook?: boolean;
};

export function inspectGitGuardStatus(targetDir: string): {
  isGitRepo: boolean;
  installed: boolean;
  repoRoot: string;
  hookPath: string | null;
};

export interface DeveloperCacheEntry {
  id: string;
  label: string;
  labelZh: string;
  category: string;
  path: string;
  displayPath: string;
  sizeBytes: number;
  sizeFormatted: string;
  truncated: boolean;
  safetyNote: string;
  safetyNoteZh: string;
}

export function scanDeveloperCaches(options?: {
  workspaceDir?: string;
  homeDir?: string;
  platform?: string;
  minBytes?: number;
  preferNativeDu?: boolean;
  maxEntriesPerDir?: number;
}): {
  readOnly: boolean;
  scannedTargets: number;
  detectedCount: number;
  totalReclaimableBytes: number;
  totalReclaimableFormatted: string;
  elapsedMs: number;
  caches: DeveloperCacheEntry[];
};

export function revealCacheDirectory(
  targetPath: string,
  options?: { workspaceDir?: string; homeDir?: string; platform?: string; dryRun?: boolean }
): {
  revealed: boolean;
  path: string;
  displayPath: string;
};

export function renderMarkdownReport(
  rootDir: string,
  agent: Record<string, unknown>,
  host: Record<string, unknown>,
  options?: { homeDir?: string }
): string;
