import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  AnalystClassificationDecision,
  GeneralSpecialistRoleId,
  OrchestratorLogicalRoleId,
  OrchestratorSpecialistStatus,
  OrchestratorSpecialistTelemetry,
} from '../../shared/types.js';

interface LogicalRoleDefinition {
  role: OrchestratorLogicalRoleId;
  displayName: string;
  category: 'core' | 'engineering' | 'quality';
  responsibility: string;
  dependencies: OrchestratorLogicalRoleId[];
}

export const LOGICAL_ROLE_DEFINITIONS: readonly LogicalRoleDefinition[] = [
  {
    role: 'analyst',
    displayName: 'Analyst Agent',
    category: 'core',
    responsibility: 'Classifies user intent (BUILD, SOLVE, or clarification) and identifies domain, tech stack, and attached evidence.',
    dependencies: [],
  },
  {
    role: 'planner',
    displayName: 'Planning Agent',
    category: 'core',
    responsibility: 'Decomposes objectives into ordered execution steps and coordinates specialist handoffs.',
    dependencies: ['analyst'],
  },
  {
    role: 'software_architect',
    displayName: 'Software Architect',
    category: 'engineering',
    responsibility: 'Designs module boundaries, file layout, interfaces, and runtime entrypoints.',
    dependencies: ['planner'],
  },
  {
    role: 'frontend_developer',
    displayName: 'Frontend Developer',
    category: 'engineering',
    responsibility: 'Builds responsive interfaces, state management, and interactive client flows.',
    dependencies: ['software_architect'],
  },
  {
    role: 'backend_developer',
    displayName: 'Backend Developer',
    category: 'engineering',
    responsibility: 'Implements API routes, business logic, configuration, and server entrypoints.',
    dependencies: ['software_architect'],
  },
  {
    role: 'database_engineer',
    displayName: 'Database Engineer',
    category: 'engineering',
    responsibility: 'Designs data schemas, persistence helpers, and query safety.',
    dependencies: ['software_architect'],
  },
  {
    role: 'ui_ux_specialist',
    displayName: 'UI/UX Specialist',
    category: 'engineering',
    responsibility: 'Refines visual hierarchy, accessibility, layout contrast, and interaction clarity.',
    dependencies: ['frontend_developer'],
  },
  {
    role: 'opencode_executor',
    displayName: 'OpenCode Workspace Coder',
    category: 'engineering',
    responsibility: 'Executes autonomous workspace file authoring, refactoring, and targeted multi-round fixes inside isolated /workspace.',
    dependencies: ['software_architect'],
  },
  {
    role: 'debugging_specialist',
    displayName: 'Debugging Specialist',
    category: 'quality',
    responsibility: 'Diagnoses failing tests, syntax errors, and runtime regressions from terminal output and coordinates fixes.',
    dependencies: ['opencode_executor', 'testing_qa'],
  },
  {
    role: 'testing_qa',
    displayName: 'Testing & QA Agent',
    category: 'quality',
    responsibility: 'Runs real syntax, build, and automated unit/integration test commands inside the isolated workspace.',
    dependencies: ['opencode_executor'],
  },
  {
    role: 'security_reviewer',
    displayName: 'Security Reviewer',
    category: 'quality',
    responsibility: 'Audits generated files for leaked secrets, unsafe sinks, path traversal, and shell-injection patterns.',
    dependencies: ['opencode_executor'],
  },
  {
    role: 'code_reviewer',
    displayName: 'Code Reviewer',
    category: 'quality',
    responsibility: 'Reviews modularity, edge-case handling, and adherence to project requirements.',
    dependencies: ['opencode_executor'],
  },
  {
    role: 'documentation_specialist',
    displayName: 'Documentation Specialist',
    category: 'quality',
    responsibility: 'Ensures README / usage notes and inline documentation explain setup and behavior clearly.',
    dependencies: ['code_reviewer'],
  },
  {
    role: 'verification_analyst',
    displayName: 'Independent Verification',
    category: 'quality',
    responsibility: 'Independently confirms files exist on disk, tests pass, security audit clears, and rejects unverified text claims.',
    dependencies: ['testing_qa', 'security_reviewer', 'code_reviewer'],
  },
];

export function createIdleSpecialistRoster(): OrchestratorSpecialistTelemetry[] {
  return LOGICAL_ROLE_DEFINITIONS.map((def) => ({
    role: def.role,
    displayName: def.displayName,
    category: def.category,
    status: 'idle',
    responsibility: def.responsibility,
    dependencies: [...def.dependencies],
  }));
}

export function createQueuedSpecialistRoster(): OrchestratorSpecialistTelemetry[] {
  const now = new Date().toISOString();
  return LOGICAL_ROLE_DEFINITIONS.map((def) => ({
    role: def.role,
    displayName: def.displayName,
    category: def.category,
    status: def.role === 'analyst' ? 'running' : 'queued',
    responsibility: def.responsibility,
    dependencies: [...def.dependencies],
    ...(def.role === 'analyst' ? { startedAt: now } : {}),
  }));
}

export function updateSpecialistInRoster(
  roster: OrchestratorSpecialistTelemetry[],
  role: OrchestratorLogicalRoleId,
  patch: Partial<Omit<OrchestratorSpecialistTelemetry, 'role' | 'displayName' | 'category' | 'dependencies'>>
): OrchestratorSpecialistTelemetry[] {
  const now = new Date().toISOString();
  return roster.map((item) => {
    if (item.role !== role) return item;
    const nextStatus: OrchestratorSpecialistStatus = patch.status ?? item.status;
    return {
      ...item,
      ...patch,
      status: nextStatus,
      startedAt:
        item.startedAt ??
        (nextStatus === 'running' || nextStatus === 'completed' || nextStatus === 'failed'
          ? now
          : undefined),
      completedAt:
        nextStatus === 'completed' || nextStatus === 'failed' || nextStatus === 'skipped'
          ? patch.completedAt ?? now
          : item.completedAt,
    };
  });
}

export function applyAnalystDecisionToRoster(
  roster: OrchestratorSpecialistTelemetry[],
  decision: AnalystClassificationDecision
): OrchestratorSpecialistTelemetry[] {
  const now = new Date().toISOString();
  const selected = new Set<GeneralSpecialistRoleId>(decision.generalSpecialists ?? []);
  const isBuild = decision.mode === 'BUILD';
  const isSolve = decision.mode === 'SOLVE';

  let next = updateSpecialistInRoster(roster, 'analyst', {
    status: 'completed',
    ...(decision.modelUsed ? { modelUsed: decision.modelUsed } : {}),
    outputSummary: `Classified as ${decision.taskCategory ?? decision.mode} (${decision.detectedDomain}, ${decision.confidence} confidence).`,
    completedAt: now,
  });

  if (decision.mode === 'NEEDS_CLARIFICATION') {
    next = updateSpecialistInRoster(next, 'planner', {
      status: 'completed',
      outputSummary: 'Requested concise clarification before launching build/solve specialists.',
      completedAt: now,
    });
    for (const def of LOGICAL_ROLE_DEFINITIONS) {
      if (def.role !== 'analyst' && def.role !== 'planner') {
        next = updateSpecialistInRoster(next, def.role, {
          status: 'skipped',
          outputSummary: 'Awaiting user clarification.',
        });
      }
    }
    return next;
  }

  next = updateSpecialistInRoster(next, 'planner', {
    status: 'completed',
    ...(decision.modelUsed ? { modelUsed: decision.modelUsed } : {}),
    outputSummary: `Prepared ${decision.executionPlan.length}-step execution plan${decision.suggestedStack?.length ? ` (${decision.suggestedStack.join(', ')})` : ''}.`,
    completedAt: now,
  });

  if (isSolve) {
    // General UI/DB/doc roles marked skipped with clear reason when running CTF Solve workflow
    const buildOnly: OrchestratorLogicalRoleId[] = [
      'frontend_developer',
      'backend_developer',
      'database_engineer',
      'ui_ux_specialist',
      'documentation_specialist',
    ];
    for (const role of buildOnly) {
      next = updateSpecialistInRoster(next, role, {
        status: 'skipped',
        outputSummary: 'Not required for CTF challenge analysis workflow.',
      });
    }
    next = updateSpecialistInRoster(next, 'software_architect', {
      status: 'skipped',
      outputSummary: 'Replaced by domain CTF specialist analysts.',
    });
    return next;
  }

  if (isBuild) {
    const optionalEngineering: GeneralSpecialistRoleId[] = [
      'frontend_developer',
      'backend_developer',
      'database_engineer',
      'ui_ux_specialist',
      'documentation_specialist',
    ];
    for (const role of optionalEngineering) {
      if (!selected.has(role) && selected.size > 0) {
        next = updateSpecialistInRoster(next, role, {
          status: 'skipped',
          outputSummary: `Not selected for ${decision.taskCategory ?? 'this'} scope.`,
        });
      }
    }
  }

  return next;
}

export interface StaticSecurityAuditResult {
  passed: boolean;
  filesAudited: number;
  findings: string[];
  criticalIssues: string[];
  hasDocs: boolean;
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Hardcoded OpenRouter key', regex: /\bsk-or-v1-[a-zA-Z0-9_-]{12,}/ },
  { label: 'Hardcoded AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Hardcoded PEM private key', regex: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

const SECURITY_SINK_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Dynamic code execution via eval()', regex: /\beval\s*\(/ },
  { label: 'Dynamic constructor via new Function()', regex: /\bnew\s+Function\s*\(/ },
  { label: 'Unsanitized child_process shell: true', regex: /shell\s*:\s*true\b/ },
];

export async function auditWorkspaceSecurityAndCode(
  workspaceDir: string,
  relPaths: string[]
): Promise<StaticSecurityAuditResult> {
  const resolvedBase = path.resolve(workspaceDir);
  const findings: string[] = [];
  const criticalIssues: string[] = [];
  let filesAudited = 0;
  let hasDocs = false;

  for (const rel of relPaths.slice(0, 32)) {
    const cleanRel = rel.replace(/^\/+/, '');
    if (cleanRel.toLowerCase().endsWith('.md')) {
      hasDocs = true;
    }
    const full = path.resolve(resolvedBase, cleanRel);
    if (!full.startsWith(resolvedBase + path.sep)) continue;
    try {
      const stat = await fs.lstat(full);
      if (stat.isSymbolicLink()) {
        criticalIssues.push(`Symlink blocked in workspace: ${cleanRel}`);
        continue;
      }
      if (!stat.isFile() || stat.size > 256 * 1024) continue;
      const content = await fs.readFile(full, 'utf-8');
      filesAudited += 1;

      for (const pat of SECRET_PATTERNS) {
        if (pat.regex.test(content)) {
          criticalIssues.push(`${pat.label} detected in ${cleanRel}`);
        }
      }
      for (const pat of SECURITY_SINK_PATTERNS) {
        if (pat.regex.test(content)) {
          findings.push(`${pat.label} in ${cleanRel}`);
        }
      }
    } catch {
      // Skip unreadable file
    }
  }

  return {
    passed: criticalIssues.length === 0,
    filesAudited,
    findings,
    criticalIssues,
    hasDocs,
  };
}
