import { ApiError, apiFetch } from './api-client.js';
import { routerUrl } from './constants.js';
import { userAgent } from './credentials.js';
import { CLI_VERSION } from './version.js';

/**
 * `speko-cli doctor` — the answer to "why did that fail", assembled before anyone
 * has to ask.
 *
 * Three facts a caller can act on, each read from a route that exists on the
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

export type Reading<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number | null; readonly message: string };

export interface Findings {
  readonly organization: Reading<Organization>;
  readonly balance: Reading<Balance>;
  /** `null` when SPEKO_ROUTER_URL or SPEKO_API_KEY is not set, so nothing was asked. */
  readonly router: Reading<{ models: number }> | null;
}

export function fetchOrganization(): Promise<Organization> {
  return apiFetch<Organization>('/organization');
}

async function read<T>(load: () => Promise<T>): Promise<Reading<T>> {
  try {
    return { ok: true, value: await load() };
  } catch (error) {
    if (error instanceof ApiError) return { ok: false, status: error.status, message: error.message };
    return { ok: false, status: null, message: error instanceof Error ? error.message : String(error) };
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
  const [organization, balance, router] = await Promise.all([
    read(fetchOrganization),
    read(() => apiFetch<Balance>('/credits/balance')),
    readRouter(fetchImpl),
  ]);
  return { organization, balance, router };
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

  return checks;
}

export function formatChecks(checks: readonly Check[]): string[] {
  const width = Math.max(...checks.map((c) => c.label.length));
  return checks.map((c) => `  ${MARK[c.state]} ${c.label.padEnd(width)}  ${c.detail}`);
}

/** Non-zero when something found will stop a call from working. */
export function hasBlockingProblem(checks: readonly Check[]): boolean {
  return checks.some((c) => c.state === 'warn');
}
