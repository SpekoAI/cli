import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./credentials.js', () => ({
  readCredentials: () => ({ accessToken: 'tok', apiUrl: 'https://api.test' }),
  userAgent: () => 'speko-cli/test',
}));

const { changeBlocklist, collectDomains, unsafeToBlock } = await import('./admin-domains.js');
const { ApiError } = await import('./api-client.js');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

/** Lists `blocked`, and answers each write from `replies` or with success. */
function server(blocked: string[], replies: Record<string, [number, unknown]> = {}) {
  const writes: { method: string; domain: string; reason?: string }[] = [];
  const fetchImpl = (async (url: string, init: RequestInit = {}) => {
    if (!init.method) return json({ domains: blocked.map((domain) => ({ domain })) });
    const body = init.body ? JSON.parse(String(init.body)) : {};
    const domain = body.domain ?? decodeURIComponent(url.split('/').pop() ?? '');
    writes.push({ method: init.method, domain, ...(body.reason && { reason: body.reason }) });
    const reply = replies[domain];
    if (reply) return json(reply[1], reply[0]);
    return init.method === 'POST'
      ? json({ domain: { domain }, coveredBy: null }, 201)
      : json({ removed: domain, stillBlockedBy: null, parentCheckFailed: false });
  }) as unknown as typeof fetch;
  return { fetchImpl, writes };
}

describe('collectDomains', () => {
  it('reads arguments and a file, normalizes and dedupes', () => {
    const file = join(mkdtempSync(join(tmpdir(), 'cli-')), 'domains.txt');
    writeFileSync(file, '# farm\nA.pw\n\nb.pw # note\r\n@c.pw\nexample.com#tag@gmail.com\n');
    expect(collectDomains(['a.pw', 'x+y@gmail.com'], file)).toEqual([
      'a.pw',
      'x+y@gmail.com',
      'b.pw',
      'c.pw',
      'example.com#tag@gmail.com',
    ]);
  });

  it.each(['pw', 'https://a.pw/', 'a b.pw', 'false'])('refuses %s', (entry) => {
    expect(() => collectDomains([entry])).toThrow('Not a domain');
  });
});

describe('unsafeToBlock', () => {
  it.each([
    'private.icloud.com',
    'my.id',
    'web.id',
    'co.uk',
    'eu.cc',
    'firm.in',
    'id.au',
    'speko.ai',
  ])('refuses %s', (domain) => expect(unsafeToBlock(domain)).not.toBeNull());

  it.each([
    'farm.my.id',
    'smail.pw',
    'art.ai',
    'inspired.co.uk',
    'someone@private.icloud.com',
  ])('allows %s', (domain) => expect(unsafeToBlock(domain)).toBeNull());
});

describe('changeBlocklist', () => {
  it('writes nothing in a dry run', async () => {
    const { fetchImpl, writes } = server(['old.pw']);
    const outcomes = await changeBlocklist(
      { action: 'block', domains: ['new.pw', 'old.pw', 'x.old.pw', 'my.id'], apply: false },
      { fetchImpl },
    );
    expect(outcomes.map((o) => o.result)).toEqual(['would_do', 'no_change', 'would_do', 'refused']);
    expect(outcomes[2]).toMatchObject({ note: 'old.pw blocks it today' });
    expect(writes).toEqual([]);
  });

  it('blocks only what needs it, with the reason, and reports each failure', async () => {
    const { fetchImpl, writes } = server(['old.pw'], {
      'race.pw': [409, { error: 'race.pw is already blocked' }],
      'gmail.com': [400, { error: "gmail.com is a common email provider and can't be blocked" }],
      'down.pw': [500, { error: 'boom' }],
    });
    const outcomes = await changeBlocklist(
      {
        action: 'block',
        domains: ['new.pw', 'old.pw', 'race.pw', 'gmail.com', 'down.pw', 'private.icloud.com'],
        apply: true,
        reason: 'key farm',
      },
      { fetchImpl },
    );
    expect(outcomes.map((o) => o.result)).toEqual([
      'done',
      'no_change',
      'no_change',
      'refused',
      'error',
      'refused',
    ]);
    expect(writes.map((w) => w.domain).sort()).toEqual([
      'down.pw',
      'gmail.com',
      'new.pw',
      'race.pw',
    ]);
    expect(writes[0]).toEqual({ method: 'POST', domain: 'new.pw', reason: 'key farm' });
  });

  it('unblocks listed domains, and says when a parent still blocks one', async () => {
    const { fetchImpl, writes } = server(['a.pw', 'x.b.pw', 'b.pw'], {
      'x.b.pw': [200, { removed: 'x.b.pw', stillBlockedBy: 'b.pw', parentCheckFailed: false }],
    });
    const outcomes = await changeBlocklist(
      { action: 'unblock', domains: ['a.pw', 'x.b.pw', 'y.b.pw', 'none.pw'], apply: true },
      { fetchImpl },
    );
    expect(outcomes).toEqual([
      { domain: 'a.pw', result: 'done' },
      { domain: 'x.b.pw', result: 'done', note: 'but b.pw still blocks it' },
      { domain: 'y.b.pw', result: 'no_change', note: 'not on the list, but b.pw blocks it' },
      { domain: 'none.pw', result: 'no_change', note: 'not on the list' },
    ]);
    expect(writes.map((w) => `${w.method} ${w.domain}`)).toEqual(['DELETE a.pw', 'DELETE x.b.pw']);
  });

  it('adds an entry below a blocked parent, so a broad block can be narrowed', async () => {
    const { fetchImpl, writes } = server(['b.pw']);
    await changeBlocklist(
      { action: 'block', domains: ['x.b.pw'], apply: true, reason: 'narrow' },
      { fetchImpl },
    );
    expect(writes).toEqual([{ method: 'POST', domain: 'x.b.pw', reason: 'narrow' }]);
  });

  it('names the listed inbox for an alias, and removes nothing by guess', async () => {
    const { fetchImpl, writes } = server(['gregsg@gmail.com']);
    const [outcome] = await changeBlocklist(
      { action: 'unblock', domains: ['greg.sg+tag@gmail.com'], apply: true },
      { fetchImpl },
    );
    expect(outcome).toMatchObject({
      result: 'no_change',
      note: 'not on the list, but gregsg@gmail.com is: unblock that one',
    });
    expect(writes).toEqual([]);
  });

  it.each([
    'alice@outlook.com',
    'alice+x@contoso.com',
  ])('does not suggest another inbox for %s', async (address) => {
    const { fetchImpl } = server(['alice@gmail.com', 'alice@contoso.com']);
    const [outcome] = await changeBlocklist(
      { action: 'unblock', domains: [address], apply: true },
      { fetchImpl },
    );
    expect(outcome).toMatchObject({ note: 'not on the list' });
  });

  it('does not take a missing route for a domain that is not on the list', async () => {
    const { fetchImpl } = server(['a.pw'], { 'a.pw': [404, { error: 'Not found' }] });
    const [outcome] = await changeBlocklist(
      { action: 'unblock', domains: ['a.pw'], apply: true },
      { fetchImpl },
    );
    expect(outcome?.result).toBe('error');
  });

  it('stops when the session is not staff', async () => {
    const { fetchImpl } = server([], { 'a.pw': [403, { error: 'Speko staff only' }] });
    await expect(
      changeBlocklist({ action: 'block', domains: ['a.pw'], apply: true }, { fetchImpl }),
    ).rejects.toBeInstanceOf(ApiError);
  });
});
