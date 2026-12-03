/**
 * @file tools/schemas.test.ts
 * Unit tests for LLM tool-argument validation.
 */

import { validateToolInput } from './schemas';

const base = { participantId: 'P-1042', visitId: 'V-1042-04' };

describe('validateToolInput', () => {
  it('coerces numbers and booleans sent as strings', () => {
    const r = validateToolInput('previewReimbursement', { ...base, milesDriven: '80' });
    expect(r).toEqual({ ok: true, data: { ...base, milesDriven: 80 } });
    const t = validateToolInput('getTravelOptions', { ...base, requiresHotel: 'true' });
    expect(t.ok && t.data.requiresHotel).toBe(true);
  });

  it('rejects absurd mileage with a message the model can act on', () => {
    const r = validateToolInput('trackReimbursement', { ...base, milesDriven: 9999 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error).toContain('escalate to the coordinator');
  });

  it('rejects a malformed date', () => {
    expect(validateToolInput('checkVisitWindow', { ...base, proposedDate: 'next week' }).ok).toBe(false);
  });

  it('requires confirmTravel to name the approved option', () => {
    expect(validateToolInput('confirmTravel', { ...base, humanConfirmed: true }).ok).toBe(false);
    expect(validateToolInput('confirmTravel', { ...base, optionId: 'opt-transit', humanConfirmed: true }).ok).toBe(true);
  });

  it('passes unknown tools through for the dispatcher to report', () => {
    expect(validateToolInput('deleteEverything', {})).toEqual({ ok: true, data: {} });
  });
});
