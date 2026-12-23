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
    stage: 'B345T 44 — AI Builder, CTF Challenge Lab & Assistant',
    persistence: {
      driver: store.driverName,
      durableAcrossRestarts: true,
    },
    providers: registry.listProviderSummaries(),
    models: registry.listPublicModels(),
    agentRoles: [
      {
        role: 'Request Planner',
        purpose:
          'Understands what you want to accomplish and routes requests to the Builder, Challenge Lab, or Assistant automatically.',
        status: isOrchestratorActive ? 'active' : 'idle',
      },
      {
        role: 'Development Team',
        purpose:
          'Coordinates planning, frontend, backend, data, review, and workspace editing specialists for Builder projects.',
        status: isOrchestratorActive ? 'active' : openRouterConfigured || openCodeAvailable ? 'idle' : 'unavailable',
      },
      {
        role: 'Model Selection',
        purpose:
          'Chooses free-first OpenRouter models by default with strict spending limits and automatic fallback.',
        status: openRouterConfigured ? 'active' : 'unavailable',
      },
      {
        role: 'Internal OpenCode Runtime',
        purpose:
          'Manages isolated project editing and execution internally inside workspace directories.',
        status: openCodeAvailable ? 'active' : 'unavailable',
      },
      {
        role: 'Final Quality & Security Checks',
        purpose:
          'Runs real build, syntax, and test checks, flags unsafe patterns, and never marks unverified output as passing.',
        status: isOrchestratorActive ? 'active' : 'idle',
      },
      {
        role: 'Challenge Lab & Assistant',
        purpose:
          'Provides isolated, evidence-based CTF analysis alongside the conversational Assistant.',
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
