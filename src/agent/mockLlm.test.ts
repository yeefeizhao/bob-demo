/**
 * @file agent/mockLlm.test.ts
 * Conversation tests for the scripted assistant's newer flows.
 */

import { MockLlmClient, parseDate } from './mockLlm';
import { createSession } from './runner';
import { PARTICIPANTS, TRIALS, resetStore, reimbursements, approvals } from '../data/seed';

beforeEach(() => resetStore());

const session = (pid: string) => {
  const p = PARTICIPANTS[pid];
  return createSession({ participant: p, trial: TRIALS[p.enrolledTrialId] }, new MockLlmClient());
};

describe('MockLlmClient', () => {
  it('books the option the participant tapped, not the first one listed', async () => {
    const s = session('P-1087');
    const r1 = await s.chat('Can you help me get to the site?');
    expect(r1.response).toContain('Which would you like me to book');
    const r2 = await s.chat('Yes, book the train', { action: { type: 'approveTravel', optionId: 'opt-transit' } });
    const booked = r2.toolExecutions.find((e) => e.toolName === 'confirmTravel');
    expect((booked?.output as { optionId: string }).optionId).toBe('opt-transit');
  });

  it('previews a reimbursement, then files it only after confirmation', async () => {
    const s = session('P-1042');
    const r1 = await s.chat('I drove 80 miles to my visit. Can I get reimbursed?');
    expect(r1.toolExecutions.map((e) => e.toolName)).toEqual(['previewReimbursement']);
    expect(reimbursements).toHaveLength(0);
    const r2 = await s.chat('Yes, submit it', { action: { type: 'approveReimbursement' } });
    expect(r2.response).toContain('Submitted');
    expect(reimbursements[0].amountUsd).toBeCloseTo(53.6, 2);
  });

  it('holds over-limit travel for the coordinator and says so', async () => {
    const s = session('P-1103');
    await s.chat('I need a flight and hotel for my visit');
    const r = await s.chat('Book the flight', { action: { type: 'approveTravel', optionId: 'opt-flight' } });
    expect(r.response).toContain('coordinator for approval');
    expect(approvals).toHaveLength(1);
  });

  it('turns an uploaded receipt into a reimbursement preview', async () => {
    const s = session('P-1042');
    const r = await s.chat('I uploaded a receipt from Icon Parking dated 2026-11-19 for $24.00 (parking). Can I get reimbursed for it?');
    const preview = r.toolExecutions.find((e) => e.toolName === 'previewReimbursement');
    expect((preview?.input as { otherExpenseUsd: number }).otherExpenseUsd).toBe(24);
    expect(r.response).toContain('$24.00');
  });

  it('streams its reply token by token when asked', async () => {
    const tokens: string[] = [];
    await new MockLlmClient().chat([{ role: 'user', content: 'hello' }], [], { onToken: (t) => tokens.push(t) });
    expect(tokens.length).toBeGreaterThan(2);
  });
});

describe('parseDate', () => {
  it('reads weekday + month phrasing from the calendar picker', () => {
    expect(parseDate('Can we move it to Monday, November 23?')).toBe('2026-11-23');
  });
});
