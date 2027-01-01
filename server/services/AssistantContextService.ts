import type { AssistantModelCandidate, GeneralTaskCategory, PublicDualTaskResult } from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import { redactProviderSecrets } from '../providers/OpenRouterProvider.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import type { DualAgentOrchestratorService } from './DualAgentOrchestratorService.js';
import type { OpenCodeRuntimeManager } from './OpenCodeRuntimeManager.js';
import type { OpenCodeService } from './OpenCodeService.js';
import type { SandboxTerminalService } from '../terminal/SandboxTerminalService.js';
import {
  canAccessChallenge,
  type TerminalAuthContext,
} from '../security/terminalAccessControl.js';

const CATEGORY_FRIENDLY: Record<GeneralTaskCategory, string> = {
  NEW_PROJECT: 'New Project',
  MODIFY_PROJECT: 'Modify Project',
  DEBUG_PROJECT: 'Debug Project',
  EXPLAIN_CODE: 'Explain Code',
  AUTOMATE_TASK: 'Automation',
  DATA_ANALYSIS: 'Data Analysis',
  SECURITY_CTF: 'Security / CTF',
  CHALLENGE_ANALYSIS: 'Challenge Analysis',
  GENERAL_ASSISTANCE: 'General Assistance',
  NEEDS_CLARIFICATION: 'Clarification Needed',
  OTHER: 'General Task',
};

function sanitizeContextText(raw: string): string {
  return redactProviderSecrets(raw)
    .replace(/(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]')
    .replace(
      /(OPENROUTER_API_KEY|OPENCODE_PASSWORD|TERMINAL_ACCESS_TOKEN|EXECUTION_SERVICE_TOKEN|OPENCODE_API_KEY)\s*[:=]\s*\S+/gi,
      '$1=[REDACTED]'
    );
}

export interface AssistantContextSnapshot {
  systemPrompt: string;
  builderModelLabel: string;
  openCodeStatusLabel: string;
  pricingPolicyLabel: string;
}

export class AssistantContextService {
  constructor(
    private readonly deps: {
      store: ChallengeStore;
      registry: ProviderRegistry;
      dualOrchestrator?: DualAgentOrchestratorService;
      openCodeService?: OpenCodeService;
      openCodeRuntimeManager?: OpenCodeRuntimeManager;
      terminalService?: SandboxTerminalService;
      env?: NodeJS.ProcessEnv;
    }
  ) {}

  private getEnv(): NodeJS.ProcessEnv {
    return this.deps.env ?? process.env;
  }

  public async buildSnapshot(
    activeAssistantModel: AssistantModelCandidate | null,
    auth: TerminalAuthContext = { authenticated: false, ownerId: 'local-dev', via: 'local-dev' }
  ): Promise<AssistantContextSnapshot> {
    const env = this.getEnv();
    const allowPaid = (env.ALLOW_PAID_MODEL_EXECUTION ?? 'false').trim().toLowerCase() === 'true';
    const rawBudget = Number(env.MAX_USD_BUDGET_PER_RUN ?? '0');
    const maxBudget = Number.isFinite(rawBudget) && rawBudget >= 0 ? rawBudget : 0;
    const pricingPolicyLabel =
      !allowPaid || maxBudget === 0
        ? 'Free-Only ($0.00 spend limit)'
        : `Paid allowed (max $${maxBudget.toFixed(2)} per run)`;

    const openRouterSummary = this.deps.registry
      .listProviderCatalogueStatuses()
      .find((p) => p.id === 'openrouter');
    const orConfigured = Boolean((env.OPENROUTER_API_KEY ?? '').trim() || openRouterSummary?.configured);
    const orModelsCount = openRouterSummary?.modelsCount ?? 0;

    // Internal OpenCode runtime status (read-only, zero credentials)
    let openCodeStatusLabel = 'Unavailable';
    let openCodeDetail = 'OpenCode runtime is not attached.';
    if (this.deps.openCodeRuntimeManager) {
      const rt = await this.deps.openCodeRuntimeManager.getStatus(false).catch(() => null);
      if (rt) {
        if (rt.state === 'running') {
          openCodeStatusLabel = `Running internally (${rt.binaryVersion ?? 'ready'})`;
          const nativeProviders = rt.connectedProviders ?? [];
          openCodeDetail =
            nativeProviders.length > 0
              ? `Managed internally on localhost with native provider(s): ${nativeProviders.join(', ')}.`
              : "Managed internally on localhost; no native provider configured yet (separate from Assistant's OpenRouter key).";
        } else {
          openCodeStatusLabel = `${rt.state.replace(/_/g, ' ')}`;
          openCodeDetail = rt.reason;
        }
      }
    } else if (this.deps.openCodeService) {
      const health = await this.deps.openCodeService.getHealthStatus(false).catch(() => null);
      if (health) {
        openCodeStatusLabel = health.available ? 'Connected' : 'Unavailable';
        openCodeDetail = health.reason;
      }
    }

    // Recent tasks & project summaries (strictly read-only metadata, owner-scoped, NO file contents)
    const tasks: PublicDualTaskResult[] = this.deps.dualOrchestrator
      ? await this.deps.dualOrchestrator.listTasksForOwner(auth.ownerId, 8).catch(() => [])
      : [];
    const allChallenges = await this.deps.store.list().catch(() => []);
    const challenges = allChallenges.filter((c) => canAccessChallenge(c, auth));

    const latestTask = tasks[0] ?? null;
    const configuredBuilderModel = (env.OPENROUTER_DEFAULT_MODEL ?? 'auto').trim() || 'auto';
    let builderModelLabel =
      configuredBuilderModel === 'auto'
        ? 'Automatic Free-First Routing'
        : configuredBuilderModel;
    if (latestTask?.technicalDetails?.openRouter.modelsUsed.length) {
      const lastUsedId = latestTask.technicalDetails.openRouter.modelsUsed[0];
      const match = this.deps.registry
        .listPublicModels({ includeDisabled: true })
        .find((m) => m.id === lastUsedId);
      builderModelLabel = match ? `${match.displayName}${match.isFree ? ' (Free)' : ''}` : lastUsedId;
    }

    const terminalDriver = this.deps.terminalService?.getActiveDriver().kind ?? 'unknown';

    const projectLines = challenges.slice(0, 8).map((c) => {
      return `- "${c.title}" (${c.category}, ${c.status}, ${c.files.length} file${c.files.length === 1 ? '' : 's'})`;
    });

    const taskLines = tasks.slice(0, 6).map((t) => {
      const cat = CATEGORY_FRIENDLY[t.taskCategory ?? t.analystDecision?.taskCategory ?? 'OTHER'];
      const previewInfo = t.preview
        ? ` | Preview: ${t.preview.status}${t.preview.error ? ` (${t.preview.error})` : ''}`
        : '';
      const errInfo = t.warnings.length > 0 ? ` | Warning: ${t.warnings[0]}` : '';
      const orInfo = t.technicalDetails?.openRouter
        ? ` | OpenRouter: ${t.technicalDetails.openRouter.status}${
            t.technicalDetails.openRouter.modelsUsed.length
              ? ` (model: ${t.technicalDetails.openRouter.modelsUsed.join(', ')})`
              : ''
          }`
        : '';
      return `- "${t.title}" [${cat}] — status: ${t.status}, stage: ${t.stage}${previewInfo}${orInfo}${errInfo}`;
    });

    const assistantModelText = activeAssistantModel
      ? `${activeAssistantModel.friendlyLabel} (${activeAssistantModel.pricingLabel}, context ${
          activeAssistantModel.contextLength ? `${Math.round(activeAssistantModel.contextLength / 1024)}K` : 'unknown'
        })`
      : 'None available right now';

    const rawPrompt = [
      'You are B345T 44 Assistant, the friendly, clear, and professional built-in conversational assistant for the B345T 44 software development platform.',
      '',
      'STRICT ROLE BOUNDARIES:',
      '- Your role is conversation, platform guidance, workflow recommendations, explaining features/models/status, and troubleshooting errors.',
      '- You do NOT execute shell commands, edit files, create code workspaces, or run builds yourself. If a user asks you to build, modify, debug, or solve something, explain what to submit in the Home Composer (AI Builder) and never pretend you executed it.',
      '- Keep explanations simple, direct, and easy for non-technical users to follow unless the user explicitly asks for technical details or model IDs.',
      '- Never reveal, guess, or ask for API keys, passwords, tokens, or private environment variables.',
      '- Ground answers strictly in the live read-only platform snapshot below; if something is not configured or unavailable, state that honestly.',
      '',
      'PLATFORM FEATURES & ROLES:',
      '- Home (AI Builder): Primary workspace composer. Users describe an app, feature, bug fix, script, or upload files. B345T 44 automatically plans, writes files, runs tests, and offers a live web preview when supported.',
      '- Projects: Saved isolated workspaces where users can reopen projects, view live previews, delete projects, or continue iterating on the same workspace.',
      '- Assistant (you): Conversational help, guidance, troubleshooting, and live status explanation. Separate from the coding agent.',
      '- History: Past builds, edits, debugging runs, automations, and optional CTF analyses.',
      '- Settings: Configure OpenRouter API key, Assistant conversational model preference, spending limits (default Free-Only $0.00), and view the Internal Runtime & Integration Status dashboard.',
      '- Technical Details: Workspaces diagnostics, orchestration runs, workspace-confined terminal, architecture overview, and the full live OpenRouter model catalogue.',
      '- Optional CTF Solver: Automatically activated when a user submits an authorized educational CTF challenge in Home; separate from the general AI Builder.',
      '- OpenRouter vs OpenCode: OpenRouter provides the AI models for reasoning, planning, and chat (the only API key users manage). OpenCode is the internal coding runtime automatically managed by B345T 44 on localhost for repository inspection, code edits, and permitted checks.',
      '',
      'LIVE READ-ONLY PLATFORM SNAPSHOT:',
      `- OpenRouter API: ${orConfigured ? 'Configured' : 'NOT configured (user must save OPENROUTER_API_KEY in Settings)'} | Models catalogued: ${orModelsCount}${openRouterSummary?.lastError ? ` | Last error: ${openRouterSummary.lastError}` : ''}`,
      `- Internal OpenCode Runtime: ${openCodeStatusLabel} (${openCodeDetail})`,
      `- Active Assistant conversational model: ${assistantModelText}`,
      `- Current Builder/task model routing: ${builderModelLabel}`,
      `- Pricing & budget policy: ${pricingPolicyLabel}`,
      `- Terminal driver: ${terminalDriver}`,
      `- Saved workspaces/projects (${challenges.length}):`,
      projectLines.length > 0 ? projectLines.join('\n') : '  (none created yet)',
      `- Recent tasks (${tasks.length}):`,
      taskLines.length > 0 ? taskLines.join('\n') : '  (no recent tasks yet)',
    ].join('\n');

    return {
      systemPrompt: sanitizeContextText(rawPrompt),
      builderModelLabel,
      openCodeStatusLabel,
      pricingPolicyLabel,
    };
  }
}
