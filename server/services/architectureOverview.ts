import type {
  ArchitectureOverviewResponse,
  OpenCodeHealthStatus,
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
  executionHost?: import('../../shared/types.js').ExecutionHostReport
): ArchitectureOverviewResponse {
  return {
    stage: 'Stage 6 — Complete AI-Assisted CTF Analysis, Verification & Optional OpenCode Integration',
    persistence: {
      driver: store.driverName,
      durableAcrossRestarts: true,
    },
    providers: registry.listProviderSummaries(),
    models: registry.listPublicModels(),
    agentRoles: [
      {
        role: 'Intelligent Model Router',
        purpose: 'Selects an appropriate free-first model based on challenge category, capabilities, and context estimate.',
        status: 'active',
      },
      {
        role: 'Coordinator & Specialist Grid',
        purpose: 'Dispatches Challenge, Forensics, Reverse Engineering, Crypto, and Web analysts with bounded concurrency.',
        status: 'active',
      },
      {
        role: 'Challenge Intelligence & Adaptive Planner',
        purpose: 'Classifies challenges, separates known facts from hypotheses, and adapts step-by-step plans from observations.',
        status: 'active',
      },
      {
        role: 'Evidence Notebook & Verification Engine',
        purpose: 'Tracks provenance-backed findings, detects contradictions, rejects AI-only consensus, and exports 10-section reports.',
        status: 'active',
      },
      {
        role: 'Adaptive Educational Tutor',
        purpose: 'Delivers 4-level progressive hints and conceptual explanations without fake numeric mastery scores.',
        status: 'active',
      },
      {
        role: 'OpenCode Local Workspace Assistant (Optional)',
        purpose: 'Connects to a local OpenCode server/CLI strictly inside challenge /workspace with secret exclusion and explicit patch approval.',
        status: 'active',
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
