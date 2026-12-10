import { expect, it } from 'vitest';
import { stackStages } from './bench.js';

it('uses the cell’s metered model pairs, including distinct models in one stage', () => {
  const speech = { metric: 'tts_characters', provider: 'cartesia', model: 'sonic-3' };
  expect(stackStages({
    id: 'session_1',
    usage: [
      { metric: 'session_seconds', provider: 'speko', model: null },
      speech,
      speech,
      { metric: 'tts_characters', provider: 'elevenlabs', model: 'eleven_flash_v2_5' },
    ],
  })).toEqual([
    { stage: 'tts', provider: 'cartesia', model: 'sonic-3' },
    { stage: 'tts', provider: 'elevenlabs', model: 'eleven_flash_v2_5' },
  ]);
});
