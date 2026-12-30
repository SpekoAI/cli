import { mapWithConcurrency, readEntries } from './admin.js';
import { ApiError, apiFetch } from './api-client.js';
import { UsageError } from './constants.js';

/**
 * `speko-cli admin block-domains` and `unblock-domains`: the /admin/blocked-domains page, for many
 * domains.
 *
 * They call the staff routes the page calls
 * (`apps/server/src/routes/admin-signup-blocked-domains.ts`), so the server checks that the person
 * is staff, validates each entry and writes the audit row. The default is a dry run: it reads the
 * list and says what would change.
 */

const ROUTE = '/admin/signup-blocked-domains';

export type DomainOutcome =
  | { readonly domain: string; readonly result: 'done' | 'would_do'; readonly note?: string }
  | { readonly domain: string; readonly result: 'no_change'; readonly note: string }
  | { readonly domain: string; readonly result: 'refused' | 'error'; readonly note: string };

export interface BlocklistChange {
  readonly action: 'block' | 'unblock';
  readonly domains: readonly string[];
  readonly apply: boolean;
  /** Stored with each block. */
  readonly reason?: string;
}

/** A domain, or one inbox. The server does the full validation. */
const ENTRY =
  /^(?:[^\s@/]{1,64}@)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]$/;

/**
 * Domains from positionals and/or a file, deduped. An address can contain `#`, so a comment starts
 * the line or follows a space.
 */
export function collectDomains(positionals: readonly string[], file?: string): string[] {
  const entries = readEntries(positionals, file, /(?:^|\s)#.*/).map((raw) =>
    raw.toLowerCase().replace(/^@/, '').replace(/\.$/, ''),
  );
  const domains = [...new Set(entries)];
  const bad = domains.filter((domain) => !ENTRY.test(domain));
  if (bad.length > 0) throw new UsageError(`Not a domain: ${bad.slice(0, 3).join(', ')}`);
  return domains;
}

/**
 * Zones where anyone can register a name, such as `co.uk`, `firm.in` and `my.id`. The common ones,
 * not the full public suffix list.
 */
const COUNTRY_ZONE =
  /^(?:ac|asn|biz|co|com|desa|edu|firm|gen|go|gob|gouv|gov|gv|ind|ltd|mil|ne|net|nom|or|org|plc|ponpes|sch|school|web)\.[a-z]{2}$/;
const OTHER_ZONES = new Set([
  'ai.id',
  'my.id',
  'id.au',
  'us.ci',
  'eu.cc',
  'cc.cd',
  'eu.org',
  'de5.net',
]);

/**
 * Why a block would stop real people, or null. The server refuses the common providers itself.
 * It does not know shared zones, or Apple's relay for "Hide My Email".
 */
export function unsafeToBlock(domain: string): string | null {
  if (domain === 'private.icloud.com') return "Apple's Hide My Email relay, which customers use";
  if (/^speko\.(?:ai|com|dev)$/.test(domain)) return 'our own domain';
  if (COUNTRY_ZONE.test(domain) || OTHER_ZONES.has(domain))
    return 'a shared zone, where anyone can register a name';
  return null;
}

/** The parent entry that already blocks `domain`, or null. */
function blockedParent(domain: string, blocked: ReadonlySet<string>): string | null {
  const labels = domain.slice(domain.indexOf('@') + 1).split('.');
  for (let i = domain.includes('@') ? 0 : 1; i < labels.length - 1; i++) {
    const parent = labels.slice(i).join('.');
    if (blocked.has(parent)) return parent;
  }
  return null;
}

/** Large providers where the server drops a `+tag`. It does this for more, so a hint can be missing. */
const TAG_PROVIDERS = new Set([
  'outlook.com',
  'hotmail.com',
  'live.com',
  'icloud.com',
  'proton.me',
]);

/** The listed inbox that `address` is an alias of, by the server's rules, or null. */
function listedInbox(address: string, blocked: ReadonlySet<string>): string | null {
  const [local = '', host = ''] = address.split('@');
  const base = local.replace(/\+.*/, '');
  let inbox = '';
  if (host === 'gmail.com' || host === 'googlemail.com') {
    inbox = `${base.replaceAll('.', '')}@gmail.com`;
  } else if (TAG_PROVIDERS.has(host)) {
    inbox = `${base}@${host}`;
  }
  return blocked.has(inbox) ? inbox : null;
}

/** The outcome when no request is needed, or null when the domain has to change. */
function settledOutcome(
  { action }: BlocklistChange,
  domain: string,
  blocked: ReadonlySet<string>,
): DomainOutcome | null {
  const listed = blocked.has(domain);
  if (action === 'block') {
    if (listed) return { domain, result: 'no_change', note: 'already blocked' };
    const unsafe = unsafeToBlock(domain);
    return unsafe ? { domain, result: 'refused', note: unsafe } : null;
  }
  if (listed) return null;
  const inbox = domain.includes('@') ? listedInbox(domain, blocked) : null;
  const parent = blockedParent(domain, blocked);
  const hint = inbox
    ? `, but ${inbox} is: unblock that one`
    : parent
      ? `, but ${parent} blocks it`
      : '';
  return { domain, result: 'no_change', note: `not on the list${hint}` };
}

async function send(
  { action, reason }: BlocklistChange,
  domain: string,
  fetchImpl?: typeof fetch,
): Promise<DomainOutcome> {
  if (action === 'block') {
    const saved = await apiFetch<{ domain: { domain: string } }>(
      ROUTE,
      { method: 'POST', body: JSON.stringify({ domain, reason }) },
      fetchImpl,
    );
    const key = saved.domain.domain;
    return { domain, result: 'done', ...(key !== domain && { note: `saved as ${key}` }) };
  }
  const removed = await apiFetch<{ stillBlockedBy: string | null; parentCheckFailed?: boolean }>(
    `${ROUTE}/${encodeURIComponent(domain)}`,
    { method: 'DELETE' },
    fetchImpl,
  );
  if (removed.stillBlockedBy) {
    return { domain, result: 'done', note: `but ${removed.stillBlockedBy} still blocks it` };
  }
  return {
    domain,
    result: 'done',
    ...(removed.parentCheckFailed && { note: 'the check for a blocked parent failed' }),
  };
}

/**
 * Reads the blocklist, then changes each domain that needs it. Results keep input order. A
 * 401/403 is thrown: this session is not staff, and every other domain would fail the same way.
 */
export async function changeBlocklist(
  change: BlocklistChange,
  options: { fetchImpl?: typeof fetch; onResult?: (o: DomainOutcome) => void } = {},
): Promise<DomainOutcome[]> {
  const list = await apiFetch<{ domains: readonly { domain: string }[] }>(
    ROUTE,
    {},
    options.fetchImpl,
  );
  const blocked = new Set(list.domains.map((row) => row.domain));

  const changeOne = async (domain: string): Promise<DomainOutcome> => {
    const settled = settledOutcome(change, domain, blocked);
    if (settled) return settled;
    if (!change.apply) {
      // The server keeps an entry below a blocked parent, so staff can narrow a broad block.
      const parent = change.action === 'block' ? blockedParent(domain, blocked) : null;
      return { domain, result: 'would_do', ...(parent && { note: `${parent} blocks it today` }) };
    }
    try {
      return await send(change, domain, options.fetchImpl);
    } catch (error) {
      if (error instanceof ApiError) {
        if (error.status === 401 || error.status === 403) throw error;
        if (error.status === 409) return { domain, result: 'no_change', note: 'already blocked' };
        if (error.status === 400) return { domain, result: 'refused', note: error.message };
        if (error.status === 404 && error.message === 'Domain not found') {
          return { domain, result: 'no_change', note: 'not on the list' };
        }
      }
      const note = error instanceof Error ? error.message : String(error);
      return { domain, result: 'error', note };
    }
  };
  return mapWithConcurrency(change.domains, 4, async (domain) => {
    const outcome = await changeOne(domain);
    options.onResult?.(outcome);
    return outcome;
  });
}

export function formatDomainOutcome(
  action: BlocklistChange['action'],
  { domain, result, note }: DomainOutcome,
): string {
  const label = {
    done: `${action}ed`,
    would_do: `would ${action}`,
    no_change: 'no change',
    refused: 'REFUSED',
    error: 'ERROR',
  }[result];
  return `${label.padEnd(14)}${domain}${note ? `  (${note})` : ''}`;
}

export function countDomainOutcomes(
  outcomes: readonly DomainOutcome[],
): Record<DomainOutcome['result'], number> {
  const counts = { done: 0, would_do: 0, no_change: 0, refused: 0, error: 0 };
  for (const o of outcomes) counts[o.result] += 1;
  return counts;
}
