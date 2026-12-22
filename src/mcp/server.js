import readline from 'node:readline';
import { analyzeAgentHealth } from '../analyzers/agent-health.js';
import { analyzeHostHealth } from '../analyzers/host-health.js';
import { scanDeveloperCaches } from '../analyzers/cache-radar.js';
import { runFullAutoHeal, generateCleanHandoff } from '../healers/auto-heal.js';
import { computeOverallHealth } from '../ui/reporter.js';

const SERVER_INFO = {
  name: 'agent-ctx-doctor',
  version: '0.5.1',
};

const TOOLS = [
  {
    name: 'check_dual_health',
    description:
      'Inspect both AI Agent Cognitive/Degradation Health (AGENTS.md 32KiB truncation, context bloat SNR, session thrashing loops) AND Host Machine Real-Time Health (CPU load, RAM/Swap pressure, disk headroom, runaway MCP/LSP processes). Call this whenever coding tasks feel slow, flaky, or confused.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to workspace directory (defaults to current working directory).',
        },
        checkNetwork: {
          type: 'boolean',
          description: 'Whether to probe HTTPS latency to AI API gateways.',
        },
      },
    },
  },
  {
    name: 'heal_workspace_context',
    description:
      'Automatically cure AI agent degradation ("context rot") in the workspace: creates/updates .codexignore and .claudeignore against token hogs, modularizes oversized >20KiB/32KiB AGENTS.md files safely with backup, and writes CONTEXT_HANDOFF.md.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to workspace directory.',
        },
        initAgentsMd: {
          type: 'boolean',
          description: 'Create a clean starter AGENTS.md if missing.',
        },
      },
    },
  },
  {
    name: 'create_fresh_handoff',
    description:
      'Generate a compact ~1,200-token CONTEXT_HANDOFF.md snapshot capturing git branch, recent commits, dirty files, commands, and clean directory map so the user can restart a fresh, non-degraded agent session seamlessly.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to workspace directory.',
        },
        taskNote: {
          type: 'string',
          description: 'Brief note on the current task objective to carry into the fresh session.',
        },
      },
    },
  },
  {
    name: 'scan_disk_caches',
    description:
      'Perform a 100% read-only scan of heavy developer, game-engine, and AI caches (Xcode DerivedData, Unity caches, npm/pnpm/pip, HuggingFace/Ollama, Playwright) to help reclaim SSD space and relieve NAND write amplification.',
    inputSchema: {
      type: 'object',
      properties: {
        workspacePath: {
          type: 'string',
          description: 'Absolute path to workspace directory.',
        },
      },
    },
  },
];

/**
 * Start a standard JSON-RPC 2.0 MCP Server over stdio.
 */
export function startMcpServer(defaultWorkspaceDir = process.cwd()) {
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false,
  });

  const send = (msg) => {
    process.stdout.write(`${JSON.stringify(msg)}\n`);
  };

  rl.on('line', async (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;

    let req;
    try {
      req = JSON.parse(trimmed);
    } catch {
      send({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      });
      return;
    }

    // Notifications have no id
    if (req.id === undefined) return;

    try {
      const result = await handleRpcMethod(req.method, req.params || {}, defaultWorkspaceDir);
      send({ jsonrpc: '2.0', id: req.id, result });
    } catch (err) {
      send({
        jsonrpc: '2.0',
        id: req.id,
        error: {
          code: err.code || -32603,
          message: err.message || 'Internal error',
        },
      });
    }
  });
}

export async function handleRpcMethod(method, params, defaultWorkspaceDir = process.cwd()) {
  switch (method) {
    case 'initialize':
      return {
        protocolVersion: params.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      };

    case 'ping':
      return {};

    case 'tools/list':
      return { tools: TOOLS };

    case 'tools/call': {
      const { name, arguments: args = {} } = params;
      const rootDir = args.workspacePath || defaultWorkspaceDir;

      if (name === 'check_dual_health') {
        const agent = analyzeAgentHealth(rootDir);
        const host = await analyzeHostHealth(rootDir, {
          checkNetwork: Boolean(args.checkNetwork),
          cpuSampleMs: 120,
        });
        const summary = computeOverallHealth(agent, host);
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({ summary, agent, host }, null, 2),
            },
          ],
        };
      }

      if (name === 'heal_workspace_context') {
        const healResult = runFullAutoHeal(rootDir, {
          initAgents: Boolean(args.initAgentsMd),
          withHandoff: true,
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(healResult, null, 2),
            },
          ],
        };
      }

      if (name === 'create_fresh_handoff') {
        const handoff = generateCleanHandoff(rootDir, {
          taskNote: args.taskNote || '',
        });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(handoff, null, 2),
            },
          ],
        };
      }

      if (name === 'scan_disk_caches') {
        const report = scanDeveloperCaches({ workspaceDir: rootDir });
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(report, null, 2),
            },
          ],
        };
      }

      const unknownErr = new Error(`Unknown tool: ${name}`);
      unknownErr.code = -32601;
      throw unknownErr;
    }

    default: {
      const notFound = new Error(`Method not found: ${method}`);
      notFound.code = -32601;
      throw notFound;
    }
  }
}
