import { expect, it } from 'vitest';
import { formatSessionBench, stackStages } from './bench.js';

it('uses the cell’s metered model pairs, including distinct models in one stage', () => {
  const speech = { metric: 'tts_characters', provider: 'cartesia', model: 'sonic-3' };
  expect(stackStages({
    id: 'session_1',
    usage: [
      { metric: 'session_seconds', provider: 'speko', model: null },
      speech,
      speech,
      { ...speech, id: "relay_debit:0", provider: "other" },
      { ...speech, id: "relay_debit:1", provider: "fallback", attributedModel: "served-model" },
      { metric: 'tts_characters', provider: 'elevenlabs', model: 'eleven_flash_v2_5' },
    ],
  })).toEqual([
    { stage: 'tts', provider: 'cartesia', model: 'sonic-3' },
    { stage: 'tts', provider: 'fallback', model: 'served-model' },
    { stage: 'tts', provider: 'elevenlabs', model: 'eleven_flash_v2_5' },
  ]);
});

it('uses the benchmark language and verified vendor spelling for attribution', () => {
  const lines = formatSessionBench(
    { id: 'session_1', language: 'en-us', usage: [{ metric: 'tts_characters', provider: 'fish', model: 's2' }] },
    [{ stage: 'tts', provider: 'fishaudio', model: 's2', language: 'en', latency_p50_ms: 75 }],
    'en',
  );
  expect(lines.join('\n')).toContain('75ms');
  expect(lines.join('\n')).toContain('fish:s2');
  expect(lines.join('\n')).toContain('baseline for en');
  expect(lines.join('\n')).not.toContain('Best measured');
});
