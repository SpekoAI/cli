/**
 * Where the CLI points, and the exit codes it promises.
 */

/**
 * The cell API host, from `SPEKO_API_URL`. There is no default: 1.0 ships
 * before the public hosts move, so a baked-in host would point at the old
 * platform. Read on each call so a test or a wrapper can set it late.
 */
export function apiUrl(): string {
  return requiredHost('SPEKO_API_URL', 'the Speko API host');
}

/** The router host, from `SPEKO_ROUTER_URL`. Only the `voice` commands use it. */
export function routerUrl(): string {
  return requiredHost('SPEKO_ROUTER_URL', 'the Speko router host');
}

function requiredHost(name: string, what: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new UsageError(`${name} is not set. Set it to ${what}, e.g. ${name}='https://api.example.com'.`);
  }
  return checkedHost(value, name);
}

const isLoopback = (host: string) => host === 'localhost' || host === '[::1]' || /^127(\.\d{1,3}){3}$/.test(host);

/**
 * A host the CLI sends a credential to: an absolute https URL with no user
 * info (plain http only for loopback development). Returns origin and path
 * without a trailing slash. The error names the setting, never its value, so
 * a mistyped secret in it is not echoed.
 */
export function checkedHost(value: string, name: string): string {
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  if (
    !url ||
    !/^https?:\/\/[^/?#\\]/i.test(value) ||
    (url.protocol !== 'https:' && url.protocol !== 'http:') ||
    !url.hostname ||
    url.username !== '' ||
    url.password !== '' ||
    /[?#]/.test(value)
  ) {
    throw new UsageError(
      `${name} must be an absolute https URL such as https://api.example.com, without user info, query or fragment.`,
    );
  }
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    throw new UsageError(`${name} must use https: the CLI sends a credential to it (http only for localhost).`);
  }
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

/**
 * The console. Only used to render the URL a human opens during `speko-cli login`;
 * the authoritative value is whatever `/device/code` returns as
 * `verification_uri`, which the server builds from its own DASHBOARD_URL.
 */
export const DASHBOARD_URL = process.env['SPEKO_DASHBOARD_URL'] ?? 'https://platform.speko.ai';

export const AUTH_BASE_PATH = '/api/auth';

/**
 * Exit codes are part of the CLI's contract: the same invocation has to be
 * usable in a script and in CI, and a caller distinguishing "wrong flags" from
 * "not signed in" from "your eval regressed" cannot do it by parsing prose.
 *
 * Numbers are frozen once published. Add to the end; never renumber.
 */
export const EXIT = {
  ok: 0,
  /** Something failed at runtime — network, server 5xx, unexpected shape. */
  runtime: 1,
  /** The command line itself was wrong: unknown command, missing argument. */
  usage: 2,
  /** Not signed in, or the credential was rejected or revoked. */
  auth: 3,
  /** The named resource does not exist. */
  notFound: 4,
  /** Out of credit, or rate limited. */
  quota: 5,
  /** An eval suite regressed. Distinct from `runtime` so CI can tell them apart. */
  evalRegression: 6,
} as const;

export type ExitCode = (typeof EXIT)[keyof typeof EXIT];

/**
 * The command line itself was wrong — {@link EXIT.usage}, not {@link EXIT.runtime}.
 *
 * A malformed flag used to surface as a plain `Error`, which the top-level
 * handler maps to the runtime code. A script then could not tell "you invoked
 * me wrongly" from "the network was down" — the same collapse `eval run` avoids
 * by exiting 6. Carrying the distinction in the type keeps the decision next to
 * the throw rather than at the catch, which cannot recover it.
 */
export class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}
