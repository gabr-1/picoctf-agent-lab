import type {
  ArchitectureOverviewResponse,
  OpenCodeHealthStatus,
  OrchestratorArchitectureTelemetry,
  SystemConfigurationReport,
  TerminalDriverKind,
} from '../../shared/types.js';
import type { SandboxPolicy } from '../interfaces/terminal.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { DEFAULT_TERMINAL_RESOURCE_LIMITS } from '../terminal/SandboxTerminalService.js';

export function buildDefaultSandboxPolicy(
  workspacesRoot: string,
  activeDriver: TerminalDriverKind = 'preview-sandbox'
): SandboxPolicy {
  return {
    stageStatus: 'manual_sandbox_active',
    activeDriver,
    workspaceIsolated: true,
    networkRestricted: true,
    networkMode: 'offline',
    requireUserApprovalForAI: true,
    maxCommandTimeoutMs: DEFAULT_TERMINAL_RESOURCE_LIMITS.maxCommandTimeoutMs,
    maxOutputBytes: DEFAULT_TERMINAL_RESOURCE_LIMITS.maxOutputBytes,
    commandExecutionEnabled: false,
    manualTerminalEnabled: true,
    allowedWorkspaceRoot: workspacesRoot,
    blockedEnvKeys: [
      'GEMINI_API_KEY',
      'OPENROUTER_API_KEY',
      'MODEL_PROVIDER_CONFIG',
      'TERMINAL_ACCESS_TOKEN',
      'OPENCODE_PASSWORD',
    ],
    resourceLimits: DEFAULT_TERMINAL_RESOURCE_LIMITS,
  };
}

export function getArchitectureOverview(
  store: ChallengeStore,
  registry: ProviderRegistry,
  sandboxPolicy: SandboxPolicy,
  openCodeStatus?: OpenCodeHealthStatus,
  configuration?: SystemConfigurationReport,
  executionHost?: import('../../shared/types.js').ExecutionHostReport,
  orchestratorTelemetry?: OrchestratorArchitectureTelemetry
): ArchitectureOverviewResponse {
  const openRouterConfigured = registry.listProviderSummaries().some((p) => p.configured);
  const openCodeAvailable = Boolean(openCodeStatus?.available);
  const isOrchestratorActive = orchestratorTelemetry?.orchestratorState === 'active';

  return {
    stage: 'B345T 44 — Autonomous AI Builder, Internal OpenCode Runtime & Optional CTF Solver',
    persistence: {
      driver: store.driverName,
      durableAcrossRestarts: true,
    },
    providers: registry.listProviderSummaries(),
    models: registry.listPublicModels(),
    agentRoles: [
      {
        role: 'Analyst & Planning Router',
        purpose:
          'Automatically classifies natural-language requests into Build, Security/CTF Solve, or Clarification without manual mode switches.',
        status: isOrchestratorActive ? 'active' : 'idle',
      },
      {
        role: 'Autonomous Engineering Grid',
        purpose:
          'Coordinates Architect, Frontend, Backend, Database, UI/UX, and OpenCode workspace specialists across multi-round build loops.',
        status: isOrchestratorActive ? 'active' : openRouterConfigured || openCodeAvailable ? 'idle' : 'unavailable',
      },
      {
        role: 'OpenRouter Model Routing Engine',
        purpose:
          'Selects verified-free models by default with strict spending caps, context budgeting, and automatic fallback.',
        status: openRouterConfigured ? 'active' : 'unavailable',
      },
      {
        role: 'Internal OpenCode Workspace Runtime',
        purpose:
          'Runs isolated on loopback inside backend-managed workspace directories with automatic health monitoring and credential rotation.',
        status: openCodeAvailable ? 'active' : 'unavailable',
      },
      {
        role: 'Automated QA, Security & Verification Gate',
        purpose:
          'Executes real terminal build/test checks, scans for leaked secrets or unsafe sinks, and rejects unverified text-only claims.',
        status: isOrchestratorActive ? 'active' : 'idle',
      },
      {
        role: 'Optional CTF Solver & B345T 44 Assistant',
        purpose:
          'Supports dedicated evidence-backed CTF challenge analysis alongside the conversational Assistant.',
        status: openRouterConfigured ? 'idle' : 'unavailable',
      },
    ],
    sandboxPolicy: {
      stageStatus: sandboxPolicy.stageStatus,
      activeDriver: sandboxPolicy.activeDriver,
      workspaceIsolated: sandboxPolicy.workspaceIsolated,
      networkRestricted: sandboxPolicy.networkRestricted,
      networkMode: sandboxPolicy.networkMode,
      requireUserApprovalForAI: sandboxPolicy.requireUserApprovalForAI,
      maxCommandTimeoutMs: sandboxPolicy.maxCommandTimeoutMs,
      maxOutputBytes: sandboxPolicy.maxOutputBytes,
      commandExecutionEnabled: sandboxPolicy.commandExecutionEnabled,
      manualTerminalEnabled: sandboxPolicy.manualTerminalEnabled,
    },
    ...(openCodeStatus ? { openCode: openCodeStatus } : {}),
    ...(executionHost ? { executionHost } : {}),
    ...(configuration ? { configuration } : {}),
  };
}
