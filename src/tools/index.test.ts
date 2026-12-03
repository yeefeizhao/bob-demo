/**
 * @file tools/index.test.ts
 * Unit tests for all agent tool implementations.
 */

import {
  checkVisitWindow,
  rescheduleVisit,
  getTravelOptions,
  confirmTravel,
  trackReimbursement,
  escalateToCoordinator,
  sendReminder,
} from './index';
import { rescheduleCount, reimbursements, escalations, travelBookings, approvals, PARTICIPANTS } from '../data/seed';

// Reset mutable state before each test so tests are isolated
beforeEach(() => {
  // Reset reschedule counts
  Object.keys(rescheduleCount).forEach((k) => delete rescheduleCount[k]);

  // Reset reimbursements and escalations arrays
  reimbursements.splice(0);
  escalations.splice(0);
  travelBookings.splice(0);
  approvals.splice(0);

  // Reset visit statuses and datetimes for P-1042 V-1042-04
  const p = PARTICIPANTS['P-1042'];
  const v = p.upcomingVisits.find((v) => v.visitId === 'V-1042-04');
  if (v) {
    v.scheduledDateTime = '2026-11-20T09:00:00';
    v.status = 'scheduled';
  }
});

// ---------------------------------------------------------------------------
// checkVisitWindow
// ---------------------------------------------------------------------------

describe('checkVisitWindow', () => {
  it('returns withinWindow=true when proposed date is inside the window', () => {
    const result = checkVisitWindow({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      proposedDate: '2026-11-23',
    });

    expect(result.withinWindow).toBe(true);
    expect(result.reschedulesRemaining).toBe(2);
    expect(result.message).toContain('within the allowed window');
  });

  it('returns withinWindow=false when proposed date is before the window', () => {
    // V-1042-05's window is Dec 15–22, so Dec 10 is in the future but too early.
    const result = checkVisitWindow({
      participantId: 'P-1042',
      visitId: 'V-1042-05',
      proposedDate: '2026-12-10',
    });

    expect(result.withinWindow).toBe(false);
    expect(result.message).toContain('outside the allowed window');
  });

  it('returns withinWindow=false for a date that has already passed', () => {
    const result = checkVisitWindow({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      proposedDate: '2026-11-15',
    });

    expect(result.withinWindow).toBe(false);
    expect(result.message).toContain('already passed');
  });

  it('returns withinWindow=false when proposed date is after the window', () => {
    const result = checkVisitWindow({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      proposedDate: '2026-11-30',
    });

    expect(result.withinWindow).toBe(false);
  });

  it('throws an error for an unknown participant', () => {
    expect(() =>
      checkVisitWindow({ participantId: 'P-XXXX', visitId: 'V-0000-00', proposedDate: '2026-11-23' })
    ).toThrow('Participant P-XXXX not found');
  });

  it('reflects remaining reschedules after one has been used', () => {
    rescheduleCount['P-1042:V-1042-04'] = 1;
    const result = checkVisitWindow({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      proposedDate: '2026-11-23',
    });
    expect(result.reschedulesRemaining).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// rescheduleVisit
// ---------------------------------------------------------------------------

describe('rescheduleVisit', () => {
  it('reschedules successfully when date is within window', () => {
    const result = rescheduleVisit({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      newDateTime: '2026-11-23T09:00:00',
      reason: 'Work conflict',
    });

    expect(result.success).toBe(true);
    expect(result.newVisitDateTime).toBe('2026-11-23T09:00:00');
    expect(result.confirmationCode).toMatch(/^RSC-/);
    expect(rescheduleCount['P-1042:V-1042-04']).toBe(1);
  });

  it('fails when max reschedules already used', () => {
    rescheduleCount['P-1042:V-1042-04'] = 2;
    const result = rescheduleVisit({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      newDateTime: '2026-11-23T09:00:00',
      reason: 'Work conflict',
    });

    expect(result.success).toBe(false);
    expect(result.confirmationCode).toBe('');
    expect(result.message).toContain('maximum reschedules');
  });

  it('fails when proposed date is outside the protocol window', () => {
    const result = rescheduleVisit({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      newDateTime: '2026-11-30T09:00:00',
      reason: 'Vacation',
    });

    expect(result.success).toBe(false);
    expect(result.message).toContain('outside the protocol window');
  });

  it('updates the visit record in seed data on success', () => {
    rescheduleVisit({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      newDateTime: '2026-11-23T09:00:00',
      reason: 'Work conflict',
    });

    const visit = PARTICIPANTS['P-1042'].upcomingVisits.find((v) => v.visitId === 'V-1042-04');
    expect(visit?.status).toBe('rescheduled');
    expect(visit?.scheduledDateTime).toBe('2026-11-23T09:00:00');
  });
});

// ---------------------------------------------------------------------------
// getTravelOptions
// ---------------------------------------------------------------------------

describe('getTravelOptions', () => {
  it('returns transit option for short-distance participant (< 60 min travel)', () => {
    const result = getTravelOptions({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      visitDateTime: '2026-11-23T09:00:00',
      requiresHotel: false,
    });

    // P-1042 has 45 min estimated travel → transit recommended, alternatives listed after
    expect(result.options.map((o) => o.optionId)).toEqual(['opt-transit', 'opt-rideshare', 'opt-own-vehicle']);
    expect(result.options[0].transportMode).toBe('transit');
    expect(result.options[0].recommended).toBe(true);
    expect(result.options[0].hotelCostUsd).toBe(0);
    expect(result.options[0].totalCostUsd).toBe(result.options[0].estimatedTravelCostUsd);
    expect(result.message).toContain('present these options');
  });

  it('returns rideshare option for medium-distance participant (> 60 min travel)', () => {
    const result = getTravelOptions({
      participantId: 'P-1087',
      visitId: 'V-1087-03',
      visitDateTime: '2026-11-23T14:00:00',
      requiresHotel: false,
    });

    // P-1087 has 120 min estimated travel → rideshare
    expect(result.options[0].transportMode).toBe('rideshare');
  });

  it('includes hotel cost breakdown when hotel is required', () => {
    const result = getTravelOptions({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      visitDateTime: '2026-11-23T09:00:00',
      requiresHotel: true,
    });

    expect(result.options[0].hotelCostUsd).toBeGreaterThan(0);
    expect(result.options[0].hotelName).toBeDefined();
    expect(result.options[0].totalCostUsd).toBe(
      result.options[0].estimatedTravelCostUsd + result.options[0].hotelCostUsd
    );
    // No booking codes — read-only
    expect(result.message).toContain('present these options');
  });

  it('does not book anything (no confirmation codes in output)', () => {
    const result = getTravelOptions({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      visitDateTime: '2026-11-23T09:00:00',
      requiresHotel: false,
    });

    // Output has no confirmation codes — this is a read-only estimation
    expect((result as unknown as Record<string, unknown>).confirmationCodes).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// confirmTravel
// ---------------------------------------------------------------------------

describe('confirmTravel', () => {
  it('books travel and returns confirmation codes when humanConfirmed=true', () => {
    const result = confirmTravel({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      visitDateTime: '2026-11-23T09:00:00',
      transportMode: 'transit',
      requiresHotel: false,
      humanConfirmed: true,
    });

    expect(result.travelBooked).toBe(true);
    expect(result.transportMode).toBe('transit');
    expect(result.hotelBooked).toBe(false);
    expect(result.confirmationCodes.length).toBeGreaterThanOrEqual(1);
    expect(result.confirmationCodes[0]).toMatch(/^TRV-/);
  });

  it('refuses to book when humanConfirmed=false', () => {
    const result = confirmTravel({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      visitDateTime: '2026-11-23T09:00:00',
      transportMode: 'transit',
      requiresHotel: false,
      humanConfirmed: false,
    });

    expect(result.travelBooked).toBe(false);
    expect(result.confirmationCodes).toHaveLength(0);
    expect(result.message).toContain('human confirmation');
  });

  it('includes hotel confirmation code when hotel is required and humanConfirmed=true', () => {
    const result = confirmTravel({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      visitDateTime: '2026-11-23T09:00:00',
      transportMode: 'transit',
      requiresHotel: true,
      humanConfirmed: true,
    });

    expect(result.hotelBooked).toBe(true);
    expect(result.hotelName).toBeDefined();
    expect(result.confirmationCodes.length).toBe(2);
    expect(result.confirmationCodes[1]).toMatch(/^HTL-/);
    expect(result.estimatedCostUsd).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// trackReimbursement
// ---------------------------------------------------------------------------

describe('trackReimbursement', () => {
  it('submits a reimbursement and records it in the ledger', () => {
    const result = trackReimbursement({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      milesDriven: 25,
      hotelNights: 0,
    });

    expect(result.status).toBe('submitted');
    expect(result.reimbursementId).toMatch(/^RMB-/);
    // 25 miles × $0.67 = $16.75
    expect(result.estimatedAmountUsd).toBeCloseTo(16.75, 2);
    expect(reimbursements).toHaveLength(1);
  });

  it('calculates combined mileage and hotel reimbursement correctly', () => {
    const result = trackReimbursement({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      milesDriven: 50,
      hotelNights: 1,
    });

    // 50 × 0.67 + 1 × 150 = 33.5 + 150 = 183.5
    expect(result.estimatedAmountUsd).toBeCloseTo(183.5, 2);
  });

  it('handles missing optional fields (zero miles and nights)', () => {
    const result = trackReimbursement({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
    });

    expect(result.estimatedAmountUsd).toBe(0);
    expect(result.status).toBe('submitted');
  });
});

// ---------------------------------------------------------------------------
// reimbursementReview: which claims go to the coordinator
// ---------------------------------------------------------------------------

describe('reimbursementReview', () => {
  const visit = { participantId: 'P-1042', visitId: 'V-1042-04' };

  beforeEach(async () => {
    const { travelBookings, approvals } = await import('../data/seed');
    travelBookings.splice(0);
    approvals.splice(0);
  });

  it('files a small first claim without the coordinator', async () => {
    const { previewReimbursement } = await import('./index');
    expect(previewReimbursement({ ...visit, otherExpenseUsd: 40, expenseDescription: 'Parking' }).requiresCoordinatorApproval).toBe(false);
    expect(trackReimbursement({ ...visit, otherExpenseUsd: 40, expenseDescription: 'Parking' }).status).toBe('submitted');
  });

  it('adds up claims for the same visit, so a split claim is held', async () => {
    const { approvals } = await import('../data/seed');
    expect(trackReimbursement({ ...visit, otherExpenseUsd: 300, expenseDescription: 'Meals' }).status).toBe('submitted');
    const second = trackReimbursement({ ...visit, otherExpenseUsd: 300, expenseDescription: 'Taxi' });
    expect(second.status).toBe('pending');
    expect(second.approvalId).toMatch(/^APR-/);
    expect(second.approvalReasons?.[0]).toMatch(/already claimed.*\$600\.00.*per-visit limit/);
    expect(approvals).toHaveLength(1);
    expect(approvals[0]).toMatchObject({ kind: 'reimbursement', amountUsd: 300, status: 'pending' });
  });

  it('does not count rejected claims toward the limit', async () => {
    trackReimbursement({ ...visit, otherExpenseUsd: 300, expenseDescription: 'Meals' });
    reimbursements[0].status = 'rejected';
    expect(trackReimbursement({ ...visit, otherExpenseUsd: 300, expenseDescription: 'Taxi' }).status).toBe('submitted');
  });

  it('holds a duplicate of an earlier claim', () => {
    const first = trackReimbursement({ ...visit, milesDriven: 40 });
    const again = trackReimbursement({ ...visit, milesDriven: 40 });
    expect(again.status).toBe('pending');
    expect(again.approvalReasons).toEqual([`it looks like a duplicate of claim ${first.reimbursementId}`]);
  });

  it('holds a hotel claim when the study already booked the hotel', async () => {
    const { previewReimbursement } = await import('./index');
    confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', optionId: 'opt-own-vehicle', requiresHotel: true, humanConfirmed: true });
    const p = previewReimbursement({ participantId: 'P-1103', visitId: 'V-1103-03', hotelNights: 1 });
    expect(p.requiresCoordinatorApproval).toBe(true);
    expect(p.approvalReasons).toContain('the study already booked a hotel for this visit');
    // Driving yourself is the booked option, so mileage is still fine.
    expect(previewReimbursement({ participantId: 'P-1103', visitId: 'V-1103-03', milesDriven: 30 }).requiresCoordinatorApproval).toBe(false);
  });

  it('holds a mileage claim when the study arranged the transport', () => {
    confirmTravel({ participantId: 'P-1087', visitId: 'V-1087-03', optionId: 'opt-rideshare', requiresHotel: false, humanConfirmed: true });
    const r = trackReimbursement({ participantId: 'P-1087', visitId: 'V-1087-03', milesDriven: 60 });
    expect(r.status).toBe('pending');
    expect(r.approvalReasons).toContain('the study already booked a rideshare for this visit');
  });

  it('tells the coordinator why the claim was held', async () => {
    const { approvals } = await import('../data/seed');
    trackReimbursement({ ...visit, hotelNights: 3 });
    expect(approvals[0].summary).toMatch(/held: \$450\.00 is over the \$350 limit/);
  });
});

// ---------------------------------------------------------------------------
// escalateToCoordinator
// ---------------------------------------------------------------------------

describe('escalateToCoordinator', () => {
  it('creates an escalation record and returns coordinator email', () => {
    const result = escalateToCoordinator({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      reason: 'Participant requests reschedule outside protocol window',
      urgency: 'high',
    });

    expect(result.escalationId).toMatch(/^ESC-/);
    expect(result.coordinatorEmail).toBe('support@email.com');
    expect(escalations).toHaveLength(1);
    expect(escalations[0].urgency).toBe('high');
  });
});

// ---------------------------------------------------------------------------
// sendReminder
// ---------------------------------------------------------------------------

describe('sendReminder', () => {
  it('sends an email reminder and returns sent=true', () => {
    const result = sendReminder({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      channel: 'email',
      daysBeforeVisit: 3,
    });

    expect(result.sent).toBe(true);
    expect(result.channel).toBe('email');
    expect(result.message).toContain('EMAIL');
  });

  it('sends an SMS reminder and returns sent=true', () => {
    const result = sendReminder({
      participantId: 'P-1042',
      visitId: 'V-1042-04',
      channel: 'sms',
      daysBeforeVisit: 1,
    });

    expect(result.sent).toBe(true);
    expect(result.channel).toBe('sms');
    expect(result.message).toContain('SMS');
  });
});

// ---------------------------------------------------------------------------
// Spending cap, reimbursement preview, shared store
// ---------------------------------------------------------------------------

describe('spending cap and previews', () => {
  beforeEach(async () => (await import('../data/seed')).resetStore());

  it('holds travel over the cap for coordinator approval instead of booking', async () => {
    const { approvals, travelBookings } = await import('../data/seed');
    const r = confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', optionId: 'opt-flight', requiresHotel: true, humanConfirmed: true });
    expect(r).toMatchObject({ travelBooked: false, pendingCoordinatorApproval: true, estimatedCostUsd: 540 });
    expect(r.confirmationCodes).toHaveLength(0);
    expect(approvals[0]).toMatchObject({ kind: 'travel', status: 'pending', amountUsd: 540 });
    expect(travelBookings[0].status).toBe('pending_approval');
  });

  it("holds Linda's flight for approval even without a hotel; rideshare stays under the cap", () => {
    const flight = confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', optionId: 'opt-flight', requiresHotel: false, humanConfirmed: true });
    expect(flight).toMatchObject({ pendingCoordinatorApproval: true, estimatedCostUsd: 390 });
    const ride = confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-02', optionId: 'opt-rideshare', requiresHotel: false, humanConfirmed: true });
    expect(ride).toMatchObject({ travelBooked: true, estimatedCostUsd: 300 });
  });

  it('refuses a mode or option that is not offered for this visit instead of pricing it', async () => {
    const { travelBookings } = await import('../data/seed');
    // Linda is 240 min away: transit is not offered, so it must not be booked at a short-trip price.
    const byMode = confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', transportMode: 'transit', requiresHotel: false, humanConfirmed: true });
    expect(byMode.travelBooked).toBe(false);
    expect(byMode.error).toMatch(/not offered/);
    expect(byMode.error).toContain('opt-flight');
    const byId = confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', optionId: 'opt-teleport', requiresHotel: false, humanConfirmed: true });
    expect(byId.error).toMatch(/not offered/);
    expect(travelBookings).toHaveLength(0);
  });

  it('books an under-cap option by optionId and records it', async () => {
    const { travelBookings } = await import('../data/seed');
    const r = confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', optionId: 'opt-own-vehicle', requiresHotel: true, humanConfirmed: true });
    expect(r.travelBooked).toBe(true);
    expect(r.optionId).toBe('opt-own-vehicle');
    expect(travelBookings[0]).toMatchObject({ status: 'booked', optionId: 'opt-own-vehicle' });
  });

  it('previews a reimbursement without filing it', async () => {
    const { previewReimbursement } = await import('./index');
    const r = previewReimbursement({ participantId: 'P-1042', visitId: 'V-1042-04', milesDriven: 10, otherExpenseUsd: 24, expenseDescription: 'Parking' });
    expect(r.totalUsd).toBeCloseTo(30.7, 2);
    expect(r.breakdown.map((b) => b.label)).toEqual(['10 miles × $0.67', 'Parking']);
    expect(reimbursements).toHaveLength(0);
  });

  it('holds an over-cap claim as pending', () => {
    const r = trackReimbursement({ participantId: 'P-1042', visitId: 'V-1042-04', hotelNights: 3 });
    expect(r.status).toBe('pending');
    expect(r.approvalId).toMatch(/^APR-/);
  });

  it('records reminders in the shared store', async () => {
    const { reminders } = await import('../data/seed');
    sendReminder({ participantId: 'P-1042', visitId: 'V-1042-04', channel: 'sms', daysBeforeVisit: 1 });
    expect(reminders[0]).toMatchObject({ channel: 'sms', source: 'agent' });
  });
});
