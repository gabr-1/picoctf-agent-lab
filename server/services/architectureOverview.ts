import type { ArchitectureOverviewResponse, TerminalDriverKind } from '../../shared/types.js';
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
    ],
    resourceLimits: DEFAULT_TERMINAL_RESOURCE_LIMITS,
  };
}

export function getArchitectureOverview(
  store: ChallengeStore,
  registry: ProviderRegistry,
  sandboxPolicy: SandboxPolicy
): ArchitectureOverviewResponse {
  return {
    stage: 'Stage 2 — Integrated Educational Linux Terminal & Isolated Workspaces',
    persistence: {
      driver: store.driverName,
      durableAcrossRestarts: false,
    },
    providers: registry.listProviderSummaries(),
    models: registry.listPublicModels(),
    agentRoles: [
      {
        role: 'Router',
        purpose: 'Selects an appropriate free-first model based on challenge category and artifacts.',
        status: 'planned',
      },
      {
        role: 'Planner & Analyst',
        purpose: 'Breaks authorized CTF problems into verifiable educational investigation steps.',
        status: 'planned',
      },
      {
        role: 'Command Proposer',
        purpose: 'Suggests workspace commands queued for explicit human approval before execution.',
        status: 'planned',
      },
      {
        role: 'Independent Verifier',
        purpose: 'Validates candidate flags and reproduction steps independently from solver proposals.',
        status: 'planned',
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
  };
}
