import { describe, expect, it, vi } from 'vitest';
import {
  buildCallBody,
  type CallDetail,
  type CallEvent,
  followEvents,
  formatEvent,
  formatTranscript,
  isFinished,
  primaryLeg,
  transcriptTurns,
  waitForCall,
} from './call.js';
import { UsageError } from './constants.js';

function fakeClock() {
  let current = 0;
  return {
    now: () => current,
    wait: async (ms: number) => {
      current += ms;
    },
    elapsed: () => current,
  };
}

describe('buildCallBody', () => {
  it('maps flags onto the API field names', () => {
    expect(
      buildCallBody({
        to: '+15551234567',
        agent: 'agent_1',
        prompt: 'Be brief.',
        'first-message': 'Hi there.',
      }),
    ).toEqual({
      to: '+15551234567',
      agentId: 'agent_1',
      systemPrompt: 'Be brief.',
      firstMessage: 'Hi there.',
    });
  });

  it('lets a named flag override --data', () => {
    // The shape an agent iterating on one field against a fixed rig needs.
    const body = buildCallBody({
      data: '{"to":"+1999","agentId":"agent_old","voice":"Ashley"}',
      agent: 'agent_new',
    });
    expect(body).toEqual({ to: '+1999', agentId: 'agent_new', voice: 'Ashley' });
  });

  it('rejects a --data payload that is not an object', () => {
    expect(() => buildCallBody({ data: '[1,2]' })).toThrow(/JSON object/);
  });

  it('maps --intent, which used to be parsed and silently dropped', () => {
    // The flag was in `--help` but never reached the body, so the API replied
    // "Either `agentId` or `intent` is required" to a caller who passed one.
    expect(buildCallBody({ to: '+15551234567', intent: '{"language":"en-US"}' })).toEqual({
      to: '+15551234567',
      intent: { language: 'en-US' },
    });
  });

  it('names the flag when --intent is not JSON', () => {
    // A bare language tag is the likely mistake; the message has to show the
    // shape rather than let JSON.parse surface "Unexpected token".
    expect(() => buildCallBody({ to: '+1555', intent: 'en-US' })).toThrow(
      /--intent must be a JSON object/,
    );
  });

  it('classifies a malformed --intent as a usage error, not a runtime one', () => {
    // A plain Error exits 1, which a script cannot tell from "the network was
    // down". The command line was wrong, so it has to exit 2.
    expect(() => buildCallBody({ to: '+1555', intent: '{oops' })).toThrow(UsageError);
    expect(() => buildCallBody({ to: '+1555', intent: '["en"]' })).toThrow(UsageError);
  });

  // Both JSON flags, both ways of being wrong. The first version of this test
  // only covered a valid-JSON non-object, so it passed while `--data '{oops'`
  // still threw a bare SyntaxError and exited 1.
  it.each([
    ['--data', 'unparseable', { data: '{oops' }],
    ['--data', 'valid JSON, not an object', { data: '[1,2]' }],
    ['--intent', 'unparseable', { to: '+1555', intent: '{oops' }],
    ['--intent', 'valid JSON, not an object', { to: '+1555', intent: '["en"]' }],
  ])('%s that is %s is a usage error', (_flag, _why, flags) => {
    expect(() => buildCallBody(flags as Record<string, string>)).toThrow(UsageError);
  });

  it('never echoes the supplied --intent back into the message', () => {
    // It can carry a prompt or a customer number, and stderr ends up in CI logs.
    const secret = '{"language":"en","note":"call +15551234567 about invoice 9912"}x';
    try {
      buildCallBody({ to: '+1555', intent: secret });
      throw new Error('expected buildCallBody to reject');
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).not.toContain('15551234567');
      expect((error as Error).message).not.toContain('9912');
    }
  });

  it('rejects an --intent array', () => {
    expect(() => buildCallBody({ to: '+1555', intent: '["en"]' })).toThrow(
      /--intent must be a JSON object/,
    );
  });

  it('lets --intent ride alongside --data', () => {
    expect(buildCallBody({ data: '{"to":"+1999"}', intent: '{"language":"es-MX"}' })).toEqual({
      to: '+1999',
      intent: { language: 'es-MX' },
    });
  });
});

describe('isFinished', () => {
  it('is over once endedAt is set or the status is ended', () => {
    expect(isFinished({ id: 'c', status: 'active', endedAt: '2026-12-03T00:00:00Z' })).toBe(true);
    expect(isFinished({ id: 'c', status: 'ended' })).toBe(true);
  });

  it('keeps waiting while the call is active', () => {
    expect(isFinished({ id: 'c', status: 'active', endedAt: null })).toBe(false);
    expect(isFinished({ id: 'c' })).toBe(false);
  });
});

describe('primaryLeg', () => {
  it("picks the caller's leg, not a transfer leg", () => {
    const call: CallDetail = {
      id: 'c',
      legs: [
        { id: 'l2', role: 'transfer', status: 'completed' },
        { id: 'l1', role: 'primary', status: 'completed', answeredAt: '2026-12-03T00:00:01Z' },
      ],
    };
    expect(primaryLeg(call)?.id).toBe('l1');
  });
});

describe('waitForCall', () => {
  it('polls until the call ends and reports each status change once', async () => {
    const clock = fakeClock();
    const states: CallDetail[] = [
      { id: 'c', status: 'active' },
      { id: 'c', status: 'active' },
      { id: 'c', status: 'ended', endedAt: '2026-09-03T00:00:00Z' },
    ];
    let index = 0;
    const seen: string[] = [];

    const result = await waitForCall('s', {
      now: clock.now,
      wait: clock.wait,
      fetchCall: async () => states[Math.min(index++, states.length - 1)] as CallDetail,
      onStatus: (status) => seen.push(status),
    });

    expect(result.timedOut).toBe(false);
    expect(result.call.endedAt).toBe('2026-09-03T00:00:00Z');
    // 'active' twice in a row narrates once.
    expect(seen).toEqual(['active', 'ended']);
  });

  it('returns the last known state on timeout instead of throwing', async () => {
    // The call is real and still running; the id is the only useful thing in
    // this failure, so discarding it would be the wrong move.
    const clock = fakeClock();
    const result = await waitForCall('s', {
      timeoutMs: 10_000,
      intervalMs: 2_000,
      now: clock.now,
      wait: clock.wait,
      fetchCall: async () => ({ id: 's', status: 'active' }),
    });

    expect(result.timedOut).toBe(true);
    expect(result.call.status).toBe('active');
  });
});

describe('formatTranscript', () => {
  it('renders role and text, accepting either field name', () => {
    expect(
      formatTranscript([
        { role: 'agent', text: 'Hello.' },
        { speaker: 'caller', content: 'Hi.' },
      ]),
    ).toEqual(['agent     Hello.', 'caller    Hi.']);
  });

  it('says so when there is nothing, rather than printing blank', () => {
    expect(formatTranscript([])).toEqual(['(no transcript captured)']);
  });
});

describe('formatEvent', () => {
  it('prints time, type, source and leg', () => {
    expect(
      formatEvent({
        legId: 'leg_1',
        source: 'carrier',
        type: 'call.hangup',
        occurredAt: '2026-09-03T10:11:12.000Z',
        applied: true,
      }),
    ).toBe('10:11:12  call.hangup  (carrier)  leg=leg_1');
  });
});

describe('followEvents', () => {
  it('prints each event once across polls and stops when the call ends', async () => {
    const clock = fakeClock();
    // Events carry no id: a repeat is the same leg, type and time.
    const initiated = { legId: 'l1', source: 'carrier', type: 'call.initiated', occurredAt: '2026-09-03T10:00:00Z' };
    const answered = { legId: 'l1', source: 'carrier', type: 'call.answered', occurredAt: '2026-09-03T10:00:05Z' };
    const polls: CallEvent[][] = [[initiated], [initiated, answered]];
    let poll = 0;
    const calls: CallDetail[] = [
      { id: 's', status: 'active' },
      { id: 's', status: 'ended' },
    ];
    let callPoll = 0;
    const printed: string[] = [];

    await followEvents('s', {
      now: clock.now,
      wait: clock.wait,
      fetchEvents: async () => ({
        events: polls[Math.min(poll++, polls.length - 1)] as CallEvent[],
      }),
      fetchCall: async () => calls[Math.min(callPoll++, calls.length - 1)] as CallDetail,
      onEvent: (event) => printed.push(event.type),
    });

    expect(printed).toEqual(['call.initiated', 'call.answered']);
  });

  it('does not loop forever on a call that is already finished', async () => {
    const clock = fakeClock();
    const fetchEvents = vi.fn(async () => ({ events: [] }));

    await followEvents('s', {
      now: clock.now,
      wait: clock.wait,
      fetchEvents,
      fetchCall: async () => ({ id: 's', endedAt: '2026-09-03T00:00:00Z' }),
      onEvent: () => undefined,
    });

    expect(fetchEvents).toHaveBeenCalledTimes(1);
    expect(clock.elapsed()).toBe(0);
  });
});

describe('transcriptTurns', () => {
  it('reads the shape the API actually returns', () => {
    // `GET /v1/sessions/{id}/transcript` sends `{ entries: [...] }`.
    expect(
      transcriptTurns({ entries: [{ source: 'agent', text: 'Hello.' }] }).map((t) => t.text),
    ).toEqual(['Hello.']);
  });

  it('still reads a bare array, so fixtures and the API cannot diverge', () => {
    expect(transcriptTurns([{ role: 'user', text: 'Hi.' }])).toHaveLength(1);
  });

  it('is empty for null, undefined and an entry-less object', () => {
    expect(transcriptTurns(null)).toEqual([]);
    expect(transcriptTurns(undefined)).toEqual([]);
    expect(transcriptTurns({})).toEqual([]);
  });

  it('renders `source`, which is the API field name', () => {
    expect(
      formatTranscript(transcriptTurns({ entries: [{ source: 'agent', text: 'Hi.' }] })),
    ).toEqual(['agent     Hi.']);
  });
});
