import { apiFetch } from './api-client.js';
import { UsageError } from './constants.js';

/**
 * `speko-cli call` and `speko-cli logs` — the loop a developer or an agent actually
 * works in.
 *
 * The generated table already exposes `telephony create-phone-session`, so the
 * reason these are hand-written is everything that happens AFTER the request:
 * placing a call returns a session id and nothing else, and a voice change is
 * only verifiable by hearing (or reading) what the agent said. Without a
 * command that waits and then prints the transcript, the loop is "place a call,
 * then go and find it in the dashboard" — which is the round trip the CLI
 * exists to remove.
 */

/** `POST /v1/sessions/phone`: the agent session and the call carrying it. */
export interface PhoneSessionResponse {
  readonly sessionId: string;
  readonly callId: string;
  readonly roomName?: string | null;
  readonly status?: string | null;
  readonly to?: string | null;
  readonly from?: string | null;
}

export interface TranscriptTurn {
  readonly index?: number;
  /** The API's own field. `role`/`speaker` are accepted as aliases. */
  readonly source?: string | null;
  readonly role?: string | null;
  readonly speaker?: string | null;
  readonly text?: string | null;
  readonly content?: string | null;
}

/**
 * `GET /v1/sessions/{id}/transcript` returns `{ entries: [...] }`. A bare
 * array is still accepted so a fixture and the API cannot disagree.
 */
export type TranscriptField =
  | readonly TranscriptTurn[]
  | { readonly entries?: readonly TranscriptTurn[] }
  | null;

export function transcriptTurns(transcript: TranscriptField | undefined): TranscriptTurn[] {
  if (!transcript) return [];
  if (Array.isArray(transcript)) return [...transcript];
  // Read through a cast rather than narrowing: an array also has an `entries`
  // member (the iterator method), so the union's else-branch does not narrow
  // to the object shape on its own.
  const entries = (transcript as { entries?: readonly TranscriptTurn[] }).entries;
  return entries ? [...entries] : [];
}

/** One leg of a call, as `GET /v1/calls/{id}` returns it. */
export interface CallLeg {
  readonly id: string;
  readonly role: string;
  readonly status: string;
  readonly answeredAt?: string | null;
  readonly endedAt?: string | null;
  readonly endReason?: string | null;
  readonly billableSeconds?: number | null;
}

/**
 * `GET /v1/calls/{id}`. The id may be the call's or its session's. The
 * transcript and report are separate reads (`getTranscript`, `getReport`).
 */
export interface CallDetail {
  readonly id: string;
  readonly sessionId?: string | null;
  readonly status?: 'active' | 'ended' | null;
  readonly endedAt?: string | null;
  readonly legs?: readonly CallLeg[];
}

/** `GET /v1/calls/{id}/events`: carrier and edge events per leg. Events carry no id. */
export interface CallEvent {
  readonly legId: string;
  readonly source: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly applied?: boolean;
}

/** `endedAt` or `status: ended`: either one means the call is over. */
export function isFinished(call: CallDetail): boolean {
  return Boolean(call.endedAt) || call.status === 'ended';
}

/** The caller's leg: the one whose status says how the call went. */
export function primaryLeg(call: CallDetail): CallLeg | undefined {
  return call.legs?.find((leg) => leg.role === 'primary') ?? call.legs?.[0];
}

export interface CallFlags {
  readonly to?: string;
  readonly from?: string;
  readonly agent?: string;
  readonly prompt?: string;
  readonly 'first-message'?: string;
  readonly intent?: string;
  readonly data?: string;
}

/**
 * `--intent` is a JSON object, not a bare language tag.
 *
 * It was advertised in `--help` and then silently dropped by the body builder,
 * so the API answered "Either `agentId` or `intent` is required" to a caller
 * who had just supplied one. Parsing it here is the fix; the explicit error is
 * the other half, because the failure it replaces pointed at the wrong field
 * entirely and sent the reader looking for a missing flag rather than a
 * malformed one.
 */
const INTENT_SHAPE = '--intent must be a JSON object, e.g. --intent \'{"language":"en-US"}\'.';
const DATA_SHAPE = '--data must be a JSON object.';

/**
 * Both JSON-valued flags parse through here, deliberately.
 *
 * They were handled separately and drifted: `--data` called `JSON.parse` bare,
 * so `--data '{oops'` threw a SyntaxError past the object check and exited 1
 * rather than 2, while a syntactically valid `--data '[1,2]'` exited 2. Same
 * flag, two exit codes, decided by which half of the validation caught it. One
 * function means a new JSON flag cannot reintroduce that.
 *
 * The value is never interpolated into the message: it can carry a system
 * prompt or a customer number, and stderr ends up in captured CI logs.
 */
function parseJsonObjectFlag(raw: string, shape: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new UsageError(shape);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new UsageError(shape);
  }
  return parsed as Record<string, unknown>;
}

/**
 * Builds the request body.
 *
 * `--data` is merged UNDER the named flags rather than replacing them, so a
 * caller can pass a full configuration and still override one field on the
 * command line — the common shape when an agent iterates on a prompt against a
 * fixed rig.
 */
export function buildCallBody(flags: Record<string, string>): Record<string, unknown> {
  const base: Record<string, unknown> = {};
  if (flags['data']) Object.assign(base, parseJsonObjectFlag(flags['data'], DATA_SHAPE));
  if (flags['to']) base['to'] = flags['to'];
  if (flags['from']) base['from'] = flags['from'];
  if (flags['agent']) base['agentId'] = flags['agent'];
  if (flags['prompt']) base['systemPrompt'] = flags['prompt'];
  if (flags['first-message']) base['firstMessage'] = flags['first-message'];
  if (flags['intent']) base['intent'] = parseJsonObjectFlag(flags['intent'], INTENT_SHAPE);
  return base;
}

export function placeCall(body: Record<string, unknown>): Promise<PhoneSessionResponse> {
  return apiFetch<PhoneSessionResponse>('/sessions/phone', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function getCall(id: string): Promise<CallDetail> {
  return apiFetch<CallDetail>(`/calls/${encodeURIComponent(id)}`);
}

export function getTranscript(sessionId: string): Promise<TranscriptField> {
  return apiFetch<TranscriptField>(`/sessions/${encodeURIComponent(sessionId)}/transcript`);
}

/**
 * `GET /v1/calls/{id}/report`: the post-call report, or a pending marker
 * while it is being written. `null` when the call has none, so a missing
 * report never hides the transcript.
 */
export function getReport(callId: string): Promise<unknown> {
  return apiFetch<unknown>(`/calls/${encodeURIComponent(callId)}/report`).catch(() => null);
}

export function listCallEvents(id: string): Promise<{ events: CallEvent[] }> {
  return apiFetch<{ events: CallEvent[] }>(`/calls/${encodeURIComponent(id)}/events`);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

export interface WaitOptions {
  readonly timeoutMs?: number;
  readonly intervalMs?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
  readonly fetchCall?: (id: string) => Promise<CallDetail>;
  /** Called when the reported status changes, so a terminal can narrate. */
  readonly onStatus?: (status: string) => void;
}

/**
 * Polls until the call ends or the deadline passes.
 *
 * A timeout returns the last known state rather than throwing: the call is
 * real and still running, and the session id is the thing the caller needs in
 * order to follow it. Throwing here would discard the one useful piece of
 * information in the failure.
 */
export async function waitForCall(
  id: string,
  options: WaitOptions = {},
): Promise<{ call: CallDetail; timedOut: boolean }> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const intervalMs = options.intervalMs ?? 2_000;
  const now = options.now ?? Date.now;
  const pause = options.wait ?? sleep;
  const fetchCall = options.fetchCall ?? getCall;

  const deadline = now() + timeoutMs;
  let last: CallDetail = { id };
  let reported: string | null = null;

  while (now() < deadline) {
    last = await fetchCall(id);
    if (last.status && last.status !== reported) {
      reported = last.status;
      options.onStatus?.(last.status);
    }
    if (isFinished(last)) return { call: last, timedOut: false };
    await pause(intervalMs);
  }

  return { call: last, timedOut: true };
}

const turnText = (turn: TranscriptTurn): string => turn.text ?? turn.content ?? '';
const turnRole = (turn: TranscriptTurn): string =>
  turn.source ?? turn.role ?? turn.speaker ?? 'unknown';

/** The transcript as readable lines. */
export function formatTranscript(turns: readonly TranscriptTurn[]): string[] {
  if (turns.length === 0) return ['(no transcript captured)'];
  return turns.map((turn) => `${turnRole(turn).padEnd(9)} ${turnText(turn)}`.trimEnd());
}

/** One line per event: time, type, where it came from, and the leg. */
export function formatEvent(event: CallEvent): string {
  const time = event.occurredAt.slice(11, 19) || event.occurredAt;
  return [time, event.type, `(${event.source})`, `leg=${event.legId}`].join('  ');
}

/** Events have no id, so a repeat is the same leg, type and time. */
export function eventKey(event: CallEvent): string {
  return `${event.legId}|${event.type}|${event.occurredAt}`;
}

export interface FollowOptions {
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
  readonly fetchEvents?: (id: string) => Promise<{ events: CallEvent[] }>;
  readonly fetchCall?: (id: string) => Promise<CallDetail>;
  readonly onEvent: (event: CallEvent) => void;
}

/**
 * Streams events by polling, since the API exposes no cursor and no stream for
 * them. Seen events are tracked so a re-fetch does not reprint the log, and the
 * loop stops once the call itself has ended — a follow that ran forever on a
 * finished call would look like a hang.
 */
export async function followEvents(id: string, options: FollowOptions): Promise<void> {
  const intervalMs = options.intervalMs ?? 2_000;
  const timeoutMs = options.timeoutMs ?? 600_000;
  const now = options.now ?? Date.now;
  const pause = options.wait ?? sleep;
  const fetchEvents = options.fetchEvents ?? listCallEvents;
  const fetchCall = options.fetchCall ?? getCall;

  const seen = new Set<string>();
  const deadline = now() + timeoutMs;

  while (now() < deadline) {
    const { events } = await fetchEvents(id);
    for (const event of events) {
      const key = eventKey(event);
      if (seen.has(key)) continue;
      seen.add(key);
      options.onEvent(event);
    }

    const call = await fetchCall(id);
    if (isFinished(call)) return;
    await pause(intervalMs);
  }
}
