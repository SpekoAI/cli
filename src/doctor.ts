import { benchmarkModel, benchmarkProvider } from './bench.js';
import { ApiError, apiFetch, NotSignedInError } from './api-client.js';
import { EXIT, type ExitCode, routerUrl, UsageError } from './constants.js';
import { userAgent } from './credentials.js';
import { CLI_VERSION } from './version.js';

/**
 * `speko-cli doctor` — the answer to "why did that fail", assembled before anyone
 * has to ask.
 *
 * Facts a caller can act on, each read from a route that exists on the
 * platform: whether this device is signed in (`GET /v1/organization`), whether
 * the workspace has credit (`GET /v1/credits/balance`), and whether the API key
 * the voice commands use is admitted by the router (`GET /v1/models`). Each
 * check states the fact rather than a verdict.
 */

export interface Organization {
  readonly id: string;
  readonly name: string;
}

/** `GET /v1/credits/balance`. */
export interface Balance {
  readonly balanceUsd: number;
  readonly currency: string;
}

/** Why a reading failed, so doctor exits with the CLI's code for it. */
export type FailureKind = 'auth' | 'usage' | 'other';

export type Reading<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: number | null;
      readonly message: string;
      readonly kind?: FailureKind;
    };

const CASCADE_STAGES = ['stt', 'llm', 'tts'] as const;
type CascadeStage = typeof CASCADE_STAGES[number];

interface AgentPins {
  readonly id: string;
  readonly name: string;
  readonly runMode: 'cascade' | 's2s';
  readonly voice?: string | null;
  readonly stackPreferences?: {
    readonly allowedProviders?: Partial<Record<CascadeStage, readonly string[]>>;
    readonly strictProviders?: boolean;
  } | null;
}

interface DiagnosticRoute {
  readonly stage: CascadeStage;
  readonly provider: string;
  readonly model: string;
}

interface Diagnostics {
  readonly providers: {
    readonly usable: readonly { provider: string }[];
    readonly unusable: readonly { provider: string; reason: string }[];
  };
  readonly constraints: readonly { provider: string; applies_to: string; constraint: string }[];
  readonly execution_routes?: readonly DiagnosticRoute[] | null;
  readonly last_failure: { session_id: string; status: string; ended_at: string | null } | null;
}

export interface Findings {
  readonly diagnostics?: Reading<Diagnostics>;
  readonly agents?: Reading<readonly AgentPins[]>;
  readonly organization: Reading<Organization>;
  readonly balance: Reading<Balance>;
  /** `null` when SPEKO_ROUTER_URL or SPEKO_API_KEY is not set, so nothing was asked. */
  readonly router: Reading<{ models: number }> | null;
}

export function fetchOrganization(): Promise<Organization> {
  return apiFetch<Organization>('/organization');
}

async function read<T>(load: () => Promise<T>, authStatuses: readonly number[] = [401]): Promise<Reading<T>> {
  try {
    return { ok: true, value: await load() };
  } catch (error) {
    if (error instanceof ApiError) {
      return { ok: false, status: error.status, message: error.message, kind: authStatuses.includes(error.status) ? 'auth' : 'other' };
    }
    const kind: FailureKind =
      error instanceof NotSignedInError ? 'auth' : error instanceof UsageError ? 'usage' : 'other';
    return { ok: false, status: null, message: error instanceof Error ? error.message : String(error), kind };
  }
}

/** The router check uses the API key, because the router takes only `sk_speko_` keys. */
async function readRouter(fetchImpl: typeof fetch): Promise<Reading<{ models: number }> | null> {
  const key = process.env['SPEKO_API_KEY']?.trim();
  if (!key || !process.env['SPEKO_ROUTER_URL']?.trim()) return null;
  return read(async () => {
    const response = await fetchImpl(`${routerUrl()}/v1/models`, {
      headers: { Authorization: `Bearer ${key}`, 'User-Agent': userAgent(CLI_VERSION) },
    });
    const body = (await response.json().catch(() => null)) as {
      models?: unknown[];
      error?: { message?: string };
    } | null;
    if (!response.ok) {
      throw new ApiError(
        response.status,
        body?.error?.message ?? `The router refused the request (HTTP ${response.status}).`,
      );
    }
    return { models: Array.isArray(body?.models) ? body.models.length : 0 };
  });
}

export async function runChecks(fetchImpl: typeof fetch = fetch): Promise<Findings> {
  const [organization, balance, router, diagnostics, agents] = await Promise.all([
    // A 403 on the organization is a sign-in that lost the workspace: exit 3,
    // as every other command does. A 403 on the balance stays informational.
    read(fetchOrganization, [401, 403]),
    read(() => apiFetch<Balance>('/credits/balance')),
    readRouter(fetchImpl),
    read(async () => {
      const result = await apiFetch<Diagnostics | null>('/diagnostics');
      if (!result?.providers || !Array.isArray(result.providers.usable) ||
          !Array.isArray(result.providers.unusable) || !Array.isArray(result.constraints)) {
        throw new Error('The cell returned no provider diagnostics.');
      }
      return result;
    }),
    read(async () => {
      const list = await apiFetch<unknown>('/agents');
      if (!Array.isArray(list)) throw new Error('The cell returned no agent list.');
      return list as AgentPins[];
    }),
  ]);
  return { organization, balance, router, diagnostics, agents };
}

export type CheckState = 'ok' | 'warn' | 'info';

export interface Check {
  readonly state: CheckState;
  readonly label: string;
  readonly detail: string;
}

const MARK: Record<CheckState, string> = { ok: '✓', warn: '!', info: '·' };

/**
 * Turns the findings into checks.
 *
 * `warn` is reserved for something that will actually stop a call working. A
 * doctor that warns about everything it notices trains the reader to skim it,
 * and then the one line that mattered gets skimmed too.
 */
function hasRoute(routes: readonly DiagnosticRoute[], stage: CascadeStage, pin: string): boolean {
  const [provider, ...parts] = pin.split(':');
  if (!provider) return false;
  const model = parts.join(':');
  return routes.some((route) => route.stage === stage &&
    benchmarkProvider(stage, route.provider) === benchmarkProvider(stage, provider) &&
    (!model || benchmarkModel(stage, route.provider, route.model) === benchmarkModel(stage, provider, model)));
}

export function buildChecks(findings: Findings): Check[] {
  const checks: Check[] = [];
  const { organization, balance, router } = findings;

  checks.push(
    organization.ok
      ? { state: 'ok', label: 'Signed in', detail: `org ${organization.value.name} (${organization.value.id})` }
      : { state: 'warn', label: 'Signed in', detail: organization.message },
  );

  if (balance.ok) {
    const usd = balance.value.balanceUsd;
    checks.push(
      usd > 0
        ? { state: 'ok', label: 'Credit', detail: `$${usd.toFixed(2)} available` }
        : {
            state: 'warn',
            label: 'Credit',
            detail:
              'No credit remaining — calls will fail until the workspace is topped up. Run `speko-cli top-up` for a payment link.',
          },
    );
  } else if (balance.status === 403) {
    // A CLI session may not be allowed to read billing; that is not a fault.
    checks.push({ state: 'info', label: 'Credit', detail: 'Not readable with this credential.' });
  } else {
    checks.push({ state: 'warn', label: 'Credit', detail: balance.message });
  }

  if (router === null) {
    checks.push({
      state: 'info',
      label: 'Router',
      detail: 'Not checked. Set SPEKO_ROUTER_URL and SPEKO_API_KEY (the voice commands need both).',
    });
  } else if (router.ok) {
    checks.push({
      state: router.value.models > 0 ? 'ok' : 'warn',
      label: 'Router',
      detail: `API key accepted; ${router.value.models} routable models`,
    });
  } else {
    checks.push({ state: 'warn', label: 'Router', detail: router.message });
  }

  const diagnostics = findings.diagnostics;
  if (diagnostics?.ok) {
    const { providers, constraints, last_failure } = diagnostics.value;
    const usable = providers.usable.map(({ provider }) => provider).join(', ');
    const unavailable = providers.unusable.map(({ provider }) => provider).join(', ');
    checks.push({ state: usable ? 'ok' : 'warn', label: 'Usable providers', detail: usable || 'No providers reported as usable. Check workspace provider keys and managed route availability.' });
    if (unavailable) checks.push({ state: 'info', label: 'Unavailable providers', detail: unavailable });
    for (const item of constraints) {
      checks.push({ state: 'info', label: item.provider, detail: `${item.applies_to} — ${item.constraint}` });
    }
    const routes = diagnostics.value.execution_routes;
    if (routes && findings.agents?.ok) {
      for (const agent of findings.agents.value) {
        if (agent.runMode !== 'cascade') continue;
        const dead = CASCADE_STAGES.filter((stage) => {
          const pins = agent.stackPreferences?.allowedProviders?.[stage];
          return pins?.length && !pins.some((pin) => hasRoute(routes, stage, pin));
        });
        const voiceVendor = agent.voice?.includes(':') ? agent.voice.split(':')[0] : undefined;
        const deadVoice = voiceVendor && !hasRoute(routes, 'tts', voiceVendor);
        if (dead.length || deadVoice) {
          checks.push({
            state: agent.stackPreferences?.strictProviders || deadVoice ? 'warn' : 'info',
            label: agent.name || agent.id,
            detail: `No eligible route for ${[...dead, ...(deadVoice ? ['selected voice provider'] : [])].join(', ')}.`,
          });
        }
      }
    }
    if (last_failure) {
      checks.push({ state: 'info', label: 'Last failure', detail: [last_failure.session_id, last_failure.ended_at].filter(Boolean).join(' ') });
    }
  } else if (diagnostics) {
    checks.push({ state: 'info', label: 'Diagnostics', detail: diagnostics.message });
  }

  return checks;
}

export function formatChecks(checks: readonly Check[]): string[] {
  const width = Math.max(...checks.map((c) => c.label.length));
  return checks.map((c) => `  ${MARK[c.state]} ${c.label.padEnd(width)}  ${c.detail}`);
}

/** Non-zero when something found will stop a call from working. */
/**
 * The exit code for the findings: a configuration problem exits 2 and a
 * missing or rejected sign-in exits 3, as the rest of the CLI does; any other
 * blocking problem exits 1.
 */
export function doctorExitCode(findings: Findings, checks: readonly Check[]): ExitCode {
  const failures = [findings.organization, findings.balance, findings.router].filter(
    (reading): reading is Extract<Reading<unknown>, { ok: false }> => reading !== null && !reading.ok,
  );
  if (failures.some((f) => f.kind === 'usage')) return EXIT.usage;
  if (failures.some((f) => f.kind === 'auth')) return EXIT.auth;
  return hasBlockingProblem(checks) ? EXIT.runtime : EXIT.ok;
}

export function hasBlockingProblem(checks: readonly Check[]): boolean {
  return checks.some((c) => c.state === 'warn');
}
