/**
 * @file agent/coordinator.test.ts
 * Unit tests for the coordinator overview and decisions.
 */

import { buildOverview, decideApproval, resolveEscalation, decideEscalation, isMoneyRelated, amountMentioned } from './coordinator';
import { confirmTravel, escalateToCoordinator } from '../tools';
import { resetStore, travelBookings, notifications, escalations } from '../data/seed';
import { auditLog, clearAuditLog } from '../data/audit';

beforeEach(() => {
  resetStore();
  clearAuditLog();
});

/** Linda's flight + hotel ($540) is over the $350 cap → pending approval. */
function overCapBooking() {
  return confirmTravel({ participantId: 'P-1103', visitId: 'V-1103-03', optionId: 'opt-flight', requiresHotel: true, humanConfirmed: true });
}

describe('coordinator', () => {
  it('lists participants highest-risk first with pending approvals', () => {
    overCapBooking();
    const o = buildOverview();
    expect(o.participants[0].participantId).toBe('P-1103');
    expect(o.kpis.pendingApprovals).toBe(1);
    expect(o.approvals[0]).toMatchObject({ kind: 'travel', amountUsd: 540, participantName: 'Linda Chen' });
  });

  it('approving held travel books it with confirmation codes and tells the participant', () => {
    const held = overCapBooking();
    expect(held.pendingCoordinatorApproval).toBe(true);
    decideApproval(held.approvalId!, 'approve');
    const b = travelBookings.find((x) => x.bookingId === held.bookingId)!;
    expect(b.status).toBe('booked');
    expect(b.confirmationCodes[0]).toMatch(/^TRV-/);
    expect(notifications.at(-1)?.text).toContain('approved');
    expect(auditLog.at(-1)?.action).toBe('approval:approve');
  });

  it('refuses to decide the same approval twice', () => {
    const held = overCapBooking();
    decideApproval(held.approvalId!, 'reject');
    expect(() => decideApproval(held.approvalId!, 'approve')).toThrow(/already rejected/);
  });

  it('resolving an escalation closes it and notifies the participant', () => {
    const e = escalateToCoordinator({ participantId: 'P-1042', visitId: 'V-1042-04', reason: 'Wants a call', urgency: 'low' });
    resolveEscalation(e.escalationId, 'Called back');
    expect(escalations[0].status).toBe('resolved');
    expect(notifications.at(-1)?.text).toContain('Called back');
  });

  it('marks money-related escalations so the dashboard offers accept / decline', () => {
    escalateToCoordinator({ participantId: 'P-1042', visitId: 'V-1042-04', reason: 'Payment dispute: I was paid $20 but drove 80 miles', urgency: 'medium' });
    escalateToCoordinator({ participantId: 'P-1042', visitId: 'V-1042-04', reason: 'Wants a call back', urgency: 'low' });
    const [general, money] = buildOverview().escalations;
    expect(money).toMatchObject({ moneyRelated: true, amountUsd: 20 });
    expect(general.moneyRelated).toBe(false);
  });

  it('accepting a money request closes it and tells the participant in their language', () => {
    const e = escalateToCoordinator({ participantId: 'P-1110', visitId: 'V-1110-03', reason: '报销金额不对，少了 $15', urgency: 'medium' });
    decideEscalation(e.escalationId, 'accept');
    expect(escalations[0]).toMatchObject({ status: 'resolved', decision: 'accepted' });
    expect(notifications.at(-1)?.text).toContain('批准');
    expect(notifications.at(-1)?.text).toContain('$15.00');
    expect(auditLog.at(-1)?.action).toBe('escalation:accept');
  });

  it('declining notifies the participant and cannot be decided twice', () => {
    const e = escalateToCoordinator({ participantId: 'P-1042', visitId: 'V-1042-04', reason: 'Wants a refund for parking', urgency: 'low' });
    decideEscalation(e.escalationId, 'decline', 'Parking is not covered at this site');
    expect(notifications.at(-1)?.text).toContain("couldn't approve");
    expect(notifications.at(-1)?.text).toContain('Parking is not covered');
    expect(() => decideEscalation(e.escalationId, 'accept')).toThrow(/already declined/);
  });
});

describe('isMoneyRelated / amountMentioned', () => {
  it('recognises payment wording in English, Spanish and Chinese', () => {
    expect(isMoneyRelated('Reimbursement still not received')).toBe(true);
    expect(isMoneyRelated('No he recibido mi pago')).toBe(true);
    expect(isMoneyRelated('报销还没到账')).toBe(true);
    expect(isMoneyRelated('Missed treatment visit on 2026-11-18')).toBe(false);
    expect(isMoneyRelated('Participant asked whether to double their dose')).toBe(false);
  });

  it('pulls the first dollar amount out of the text', () => {
    expect(amountMentioned('Claim of $1,250.50 rejected')).toBe(1250.5);
    expect(amountMentioned('no amount here')).toBeUndefined();
  });
});
