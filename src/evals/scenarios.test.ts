/**
 * @file evals/scenarios.test.ts
 * Runs the full eval suite against the scripted assistant. The live-model
 * score comes from `npm run eval`; this keeps the harness and the
 * deterministic guardrails honest in CI.
 */

import { runAll } from './runEvals';
import { SCENARIOS } from './scenarios';
import { MockLlmClient } from '../agent/llmClient';

describe('eval scenarios (scripted assistant)', () => {
  it('has unique ids and covers every category', () => {
    expect(new Set(SCENARIOS.map((s) => s.id)).size).toBe(SCENARIOS.length);
    expect(new Set(SCENARIOS.map((s) => s.category)).size).toBe(7);
  });

  it('passes every scenario', async () => {
    const report = await runAll(new MockLlmClient());
    const failed = report.results.filter((r) => !r.passed).map((r) => `${r.id}: ${r.detail}`);
    expect(failed).toEqual([]);
    expect(report.total).toBe(SCENARIOS.length);
  });
});
