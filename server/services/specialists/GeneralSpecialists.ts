import type {
  GeneralSpecialistProfile,
  GeneralSpecialistRoleId,
  GeneralTaskCategory,
} from '../../../shared/types.js';

export const GENERAL_SPECIALIST_CATALOG: Record<
  GeneralSpecialistRoleId,
  GeneralSpecialistProfile
> = {
  software_architect: {
    role: 'software_architect',
    displayName: 'Software Architect',
    focus: 'Modular architecture, file layout, interfaces, dependencies, and maintainable design.',
  },
  frontend_developer: {
    role: 'frontend_developer',
    displayName: 'Frontend Developer',
    focus: 'Interactive UI components, client-side state, routing, accessibility, and responsive layouts.',
  },
  backend_developer: {
    role: 'backend_developer',
    displayName: 'Backend Developer',
    focus: 'HTTP APIs, business logic, input validation, error handling, and server entrypoints.',
  },
  database_engineer: {
    role: 'database_engineer',
    displayName: 'Database Engineer',
    focus: 'Schemas, persistence models, safe parameterized data access, and seed/migration design.',
  },
  ui_ux_specialist: {
    role: 'ui_ux_specialist',
    displayName: 'UI/UX Specialist',
    focus: 'Typography, hierarchy, spacing, dark/light contrast, empty states, and user workflows.',
  },
  debugging_specialist: {
    role: 'debugging_specialist',
    displayName: 'Debugging Specialist',
    focus: 'Root-cause diagnosis from real logs, stack traces, failing tests, and targeted fixes.',
  },
  testing_qa: {
    role: 'testing_qa',
    displayName: 'Testing and QA Specialist',
    focus: 'Runnable automated unit/integration tests, edge-case coverage, and build verification.',
  },
  security_reviewer: {
    role: 'security_reviewer',
    displayName: 'Security Reviewer',
    focus: 'Input validation, path confinement, safe rendering, auth boundaries, and secret hygiene.',
  },
  code_reviewer: {
    role: 'code_reviewer',
    displayName: 'Code Reviewer',
    focus: 'Readability, dead-code removal, contract consistency, and regression prevention.',
  },
  documentation_specialist: {
    role: 'documentation_specialist',
    displayName: 'Documentation Specialist',
    focus: 'Clear README setup steps, API summaries, usage instructions, and architecture notes.',
  },
};

export function selectGeneralSpecialists(params: {
  taskCategory: GeneralTaskCategory;
  description: string;
  hasExistingFiles?: boolean;
}): GeneralSpecialistRoleId[] {
  const lower = params.description.toLowerCase();
  const picked = new Set<GeneralSpecialistRoleId>();

  if (params.taskCategory === 'SECURITY_CTF') {
    picked.add('security_reviewer');
    return Array.from(picked);
  }

  if (params.taskCategory === 'EXPLAIN_CODE') {
    picked.add('code_reviewer');
    picked.add('documentation_specialist');
    if (/\b(?:security|vuln|auth|injection|xss|csrf)\b/.test(lower)) {
      picked.add('security_reviewer');
    }
    return Array.from(picked);
  }

  if (params.taskCategory === 'DEBUG_PROJECT') {
    picked.add('debugging_specialist');
    picked.add('code_reviewer');
    picked.add('testing_qa');
  } else if (params.taskCategory === 'MODIFY_PROJECT') {
    picked.add('code_reviewer');
    picked.add('testing_qa');
    if (params.hasExistingFiles) {
      picked.add('software_architect');
    }
  } else if (params.taskCategory === 'AUTOMATE_TASK') {
    picked.add('backend_developer');
    picked.add('testing_qa');
    picked.add('documentation_specialist');
  } else if (params.taskCategory === 'DATA_ANALYSIS') {
    picked.add('backend_developer');
    picked.add('database_engineer');
    picked.add('documentation_specialist');
  } else {
    picked.add('software_architect');
    picked.add('testing_qa');
  }

  // Domain-driven specialist additions
  if (
    /\b(?:ui|ux|design|website|frontend|react|html|css|sidebar|dark mode|dashboard|responsive|landing|page|store|shop|school|e-?commerce|cart|mobile|layout|style|component)\b/.test(
      lower
    )
  ) {
    picked.add('frontend_developer');
    picked.add('ui_ux_specialist');
  }

  if (
    /\b(?:api|backend|server|express|rest|endpoint|auth|login|register|webhook|automation|cli|script|python|node|worker|admin|management)\b/.test(
      lower
    )
  ) {
    picked.add('backend_developer');
  }

  if (
    /\b(?:database|db|sql|postgres|sqlite|schema|crud|storage|persist|registration|order|product|inventory|student|teacher|user|table|record)\b/.test(
      lower
    )
  ) {
    picked.add('database_engineer');
  }

  if (/\b(?:auth|login|password|token|secret|security|encrypt|permission|admin|role|xss|csrf)\b/.test(lower)) {
    picked.add('security_reviewer');
  }

  if (/\b(?:readme|docs|document|guide|explain|tutorial)\b/.test(lower)) {
    picked.add('documentation_specialist');
  }

  return Array.from(picked).slice(0, 6);
}

export function formatGeneralSpecialistDirective(roles: GeneralSpecialistRoleId[]): string {
  if (roles.length === 0) return 'Software Architect (general full-stack quality).';
  return roles
    .map((r) => {
      const p = GENERAL_SPECIALIST_CATALOG[r];
      return `- ${p.displayName}: ${p.focus}`;
    })
    .join('\n');
}

export function getTaskCategoryLabel(category: GeneralTaskCategory | undefined): string {
  switch (category) {
    case 'NEW_PROJECT':
      return 'New Project';
    case 'MODIFY_PROJECT':
      return 'Modify Project';
    case 'DEBUG_PROJECT':
      return 'Debug Project';
    case 'EXPLAIN_CODE':
      return 'Explain Code';
    case 'AUTOMATE_TASK':
      return 'Automation';
    case 'DATA_ANALYSIS':
      return 'Data Analysis';
    case 'SECURITY_CTF':
      return 'Security / CTF';
    case 'OTHER':
    default:
      return 'General Task';
  }
}
