import crypto from 'node:crypto';
import type {
  AnalystClassificationDecision,
  Challenge,
  ImplementationPlan,
  ImplementationPlanStep,
  PlanningSpecialistContribution,
  PlanValidationResult,
} from '../../shared/types.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import {
  calculateUsageCosts,
  type ModelUsageLedger,
} from './ModelUsageLedger.js';
import {
  IntelligentModelRouter,
  RoutingError,
} from './IntelligentModelRouter.js';

export type PlanningStatus =
  | 'completed'
  | 'unconfigured'
  | 'auth_failed'
  | 'no_eligible_model'
  | 'invalid_plan'
  | 'timeout'
  | 'failed'
  | 'deterministic_fallback';

export interface PlanningRunResult {
  plan: ImplementationPlan;
  validation: PlanValidationResult;
  status: PlanningStatus;
  source: 'openrouter_ai' | 'deterministic_fallback' | 'none';
  specialistsConsulted: string[];
  contributions: PlanningSpecialistContribution[];
  modelsUsed: string[];
  totalModelCalls: number;
  actualTotalTokens: number;
  providerReportedCostUsd: number | null;
  estimatedCostUsd: number | null;
  error?: string;
  warnings: string[];
}

export interface OpenRouterPlanningServiceDeps {
  registry: ProviderRegistry;
  usageLedger?: ModelUsageLedger;
  planningTimeoutMs?: number;
}

function getPlanningBudgetConfig() {
  const allowPaidTiers =
    (process.env.ALLOW_PAID_MODEL_EXECUTION ?? '').trim().toLowerCase() === 'true';
  const rawMaxUsd = Number(process.env.MAX_USD_BUDGET_PER_RUN ?? '0');
  const maxBudgetUsd = Number.isFinite(rawMaxUsd) && rawMaxUsd >= 0 ? rawMaxUsd : 0;
  return {
    allowPaidTiers: allowPaidTiers && maxBudgetUsd > 0,
    maxBudgetUsd,
    requireVerifiedZeroPricing: !allowPaidTiers || maxBudgetUsd <= 0,
  };
}

export function computePlanHash(plan: ImplementationPlan): string {
  const canonical = JSON.stringify({
    taskId: plan.taskId,
    workspaceId: plan.workspaceId,
    workspaceType: plan.workspaceType,
    originalRequest: plan.originalRequest,
    taskClassification: plan.taskClassification,
    analysis: plan.analysis,
    architecture: plan.architecture,
    implementationPlan: plan.implementationPlan,
    dependencies: plan.dependencies,
    acceptanceCriteria: plan.acceptanceCriteria,
    testingPlan: plan.testingPlan,
    securityRequirements: plan.securityRequirements,
    completionRequirements: plan.completionRequirements,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex').slice(0, 24);
}

function toStringArray(value: unknown, maxItems = 12): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().slice(0, 300))
    .slice(0, maxItems);
}

function toStepArray(value: unknown): ImplementationPlanStep[] {
  if (!Array.isArray(value)) return [];
  const steps: ImplementationPlanStep[] = [];
  value.slice(0, 20).forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const description =
      typeof obj.description === 'string' ? obj.description.trim().slice(0, 400) : '';
    const expectedResult =
      typeof obj.expectedResult === 'string' ? obj.expectedResult.trim().slice(0, 300) : '';
    if (!description) return;
    steps.push({
      step:
        typeof obj.step === 'number' && Number.isInteger(obj.step) && obj.step > 0
          ? obj.step
          : idx + 1,
      description,
      expectedResult: expectedResult || 'Step output verified in workspace.',
    });
  });
  return steps;
}

function extractJsonObject(rawText: string): Record<string, unknown> | null {
  const trimmed = rawText.trim();
  const candidates = [trimmed];
  const fenced = trimmed.match(/```(?:json)?\s*\r?\n([\s\S]*?)```/i);
  if (fenced?.[1]) candidates.unshift(fenced[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Selects only the planning specialists relevant to the task — never activating
 * every specialist blindly.
 */
export function selectPlanningSpecialists(params: {
  workspaceType: 'builder' | 'ctf';
  requestText: string;
  decision: AnalystClassificationDecision;
}): string[] {
  const lower = `${params.requestText} ${params.decision.detectedDomain} ${(params.decision.suggestedStack ?? []).join(' ')}`.toLowerCase();

  if (params.workspaceType === 'ctf') {
    const specialists = ['challenge_classifier', 'resource_analyst'];
    if (/apk|dex|binary|elf|exe|source|code|script|reverse|decompile|static|inspect|html|js/.test(lower)) {
      specialists.push('static_analysis_planner');
    }
    specialists.push('evidence_planner');
    if (/tool|python|node|curl|cyber|base64|cipher|crypto|hash|forensic|pcap|web|sql|api/.test(lower)) {
      specialists.push('tool_planner');
    }
    specialists.push('verification_planner');
    return Array.from(new Set(specialists));
  }

  const specialists = ['requirements_analyst', 'software_architect'];
  const roles = new Set(params.decision.generalSpecialists ?? []);
  if (
    roles.has('frontend_developer') ||
    roles.has('ui_ux_specialist') ||
    /ui|page|responsive|dashboard|form|react|html|css|web|app|manager|frontend|client|interface|task/.test(lower)
  ) {
    specialists.push('frontend_planner');
  }
  if (
    roles.has('backend_developer') ||
    /api|server|express|node|route|auth|endpoint|backend|service|webhook|rest/.test(lower)
  ) {
    specialists.push('backend_planner');
  }
  if (
    roles.has('database_engineer') ||
    /database|db|sql|postgres|sqlite|schema|persist|storage|localstorage|crud|model|migration/.test(lower)
  ) {
    specialists.push('database_planner');
  }
  specialists.push('qa_planner');
  return Array.from(new Set(specialists));
}

export function validateImplementationPlan(
  plan: ImplementationPlan,
  refined = false
): PlanValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];

  if (!plan.taskId.trim()) errors.push('Missing taskId.');
  if (!plan.workspaceId.trim()) errors.push('Missing workspaceId.');
  if (plan.workspaceType !== 'builder' && plan.workspaceType !== 'ctf') {
    errors.push('Invalid workspaceType.');
  }
  if (!plan.originalRequest.trim()) errors.push('Missing originalRequest.');
  if (!plan.projectContext?.projectName?.trim()) errors.push('Missing projectContext.projectName.');
  if (!plan.projectContext?.workspacePath?.trim()) {
    errors.push('Missing projectContext.workspacePath.');
  }
  if (plan.analysis.requirements.length === 0) {
    errors.push('Plan must include at least one requirement in analysis.requirements.');
  }
  if (plan.implementationPlan.length === 0) {
    errors.push('Plan must include at least one step in implementationPlan.');
  } else {
    plan.implementationPlan.forEach((step, i) => {
      if (!step.description.trim()) {
        errors.push(`implementationPlan step ${i + 1} is missing a description.`);
      }
      if (!step.expectedResult.trim()) {
        warnings.push(`implementationPlan step ${i + 1} lacks an explicit expectedResult.`);
      }
    });
  }
  if (plan.acceptanceCriteria.length === 0) {
    errors.push('Plan must include at least one acceptance criterion.');
  }
  if (plan.testingPlan.length === 0) {
    errors.push('Plan must include at least one testingPlan item.');
  }
  if (plan.securityRequirements.length === 0) {
    errors.push('Plan must include securityRequirements.');
  }
  if (plan.completionRequirements.length === 0) {
    errors.push('Plan must include completionRequirements.');
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    planHash: computePlanHash(plan),
    refined,
  };
}

/**
 * Produces a structured, strictly validated baseline plan from the analyst's
 * classification when OpenRouter is unavailable. Clearly labeled as
 * deterministic_fallback so the UI never pretends OpenRouter generated it.
 */
export function buildDeterministicBaselinePlan(params: {
  taskId: string;
  workspace: Challenge;
  workspaceType: 'builder' | 'ctf';
  workspacePathLabel: string;
  requestText: string;
  decision: AnalystClassificationDecision;
  existingFiles: string[];
}): ImplementationPlan {
  const { taskId, workspace, workspaceType, workspacePathLabel, requestText, decision, existingFiles } =
    params;
  const lower = requestText.toLowerCase();

  if (workspaceType === 'ctf') {
    return {
      taskId,
      workspaceId: workspace.id,
      workspaceType: 'ctf',
      originalRequest: requestText,
      taskClassification: (decision.taskCategory ?? 'SECURITY_CTF').toLowerCase(),
      projectContext: {
        existingProject: existingFiles.length > 0,
        projectName: workspace.title,
        workspacePath: workspacePathLabel,
      },
      analysis: {
        requirements: [
          decision.objective || requestText.slice(0, 240),
          'Document verified observations strictly inside the isolated challenge workspace.',
        ],
        assumptions: [
          'Only authorized educational challenge resources inside this workspace may be inspected.',
          'Auto-apply of edits and unrestricted shell commands remain disabled.',
        ],
        technicalDecisions: [
          `Detected domain: ${decision.detectedDomain}.`,
          'Preserve separate challenge workspace files, evidence notebook, and network policy.',
        ],
        risks: [
          'Unverified hypotheses must not be promoted as solved findings.',
          'If challenge files are missing, analysis is limited to the provided description.',
        ],
      },
      architecture: {
        frontend: [],
        backend: [],
        database: ['Isolated challenge evidence notebook and history.'],
        integrations: ['Read-only workspace inspection', 'OpenCode session handoff'],
      },
      implementationPlan: decision.executionPlan.map((step, i) => ({
        step: i + 1,
        description: step,
        expectedResult: 'Recorded observation or verification note tied to concrete evidence.',
      })),
      dependencies: [],
      acceptanceCriteria: [
        'All attached challenge resources are inventoried before drawing conclusions.',
        'Any proposed solution or flag is independently verified against workspace evidence.',
      ],
      testingPlan: [
        'Cross-check every finding against actual workspace artifacts or reproducible commands.',
        'Reject unsupported candidates explicitly.',
      ],
      securityRequirements: [
        'Strict isolation from Builder project workspaces.',
        'No secrets written to workspace files or logs.',
        'Human approval required before applying file changes in Challenge Lab.',
      ],
      completionRequirements: [
        'Evidence summary clearly separates verified findings from unverified leads.',
        'Challenge report accurately reflects workspace state and tool availability.',
      ],
    };
  }

  const wantsPersistence = /persist|save|storage|localstorage|database|remember/.test(lower);
  const wantsWebUi = /responsive|ui|interface|task|manager|todo|web|page|app|dashboard|html|css/.test(lower);

  const frontendPlan = wantsWebUi
    ? [
        'Clean semantic HTML5 layout with responsive mobile/desktop styling (index.html, styles.css).',
        'Interactive client state module supporting requested user flows with clear empty/error states.',
      ]
    : ['No UI required unless requested by user.'];
  const backendPlan = /api|server|express|backend|endpoint/.test(lower)
    ? ['Minimal Node.js module or HTTP endpoint matching the user request with input validation.']
    : ['Zero-dependency ES modules so the project runs and previews immediately.'];
  const dbPlan = wantsPersistence
    ? ['Browser localStorage persistence wrapper with safe JSON parsing and fallback defaults.']
    : ['No database required for the initial scope.'];

  const steps: ImplementationPlanStep[] = [
    {
      step: 1,
      description: 'Inspect the isolated project workspace and confirm existing files or empty starter state.',
      expectedResult: 'Accurate inventory of existing files and assumptions.',
    },
    {
      step: 2,
      description: 'Design and create modular source files covering all requested user features and edge cases.',
      expectedResult: 'Complete, readable project files written cleanly inside the workspace.',
    },
    {
      step: 3,
      description: 'Add automated unit tests using built-in node:test (or matching stack runner) covering core behavior and validation.',
      expectedResult: 'Executable test suite verifying core functionality.',
    },
    {
      step: 4,
      description: 'Verify syntax, tests, and runnable entrypoint (live preview compatibility for web apps).',
      expectedResult: 'All permitted syntax and unit tests pass with exit code 0.',
    },
  ];

  return {
    taskId,
    workspaceId: workspace.id,
    workspaceType: 'builder',
    originalRequest: requestText,
    taskClassification: (decision.taskCategory ?? 'NEW_PROJECT').toLowerCase(),
    projectContext: {
      existingProject: existingFiles.length > 0,
      projectName: workspace.title,
      workspacePath: workspacePathLabel,
    },
    analysis: {
      requirements: [
        decision.objective || requestText.slice(0, 240),
        ...(wantsPersistence ? ['Persist user data cleanly across reloads.'] : []),
        ...(wantsWebUi ? ['Provide a clean, responsive user interface with accessible controls.'] : []),
      ],
      assumptions: [
        'Prefer clean, zero-dependency code (HTML5/CSS3/ESM JS + node:test) unless external packages are pre-installed and permitted.',
        'All files remain strictly inside the isolated Builder project workspace.',
      ],
      technicalDecisions: [
        `Suggested stack: ${(decision.suggestedStack ?? ['Node.js', 'JavaScript (ESM)']).join(', ')}.`,
        'Separate core domain logic from DOM/presentation so automated tests run directly in Node.js.',
      ],
      risks: [
        'npm install may be disabled by server execution policy.',
        'Unvalidated user input or malformed stored JSON must be handled safely.',
      ],
    },
    architecture: {
      frontend: frontendPlan,
      backend: backendPlan,
      database: dbPlan,
      integrations: ['OpenCode execution session', 'Isolated Builder preview & test runner'],
    },
    implementationPlan: steps,
    dependencies: [],
    acceptanceCriteria: [
      'Every core user workflow described in the request works as specified.',
      'Invalid or empty inputs are handled gracefully without crashing.',
      ...(wantsPersistence ? ['State persists cleanly across page reloads.'] : []),
    ],
    testingPlan: [
      'Run syntax checks on all generated JavaScript/TypeScript files (node --check).',
      'Run automated unit tests (node --test) covering core CRUD/logic and edge cases.',
      ...(wantsWebUi ? ['Ensure index.html loads cleanly for live preview.'] : []),
    ],
    securityRequirements: [
      'No hardcoded secrets, API keys, or .env files written into the workspace.',
      'Avoid unsafe innerHTML/eval sinks; use safe DOM text rendering and input validation.',
      'Keep all file paths confined strictly inside the project workspace.',
    ],
    completionRequirements: [
      'Actual files exist on disk inside the isolated workspace.',
      'Syntax checks and unit tests pass with exit code 0.',
      'OpenRouter reviewer findings (when available) are resolved or reported honestly.',
    ],
  };
}

/**
 * OpenRouter Intelligence & Planning Layer.
 * Coordinates task-specific planning specialists and produces a validated
 * structured ImplementationPlan for handoff to OpenCodeExecutionService.
 * NEVER modifies project files directly.
 */
export class OpenRouterPlanningService {
  private readonly registry: ProviderRegistry;
  private readonly usageLedger?: ModelUsageLedger;
  private readonly planningTimeoutMs: number;

  constructor(deps: OpenRouterPlanningServiceDeps) {
    this.registry = deps.registry;
    this.usageLedger = deps.usageLedger;
    this.planningTimeoutMs = deps.planningTimeoutMs ?? 45_000;
  }

  public hasExecutableProvider(): boolean {
    return this.registry
      .listProviderSummaries()
      .filter((p) => p.id !== 'gemini-api' && Boolean(this.registry.getProvider(p.id)))
      .some((p) => p.configured);
  }

  /**
   * Selects a verified-free OpenRouter model ID dynamically from the catalogue.
   * Returns null when no eligible model exists or OpenRouter is unconfigured.
   */
  public selectEligibleModelId(options: {
    workspace: Challenge;
    prompt: string;
    preferredModel?: string;
  }): string | null {
    if (!this.hasExecutableProvider()) return null;
    const budget = getPlanningBudgetConfig();
    const router = new IntelligentModelRouter(this.registry, {
      maxAttempts: 1,
      maxTotalDurationMs: 10_000,
    });
    try {
      const plan = router.planRoute({
        challenge: options.workspace,
        userPrompt: options.prompt,
        includeFiles: false,
        modelChoice:
          options.preferredModel || process.env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto',
        messages: [{ role: 'user', content: options.prompt }],
        maxOutputTokens: 2048,
        allowPaidTiers: budget.allowPaidTiers,
        requireVerifiedZeroPricing: budget.requireVerifiedZeroPricing,
      });
      return plan.primary?.model.id ?? null;
    } catch {
      return null;
    }
  }

  public async createValidatedPlan(params: {
    taskId: string;
    workspace: Challenge;
    workspaceType: 'builder' | 'ctf';
    workspacePathLabel: string;
    requestText: string;
    instructions?: string;
    decision: AnalystClassificationDecision;
    existingFiles: string[];
    workspaceSnapshot?: string;
    conversationHistory?: Array<{ role: 'user' | 'assistant'; text: string }>;
    modelChoice?: string;
    ownerId: string;
  }): Promise<PlanningRunResult> {
    const {
      taskId,
      workspace,
      workspaceType,
      workspacePathLabel,
      requestText,
      instructions,
      decision,
      existingFiles,
      workspaceSnapshot,
      conversationHistory,
      ownerId,
    } = params;

    const specialistsConsulted = selectPlanningSpecialists({
      workspaceType,
      requestText,
      decision,
    });
    const baseline = buildDeterministicBaselinePlan({
      taskId,
      workspace,
      workspaceType,
      workspacePathLabel,
      requestText,
      decision,
      existingFiles,
    });

    const warnings: string[] = [];
    const modelsUsed = new Set<string>();
    let totalModelCalls = 0;
    let actualTotalTokens = 0;
    let providerReportedCostUsd: number | null = null;
    let estimatedCostUsd: number | null = null;

    if (!this.hasExecutableProvider()) {
      const msg =
        'OpenRouter API key is missing. Add OPENROUTER_API_KEY in Settings → A. OpenRouter (or backend environment) to enable AI planning specialists.';
      const validation = validateImplementationPlan(baseline, false);
      return {
        plan: baseline,
        validation,
        status: 'unconfigured',
        source: 'deterministic_fallback',
        specialistsConsulted,
        contributions: specialistsConsulted.map((s) => ({
          specialist: s,
          status: 'skipped',
          summary: 'Skipped AI call because OPENROUTER_API_KEY is not configured; using baseline plan.',
        })),
        modelsUsed: [],
        totalModelCalls: 0,
        actualTotalTokens: 0,
        providerReportedCostUsd: null,
        estimatedCostUsd: null,
        error: msg,
        warnings: [msg],
      };
    }

    const budget = getPlanningBudgetConfig();
    const router = new IntelligentModelRouter(this.registry, {
      maxAttempts: 2,
      maxTotalDurationMs: this.planningTimeoutMs,
    });
    const requestedModel =
      params.modelChoice || process.env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto';

    const systemPrompt = [
      workspaceType === 'ctf'
        ? 'You are the OpenRouter CTF Intelligence & Planning Team inside B345T 44. You plan authorized educational challenge investigations for OpenCode CLI. NEVER directly write files or fabricate flags.'
        : 'You are the OpenRouter Software Intelligence & Planning Team inside B345T 44. You analyze requirements and produce a complete, structured implementation plan for OpenCode CLI. NEVER directly write project files.',
      `Active task-specific specialists: ${specialistsConsulted.join(', ')}.`,
      'Free-first policy: design clean, testable, zero-dependency implementations when external npm installs are not guaranteed.',
      'Return ONLY ONE valid JSON object matching this exact schema:',
      JSON.stringify(
        {
          projectContext: {
            existingProject: existingFiles.length > 0,
            projectName: workspace.title,
            workspacePath: workspacePathLabel,
          },
          analysis: {
            requirements: ['concrete requirement'],
            assumptions: ['explicit assumption'],
            technicalDecisions: ['key decision'],
            risks: ['risk to watch'],
          },
          architecture: {
            frontend: ['planned UI component/page or empty array'],
            backend: ['planned backend module/endpoint or empty array'],
            database: ['planned storage/schema or empty array'],
            integrations: ['planned integration or empty array'],
          },
          implementationPlan: [
            { step: 1, description: 'concrete step', expectedResult: 'measurable outcome' },
          ],
          dependencies: [],
          acceptanceCriteria: ['verifiable criterion'],
          testingPlan: ['real test/verification command or check'],
          securityRequirements: ['concrete security safeguard'],
          completionRequirements: ['condition required before marking complete'],
        },
        null,
        2
      ),
    ].join('\n');

    const convoDigest =
      conversationHistory && conversationHistory.length > 0
        ? conversationHistory
            .slice(-6)
            .map((t) => `${t.role === 'user' ? 'User' : 'B345T 44'}: ${t.text.slice(0, 350)}`)
            .join('\n')
        : '';

    const userPrompt = [
      `Task ID: ${taskId}`,
      `Workspace ID: ${workspace.id} (${workspaceType})`,
      `Workspace Path: ${workspacePathLabel}`,
      `Original Request:\n${requestText.slice(0, 3500)}`,
      convoDigest ? `Conversation History:\n${convoDigest}` : '',
      instructions ? `Additional Instructions:\n${instructions.slice(0, 1200)}` : '',
      `Analyst Classification: ${decision.taskCategory ?? decision.mode} (${decision.detectedDomain})`,
      `Objective: ${decision.objective}`,
      existingFiles.length > 0
        ? `Existing Files: ${existingFiles.join(', ')}\n${workspaceSnapshot ? workspaceSnapshot.slice(0, 3500) : ''}`
        : 'Existing Files: none (fresh isolated workspace).',
    ]
      .filter(Boolean)
      .join('\n\n');

    const invokePlanner = async (
      roleLabel: string,
      prompt: string
    ): Promise<Record<string, unknown> | null> => {
      const routePlan = router.planRoute({
        challenge: workspace,
        userPrompt: prompt,
        includeFiles: false,
        modelChoice: requestedModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        maxOutputTokens: 2800,
        allowPaidTiers: budget.allowPaidTiers,
        requireVerifiedZeroPricing: budget.requireVerifiedZeroPricing,
      });

      const result = await router.executeWithFallback(routePlan, () => ({
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: prompt },
        ],
        temperature: 0.2,
        maxOutputTokens: 2800,
      }));

      totalModelCalls += 1;
      modelsUsed.add(result.selectedCandidate.model.id);

      const usage = result.completion.usage;
      const costs = calculateUsageCosts({
        model: result.selectedCandidate.model,
        pricingClass: result.selectedCandidate.pricingClass,
        promptTokens: usage?.promptTokens,
        completionTokens: usage?.completionTokens,
        estimatedPromptTokens: routePlan.contextEstimate.totalRequiredTokens,
        providerReportedCostUsd: usage?.costUsd ?? null,
      });
      if (usage?.totalTokens) actualTotalTokens += usage.totalTokens;
      if (costs.providerReportedCostUsd !== null) {
        providerReportedCostUsd = (providerReportedCostUsd ?? 0) + costs.providerReportedCostUsd;
      } else if (costs.estimatedCostUsd !== null) {
        estimatedCostUsd = (estimatedCostUsd ?? 0) + costs.estimatedCostUsd;
      }

      if (this.usageLedger) {
        await this.usageLedger
          .recordUsage({
            eventId: `${taskId}_plan_${roleLabel}_${totalModelCalls}`,
            runId: taskId,
            taskId: `${taskId}_plan_${roleLabel}_${totalModelCalls}`,
            ownerId,
            challengeId: workspace.id,
            providerId: result.completion.providerId,
            modelId: result.selectedCandidate.model.id,
            pricingClass: result.selectedCandidate.pricingClass,
            promptTokens: usage?.promptTokens ?? null,
            completionTokens: usage?.completionTokens ?? null,
            totalTokens: usage?.totalTokens ?? null,
            estimatedPromptTokens: routePlan.contextEstimate.totalRequiredTokens,
            providerReportedCostUsd: costs.providerReportedCostUsd,
            estimatedCostUsd: costs.estimatedCostUsd,
            pricingDocumented: costs.pricingDocumented,
            recordedAt: new Date().toISOString(),
          })
          .catch(() => {});
      }

      return extractJsonObject(result.completion.text);
    };

    const mergeIntoPlan = (raw: Record<string, unknown>): ImplementationPlan => {
      const rawCtx =
        raw.projectContext && typeof raw.projectContext === 'object'
          ? (raw.projectContext as Record<string, unknown>)
          : {};
      const rawAnalysis =
        raw.analysis && typeof raw.analysis === 'object'
          ? (raw.analysis as Record<string, unknown>)
          : {};
      const rawArch =
        raw.architecture && typeof raw.architecture === 'object'
          ? (raw.architecture as Record<string, unknown>)
          : {};

      return {
        taskId,
        workspaceId: workspace.id,
        workspaceType,
        originalRequest: requestText,
        taskClassification: (decision.taskCategory ?? decision.mode).toLowerCase(),
        projectContext: {
          existingProject: existingFiles.length > 0,
          projectName:
            typeof rawCtx.projectName === 'string' && rawCtx.projectName.trim()
              ? rawCtx.projectName.trim().slice(0, 120)
              : workspace.title,
          workspacePath: workspacePathLabel,
        },
        analysis: {
          requirements: toStringArray(rawAnalysis.requirements, 12),
          assumptions: toStringArray(rawAnalysis.assumptions, 10),
          technicalDecisions: toStringArray(rawAnalysis.technicalDecisions, 10),
          risks: toStringArray(rawAnalysis.risks, 10),
        },
        architecture: {
          frontend: toStringArray(rawArch.frontend, 10),
          backend: toStringArray(rawArch.backend, 10),
          database: toStringArray(rawArch.database, 10),
          integrations: toStringArray(rawArch.integrations, 10),
        },
        implementationPlan: toStepArray(raw.implementationPlan),
        dependencies: toStringArray(raw.dependencies, 16),
        acceptanceCriteria: toStringArray(raw.acceptanceCriteria, 12),
        testingPlan: toStringArray(raw.testingPlan, 10),
        securityRequirements: toStringArray(raw.securityRequirements, 10),
        completionRequirements: toStringArray(raw.completionRequirements, 10),
      };
    };

    try {
      const parsed = await invokePlanner('initial', userPrompt);
      if (!parsed) {
        warnings.push('OpenRouter returned an invalid non-JSON planning response; requesting refinement.');
      }
      let candidate = parsed ? mergeIntoPlan(parsed) : null;
      let validation = candidate ? validateImplementationPlan(candidate, false) : null;
      let refined = false;

      if (!candidate || !validation?.valid) {
        refined = true;
        const refinePrompt = [
          userPrompt,
          `Previous planning output failed validation: ${(validation?.errors ?? ['Output was not valid JSON.']).join(' ')}`,
          'Fix every missing field and return ONLY the complete valid JSON object.',
        ].join('\n\n');
        const refinedJson = await invokePlanner('refine', refinePrompt);
        if (refinedJson) {
          candidate = mergeIntoPlan(refinedJson);
          validation = validateImplementationPlan(candidate, true);
        }
      }

      if (candidate && validation?.valid) {
        const usedModel = Array.from(modelsUsed)[0];
        return {
          plan: candidate,
          validation,
          status: 'completed',
          source: 'openrouter_ai',
          specialistsConsulted,
          contributions: specialistsConsulted.map((s) => ({
            specialist: s,
            status: 'completed',
            summary: `Contributed to validated ${workspaceType} implementation plan.`,
            ...(usedModel ? { modelUsed: usedModel } : {}),
          })),
          modelsUsed: Array.from(modelsUsed),
          totalModelCalls,
          actualTotalTokens,
          providerReportedCostUsd,
          estimatedCostUsd,
          warnings: [...warnings, ...validation.warnings],
        };
      }

      const invalidReason = `OpenRouter planning output failed validation after refinement: ${(validation?.errors ?? ['Invalid JSON response']).join('; ')}.`;
      warnings.push(`${invalidReason} Using deterministic baseline plan.`);
      const fallbackValidation = validateImplementationPlan(baseline, refined);
      return {
        plan: baseline,
        validation: fallbackValidation,
        status: 'invalid_plan',
        source: 'deterministic_fallback',
        specialistsConsulted,
        contributions: specialistsConsulted.map((s) => ({
          specialist: s,
          status: 'failed',
          summary: invalidReason,
        })),
        modelsUsed: Array.from(modelsUsed),
        totalModelCalls,
        actualTotalTokens,
        providerReportedCostUsd,
        estimatedCostUsd,
        error: invalidReason,
        warnings,
      };
    } catch (err) {
      const msg =
        err instanceof RoutingError
          ? err.message
          : err instanceof Error
            ? err.message
            : 'OpenRouter planning request failed.';
      const status: PlanningStatus = /\b(401|403|unauthorized|invalid.*key|user not found)\b/i.test(msg)
        ? 'auth_failed'
        : /no configured free model|no eligible.*model|spending ceiling/i.test(msg)
          ? 'no_eligible_model'
          : /timed out|timeout|aborted/i.test(msg)
            ? 'timeout'
            : 'failed';
      warnings.push(`OpenRouter planning (${status}): ${msg}`);
      const fallbackValidation = validateImplementationPlan(baseline, false);
      return {
        plan: baseline,
        validation: fallbackValidation,
        status,
        source: 'deterministic_fallback',
        specialistsConsulted,
        contributions: specialistsConsulted.map((s) => ({
          specialist: s,
          status: 'failed',
          summary: msg,
        })),
        modelsUsed: Array.from(modelsUsed),
        totalModelCalls,
        actualTotalTokens,
        providerReportedCostUsd,
        estimatedCostUsd,
        error: msg,
        warnings,
      };
    }
  }
}
