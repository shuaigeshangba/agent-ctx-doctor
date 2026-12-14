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
export function startMcpServer(defaultWorkspaceDir?: string): void;
