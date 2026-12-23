import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AnalystClassificationDecision,
  Challenge,
  GeneralSpecialistRoleId,
  GeneralTaskCategory,
  SpecialistRoleId,
  TaskWorkflowMode,
} from '../../shared/types.js';
import type { ChallengeStore } from '../interfaces/storage.js';
import type { ProviderRegistry } from '../providers/ProviderRegistry.js';
import { isLikelyTextBuffer } from './AgentAnalysisService.js';
import {
  classifyCtfTaskCategory,
  IntelligentModelRouter,
  RoutingError,
} from './IntelligentModelRouter.js';
import { calculateUsageCosts, type ModelUsageLedger } from './ModelUsageLedger.js';
import { selectGeneralSpecialists } from './specialists/GeneralSpecialists.js';
import { selectRelevantSpecialists } from './specialists/SpecialistAgents.js';

const MAX_PREVIEW_BYTES = 16 * 1024;
const MAX_PREVIEW_FILES = 6;

export interface AnalystInput {
  workspace: Challenge;
  description: string;
  instructions?: string;
  officialLinks?: string[];
  clarificationHistory?: Array<{ question: string; answer: string }>;
  isIteration?: boolean;
  hasExistingProjectFiles?: boolean;
  preferredStack?: string;
  modelChoice?: string;
  ownerId?: string;
  maxDurationMs?: number;
  signal?: AbortSignal;
}

interface AttachmentEvidence {
  name: string;
  extension: string;
  sizeBytes: number;
  preview: string;
  isBinary: boolean;
}

function getBudgetPolicy(): {
  allowPaidTiers: boolean;
  maxBudgetUsd: number;
  requireVerifiedZeroPricing: boolean;
} {
  const allowPaidTiers = process.env.ALLOW_PAID_MODEL_EXECUTION?.toLowerCase() === 'true';
  const rawMax = process.env.MAX_USD_BUDGET_PER_RUN?.trim();
  const parsedMax = rawMax !== undefined && rawMax !== '' ? Number(rawMax) : 0;
  const maxBudgetUsd = Number.isFinite(parsedMax) && parsedMax >= 0 ? parsedMax : 0;
  const requireVerifiedZeroPricing = !allowPaidTiers || maxBudgetUsd <= 0;
  return { allowPaidTiers, maxBudgetUsd, requireVerifiedZeroPricing };
}

function extractJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  try {
    const parsed = JSON.parse(candidate.slice(start, end + 1));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function normalizeStringArray(value: unknown, maxItems = 8, maxLen = 220): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .map((v) => v.trim().slice(0, maxLen))
    .slice(0, maxItems);
}

const CTF_BINARY_OR_ARTIFACT_EXT = new Set([
  '.pcap',
  '.pcapng',
  '.cap',
  '.elf',
  '.bin',
  '.so',
  '.exe',
  '.dll',
  '.o',
  '.pyc',
  '.class',
  '.jar',
  '.dmp',
  '.mem',
  '.img',
  '.iso',
  '.dd',
  '.raw',
  '.enc',
  '.cipher',
  '.pem',
  '.key',
  '.wav',
  '.bmp',
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.asm',
  '.s',
]);

const CODE_PROJECT_EXT = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.json',
  '.html',
  '.css',
  '.scss',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.toml',
  '.yaml',
  '.yml',
  '.md',
]);

export function classifyDeterministically(params: {
  workspace: Challenge;
  description: string;
  instructions?: string;
  officialLinks?: string[];
  clarificationHistory?: Array<{ question: string; answer: string }>;
  isIteration?: boolean;
  hasExistingProjectFiles?: boolean;
  preferredStack?: string;
  attachments: AttachmentEvidence[];
}): AnalystClassificationDecision {
  const historyText = (params.clarificationHistory ?? [])
    .map((h) => `Q: ${h.question}\nA: ${h.answer}`)
    .join('\n');
  const fullText = [
    params.description,
    params.instructions ?? '',
    (params.officialLinks ?? []).join(' '),
    historyText,
    params.attachments.map((a) => `${a.name} ${a.preview.slice(0, 600)}`).join('\n'),
  ]
    .join('\n')
    .trim();

  const lower = fullText.toLowerCase();
  const signals: string[] = [];
  let solveScore = 0;
  let buildScore = 0;

  // Strong CTF / SOLVE evidence (content, protocol, format, binary artifacts)
  if (/\b(?:picoctf|ctf\{|flag\{|picoctf\{)\b/i.test(fullText)) {
    solveScore += 6;
    signals.push('Explicit CTF/flag format reference detected.');
  }
  if (/\b(?:find the flag|recover the flag|capture the flag|get the flag|submit the flag|decode this|decrypt this|cipher(?:text)?|caesar|rot13|vigenere|base64|base32|xor key|rsa|small exponent|modulus|pcap|wireshark|steganograph|lsb|exif|elf binary|disassembl|decompile|ghidra|radare|objdump|gdb|buffer overflow|rop chain|format string|ret2win|shellcode|sql injection|ssti|jwt secret|cookie tampering|reverse engineer)\b/i.test(lower)) {
    solveScore += 4;
    signals.push('CTF analysis, cryptography, forensics, or binary exploitation objective detected.');
  }
  if (/\bnc\s+[a-z0-9.-]+\s+\d{2,5}\b/i.test(fullText) || /\bssh\s+-p\s+\d+/i.test(fullText)) {
    solveScore += 4;
    signals.push('Remote CTF netcat/SSH challenge endpoint detected.');
  }
  if (/\b(?:picoctf\.org|challenges\.picoctf\.org|picoctf\.net|chals\.io)\b/i.test(lower)) {
    solveScore += 5;
    signals.push('Official CTF competition host reference detected.');
  }
  const hasHttpUrl = /\bhttps?:\/\/[^\s<>"'`]+/i.test(fullText);
  if (
    hasHttpUrl &&
    (/\bhttps?:\/\/[^\s/:]+:\d{2,5}\b/i.test(fullText) ||
      /\.(?:zip|tar|gz|tgz|7z|pcap|pcapng|bin|elf|exe|pyc|enc|pem|key|img|dd|iso)\b/i.test(lower) ||
      /\b(?:solve|ctf|picoctf|flag|instance|download|artifact|challenge|decrypt|decode|exploit|pwn|inspect)\b/i.test(
        lower
      ))
  ) {
    solveScore += 4;
    signals.push('Remote challenge instance or downloadable artifact URL submitted.');
  }
  if (params.attachments.some((a) => CTF_BINARY_OR_ARTIFACT_EXT.has(a.extension) || a.isBinary)) {
    solveScore += 3;
    signals.push('Attached artifact looks like a binary, capture, archive, or encoded challenge file.');
  }
  if (/\b(?:chall|challenge|vuln|encrypt|ciphertext|encoded|hint|points)\b/i.test(lower) && solveScore > 0) {
    solveScore += 1;
  }

  // Strong software BUILD / modification evidence
  if (/\b(?:build (?:a|an|me|the)|create (?:a|an|me|the)|develop (?:a|an|me|the)|implement (?:a|an|me|the)|make (?:a|an|me|the)|design (?:a|an|me|the)|scaffold|generate (?:a|an|the) (?:app|project|api|website|tool|cli|library|module|script|dashboard|server|frontend|backend))\b/i.test(lower)) {
    buildScore += 5;
    signals.push('Explicit software creation intent detected.');
  }
  if (/\b(?:application|web app|website|landing page|dashboard|rest api|backend|frontend|microservice|cli tool|npm package|react|next\.js|vite|express|fastapi|flask|django|node\.js|typescript|task manag|todo app|portfolio|e-commerce|tracker|calculator app|converter|crud|unit test|responsive)\b/i.test(lower)) {
    buildScore += 3;
    signals.push('Software architecture, framework, or application domain specified.');
  }
  if (/\b(?:fix (?:the|this|a|my)|debug (?:the|this|my)|refactor|add (?:a|an|the) feature|modify (?:the|my)|update (?:the|my)|repair (?:the|my))\b/i.test(lower) &&
      /\b(?:app|application|bug|error|login|form|route|endpoint|component|build|test|code|api|page|website|project|server|module|function)\b/i.test(lower)) {
    buildScore += 4;
    signals.push('Software bug-fix or code modification request detected.');
  }
  if (params.attachments.some((a) => a.name.toLowerCase() === 'package.json' || a.name.toLowerCase() === 'pyproject.toml')) {
    buildScore += 3;
    signals.push('Project manifest attachment detected.');
  } else if (
    params.attachments.length > 0 &&
    params.attachments.every((a) => CODE_PROJECT_EXT.has(a.extension)) &&
    solveScore === 0
  ) {
    buildScore += 2;
    signals.push('Attached files are source code/config files without CTF markers.');
  }

  // Handle user clarification answers directly when clarifying
  if (params.clarificationHistory && params.clarificationHistory.length > 0) {
    const lastAnswer = params.clarificationHistory[params.clarificationHistory.length - 1].answer.toLowerCase();
    if (/\b(?:build|app|software|website|code|project|fix|develop|create)\b/.test(lastAnswer)) {
      buildScore += 8;
      signals.push('User clarification selected software building workflow.');
    } else if (/\b(?:solve|ctf|picoctf|flag|challenge|decode|analyze|binary)\b/.test(lastAnswer)) {
      solveScore += 8;
      signals.push('User clarification selected PicoCTF solving workflow.');
    }
  }

  const isDebugIntent =
    /\b(?:fix|debug|bug|error|broken|crash|exception|failing|failed|traceback|stack trace|not working|doesn't work|won't start|issue in)\b/i.test(
      lower
    );
  const isExplainIntent =
    /^(?:explain|what does|how does|walk me through|summarize|review this code)\b/i.test(
      params.description.trim()
    ) || /\b(?:explain (?:this|the) code|code walkthrough)\b/i.test(lower);
  const trimmedDesc = params.description.trim();
  const isGeneralQuestionIntent =
    !params.isIteration &&
    !params.hasExistingProjectFiles &&
    params.attachments.length === 0 &&
    solveScore < 4 &&
    buildScore < 4 &&
    (trimmedDesc.endsWith('?') ||
      /^(?:explain|describe|define|what is|what are|what's|how do|how does|how can|why is|why do|why does|when should|where can|who is|tell me about|compare|difference between|can you explain|help me understand|recommend|which\b|suggest)\b/i.test(
        trimmedDesc
      )) &&
    !/\b(?:this (?:code|file|repo|project|app|script)|attached|workspace|my (?:app|project|code|site|api|server))\b/i.test(
      lower
    );
  const isAutomateIntent =
    /\b(?:automate|automation|cron|batch script|workflow script|file organizer|scraper|cli tool|bulk rename|csv converter)\b/i.test(
      lower
    );
  const isDataAnalysisIntent =
    /\b(?:data analysis|analyze (?:this|the) (?:csv|dataset|data|logs|metrics)|visualize|chart|statistics|pandas|notebook|report from)\b/i.test(
      lower
    );
  const isModifyIntent =
    Boolean(params.isIteration || params.hasExistingProjectFiles) ||
    (/\b(?:modify|update|change|add (?:a|an|the)|make (?:the|it)|remove (?:the|a)|refactor|improve|redesign|connect|integrate|resize|smaller|bigger|dark mode|light mode)\b/i.test(
      lower
    ) &&
      solveScore < 4);

  const cleanObjective =
    params.description.trim().slice(0, 260) ||
    'Inspect attached workspace files and fulfill the user request.';

  // Follow-up conversational iterations ALWAYS target the existing project (unless explicit CTF)
  if (params.isIteration && solveScore < 6) {
    const taskCategory: GeneralTaskCategory = isDebugIntent ? 'DEBUG_PROJECT' : 'MODIFY_PROJECT';
    const generalSpecialists = selectGeneralSpecialists({
      taskCategory,
      description: fullText,
      hasExistingFiles: true,
    });
    const suggestedStack = params.preferredStack
      ? [params.preferredStack]
      : inferSuggestedStack(fullText);
    return {
      mode: 'BUILD',
      taskCategory,
      generalSpecialists,
      confidence: 'high',
      rationale: isDebugIntent
        ? 'Follow-up instruction asks to debug or fix an issue in the active project workspace.'
        : 'Follow-up instruction modifies or extends the active project workspace.',
      objective: cleanObjective,
      detectedDomain: isDebugIntent ? 'Project Debugging' : 'Project Modification',
      requiredTools: ['workspace_filesystem', 'sandbox_terminal', 'openrouter_planner', 'opencode_builder'],
      suggestedStack,
      selectedSpecialists: [],
      executionPlan: [
        'Inspect existing project files and preserve all working features.',
        `Coordinate specialists (${generalSpecialists.join(', ')}) to apply targeted edits.`,
        'Update or add automated checks matching the requested change.',
        'Re-run workspace verification commands and inspect real output.',
        'Refresh project preview state and report concrete results.',
      ],
      classifiedBy: 'deterministic_heuristic',
      signals: [...signals, 'Active project conversational iteration detected.'],
    };
  }

  // Determine high-level workflow mode (general-purpose BUILD is default for software tasks!)
  const wordCount = params.description.trim().split(/\s+/).filter(Boolean).length;
  const bothStrongAndClose =
    solveScore >= 4 && buildScore >= 4 && Math.abs(solveScore - buildScore) <= 1;
  const tooVague =
    solveScore === 0 &&
    buildScore === 0 &&
    !isDebugIntent &&
    !isExplainIntent &&
    !isGeneralQuestionIntent &&
    !isAutomateIntent &&
    !isDataAnalysisIntent &&
    !isModifyIntent;
  const veryShortUnclear =
    wordCount <= 3 &&
    params.attachments.length === 0 &&
    solveScore < 4 &&
    buildScore < 4 &&
    !isDebugIntent &&
    !isExplainIntent &&
    !isGeneralQuestionIntent &&
    !isAutomateIntent &&
    !isDataAnalysisIntent;

  let mode: TaskWorkflowMode;
  let confidence: 'high' | 'medium' | 'low';
  let rationale: string;
  let clarificationQuestion: string | undefined;

  if (bothStrongAndClose) {
    mode = 'NEEDS_CLARIFICATION';
    confidence = 'low';
    rationale = 'The request contains both software development and security/CTF signals with similar weight.';
    clarificationQuestion =
      'Should B345T 44 build/modify a software project, or analyze this as a security/CTF challenge?';
  } else if (tooVague || veryShortUnclear) {
    mode = 'NEEDS_CLARIFICATION';
    confidence = 'low';
    rationale = 'The request needs a bit more detail before planning implementation.';
    clarificationQuestion =
      'What would you like B345T 44 to build, fix, or analyze? Share the goal, features, or attach project files.';
  } else if (solveScore > buildScore && solveScore >= 4) {
    mode = 'SOLVE';
    confidence = solveScore - buildScore >= 4 ? 'high' : 'medium';
    rationale =
      signals.length > 0
        ? `Classified as optional Security / CTF analysis based on: ${signals.slice(0, 3).join(' ')}`
        : 'Classified as optional Security / CTF analysis based on attached artifacts.';
  } else if (isGeneralQuestionIntent && wordCount >= 4) {
    mode = 'ASSISTANT';
    confidence = 'high';
    rationale = 'Conversational question without project file edits or CTF challenge markers — routed to B345T 44 Assistant.';
  } else {
    mode = 'BUILD';
    confidence =
      buildScore >= 4 || isDebugIntent || isAutomateIntent || isDataAnalysisIntent
        ? 'high'
        : 'medium';
    rationale =
      signals.length > 0
        ? `Classified as general software task based on: ${signals.slice(0, 3).join(' ')}`
        : 'Classified as a general-purpose software development task.';
  }

  if (mode === 'ASSISTANT') {
    return {
      mode: 'ASSISTANT',
      taskCategory: 'GENERAL_ASSISTANCE',
      generalSpecialists: [],
      confidence,
      rationale,
      objective: cleanObjective,
      detectedDomain: 'General Assistance',
      requiredTools: ['conversational_assistant'],
      selectedSpecialists: [],
      executionPlan: [
        'Route conversational question to B345T 44 Assistant.',
        'Respond concisely using configured OpenRouter model without creating an empty workspace.',
      ],
      classifiedBy: 'deterministic_heuristic',
      signals: [...signals, 'General conversational question detected.'],
    };
  }


  if (mode === 'SOLVE') {
    const taskCat = classifyCtfTaskCategory(params.workspace, params.description);
    const selection = selectRelevantSpecialists(params.workspace, taskCat, params.description);
    const selectedSpecialists: SpecialistRoleId[] = selection.selected.map((s) => s.role);
    return {
      mode: 'SOLVE',
      taskCategory: 'SECURITY_CTF',
      generalSpecialists: ['security_reviewer'],
      confidence,
      rationale,
      objective: cleanObjective,
      detectedDomain: taskCat,
      requiredTools: ['workspace_inspector', 'openrouter_specialists', 'opencode_analyst', 'flag_verifier'],
      selectedSpecialists,
      executionPlan: [
        'Inspect challenge description, attached files, and remote instance metadata in the isolated workspace.',
        `Coordinate optional CTF specialist analysts (${selectedSpecialists.join(', ')}) through OpenRouter.`,
        'Consult OpenCode (when enabled and reachable) for workspace artifact inspection.',
        'Cross-check leads in bounded iterative rounds and reject unsupported candidates.',
        'Independently verify any candidate flag against concrete workspace evidence.',
      ],
      classifiedBy: 'deterministic_heuristic',
      signals,
    };
  }

  if (mode === 'BUILD') {
    let taskCategory: GeneralTaskCategory;
    if (isExplainIntent && !params.isIteration) {
      taskCategory = 'EXPLAIN_CODE';
    } else if (isDebugIntent) {
      taskCategory = 'DEBUG_PROJECT';
    } else if (isAutomateIntent) {
      taskCategory = 'AUTOMATE_TASK';
    } else if (isDataAnalysisIntent) {
      taskCategory = 'DATA_ANALYSIS';
    } else if (isModifyIntent && buildScore < 6) {
      taskCategory = 'MODIFY_PROJECT';
    } else if (buildScore >= 3) {
      taskCategory = 'NEW_PROJECT';
    } else {
      taskCategory = 'OTHER';
    }

    const generalSpecialists = selectGeneralSpecialists({
      taskCategory,
      description: fullText,
      hasExistingFiles: Boolean(params.hasExistingProjectFiles || params.attachments.length > 0),
    });
    const suggestedStack = params.preferredStack
      ? [params.preferredStack]
      : inferSuggestedStack(fullText);

    return {
      mode: 'BUILD',
      taskCategory,
      generalSpecialists,
      confidence,
      rationale,
      objective: cleanObjective,
      detectedDomain: inferBuildDomain(fullText),
      requiredTools:
        taskCategory === 'EXPLAIN_CODE'
          ? ['workspace_filesystem', 'openrouter_planner']
          : ['workspace_filesystem', 'sandbox_terminal', 'openrouter_planner', 'opencode_builder'],
      suggestedStack,
      selectedSpecialists: [],
      executionPlan:
        taskCategory === 'EXPLAIN_CODE'
          ? [
              'Inspect attached or workspace source files and identify architecture.',
              'Trace key control flow, data models, and dependencies.',
              'Provide a clear, grounded explanation with concrete file references.',
            ]
          : [
              `Plan ${taskCategory === 'NEW_PROJECT' ? 'modular project architecture' : 'targeted workspace changes'} using ${generalSpecialists.join(', ')}.`,
              `Implement complete working files (${suggestedStack.join(', ')}) plus automated checks inside the isolated workspace.`,
              'Collaborate with OpenCode (when enabled and reachable) to inspect, write, and refine files.',
              'Execute permitted verification commands (syntax checks, unit tests, and build checks).',
              'Review real terminal output, fix any defects across bounded rounds, and start preview when runnable.',
            ],
      classifiedBy: 'deterministic_heuristic',
      signals,
    };
  }

  return {
    mode: 'NEEDS_CLARIFICATION',
    taskCategory: 'OTHER',
    generalSpecialists: [],
    confidence: 'low',
    rationale,
    objective: cleanObjective,
    detectedDomain: 'ambiguous',
    requiredTools: [],
    selectedSpecialists: [],
    executionPlan: ['Ask one concise clarifying question before initializing execution.'],
    clarificationQuestion,
    classifiedBy: 'deterministic_heuristic',
    signals,
  };
}

function inferSuggestedStack(text: string): string[] {
  const lower = text.toLowerCase();
  if (/\b(?:python|fastapi|flask|django|pytest|cli script in python)\b/.test(lower)) {
    return ['Python 3', 'unittest'];
  }
  if (/\b(?:typescript|vite|react)\b/.test(lower)) {
    return ['TypeScript', 'Node.js', 'node:test'];
  }
  if (/\b(?:express|rest api|backend|api server|node\.js|node)\b/.test(lower)) {
    return ['Node.js', 'JavaScript (ESM)', 'node:test'];
  }
  if (/\b(?:website|landing page|portfolio|responsive|html|css|dashboard|task management|todo app|school)\b/.test(lower)) {
    return ['HTML5', 'CSS3', 'JavaScript (ESM)', 'Node.js tests'];
  }
  return ['Node.js', 'JavaScript (ESM)', 'node:test'];
}

function inferBuildDomain(text: string): string {
  const lower = text.toLowerCase();
  if (/\b(?:fix|bug|debug|refactor|error|login)\b/.test(lower)) return 'Software Bug Fix / Modification';
  if (/\b(?:api|backend|server|endpoint|express|fastapi|flask)\b/.test(lower)) return 'Backend API / Service';
  if (/\b(?:python|script|cli|automation)\b/.test(lower)) return 'Python / CLI Tool';
  if (/\b(?:website|landing|portfolio|school|responsive|dashboard|app)\b/.test(lower)) return 'Web Application';
  return 'Software Project';
}

export class AnalystRouterService {
  private readonly store: ChallengeStore;
  private readonly registry: ProviderRegistry;
  private readonly usageLedger?: ModelUsageLedger;

  constructor(deps: {
    store: ChallengeStore;
    registry: ProviderRegistry;
    usageLedger?: ModelUsageLedger;
  }) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.usageLedger = deps.usageLedger;
  }

  private async gatherAttachmentEvidence(workspace: Challenge): Promise<AttachmentEvidence[]> {
    const results: AttachmentEvidence[] = [];
    for (const file of workspace.files.slice(0, MAX_PREVIEW_FILES)) {
      const ext = path.extname(file.originalName).toLowerCase();
      let preview = '';
      let isBinary = CTF_BINARY_OR_ARTIFACT_EXT.has(ext);
      try {
        const resolved = await this.store.resolveFileDownload(workspace.id, file.id);
        if (resolved?.absolutePath) {
          const handle = await fs.open(resolved.absolutePath, 'r');
          try {
            const buf = Buffer.alloc(Math.min(file.sizeBytes || MAX_PREVIEW_BYTES, MAX_PREVIEW_BYTES));
            const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
            const slice = buf.subarray(0, bytesRead);
            isBinary = slice.length > 0 && !isLikelyTextBuffer(slice);
            if (!isBinary) {
              preview = slice.toString('utf-8').slice(0, 1200);
            }
          } finally {
            await handle.close();
          }
        }
      } catch {
        // Non-fatal
      }
      results.push({
        name: file.originalName,
        extension: ext,
        sizeBytes: file.sizeBytes,
        preview,
        isBinary,
      });
    }
    return results;
  }

  public async classifyAndPlan(input: AnalystInput): Promise<AnalystClassificationDecision> {
    const attachments = await this.gatherAttachmentEvidence(input.workspace);
    const heuristic = classifyDeterministically({
      workspace: input.workspace,
      description: input.description,
      instructions: input.instructions,
      officialLinks: input.officialLinks,
      clarificationHistory: input.clarificationHistory,
      isIteration: input.isIteration,
      hasExistingProjectFiles: input.hasExistingProjectFiles,
      preferredStack: input.preferredStack,
      attachments,
    });

    // Attempt OpenRouter analyst classification whenever an eligible configured model exists
    const hasConfiguredProvider = this.registry.listProviderSummaries().some((p) => p.configured);
    if (!hasConfiguredProvider) {
      return heuristic;
    }

    const { allowPaidTiers, requireVerifiedZeroPricing } = getBudgetPolicy();
    const router = new IntelligentModelRouter(this.registry, {
      maxAttempts: 2,
      maxTotalDurationMs: input.maxDurationMs ?? 25_000,
    });

    const attachmentSummary =
      attachments.length > 0
        ? attachments
            .map(
              (a) =>
                `- ${a.name} (${a.sizeBytes} B, ${a.isBinary ? 'binary' : 'text'})${
                  a.preview ? `: ${a.preview.slice(0, 300).replace(/\s+/g, ' ')}` : ''
                }`
            )
            .join('\n')
        : 'None';

    const clarificationText =
      input.clarificationHistory && input.clarificationHistory.length > 0
        ? input.clarificationHistory
            .map((c, idx) => `Round ${idx + 1} Q: ${c.question}\nRound ${idx + 1} A: ${c.answer}`)
            .join('\n')
        : 'None';

    const systemPrompt = [
      'You are the central Analyst Team for B345T 44, a general-purpose autonomous AI software development platform.',
      'Inspect the full user request, context, preferred stack, existing workspace state, and attached files.',
      'Classify the task into one internal taskCategory:',
      '- NEW_PROJECT: Building a new app, website, API, tool, or project.',
      '- MODIFY_PROJECT: Editing, extending, restyling, or iterating on an existing project.',
      '- DEBUG_PROJECT: Diagnosing and fixing bugs, errors, or failing tests.',
      '- EXPLAIN_CODE: Explaining or reviewing code without changing files.',
      '- AUTOMATE_TASK: Writing automation, CLI, or workflow scripts.',
      '- DATA_ANALYSIS: Processing, analyzing, or reporting on datasets/logs.',
      '- SECURITY_CTF: Genuine security/Capture The Flag challenge analysis with CTF markers or artifacts.',
      '- CHALLENGE_ANALYSIS: Analyzing a submitted CTF resource, link, or challenge prompt.',
      '- GENERAL_ASSISTANCE: General conceptual or conversational question that does not require creating/modifying a workspace.',
      '- OTHER: Any other software task.',
      'And map to workflow mode: "BUILD" (for software tasks in AI Studio Builder), "SOLVE" (for CTF Challenge Lab), "ASSISTANT" (for general conversational questions), or "NEEDS_CLARIFICATION" (only when genuinely ambiguous).',
      'Respond with ONLY a single valid JSON object matching this schema:',
      '{',
      '  "mode": "BUILD" | "SOLVE" | "ASSISTANT" | "NEEDS_CLARIFICATION",',
      '  "taskCategory": "NEW_PROJECT" | "MODIFY_PROJECT" | "DEBUG_PROJECT" | "EXPLAIN_CODE" | "AUTOMATE_TASK" | "DATA_ANALYSIS" | "SECURITY_CTF" | "CHALLENGE_ANALYSIS" | "GENERAL_ASSISTANCE" | "NEEDS_CLARIFICATION" | "OTHER",',
      '  "generalSpecialists": ["software_architect" | "frontend_developer" | "backend_developer" | "database_engineer" | "ui_ux_specialist" | "debugging_specialist" | "testing_qa" | "security_reviewer" | "code_reviewer" | "documentation_specialist"],',
      '  "confidence": "high" | "medium" | "low",',
      '  "rationale": "concise 1-2 sentence evidence-based reason",',
      '  "objective": "clear 1-sentence objective",',
      '  "detectedDomain": "e.g. Web Application, E-Commerce, Backend API, Python Tool, Data Analysis, Security / CTF",',
      '  "suggestedStack": ["optional stack items"],',
      '  "requiredTools": ["tool/capability names"],',
      '  "executionPlan": ["3-6 concrete ordered steps"],',
      '  "clarificationQuestion": "single concise question if mode is NEEDS_CLARIFICATION",',
      '  "signals": ["specific evidence signals observed"]',
      '}',
    ].join('\n');

    const userPrompt = [
      `User Request:\n${input.description.slice(0, 4000)}`,
      input.isIteration ? 'Context: This is a follow-up iteration on an existing project workspace.' : '',
      input.hasExistingProjectFiles ? 'Workspace State: Contains existing project files.' : 'Workspace State: New/empty workspace.',
      input.preferredStack ? `Preferred Tech Stack: ${input.preferredStack}` : '',
      input.instructions ? `Additional Instructions:\n${input.instructions.slice(0, 1500)}` : '',
      input.officialLinks?.length ? `Links:\n${input.officialLinks.join('\n')}` : '',
      `Attached Files:\n${attachmentSummary}`,
      `Prior Clarifications:\n${clarificationText}`,
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const requestedModel =
        input.modelChoice || process.env.OPENROUTER_DEFAULT_MODEL?.trim() || 'auto';
      const plan = router.planRoute({
        challenge: input.workspace,
        userPrompt,
        includeFiles: false,
        modelChoice: requestedModel,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        maxOutputTokens: 700,
        allowPaidTiers,
        requireVerifiedZeroPricing,
      });

      const execResult = await router.executeWithFallback(
        plan,
        () => ({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          temperature: 0.1,
          maxOutputTokens: 700,
        }),
        input.signal
      );

      if (this.usageLedger && input.ownerId) {
        const usage = execResult.completion.usage;
        const costs = calculateUsageCosts({
          model: execResult.selectedCandidate.model,
          pricingClass: execResult.selectedCandidate.pricingClass,
          promptTokens: usage?.promptTokens,
          completionTokens: usage?.completionTokens,
          estimatedPromptTokens: plan.contextEstimate.totalRequiredTokens,
          providerReportedCostUsd: usage?.costUsd ?? null,
        });
        const nowIso = new Date().toISOString();
        const eventSuffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
        await this.usageLedger
          .recordUsage({
            eventId: `analyst_${eventSuffix}`,
            runId: `analyst_${input.workspace.id}`,
            taskId: `analyst_${eventSuffix}`,
            ownerId: input.ownerId,
            challengeId: input.workspace.id,
            providerId: execResult.completion.providerId,
            modelId: execResult.selectedCandidate.model.id,
            pricingClass: execResult.selectedCandidate.pricingClass,
            promptTokens: usage?.promptTokens ?? null,
            completionTokens: usage?.completionTokens ?? null,
            totalTokens: usage?.totalTokens ?? null,
            estimatedPromptTokens: plan.contextEstimate.totalRequiredTokens,
            providerReportedCostUsd: costs.providerReportedCostUsd,
            estimatedCostUsd: costs.estimatedCostUsd,
            pricingDocumented: costs.pricingDocumented,
            recordedAt: nowIso,
          })
          .catch(() => {});
      }

      const parsed = extractJsonObject(execResult.completion.text);
      if (!parsed) {
        return {
          ...heuristic,
          rationale: `${heuristic.rationale} (AI analyst output was non-JSON; used structured evidence fallback.)`,
        };
      }

      const rawMode = typeof parsed.mode === 'string' ? parsed.mode.toUpperCase().trim() : '';
      const mode: TaskWorkflowMode =
        rawMode === 'BUILD' ||
        rawMode === 'SOLVE' ||
        rawMode === 'ASSISTANT' ||
        rawMode === 'NEEDS_CLARIFICATION'
          ? rawMode
          : heuristic.mode;

      const rawConf = typeof parsed.confidence === 'string' ? parsed.confidence.toLowerCase() : '';
      const confidence =
        rawConf === 'high' || rawConf === 'medium' || rawConf === 'low'
          ? rawConf
          : heuristic.confidence;

      const validCategories = new Set<GeneralTaskCategory>([
        'NEW_PROJECT',
        'MODIFY_PROJECT',
        'DEBUG_PROJECT',
        'EXPLAIN_CODE',
        'AUTOMATE_TASK',
        'DATA_ANALYSIS',
        'SECURITY_CTF',
        'CHALLENGE_ANALYSIS',
        'GENERAL_ASSISTANCE',
        'NEEDS_CLARIFICATION',
        'OTHER',
      ]);
      const rawCat =
        typeof parsed.taskCategory === 'string'
          ? (parsed.taskCategory.toUpperCase().trim() as GeneralTaskCategory)
          : undefined;
      const taskCategory: GeneralTaskCategory =
        rawCat && validCategories.has(rawCat)
          ? rawCat
          : mode === 'SOLVE'
            ? 'SECURITY_CTF'
            : mode === 'ASSISTANT'
              ? 'GENERAL_ASSISTANCE'
              : heuristic.taskCategory ?? 'NEW_PROJECT';

      const validGeneralRoles = new Set<GeneralSpecialistRoleId>([
        'software_architect',
        'frontend_developer',
        'backend_developer',
        'database_engineer',
        'ui_ux_specialist',
        'debugging_specialist',
        'testing_qa',
        'security_reviewer',
        'code_reviewer',
        'documentation_specialist',
      ]);
      const parsedRoles = normalizeStringArray(parsed.generalSpecialists, 6, 40).filter(
        (r): r is GeneralSpecialistRoleId => validGeneralRoles.has(r as GeneralSpecialistRoleId)
      );
      const generalSpecialists: GeneralSpecialistRoleId[] =
        parsedRoles.length > 0
          ? parsedRoles
          : selectGeneralSpecialists({
              taskCategory,
              description: input.description,
              hasExistingFiles: input.hasExistingProjectFiles,
            });

      const executionPlan = normalizeStringArray(parsed.executionPlan, 6, 260);
      const selectedSpecialists: SpecialistRoleId[] =
        mode === 'SOLVE' ? heuristic.selectedSpecialists : [];

      return {
        mode,
        taskCategory,
        generalSpecialists,
        confidence,
        rationale:
          typeof parsed.rationale === 'string' && parsed.rationale.trim()
            ? parsed.rationale.trim().slice(0, 400)
            : heuristic.rationale,
        objective:
          typeof parsed.objective === 'string' && parsed.objective.trim()
            ? parsed.objective.trim().slice(0, 300)
            : heuristic.objective,
        detectedDomain:
          typeof parsed.detectedDomain === 'string' && parsed.detectedDomain.trim()
            ? parsed.detectedDomain.trim().slice(0, 100)
            : heuristic.detectedDomain,
        requiredTools: normalizeStringArray(parsed.requiredTools, 8, 80).length
          ? normalizeStringArray(parsed.requiredTools, 8, 80)
          : heuristic.requiredTools,
        ...(mode === 'BUILD'
          ? {
              suggestedStack: normalizeStringArray(parsed.suggestedStack, 6, 60).length
                ? normalizeStringArray(parsed.suggestedStack, 6, 60)
                : heuristic.suggestedStack,
            }
          : {}),
        selectedSpecialists,
        executionPlan: executionPlan.length > 0 ? executionPlan : heuristic.executionPlan,
        ...(mode === 'NEEDS_CLARIFICATION'
          ? {
              clarificationQuestion:
                typeof parsed.clarificationQuestion === 'string' && parsed.clarificationQuestion.trim()
                  ? parsed.clarificationQuestion.trim().slice(0, 260)
                  : heuristic.clarificationQuestion ??
                    'What would you like B345T 44 to build, fix, or analyze?',
            }
          : {}),
        classifiedBy: 'openrouter_ai',
        modelUsed: execResult.selectedCandidate.model.id,
        signals:
          normalizeStringArray(parsed.signals, 6, 180).length > 0
            ? normalizeStringArray(parsed.signals, 6, 180)
            : heuristic.signals,
      };
    } catch (err) {
      if (err instanceof RoutingError) {
        return {
          ...heuristic,
          rationale: `${heuristic.rationale} (OpenRouter analyst unavailable: ${err.message})`,
        };
      }
      return heuristic;
    }
  }
}
