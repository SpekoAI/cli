import { afterEach, describe, expect, it, vi } from 'vitest';

const apiFetch = vi.fn();
vi.mock('./api-client.js', async () => {
  const actual = await vi.importActual<typeof import('./api-client.js')>('./api-client.js');
  return { ...actual, apiFetch: (...args: unknown[]) => apiFetch(...args) };
});

const { ApiError } = await import('./api-client.js');
const { buildChecks, formatChecks, hasBlockingProblem, runChecks } = await import('./doctor.js');
type Findings = Parameters<typeof buildChecks>[0];

const healthy: Findings = {
  organization: { ok: true, value: { id: 'org_1', name: 'Acme' } },
  balance: { ok: true, value: { balanceUsd: 12.5, currency: 'USD' } },
  router: { ok: true, value: { models: 40 } },
};
const find = (f: Findings, label: string) => buildChecks(f).find((c) => c.label === label);

afterEach(() => {
  apiFetch.mockReset();
  vi.unstubAllEnvs();
});

describe('buildChecks', () => {
  it('passes a healthy workspace', () => {
    expect(hasBlockingProblem(buildChecks(healthy))).toBe(false);
    expect(find(healthy, 'Signed in')?.detail).toBe('org Acme (org_1)');
    expect(find(healthy, 'Credit')?.detail).toBe('$12.50 available');
    expect(find(healthy, 'Router')?.detail).toContain('40 routable models');
  });

  it('warns, and blocks, when the workspace is out of credit', () => {
    const f: Findings = { ...healthy, balance: { ok: true, value: { balanceUsd: 0, currency: 'USD' } } };
    expect(find(f, 'Credit')?.state).toBe('warn');
    expect(hasBlockingProblem(buildChecks(f))).toBe(true);
  });

  it('does not warn when the credential may not read billing', () => {
    const f: Findings = { ...healthy, balance: { ok: false, status: 403, message: 'Forbidden' } };
    expect(find(f, 'Credit')?.state).toBe('info');
  });

  it('says how to enable the router check rather than warning', () => {
    const f: Findings = { ...healthy, router: null };
    expect(find(f, 'Router')?.state).toBe('info');
    expect(find(f, 'Router')?.detail).toContain('SPEKO_ROUTER_URL');
  });

  it('warns with the router message when the key is refused', () => {
    const f: Findings = { ...healthy, router: { ok: false, status: 401, message: 'Invalid API key' } };
    expect(find(f, 'Router')).toMatchObject({ state: 'warn', detail: 'Invalid API key' });
  });

  it('aligns labels', () => {
    const lines = formatChecks(buildChecks(healthy));
    expect(lines[0]).toMatch(/^ {2}✓ Signed in {2}org Acme/);
  });
});

describe('runChecks', () => {
  it('reads the organization and balance, and asks the router with the API key', async () => {
    vi.stubEnv('SPEKO_ROUTER_URL', 'https://router.test/');
    vi.stubEnv('SPEKO_API_KEY', 'sk_speko_test');
    apiFetch.mockImplementation(async (path: string) =>
      path === '/organization' ? { id: 'org_1', name: 'Acme' } : { balanceUsd: 3, currency: 'USD' },
    );
    const fetchImpl = vi.fn(async () => new Response(JSON.stringify({ models: [{}, {}] })));

    const findings = await runChecks(fetchImpl as unknown as typeof fetch);

    expect(findings.router).toEqual({ ok: true, value: { models: 2 } });
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://router.test/v1/models');
    expect((init.headers as Record<string, string>)['Authorization']).toBe('Bearer sk_speko_test');
  });

  it('skips the router when no key is set, and keeps an API error as a finding', async () => {
    vi.stubEnv('SPEKO_API_KEY', '');
    apiFetch.mockRejectedValue(new ApiError(401, 'Unauthorized'));
    const fetchImpl = vi.fn();

    const findings = await runChecks(fetchImpl as unknown as typeof fetch);

    expect(findings.router).toBeNull();
    expect(findings.organization).toEqual({ ok: false, status: 401, message: 'Unauthorized', kind: 'auth' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('doctorExitCode', () => {
  it('exits 3 when not signed in and 2 for a configuration problem', async () => {
    const { doctorExitCode } = await import('./doctor.js');
    const notSignedIn: Findings = {
      ...healthy,
      organization: { ok: false, status: 401, message: 'no', kind: 'auth' },
    };
    expect(doctorExitCode(notSignedIn, buildChecks(notSignedIn))).toBe(3);
    const badHost: Findings = {
      ...healthy,
      router: { ok: false, status: null, message: 'bad host', kind: 'usage' },
    };
    expect(doctorExitCode(badHost, buildChecks(badHost))).toBe(2);
    expect(doctorExitCode(healthy, buildChecks(healthy))).toBe(0);
  });
});

describe('doctor 403', () => {
  it('exits 3 when the organization answers 403, and keeps a balance 403 informational', async () => {
    const { doctorExitCode } = await import('./doctor.js');
    apiFetch.mockImplementation(async (path: string) => {
      if (path === '/organization') throw new ApiError(403, 'Forbidden');
      return { balanceUsd: 3, currency: 'USD' };
    });
    vi.stubEnv('SPEKO_API_KEY', '');
    const lost = await runChecks(vi.fn() as unknown as typeof fetch);
    expect(doctorExitCode(lost, buildChecks(lost))).toBe(3);

    const billing: Findings = { ...healthy, balance: { ok: false, status: 403, message: 'Forbidden', kind: 'other' } };
    expect(doctorExitCode(billing, buildChecks(billing))).toBe(0);
  });
});

it('reports provider coverage, constraints and the most recent failure from the cell', async () => {
  vi.stubEnv('SPEKO_API_KEY', '');
  apiFetch.mockImplementation(async (path: string) => {
    if (path === '/organization') return { id: 'org_1', name: 'Acme' };
    if (path === '/credits/balance') return { balanceUsd: 3, currency: 'USD' };
    if (path === '/diagnostics') return {
      identity: { email: 'owner@example.test' },
      providers: { usable: [{ provider: 'openai' }], unusable: [{ provider: 'cartesia', reason: 'Missing key' }] },
      constraints: [{ provider: 'openai', applies_to: 'tts', constraint: 'Use a supported voice' }],
      last_failure: { session_id: 'failed_1', status: 'failed', ended_at: '2026-12-10T12:00:00Z' },
    };
    throw new Error('Unexpected endpoint');
  });
  const findings = await runChecks();
  expect(JSON.stringify(findings.diagnostics)).not.toContain('owner@example.test');
  expect(find(findings, 'Usable providers')?.detail).toBe('openai');
  expect(find(findings, 'Unavailable providers')?.detail).toBe('cartesia');
  expect(find(findings, 'openai')?.detail).toContain('Use a supported voice');
  expect(find(findings, 'Last failure')?.detail).toContain('failed_1');
});

it('reports a missing direct cascade match without failing the preflight', () => {
  const findings: Findings = {
    ...healthy,
    diagnostics: { ok: true, value: {
      providers: { usable: [{ provider: 'openai' }], unusable: [] },
      constraints: [], last_failure: null,
      execution_routes: [{ stage: 'llm', provider: 'openai', model: 'gpt-4.1-mini' }],
    } },
    agents: { ok: true, value: [{
      id: 'agent1', name: 'Sales', runMode: 'cascade',
      stackPreferences: { allowedProviders: { tts: ['cartesia:sonic-3'] } },
    }] },
  };
  expect(find(findings, 'Sales')).toMatchObject({ state: 'info', detail: 'Configured tts pins have no direct match in the route inventory.' });
  expect(hasBlockingProblem(buildChecks(findings))).toBe(false);
});
