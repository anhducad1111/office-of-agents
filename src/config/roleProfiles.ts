import type {
  AgentProvider,
  ProviderModelOption,
  ReasoningEffort,
} from '../../shared/types';

export interface RoleProfile {
  id: string;
  role: string;
  shortLabel: string;
  /** Built-in specialist introduction displayed in setup & injected into CLI role context */
  intro: string;
  /** Built-in domain skills for this role */
  skills: string[];
  /** User-configurable AI engine */
  provider: AgentProvider;
  /** User-configurable exact CLI model ID; empty string uses the CLI default */
  model: string;
  /** User-configurable reasoning effort */
  effort: ReasoningEffort;
}

/** Verified fallback model list used until `/api/providers/models` responds */
export const FALLBACK_PROVIDER_MODELS: Record<AgentProvider, ProviderModelOption[]> = {
  claude: [
    { id: 'claude-sonnet-5-5', label: 'Sonnet 5.5', supportsEffort: true, section: 'main' },
    { id: 'claude-opus-5-5', label: 'Opus 5.5', supportsEffort: true, section: 'main' },
    { id: 'claude-fable-5-2', label: 'Fable 5.2', supportsEffort: true, section: 'main' },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5', supportsEffort: true, section: 'main' },
  ],
  codex: [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', supportsEffort: true, section: 'main' },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', supportsEffort: true, section: 'main' },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', supportsEffort: true, section: 'main' },
    { id: 'gpt-6.1-sol', label: 'GPT-6.1-Sol', supportsEffort: true, section: 'main' },
  ],
  gemini: [
    { id: 'gemini-4-neon', label: 'Gemini 4 Neon', supportsEffort: true, section: 'main' },
    { id: 'gemini-4-carbon', label: 'Gemini 4 Carbon', supportsEffort: true, section: 'main' },
    { id: 'gemini-4-hydrogen', label: 'Gemini 4 Hydrogen', supportsEffort: true, section: 'main' },
  ],
};

export const DEFAULT_ROLE_PROFILES: RoleProfile[] = [
  {
    id: 'role-dev',
    role: 'Dev',
    shortLabel: 'Developer',
    intro:
      'Senior software developer who implements features end-to-end, writes clean maintainable code, debugs root causes, and delivers verified builds.',
    skills: ['Feature Implementation', 'API & UI Engineering', 'Refactoring', 'Root-Cause Debugging'],
    provider: 'claude',
    model: 'claude-sonnet-5-5',
    effort: 'medium',
  },
  {
    id: 'role-qa',
    role: 'QA',
    shortLabel: 'QA Engineer',
    intro:
      'Quality assurance specialist who reviews changes against specs and coding standards, hunts regressions, and validates release readiness.',
    skills: ['Spec & Code Review', 'Regression Checks', 'Acceptance Criteria', 'Release Quality Gate'],
    provider: 'claude',
    model: 'claude-opus-5-5',
    effort: 'high',
  },
  {
    id: 'role-tester',
    role: 'Tester',
    shortLabel: 'Test Engineer',
    intro:
      'Hands-on test engineer focused on writing unit, integration, and end-to-end tests, reproducing bugs reliably, and exercising tricky edge cases.',
    skills: ['Unit & Integration Tests', 'E2E Verification', 'Bug Reproduction', 'Edge-Case Coverage'],
    provider: 'codex',
    model: 'gpt-6.2-sol',
    effort: 'medium',
  },
  {
    id: 'role-devops',
    role: 'DevOps',
    shortLabel: 'DevOps Engineer',
    intro:
      'Infrastructure and delivery specialist managing CI/CD pipelines, Docker containers, cloud deployments, environment config, and reliability.',
    skills: ['CI/CD Pipelines', 'Docker & Build Infra', 'Cloud Deployment', 'Logging & Reliability'],
    provider: 'gemini',
    model: 'gemini-4-neon',
    effort: 'medium',
  },
  {
    id: 'role-cybersec',
    role: 'Cyber Security',
    shortLabel: 'Security Specialist',
    intro:
      'Application security engineer auditing auth boundaries, injection & XSS vectors, secrets handling, dependency risks, and secure hardening.',
    skills: ['OWASP & Threat Audit', 'Auth & Access Control', 'Secrets & Injection Scan', 'Hardening Fixes'],
    provider: 'codex',
    model: 'gpt-6.2-astra',
    effort: 'high',
  },
];

interface SavedRolePreference {
  provider: AgentProvider;
  model: string;
  effort: ReasoningEffort;
}

const STORAGE_KEY = 'office-of-agents-role-prefs-v1';

export function loadRoleProfiles(): RoleProfile[] {
  if (typeof window === 'undefined') return DEFAULT_ROLE_PROFILES;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_ROLE_PROFILES;
    const saved = JSON.parse(raw) as Record<string, Partial<SavedRolePreference>>;
    return DEFAULT_ROLE_PROFILES.map((base) => {
      const override = saved?.[base.id];
      if (!override) return base;
      return {
        ...base,
        provider: override.provider || base.provider,
        model: typeof override.model === 'string' ? override.model : base.model,
        effort: override.effort || base.effort,
      };
    });
  } catch {
    return DEFAULT_ROLE_PROFILES;
  }
}

export function saveRoleProfiles(profiles: RoleProfile[]): void {
  if (typeof window === 'undefined') return;
  try {
    const map: Record<string, SavedRolePreference> = {};
    for (const p of profiles) {
      map[p.id] = {
        provider: p.provider,
        model: p.model,
        effort: p.effort,
      };
    }
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    // ignore storage errors
  }
}

export function buildRolePersonaPrompt(profile: RoleProfile): string {
  return `${profile.intro} Core skills: ${profile.skills.join(', ')}.`;
}

export function formatRoleModelLabel(profile: RoleProfile): string {
  return profile.model.trim() || 'Default';
}
