import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { ApiError, apiFetch } from './api-client.js';
import { checkedHost, EXIT, type ExitCode, routerUrl, UsageError } from './constants.js';
import { userAgent } from './credentials.js';
import { parseFlags } from './run-command.js';
import { CLI_VERSION } from './version.js';

/**
 * `speko-cli voice transcribe|synthesize|complete` — speech and LLM calls on the
 * router.
 *
 * Device login exchanges the cell bearer for a short-lived execution
 * credential at the cell. Explicit SPEKO_API_KEY use still goes directly to
 * the configured router.
 */

const VOICE_OPERATIONS = {
  '/v1/stt/transcriptions': 'cli_stt',
  '/v1/tts/speech': 'cli_tts',
  '/v1/llm/responses': 'cli_llm',
} as const;

const COMMANDS = new Set(['transcribe', 'synthesize', 'complete']);

export function isRouterVoiceCommand(name: string | undefined): boolean {
  return name !== undefined && COMMANDS.has(name);
}

interface Output {
  readonly text: (line: string) => void;
  readonly json: (value: unknown) => void;
}

export function apiKey(): string {
  const key = process.env['SPEKO_API_KEY']?.trim();
  if (!key) throw new UsageError('SPEKO_API_KEY is not set. The voice commands need an API key.');
  if (!key.startsWith('sk_speko_')) {
    throw new UsageError('SPEKO_API_KEY must be a Speko API key (it starts with sk_speko_).');
  }
  return key;
}

/** A RIFF/WAVE header: bytes 0-3 `RIFF`, 8-11 `WAVE`. */
export function isWav(audio: Uint8Array): boolean {
  if (audio.byteLength < 12) return false;
  const tag = (offset: number) => String.fromCharCode(...audio.subarray(offset, offset + 4));
  return tag(0) === 'RIFF' && tag(8) === 'WAVE';
}

/**
 * The router's `routing` union. `--model` routes explicitly (with
 * `--provider`, or as `provider/model`); `--provider` alone keeps auto routing
 * among that provider's models; neither means the router picks.
 */
export function routing(flags: Record<string, string>): Record<string, unknown> | undefined {
  const provider = flags['provider'];
  const model = flags['model'];
  if (model) {
    // The router needs a provider: --provider, or the provider/model form.
    const slash = model.indexOf('/');
    if (!provider && (slash <= 0 || slash === model.length - 1)) {
      throw new UsageError('--model needs --provider, or the provider/model form (e.g. openai/gpt-5.2).');
    }
    return { mode: 'explicit', ...(provider ? { provider } : {}), model };
  }
  if (provider) return { mode: 'auto', allow_providers: [provider] };
  return undefined;
}

/** The router's error body is `{ error: { code, message, hint } }`. */
async function routerError(response: Response): Promise<ApiError> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: string; message?: string; hint?: string };
  } | null;
  const message = body?.error?.message ?? `The router refused the request (HTTP ${response.status}).`;
  const code = body?.error?.code ? ` [${body.error.code}]` : '';
  return new ApiError(response.status, `${message}${code}`, body?.error?.hint);
}

async function deviceVoiceCredential(
  operation: typeof VOICE_OPERATIONS[keyof typeof VOICE_OPERATIONS],
  fetchImpl: typeof fetch,
): Promise<{ origin: string; key: string; credentialId: string }> {
  const response = await apiFetch<{ origin?: unknown; key?: unknown; credentialId?: unknown }>(
    '/api-keys/cli-inference',
    { method: 'POST', redirect: 'error', body: JSON.stringify({ operation }) },
    fetchImpl,
    true,
  );
  if (typeof response?.origin !== 'string' || typeof response.key !== 'string' ||
      !/^sk_speko_[a-f0-9]{64}$/.test(response.key) || typeof response.credentialId !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(response.credentialId)) {
    throw new ApiError(502, 'The cell returned an invalid CLI execution credential.');
  }
  const origin = checkedHost(response.origin, 'The cell relay origin');
  if (!origin.startsWith('https://') || origin !== new URL(origin).origin || response.origin !== origin) {
    throw new ApiError(502, 'The cell returned an invalid relay origin.');
  }
  return { origin, key: response.key, credentialId: response.credentialId };
}

async function post(
  path: keyof typeof VOICE_OPERATIONS,
  body: string | FormData,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<Response> {
  const direct = Boolean(process.env['SPEKO_API_KEY']?.trim());
  const target = direct
    ? { origin: routerUrl(), key: apiKey(), credentialId: randomUUID() }
    : await deviceVoiceCredential(VOICE_OPERATIONS[path], fetchImpl);
  const response = await fetchImpl(`${target.origin}${path}`, {
    method: 'POST',
    ...(!direct && { redirect: 'error' as const }),
    headers: {
      Authorization: `Bearer ${target.key}`,
      'User-Agent': userAgent(CLI_VERSION),
      'Idempotency-Key': target.credentialId,
      ...headers,
    },
    body,
  });
  if (!response.ok) throw await routerError(response);
  return response;
}

export async function transcribe(
  path: string,
  flags: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ text: string } & Record<string, unknown>> {
  const audio = readFileSync(path);
  if (!isWav(audio)) {
    throw new UsageError('voice transcribe takes a PCM16 WAV file. Convert other formats first.');
  }
  const request: Record<string, unknown> = {};
  const route = routing(flags);
  if (route) request['routing'] = route;
  if (flags['language']) request['language'] = flags['language'];

  const form = new FormData();
  // Part order matters: the router reads `request`, then `audio`.
  form.append('request', new Blob([JSON.stringify(request)], { type: 'application/json' }), 'request.json');
  form.append('audio', new Blob([new Uint8Array(audio)], { type: 'application/octet-stream' }), 'audio.wav');
  const response = await post('/v1/stt/transcriptions', form, {}, fetchImpl);
  return (await response.json()) as { text: string } & Record<string, unknown>;
}

export interface SpeechResult {
  readonly bytes: number;
  readonly file: string;
  readonly provider: string | null;
  readonly model: string | null;
}

export async function synthesize(
  flags: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<SpeechResult> {
  const text = flags['text'];
  const file = flags['output'];
  if (!text) throw new UsageError('What to say? Pass --text "…".');
  // Audio is never printed to a terminal: it would corrupt the display.
  if (!file) throw new UsageError('Where to write the audio? Pass --output <file>.');
  const sampleRate = Number(flags['sample-rate'] ?? '24000');
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
    throw new UsageError('--sample-rate must be a whole number from 8000 to 192000.');
  }

  const body: Record<string, unknown> = {
    input: text,
    audio: { encoding: 'pcm_s16le', sample_rate_hz: sampleRate, channels: 1 },
  };
  const route = routing(flags);
  if (route) body['routing'] = route;
  if (flags['voice']) body['voice'] = flags['voice'];
  if (flags['language']) body['language'] = flags['language'];

  const response = await post(
    '/v1/tts/speech',
    JSON.stringify(body),
    { 'Content-Type': 'application/json' },
    fetchImpl,
  );
  const bytes = new Uint8Array(await response.arrayBuffer());
  writeFileSync(file, bytes);
  return {
    bytes: bytes.byteLength,
    file,
    provider: response.headers.get('speko-provider'),
    model: response.headers.get('speko-model'),
  };
}

export async function complete(
  flags: Record<string, string>,
  fetchImpl: typeof fetch = fetch,
): Promise<{ text: string; response: Record<string, unknown> }> {
  const prompt = flags['prompt'];
  if (!prompt) throw new UsageError('What to ask? Pass --prompt "…".');
  const maxTokens = Number(flags['max-output-tokens'] ?? '512');
  if (!Number.isInteger(maxTokens) || maxTokens < 1) {
    throw new UsageError('--max-output-tokens must be a positive whole number.');
  }

  const message = (role: string, text: string) => ({
    type: 'message',
    role,
    content: [{ type: 'text', text }],
  });
  const input = [
    ...(flags['system'] ? [message('system', flags['system'])] : []),
    message('user', prompt),
  ];
  const body: Record<string, unknown> = { input, max_output_tokens: maxTokens, stream: false };
  const route = routing(flags);
  if (route) body['routing'] = route;

  const response = await post(
    '/v1/llm/responses',
    JSON.stringify(body),
    { 'Content-Type': 'application/json' },
    fetchImpl,
  );
  const result = (await response.json()) as {
    output?: { type?: string; content?: { type?: string; text?: string }[] }[];
  } & Record<string, unknown>;
  const text = (result.output ?? [])
    .filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? [])
    .map((part) => part.text ?? '')
    .join('');
  return { text, response: result };
}

/** `speko-cli voice <command> --help`: printed without touching the network. */
export const VOICE_HELP: readonly string[] = [
  'speko-cli voice transcribe <file.wav> [--language xx] [--provider p] [--model m]',
  '  Speech to text. Takes a PCM16 WAV file and prints the transcript.',
  '',
  'speko-cli voice synthesize --text <text> --output <file> [--voice v] [--language xx]',
  '                           [--sample-rate 24000] [--provider p] [--model m]',
  '  Text to speech. Writes 16-bit mono PCM (no WAV header) to the file.',
  '',
  'speko-cli voice complete --prompt <text> [--system <text>] [--max-output-tokens 512]',
  '                         [--provider p] [--model m]',
  '  One LLM response, printed as text.',
  '',
  '  Sign in with speko-cli login. The cell supplies a short-lived router credential.',
  '  For direct API-key use, set SPEKO_ROUTER_URL and SPEKO_API_KEY.',
  '  --model routes to that model (with --provider, or as provider/model);',
  '  --provider alone lets the router pick among that provider\'s models.',
  '  --json prints the router response (synthesize: the file summary).',
];

/** Flags that take a value: a bare one would otherwise read as the string "true". */
const VALUE_FLAGS = new Set([
  'text', 'output', 'prompt', 'system', 'voice', 'language',
  'provider', 'model', 'sample-rate', 'max-output-tokens',
]);

/** Empty is never a value; whitespace only is one solely for a file name. */
const blank = (name: string, value: string) => (name === 'output' ? value === '' : value.trim() === '');

function requireFlagValues(args: readonly string[]): void {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const name = arg.slice(2, eq === -1 ? undefined : eq);
    if (!VALUE_FLAGS.has(name)) continue;
    if (eq !== -1) {
      if (blank(name, arg.slice(eq + 1))) throw new UsageError(`--${name} needs a value.`);
      continue;
    }
    const next = args[i + 1];
    if (next === undefined || next.startsWith('--') || blank(name, next)) {
      throw new UsageError(`--${name} needs a value.`);
    }
  }
}

export async function voice(out: Output, args: readonly string[]): Promise<ExitCode> {
  requireFlagValues(args.slice(2));
  const { flags, positionals } = parseFlags(args.slice(2));
  const command = args[1];

  if (command === 'transcribe') {
    const path = positionals[0];
    if (!path) throw new UsageError('Which file? `speko-cli voice transcribe <file.wav>`.');
    const result = await transcribe(path, flags);
    out.text(result.text);
    out.json(result);
    return EXIT.ok;
  }

  if (command === 'synthesize') {
    const result = await synthesize(flags);
    out.text(
      `Wrote ${result.bytes} bytes of 16-bit mono PCM to ${result.file}${
        result.provider ? ` (${result.provider}${result.model ? ` ${result.model}` : ''})` : ''
      }.`,
    );
    out.json(result);
    return EXIT.ok;
  }

  const result = await complete(flags);
  out.text(result.text);
  out.json(result.response);
  return EXIT.ok;
}
