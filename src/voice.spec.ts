import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from './api-client.js';
import { UsageError } from './constants.js';
import { writeCredentials } from './credentials.js';
import { complete, isRouterVoiceCommand, routing, synthesize, transcribe } from './voice.js';

describe('routing', () => {
  it('sends the mode the router requires', () => {
    expect(routing({})).toBeUndefined();
    expect(routing({ provider: 'deepgram' })).toEqual({ mode: 'auto', allow_providers: ['deepgram'] });
    expect(routing({ provider: 'deepgram', model: 'nova-3' })).toEqual({ mode: 'explicit', provider: 'deepgram', model: 'nova-3' });
    expect(routing({ model: 'openai/gpt-5.2' })).toEqual({ mode: 'explicit', model: 'openai/gpt-5.2' });
  });

  it('refuses a bare --model without a provider', () => {
    expect(() => routing({ model: 'gpt-5.2' })).toThrow(UsageError);
    expect(() => routing({ model: 'openai/' })).toThrow(UsageError);
  });
});

const dir = mkdtempSync(join(tmpdir(), 'speko-voice-'));
const wav = () => {
  const bytes = new Uint8Array(44);
  bytes.set([...'RIFF'].map((c) => c.charCodeAt(0)), 0);
  bytes.set([...'WAVE'].map((c) => c.charCodeAt(0)), 8);
  return bytes;
};

const fetchReturning = (response: Response) =>
  vi.fn(async (_url: string, _init: RequestInit) => response);
const sent = (fetchImpl: ReturnType<typeof fetchReturning>) => {
  const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
  return { url, init, headers: init.headers as Record<string, string> };
};

beforeEach(() => {
  vi.stubEnv('SPEKO_ROUTER_URL', 'https://router.test/');
  vi.stubEnv('SPEKO_API_KEY', 'sk_speko_test');
});
afterEach(() => vi.unstubAllEnvs());

describe('isRouterVoiceCommand', () => {
  it('claims only the three router commands, leaving the generated voice group alone', () => {
    expect(['transcribe', 'synthesize', 'complete'].every(isRouterVoiceCommand)).toBe(true);
    expect(isRouterVoiceCommand('list-tts-voices')).toBe(false);
    expect(isRouterVoiceCommand(undefined)).toBe(false);
  });
});

describe('transcribe', () => {
  it('sends the request part, then the audio part, with the API key', async () => {
    const file = join(dir, 'clip.wav');
    writeFileSync(file, wav());
    const fetchImpl = fetchReturning(new Response(JSON.stringify({ text: 'hello' })));

    const result = await transcribe(file, { language: 'en', provider: 'deepgram' }, fetchImpl as unknown as typeof fetch);

    expect(result.text).toBe('hello');
    const { url, init, headers } = sent(fetchImpl);
    expect(url).toBe('https://router.test/v1/stt/transcriptions');
    expect(headers['Authorization']).toBe('Bearer sk_speko_test');
    expect(headers['Idempotency-Key']).toMatch(/^[0-9a-f-]{36}$/);
    const form = init.body as FormData;
    expect([...form.keys()]).toEqual(['request', 'audio']);
    expect(JSON.parse(await (form.get('request') as Blob).text())).toEqual({
      routing: { mode: 'auto', allow_providers: ['deepgram'] },
      language: 'en',
    });
  });

  it('refuses a file that is not WAV before any request', async () => {
    const file = join(dir, 'clip.mp3');
    writeFileSync(file, new Uint8Array([0x49, 0x44, 0x33, 0, 0, 0, 0, 0, 0, 0, 0, 0]));
    const fetchImpl = fetchReturning(new Response('{}'));
    await expect(transcribe(file, {}, fetchImpl as unknown as typeof fetch)).rejects.toThrow(UsageError);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('refuses a key that is not a Speko API key', async () => {
    vi.stubEnv('SPEKO_API_KEY', 'sk_live_old');
    const file = join(dir, 'clip2.wav');
    writeFileSync(file, wav());
    await expect(transcribe(file, {}, fetchReturning(new Response('{}')) as unknown as typeof fetch)).rejects.toThrow(
      /sk_speko_/,
    );
  });

  it('names the missing router host', async () => {
    vi.stubEnv('SPEKO_ROUTER_URL', '');
    const file = join(dir, 'clip3.wav');
    writeFileSync(file, wav());
    await expect(transcribe(file, {}, fetchReturning(new Response('{}')) as unknown as typeof fetch)).rejects.toThrow(
      /SPEKO_ROUTER_URL is not set/,
    );
  });
});

describe('synthesize', () => {
  it('posts input and audio format, and writes the bytes to the file', async () => {
    const output = join(dir, 'out.pcm');
    const fetchImpl = fetchReturning(
      new Response(new Uint8Array([1, 2, 3]), { headers: { 'speko-provider': 'cartesia', 'speko-model': 'sonic' } }),
    );

    const result = await synthesize({ text: 'Hi', output, voice: 'v1' }, fetchImpl as unknown as typeof fetch);

    expect(result).toEqual({ bytes: 3, file: output, provider: 'cartesia', model: 'sonic' });
    expect([...readFileSync(output)]).toEqual([1, 2, 3]);
    const { url, init } = sent(fetchImpl);
    expect(url).toBe('https://router.test/v1/tts/speech');
    expect(JSON.parse(init.body as string)).toEqual({
      input: 'Hi',
      audio: { encoding: 'pcm_s16le', sample_rate_hz: 24000, channels: 1 },
      voice: 'v1',
    });
  });

  it('will not write audio to the terminal', async () => {
    await expect(synthesize({ text: 'Hi' }, fetchReturning(new Response('')) as unknown as typeof fetch)).rejects.toThrow(
      /--output/,
    );
  });
});

describe('complete', () => {
  it('sends messages with max_output_tokens and joins the text output', async () => {
    const fetchImpl = fetchReturning(
      new Response(
        JSON.stringify({
          output: [{ type: 'message', role: 'assistant', content: [{ type: 'text', text: 'Hel' }, { type: 'text', text: 'lo' }] }],
        }),
      ),
    );

    const result = await complete({ prompt: 'Say hello', system: 'Be brief.' }, fetchImpl as unknown as typeof fetch);

    expect(result.text).toBe('Hello');
    const { url, init } = sent(fetchImpl);
    expect(url).toBe('https://router.test/v1/llm/responses');
    expect(JSON.parse(init.body as string)).toEqual({
      input: [
        { type: 'message', role: 'system', content: [{ type: 'text', text: 'Be brief.' }] },
        { type: 'message', role: 'user', content: [{ type: 'text', text: 'Say hello' }] },
      ],
      max_output_tokens: 512,
      stream: false,
    });
  });

  it("turns the router's error envelope into an ApiError with its hint", async () => {
    const fetchImpl = fetchReturning(
      new Response(
        JSON.stringify({ error: { code: 'INSUFFICIENT_CREDITS', message: 'Out of credit', hint: 'Top up', retryable: false, request_id: 'r' } }),
        { status: 402 },
      ),
    );
    const failure = complete({ prompt: 'x' }, fetchImpl as unknown as typeof fetch);
    await expect(failure).rejects.toBeInstanceOf(ApiError);
    await expect(failure).rejects.toMatchObject({ status: 402, hint: 'Top up', message: 'Out of credit [INSUFFICIENT_CREDITS]' });
  });
});

describe('review round 1', () => {
  it('refuses a value flag given without a value, before any request', async () => {
    const { voice } = await import('./voice.js');
    const out = { text: () => undefined, json: () => undefined } as never;
    await expect(voice(out, ['voice', 'complete', '--prompt'])).rejects.toThrow(UsageError);
    await expect(voice(out, ['voice', 'synthesize', '--text', 'Hi', '--output'])).rejects.toThrow(UsageError);
  });

  it('accepts only https hosts without user info (http for localhost)', async () => {
    const { checkedHost } = await import('./constants.js');
    expect(checkedHost('https://api.test/', 'X')).toBe('https://api.test');
    expect(checkedHost('http://localhost:3100', 'X')).toBe('http://localhost:3100');
    for (const bad of ['http://api.test', 'https://user:pw@api.test', 'api.test', 'https:api.test']) {
      expect(() => checkedHost(bad, 'X')).toThrow(UsageError);
    }
    try {
      checkedHost('https://user:secret@api.test', 'SPEKO_API_URL');
    } catch (error) {
      expect(String(error)).not.toContain('secret');
    }
  });
});

describe('review round 2', () => {
  it('refuses an explicitly empty value flag', async () => {
    const { voice } = await import('./voice.js');
    const out = { text: () => undefined, json: () => undefined } as never;
    await expect(voice(out, ['voice', 'complete', '--prompt', 'Hi', '--provider='])).rejects.toThrow(UsageError);
  });

  it('allows the IPv4 loopback range over http and refuses a query or fragment', async () => {
    const { checkedHost } = await import('./constants.js');
    expect(checkedHost('http://127.0.0.2:3100', 'X')).toBe('http://127.0.0.2:3100');
    expect(() => checkedHost('https://api.test/?token=x', 'X')).toThrow(UsageError);
    expect(() => checkedHost('https://api.test/#x', 'X')).toThrow(UsageError);
  });
});

describe('review round 4', () => {
  it('refuses a whitespace-only prompt', async () => {
    const { voice } = await import('./voice.js');
    const out = { text: () => undefined, json: () => undefined } as never;
    await expect(voice(out, ['voice', 'complete', '--prompt', '  '])).rejects.toThrow(UsageError);
  });
});

describe('signed-in voice', () => {
  beforeEach(() => {
    vi.stubEnv('XDG_CONFIG_HOME', mkdtempSync(join(tmpdir(), 'speko-voice-device-')));
    vi.stubEnv('SPEKO_API_KEY', '');
    vi.stubEnv('SPEKO_ROUTER_URL', 'https://unrelated.test');
    writeCredentials({
      accessToken: 'device-session',
      apiUrl: 'https://cell.test',
      clientId: 'speko-cli',
      scope: 'speko:execute',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
    });
  });

  const credential = {
    origin: 'https://signed-relay.test',
    key: 'sk_speko_' + 'a'.repeat(64),
    credentialId: 'bef0cc3b-957a-48a8-a36f-04419b85dbc1',
  };

  it('sends the device bearer only to the cell and uses its loaned relay credential', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(credential))
      .mockResolvedValueOnce(Response.json({ output: [] }));
    await complete({ prompt: 'Hello' }, fetchImpl);
    expect(fetchImpl).toHaveBeenNthCalledWith(1, 'https://cell.test/v1/api-keys/cli-inference', expect.objectContaining({
      body: JSON.stringify({ operation: 'cli_llm' }),
      redirect: 'error',
      headers: expect.objectContaining({ Authorization: 'Bearer device-session' }),
    }));
    expect(fetchImpl).toHaveBeenNthCalledWith(2, 'https://signed-relay.test/v1/llm/responses', expect.objectContaining({
      redirect: 'error',
      headers: expect.objectContaining({
        Authorization: `Bearer ${credential.key}`,
        'Idempotency-Key': credential.credentialId,
      }),
    }));
  });

  it('refuses an invalid relay origin before sending the bearer', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ ...credential, origin: 'https://signed-relay.test/path' }));
    await expect(complete({ prompt: 'Hello' }, fetchImpl)).rejects.toThrow(/relay origin/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refuses to exchange a device token without its issuing host', async () => {
    vi.stubEnv('SPEKO_API_URL', 'https://unrelated.test');
    writeCredentials({ accessToken: 'device-session', apiUrl: '', clientId: 'speko-cli', scope: 'speko:execute', expiresAt: '' });
    const fetchImpl = vi.fn<typeof fetch>();
    await expect(complete({ prompt: 'Hello' }, fetchImpl)).rejects.toThrow(/sign/i);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
