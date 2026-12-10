import { apiUrl, checkedHost, UsageError } from './constants.js';
import { readCredentials, userAgent } from './credentials.js';
import { CLI_VERSION } from './version.js';

/**
 * `speko-cli bench` — the measured numbers behind a routing decision.
 *
 * WHY A COMMAND AND NOT A DOCS LINK. Choosing a provider is a decision an agent
 * makes while writing code, and the alternative to having the figures at hand
 * is choosing on vibes — or on a training set that predates every model in the
 * catalogue. This is the one thing on the platform a competitor cannot answer,
 * so it should be one command away rather than a site visit.
 *
 * UNAUTHENTICATED, like `explain`. These are published benchmarks and the
 * reader most likely to want them has not signed up yet. A stored credential is
 * used only for its `apiUrl`, so pointing at a local server still works.
 */

export interface BenchScore {
  readonly stage: string;
  readonly provider: string;
  readonly model: string;
  readonly language: string;
  readonly mode?: string | null;
  readonly status?: string | null;
  /** Absent when unmeasured — never zero-filled. See the endpoint's note. */
  readonly wer_p50?: number;
  /**
   * The stage's measured latency. One name for all four stages because it is
   * one measurement: the dataset carries a single `latency_ms` per model and
   * the adapter spells it `ttfp`/`ttfb`/`ttft`/`tool_call` per stage.
   */
  readonly latency_p50_ms?: number;
  readonly cost_per_min_usd?: number;
  readonly error_rate?: number;
  readonly sample_count?: number;
}

export interface BenchResponse {
  readonly total: number;
  readonly matched: number;
  readonly returned: number;
  readonly stages: readonly string[];
  readonly scores: readonly BenchScore[];
  readonly note: string;
}

export async function fetchBench(
  params: { stage?: string; language?: string; provider?: string; limit?: string },
  fetchImpl: typeof fetch = fetch,
): Promise<BenchResponse> {
  const storedHost = readCredentials()?.apiUrl;
  const base = storedHost ? checkedHost(storedHost, 'The stored API host') : apiUrl();
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value) query.set(key, value);

  const response = await fetchImpl(`${base}/v1/benchmarks/scores?${query.toString()}`, {
    headers: { 'User-Agent': userAgent(CLI_VERSION) },
  });
  if (!response.ok) throw new Error(`Could not read the benchmarks (HTTP ${response.status}).`);
  return (await response.json()) as BenchResponse;
}

/** `—` for a metric nobody measured, so it cannot be mistaken for a zero. */
const cell = (value: number | undefined, format: (n: number) => string): string =>
  value === undefined ? '—' : format(value);

/**
 * Which column a stage is ranked on.
 *
 * Not one metric for everything: word error rate is the axis for transcription
 * and meaningless for a language model, and sorting an LLM board by a field it
 * has no figure for would put an arbitrary row on top. A stage with no ranking
 * axis is left in dataset order rather than sorted by something irrelevant.
 */
const RANK_BY: Record<string, keyof BenchScore | null> = {
  stt: 'wer_p50',
  tts: 'latency_p50_ms',
  llm: 'latency_p50_ms',
  s2s: 'latency_p50_ms',
};

export function validateBoardFlags({ stage, language, provider, limit }: { stage?: string; language?: string; provider?: string; limit?: string }): void {
  if (stage && !Object.hasOwn(RANK_BY, stage)) throw new UsageError('Choose a stage: stt, llm, tts or s2s.');
  if (language !== undefined && (language.length < 2 || language.length > 12)) throw new UsageError('Use a benchmark language of 2 to 12 characters.');
  if (provider !== undefined && (provider.length < 1 || provider.length > 64)) throw new UsageError('Use a provider ID of 1 to 64 characters.');
  if (limit !== undefined && (!/^\d+$/.test(limit) || Number(limit) < 1 || Number(limit) > 1000)) {
    throw new UsageError('--limit must be an integer from 1 to 1000.');
  }
}

export function rankScores(scores: readonly BenchScore[], stage: string | undefined): BenchScore[] {
  const key = stage ? RANK_BY[stage] : null;
  if (!key) return [...scores];
  return [...scores].sort((a, b) => {
    const left = a[key] as number | undefined;
    const right = b[key] as number | undefined;
    // Unmeasured rows sink rather than sorting as zero, which would put them
    // at the top of a lower-is-better board and read as the best result.
    if (left === undefined && right === undefined) return 0;
    if (left === undefined) return 1;
    if (right === undefined) return -1;
    return left - right;
  });
}

export function formatBench(response: BenchResponse, stage: string | undefined): string[] {
  if (response.scores.length === 0) {
    return [
      'Nothing measured for that filter.',
      `  ${response.total} scores exist across ${response.stages.join(', ')}.`,
      '  Try `speko-cli bench <stage>` with no language, or check the spelling.',
    ];
  }

  const ranked = rankScores(response.scores, stage);
  const idWidth = Math.max(8, ...ranked.map((s) => `${s.provider}:${s.model}`.length));

  const rows = ranked.map((score) => {
    const id = `${score.provider}:${score.model}`.padEnd(idWidth);
    const wer = cell(score.wer_p50, (n) => `${(n * 100).toFixed(1)}%`).padStart(6);
    const latency = cell(score.latency_p50_ms, (n) => `${Math.round(n)}ms`).padStart(7);
    const cost = cell(score.cost_per_min_usd, (n) => `$${n.toFixed(4)}`).padStart(8);
    return `  ${id}  ${score.language.padEnd(5)}  ${wer}  ${latency}  ${cost}`;
  });

  return [
    `  ${'PROVIDER:MODEL'.padEnd(idWidth)}  ${'LANG'.padEnd(5)}  ${'WER'.padStart(6)}  ${'LATENCY'.padStart(7)}  ${'$/MIN'.padStart(8)}`,
    ...rows,
    '',
    `  ${response.matched} measured${
      response.returned < response.matched ? `, showing ${response.returned}` : ''
    }. — means unmeasured, not zero.`,
  ];
}

export interface SessionStack {
  readonly id: string;
  readonly language?: string | null;
  readonly status?: string | null;
  readonly durationSeconds?: number | null;
  readonly usage: readonly { id?: string; metric: string; provider: string; model: string | null; attributedModel?: string }[];
}

const STAGE_BY_METRIC = new Map([
  ['stt_seconds', 'stt'], ['llm_tokens', 'llm'], ['tts_characters', 'tts'], ['s2s_seconds', 's2s'],
]);

export interface StackStage {
  readonly stage: string;
  readonly provider: string;
  readonly model: string;
}

/** Usage rows with a provider and model from the same metering record. */
export function stackStages(session: SessionStack): StackStage[] {
  const seen = new Set<string>();
  const stages: StackStage[] = [];
  for (const { id, metric, provider, model, attributedModel } of session.usage) {
    const stage = STAGE_BY_METRIC.get(metric);
    // The relay debit view pairs a ledger provider with the original
    // execution model. A fallback can make those describe different attempts.
    const observedModel = id?.startsWith('relay_debit:') ? attributedModel : model;
    if (!stage || !observedModel) continue;
    const key = JSON.stringify([stage, provider, observedModel]);
    if (seen.has(key)) continue;
    seen.add(key);
    stages.push({ stage, provider, model: observedModel });
  }
  return stages;
}

/** Verified provider and model spellings from the cell's benchmark catalog. */
const BENCHMARK_PROVIDER_ALIASES = new Map([
  ['stt:fish', 'fishaudio'], ['tts:fish', 'fishaudio'],
  ['tts:gemini', 'google-tts'], ['tts:google', 'google-tts'],
]);
const BENCHMARK_MODEL_ALIASES = new Map([
  ['stt:xai:grok-stt', 'stt'],
  ['llm:anthropic:claude-haiku-4-5-20251001', 'claude-haiku-4-5'],
  ['tts:palabra:auto', 'palabra-tts-v1'],
]);

export function benchmarkProvider(stage: string, provider: string): string {
  const name = provider.toLowerCase();
  return BENCHMARK_PROVIDER_ALIASES.get(`${stage}:${name}`) ?? name;
}

export function benchmarkModel(stage: string, provider: string, model: string): string {
  return BENCHMARK_MODEL_ALIASES.get(`${stage}:${benchmarkProvider(stage, provider)}:${model}`) ?? model;
}

function sameModel(a: BenchScore, b: StackStage): boolean {
  return a.stage === b.stage &&
    benchmarkProvider(a.stage, a.provider) === benchmarkProvider(b.stage, b.provider) &&
    benchmarkModel(a.stage, a.provider, a.model) === benchmarkModel(b.stage, b.provider, b.model);
}

// Match the Cell benchmark dataset's canonical primary-language aliases.
const PRIMARY_LANGUAGE_ALIASES = new Map([
  ['tl', 'fil'], ['tgl', 'fil'], ['no', 'nb'], ['nob', 'nb'], ['nn', 'nb'],
]);

export async function fetchSessionBenchmarks(
  language: string | null | undefined,
): Promise<{ language: string | null; scores: readonly BenchScore[] }> {
  const normalized = language?.toLowerCase();
  if (!normalized || normalized === 'unknown') return { language: null, scores: [] };
  const primary = normalized.split('-')[0]!;
  const canonical = PRIMARY_LANGUAGE_ALIASES.get(primary) ?? primary;
  const candidates = new Set([language!, normalized, `${canonical}${normalized.slice(primary.length)}`, canonical]);
  for (const candidate of candidates) {
    if (candidate.length < 2 || candidate.length > 12) continue;
    const { scores } = await fetchBench({ language: candidate, limit: '1000' });
    if (scores.length) return { language: candidate, scores };
  }
  return { language: null, scores: [] };
}

/**
 * The measured row for one exact provider:model at one language.
 *
 * Matched on provider AND model AND language, never loosened to a provider-wide
 * average: two models from the same vendor differ more than two vendors do, so
 * a vendor average attributed to a specific model would be a made-up number.
 */
export function scoreFor(
  scores: readonly BenchScore[],
  stage: StackStage,
  language: string | null | undefined,
): BenchScore | undefined {
  return scores.find((score) => score.language === language && sameModel(score, stage));
}

/** The best measured row for a stage and language, on that stage's ranking axis. */
export function bestFor(
  scores: readonly BenchScore[],
  stage: string,
  language: string | null | undefined,
): BenchScore | undefined {
  const key = RANK_BY[stage];
  if (!key) return undefined;
  const candidates = scores.filter(
    (s) => s.stage === stage && s.language === language && s[key] !== undefined,
  );
  return rankScores(candidates, stage)[0];
}

export function formatSessionBench(session: SessionStack, scores: readonly BenchScore[], benchmarkLanguage: string | null): string[] {
  const stages = stackStages(session);
  if (stages.length === 0) {
    return ['This session has no model usage with a confirmed provider and model.',
      '  Some relay, zero-charge, or BYOK work may have no such record.'];
  }

  const language = session.language ?? null;
  const idWidth = Math.max(10, ...stages.map((s) => `${s.provider}:${s.model}`.length));
  const lines: string[] = [];

  const meta = [language ?? 'language unknown', session.status, `${session.durationSeconds ?? 0}s`]
    .filter(Boolean)
    .join('  ');
  lines.push(`  Session ${session.id}  ${meta}`);
  lines.push(benchmarkLanguage
    ? `  Published baseline for ${benchmarkLanguage} (session language; leg languages are unavailable).`
    : '  No published baseline for the session language.');
  lines.push('');
  lines.push(
    `  ${'STAGE'.padEnd(5)}  ${'MODEL'.padEnd(idWidth)}  ${'WER'.padStart(6)}  ${'LATENCY'.padStart(7)}  ${'$/MIN'.padStart(8)}`,
  );

  for (const stage of stages) {
    const score = scoreFor(scores, stage, benchmarkLanguage);
    const id = `${stage.provider}:${stage.model}`.padEnd(idWidth);
    const wer = cell(score?.wer_p50, (n) => `${(n * 100).toFixed(1)}%`).padStart(6);
    const latency = cell(score?.latency_p50_ms, (n) => `${Math.round(n)}ms`).padStart(7);
    const cost = cell(score?.cost_per_min_usd, (n) => `$${n.toFixed(4)}`).padStart(8);
    const note = score ? '' : '  (not in the measured set)';
    lines.push(`  ${stage.stage.padEnd(5)}  ${id}  ${wer}  ${latency}  ${cost}${note}`);
  }

  // The comparison, only where a better measured row actually exists. A stage
  // whose ran-provider is already top is left out rather than printed as a
  // no-op row, so what remains is a list of things worth changing.
  const alternatives: string[] = [];
  for (const stage of stages) {
    const best = bestFor(scores, stage.stage, benchmarkLanguage);
    if (!best) continue;
    if (sameModel(best, stage)) continue;
    const key = RANK_BY[stage.stage];
    if (!key) continue;
    const format =
      key === 'wer_p50'
        ? (n: number) => `${(n * 100).toFixed(1)}% WER`
        : (n: number) => `${Math.round(n)}ms`;
    const bestValue = best[key] as number | undefined;
    const ranValue = scoreFor(scores, stage, benchmarkLanguage)?.[key] as number | undefined;
    if (bestValue === undefined) continue;
    const ran = ranValue === undefined ? 'unmeasured' : format(ranValue);
    alternatives.push(
      `    ${stage.stage.padEnd(3)}  ${best.provider}:${best.model}  ${format(bestValue)}   (ran ${ran})`,
    );
  }

  if (alternatives.length > 0) {
    lines.push('');
    lines.push(`  Best measured for ${benchmarkLanguage}:`);
    lines.push(...alternatives);
  }

  lines.push('');
  lines.push('  The table includes usage with provider and model attribution. Some relay, zero-charge, or BYOK work may be absent.');
  return lines;
}
