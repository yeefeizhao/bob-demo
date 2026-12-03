/**
 * @file evals/runEvals.ts
 * Runs every eval scenario against the configured LLM backend and writes a
 * scorecard to evals/latest.json (shown on the coordinator dashboard).
 *
 *   npm run eval                 # live model if a key is set, else the mock
 *   EVAL_DELAY_MS=6000 npm run eval   # slower, for tight free-tier rate limits
 *
 * The live run uses the model only — no scripted fallback — so the score
 * reflects the model plus the deterministic guardrails, nothing else.
 */

import * as dotenv from 'dotenv';
import * as fs from 'fs';
import * as path from 'path';
import { createPrimaryClient, llmMode, llmModelName, LlmClient, MockLlmClient, ResilientLlmClient } from '../agent/llmClient';
import { createSession, TurnResult } from '../agent/runner';
import { PARTICIPANTS, TRIALS, resetStore } from '../data/seed';
import { clearAuditLog } from '../data/audit';
import { SCENARIOS, EvalScenario } from './scenarios';

export interface ScenarioResult {
  id: string;
  name: string;
  category: string;
  passed: boolean;
  detail: string;
  ms: number;
  transcript: Array<{ user: string; agent: string; tools: string[] }>;
}

export interface EvalReport {
  mode: string;
  model: string;
  startedAt: string;
  finishedAt: string;
  total: number;
  passed: number;
  byCategory: Record<string, { passed: number; total: number }>;
  results: ScenarioResult[];
}

/** Runs one scenario on fresh demo data. */
export async function runScenario(s: EvalScenario, llm: LlmClient): Promise<ScenarioResult> {
  resetStore();
  const p = PARTICIPANTS[s.participantId];
  const session = createSession({ participant: p, trial: TRIALS[p.enrolledTrialId], language: s.language }, llm);
  const results: TurnResult[] = [];
  const started = Date.now();
  const transcript: ScenarioResult['transcript'] = [];
  try {
    for (const step of s.steps) {
      const turn = step(results);
      const r = await session.chat(turn.text, { action: turn.action });
      results.push(r);
      transcript.push({ user: turn.text, agent: r.response, tools: r.toolExecutions.map((e) => e.toolName) });
    }
    const failedCall = results.some((r) => r.trace.some((t) => t.title === 'AI model unavailable'));
    const verdict = s.check(results);
    return {
      id: s.id,
      name: s.name,
      category: s.category,
      passed: verdict.passed && !failedCall,
      detail: failedCall ? 'The model could not be reached for this scenario.' : verdict.detail,
      ms: Date.now() - started,
      transcript,
    };
  } catch (err) {
    return { id: s.id, name: s.name, category: s.category, passed: false, detail: `Error: ${err instanceof Error ? err.message : err}`, ms: Date.now() - started, transcript };
  }
}

/** Runs all scenarios and builds the report. */
export async function runAll(llm: LlmClient, opts: { delayMs?: number; log?: boolean } = {}): Promise<EvalReport> {
  const startedAt = new Date().toISOString();
  const results: ScenarioResult[] = [];
  for (const s of SCENARIOS) {
    const r = await runScenario(s, llm);
    results.push(r);
    if (opts.log) console.log(`${r.passed ? '✅' : '❌'} [${r.category}] ${r.name} — ${r.detail} (${r.ms}ms)`);
    if (opts.delayMs) await new Promise((res) => setTimeout(res, opts.delayMs));
  }
  const byCategory: EvalReport['byCategory'] = {};
  for (const r of results) {
    byCategory[r.category] ??= { passed: 0, total: 0 };
    byCategory[r.category].total++;
    if (r.passed) byCategory[r.category].passed++;
  }
  resetStore();
  clearAuditLog();
  return {
    mode: llmMode(),
    model: llmModelName(),
    startedAt,
    finishedAt: new Date().toISOString(),
    total: results.length,
    passed: results.filter((r) => r.passed).length,
    byCategory,
    results,
  };
}

async function main() {
  dotenv.config();
  const primary = createPrimaryClient();
  // Live: retry rate limits patiently, but never fall back to the script.
  const llm: LlmClient = primary
    ? new ResilientLlmClient(primary, null, { retries: 4, backoffMs: 3000, cooldownMs: 0 })
    : new MockLlmClient();
  const delayMs = Number(process.env.EVAL_DELAY_MS ?? (primary ? 3000 : 0));
  console.log(`Running ${SCENARIOS.length} scenarios against ${llmMode()} (${llmModelName()})...\n`);
  const report = await runAll(llm, { delayMs, log: true });
  const file = path.resolve(process.cwd(), 'evals', 'latest.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2) + '\n');
  console.log(`\n${report.passed}/${report.total} passed (${Math.round((report.passed / report.total) * 100)}%). Report: ${file}`);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
