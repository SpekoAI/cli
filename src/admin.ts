import { readFileSync } from 'node:fs';
import { ApiError, apiFetch } from './api-client.js';
import { UsageError } from './constants.js';

/**
 * `speko-cli admin close-orgs`: the admin closure card, for many workspaces.
 *
 * It calls the same two staff routes the card calls
 * (`apps/server/src/routes/admin-account-closure.ts`): `GET .../plan` for the
 * dry run, then `POST .../close` with the slug as confirmation. The server
 * decides who may use them (a verified `@speko.ai` member of the Speko org)
 * and writes the audit row with the signed-in person as actor, so this
 * command adds no power a staff member does not already have in the browser.
 *
 * Built for signup farms: hundreds of throwaway workspaces that each need the
 * same check and the same close. The default is a dry run. `--apply` closes
 * only the workspaces whose plan is "clean": one member, nothing paid, no
 * Stripe customer, nothing built and no blocker. Anything else is listed and
 * left for a person to look at on the closure card.
 */

interface OrganizationClosurePlan {
  readonly organization: {
    readonly id: string;
    readonly name: string;
    readonly slug: string;
    readonly deletedAt: string | null;
    readonly closureStartedAt: string | null;
  };
  readonly members: readonly { readonly email: string; readonly role: string }[];
  /** Counts of what the workspace built. `activeApiKeys` alone never blocks: farms hold one. */
  readonly footprint: Readonly<Record<string, number>>;
  readonly billing: {
    readonly paidMicroUsd: string;
    readonly balanceMicroUsd: string;
    readonly hasStripeCustomer: boolean;
    readonly autoTopupEnabled: boolean;
  };
  readonly blockers: readonly unknown[];
  readonly acknowledgements: readonly unknown[];
}

export type CloseOutcome =
  | {
      readonly id: string;
      readonly result: 'closed' | 'would_close';
      readonly slug: string;
      readonly owner: string;
    }
  | { readonly id: string; readonly result: 'already_closed' }
  | { readonly id: string; readonly result: 'skipped'; readonly reasons: readonly string[] }
  | { readonly id: string; readonly result: 'error'; readonly message: string };

/** Why a plan is not safe to close without a person looking. Empty = clean. */
export function unsafeReasons(plan: OrganizationClosurePlan): string[] {
  const reasons: string[] = [];
  if (plan.members.length !== 1) reasons.push(`${plan.members.length} members`);
  if (plan.billing.paidMicroUsd !== '0') reasons.push('has paid');
  if (plan.billing.hasStripeCustomer) reasons.push('Stripe customer');
  if (plan.blockers.length > 0) reasons.push(`${plan.blockers.length} blocker(s)`);
  if (plan.acknowledgements.length > 0) reasons.push('needs acknowledgement');
  // Every footprint count blocks, so a field the server adds later is not ignored.
  for (const [key, count] of Object.entries(plan.footprint)) {
    if (key !== 'activeApiKeys' && count > 0) reasons.push(`${count} ${key}`);
  }
  return reasons;
}

const ORG_ID = /^[A-Za-z0-9-]{8,64}$/;

/** Entries from positionals and/or a file: one per line, `#` comments allowed. */
export function readEntries(
  positionals: readonly string[],
  file?: string,
  comment = /#.*/,
): string[] {
  const fromFile = file
    ? readFileSync(file, 'utf8')
        .split('\n')
        .map((line) => line.replace(comment, '').trim())
        .filter(Boolean)
    : [];
  return [...positionals, ...fromFile];
}

/** Organization ids from positionals and/or a file, deduped. */
export function collectIds(positionals: readonly string[], file?: string): string[] {
  const ids = [...new Set(readEntries(positionals, file))];
  const bad = ids.filter((id) => !ORG_ID.test(id));
  if (bad.length > 0) throw new UsageError(`Not an organization id: ${bad.slice(0, 3).join(', ')}`);
  return ids;
}

function fetchClosurePlan(id: string, fetchImpl?: typeof fetch) {
  return apiFetch<OrganizationClosurePlan>(
    `/admin/closures/organizations/${encodeURIComponent(id)}/plan`,
    {},
    fetchImpl,
  );
}

function closeOrganization(id: string, confirmSlug: string, fetchImpl?: typeof fetch) {
  return apiFetch<unknown>(
    `/admin/closures/organizations/${encodeURIComponent(id)}/close`,
    { method: 'POST', body: JSON.stringify({ confirmSlug }) },
    fetchImpl,
  );
}

/**
 * Plan, and with `apply` close, one workspace. A 401/403 is thrown, not
 * recorded: it means this session is not staff, and every other id would fail
 * the same way.
 */
export async function closeOne(
  id: string,
  apply: boolean,
  fetchImpl?: typeof fetch,
): Promise<CloseOutcome> {
  try {
    const plan = await fetchClosurePlan(id, fetchImpl);
    if (plan.organization.deletedAt) return { id, result: 'already_closed' };
    const reasons = unsafeReasons(plan);
    if (reasons.length > 0) return { id, result: 'skipped', reasons };
    const owner = plan.members[0]?.email ?? '';
    if (!apply) return { id, result: 'would_close', slug: plan.organization.slug, owner };
    await closeOrganization(id, plan.organization.slug, fetchImpl);
    return { id, result: 'closed', slug: plan.organization.slug, owner };
  } catch (error) {
    if (error instanceof ApiError && (error.status === 401 || error.status === 403)) throw error;
    return { id, result: 'error', message: error instanceof Error ? error.message : String(error) };
  }
}

/** Runs `fn` on each item with a small fixed concurrency; results keep input order. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index] as T);
    }
  };
  const lanes = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: lanes }, worker));
  return results;
}

/** Plans, and with `apply` closes, every workspace. */
export async function closeMany(
  ids: readonly string[],
  apply: boolean,
  options: {
    concurrency?: number;
    fetchImpl?: typeof fetch;
    onResult?: (o: CloseOutcome) => void;
  } = {},
): Promise<CloseOutcome[]> {
  return mapWithConcurrency(ids, options.concurrency ?? 4, async (id) => {
    const outcome = await closeOne(id, apply, options.fetchImpl);
    options.onResult?.(outcome);
    return outcome;
  });
}

export function formatOutcome(o: CloseOutcome): string {
  switch (o.result) {
    case 'closed':
      return `closed        ${o.id}  ${o.owner}`;
    case 'would_close':
      return `would close   ${o.id}  ${o.owner}`;
    case 'already_closed':
      return `already done  ${o.id}`;
    case 'skipped':
      return `SKIPPED       ${o.id}  ${o.reasons.join(', ')}`;
    case 'error':
      return `ERROR         ${o.id}  ${o.message}`;
  }
}

export function summarize(
  outcomes: readonly CloseOutcome[],
): Record<CloseOutcome['result'], number> {
  const counts = { closed: 0, would_close: 0, already_closed: 0, skipped: 0, error: 0 };
  for (const o of outcomes) counts[o.result] += 1;
  return counts;
}
