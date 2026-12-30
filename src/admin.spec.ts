import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./credentials.js', () => ({
  readCredentials: () => ({ accessToken: 'tok', apiUrl: 'https://api.test' }),
  userAgent: () => 'speko-cli/test',
}));

const { closeMany, closeOne, collectIds, unsafeReasons } = await import('./admin.js');
const { ApiError } = await import('./api-client.js');

type Plan = Parameters<typeof unsafeReasons>[0];

const cleanPlan = (id: string, overrides: Partial<Plan> = {}): Plan => ({
  organization: { id, name: 'X', slug: `slug-${id}`, deletedAt: null, closureStartedAt: null },
  members: [{ email: `${id}@outlook.com`, role: 'owner' }],
  footprint: {
    agents: 0,
    sessions: 0,
    recordings: 0,
    phoneNumbers: 0,
    knowledgeBases: 0,
    voiceClones: 0,
    activeApiKeys: 1,
  },
  billing: {
    paidMicroUsd: '0',
    balanceMicroUsd: '5000000',
    hasStripeCustomer: false,
    autoTopupEnabled: false,
  },
  blockers: [],
  acknowledgements: [],
  ...overrides,
});

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

function server(plans: Record<string, Plan | number>) {
  const closes: { id: string; body: unknown }[] = [];
  const fetchImpl = (async (url: string, init?: RequestInit) => {
    const match = /organizations\/([^/]+)\/(plan|close)$/.exec(url);
    const id = decodeURIComponent(match?.[1] ?? '');
    const plan = plans[id];
    if (typeof plan === 'number') return json({ error: 'nope' }, plan);
    if (match?.[2] === 'close') {
      closes.push({ id, body: JSON.parse(String(init?.body)) });
      return json({ ok: true });
    }
    return json(plan);
  }) as unknown as typeof fetch;
  return { fetchImpl, closes };
}

describe('unsafeReasons', () => {
  it('passes a throwaway workspace with only an API key', () => {
    expect(unsafeReasons(cleanPlan('a'))).toEqual([]);
  });

  it('flags anything a person should look at', () => {
    const plan = cleanPlan('a', {
      members: [
        { email: 'a@x.com', role: 'owner' },
        { email: 'b@x.com', role: 'member' },
      ],
      billing: {
        paidMicroUsd: '10000000',
        balanceMicroUsd: '0',
        hasStripeCustomer: true,
        autoTopupEnabled: false,
      },
      blockers: [{}],
      footprint: { ...cleanPlan('a').footprint, sessions: 3, phoneNumbers: 1 },
    });
    expect(unsafeReasons(plan)).toEqual([
      '2 members',
      'has paid',
      'Stripe customer',
      '1 blocker(s)',
      '3 sessions',
      '1 phoneNumbers',
    ]);
  });
});

describe('closeOne', () => {
  it('closes nothing on a dry run', async () => {
    const { fetchImpl, closes } = server({ a: cleanPlan('a') });
    expect(await closeOne('a', false, fetchImpl)).toMatchObject({ result: 'would_close' });
    expect(closes).toEqual([]);
  });

  it('confirms with the slug from the plan when applying', async () => {
    const { fetchImpl, closes } = server({ a: cleanPlan('a') });
    expect(await closeOne('a', true, fetchImpl)).toMatchObject({ result: 'closed' });
    expect(closes).toEqual([{ id: 'a', body: { confirmSlug: 'slug-a' } }]);
  });

  it('skips a workspace that is not clean, even with --apply', async () => {
    const { fetchImpl, closes } = server({
      a: cleanPlan('a', { footprint: { ...cleanPlan('a').footprint, agents: 2 } }),
    });
    expect(await closeOne('a', true, fetchImpl)).toEqual({
      id: 'a',
      result: 'skipped',
      reasons: ['2 agents'],
    });
    expect(closes).toEqual([]);
  });

  it('reports an already-closed workspace without closing again', async () => {
    const plan = cleanPlan('a');
    const { fetchImpl, closes } = server({
      a: { ...plan, organization: { ...plan.organization, deletedAt: '2026-12-04T00:00:00Z' } },
    });
    expect(await closeOne('a', true, fetchImpl)).toEqual({ id: 'a', result: 'already_closed' });
    expect(closes).toEqual([]);
  });

  it('records a missing workspace and carries on', async () => {
    const { fetchImpl } = server({ a: 404 });
    expect(await closeOne('a', true, fetchImpl)).toMatchObject({ result: 'error' });
  });

  it('stops on a session that is not staff', async () => {
    const { fetchImpl } = server({ a: 403 });
    await expect(closeOne('a', true, fetchImpl)).rejects.toBeInstanceOf(ApiError);
  });
});

describe('closeMany', () => {
  it('keeps input order across lanes', async () => {
    const ids = ['a', 'b', 'c', 'd', 'e'];
    const { fetchImpl } = server(Object.fromEntries(ids.map((id) => [id, cleanPlan(id)])));
    const out = await closeMany(ids, false, { concurrency: 3, fetchImpl });
    expect(out.map((o) => o.id)).toEqual(ids);
  });
});

describe('collectIds', () => {
  it('allows a comment right after an id', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cli-')), 'ids.txt');
    writeFileSync(file, '# farm\nabcdef12# note\nabcdef34 # note\n');
    expect(collectIds(['abcdef12'], file)).toEqual(['abcdef12', 'abcdef34']);
  });
});
