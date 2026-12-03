/**
 * @file agent/risk.test.ts
 * Unit tests for the explainable retention-risk score.
 */

import { computeRisk } from './risk';
import { PARTICIPANTS, TRIALS, resetStore, escalations } from '../data/seed';

const trial = () => TRIALS['ONCO-2024-001'];

beforeEach(() => resetStore());

describe('computeRisk', () => {
  it('scores a nearby participant with a clean record as low risk', () => {
    const r = computeRisk(PARTICIPANTS['P-1042'], trial());
    expect(r).toMatchObject({ score: 0, level: 'low', factors: [] });
  });

  it('adds reschedules and travel burden (James: medium)', () => {
    const r = computeRisk(PARTICIPANTS['P-1087'], trial());
    expect(r.score).toBe(25);
    expect(r.level).toBe('medium');
    expect(r.factors.map((f) => f.label)).toEqual(expect.arrayContaining(['1 reschedule used']));
  });

  it('rates a far-away participant with missed visits and an open escalation as high risk', () => {
    const linda = PARTICIPANTS['P-1103'];
    linda.upcomingVisits[0].status = 'missed';
    escalations.push({ escalationId: 'ESC-1', participantId: 'P-1103', visitId: 'V-1103-02', reason: 'x', urgency: 'medium', notifiedAt: '', status: 'open' });
    const r = computeRisk(linda, trial());
    expect(r.level).toBe('high');
    expect(r.score).toBe(85); // 2 missed (50) + long journey (25) + escalation (10)
    expect(r.factors[0].label).toBe('2 missed visits');
  });
});
