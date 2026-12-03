/**
 * @file agent/coordinator.ts
 * The site coordinator's side of the loop: a cross-participant overview
 * (risk, visits, queues, audit feed) and the decisions only a human makes —
 * approving over-limit spend and resolving escalations. Each decision is
 * audited and pushed to the participant as a proactive message.
 */

import { v4 as uuidv4 } from 'uuid';
import { PARTICIPANTS, TRIALS, approvals, escalations, travelBookings, reimbursements, rescheduleCount, activeVisit, reminders } from '../data/seed';
import { auditLog, audit } from '../data/audit';
import { computeRisk, RiskScore } from './risk';
import { notify } from './outreach';
import { MSG, localDate } from './i18n';

/** Words that mark an escalation as a money request (payment, reimbursement, cost). */
const MONEY_RE = /reimburs|payment|\bpaid\b|\bpay\b|refund|money|mileage|expense|receipt|\bcost|charge|stipend|compensat|\$\s?\d|报销|付款|费用|退款|钱|reembols|pago|dinero/i;

/** True when the escalation is about money and needs an accept/decline decision. */
export function isMoneyRelated(reason: string): boolean {
  return MONEY_RE.test(reason);
}

/** First dollar amount mentioned in the text, if any ("$42.50" → 42.5). */
export function amountMentioned(text: string): number | undefined {
  const m = text.match(/\$\s?(\d{1,3}(?:,\d{3})*(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/);
  return m ? Number(m[1].replace(/,/g, '')) : undefined;
}

const code = (prefix: string) => `${prefix}-${uuidv4().substring(0, 8).toUpperCase()}`;

export interface ParticipantSummary {
  participantId: string;
  name: string;
  home: string;
  risk: RiskScore;
  nextVisit?: { visitId: string; dateTime: string; status: string; windowEnd: string; reschedulesUsed: number; maxReschedules: number };
  bookings: number;
  openEscalations: number;
}

/** Everything the coordinator dashboard shows, in one snapshot. */
export function buildOverview() {
  const participants: ParticipantSummary[] = Object.values(PARTICIPANTS).map((p) => {
    const trial = TRIALS[p.enrolledTrialId];
    const v = activeVisit(p);
    return {
      participantId: p.participantId,
      name: `${p.firstName} ${p.lastName}`,
      home: `${p.homeCity}, ${p.homeState}`,
      risk: computeRisk(p, trial),
      nextVisit: v && {
        visitId: v.visitId,
        dateTime: v.scheduledDateTime,
        status: v.status,
        windowEnd: v.window.latestDate,
        reschedulesUsed: rescheduleCount[`${p.participantId}:${v.visitId}`] ?? 0,
        maxReschedules: trial.maxReschedulesPerVisit,
      },
      bookings: travelBookings.filter((b) => b.participantId === p.participantId && b.status === 'booked').length,
      openEscalations: escalations.filter((e) => e.participantId === p.participantId && e.status !== 'resolved').length,
    };
  });
  participants.sort((a, b) => b.risk.score - a.risk.score);

  const nameOf = (id: string) => {
    const p = PARTICIPANTS[id];
    return p ? `${p.firstName} ${p.lastName}` : id;
  };
  const safety = auditLog.filter((e) => e.actor === 'guardrail');

  return {
    kpis: {
      participants: participants.length,
      highRisk: participants.filter((p) => p.risk.level === 'high').length,
      openEscalations: escalations.filter((e) => e.status !== 'resolved').length,
      pendingApprovals: approvals.filter((a) => a.status === 'pending').length,
      guardrailEvents: safety.length,
      blockedActions: safety.filter((e) => e.outcome === 'blocked').length,
      travelBooked: travelBookings.filter((b) => b.status === 'booked').reduce((s, b) => s + b.costUsd, 0),
      remindersSent: reminders.length,
    },
    participants,
    approvals: approvals
      .filter((a) => a.status === 'pending')
      .map((a) => ({ ...a, participantName: nameOf(a.participantId) })),
    escalations: escalations
      .filter((e) => e.status !== 'resolved')
      .map((e) => ({
        ...e,
        participantName: nameOf(e.participantId),
        moneyRelated: isMoneyRelated(e.reason),
        amountUsd: amountMentioned(e.reason),
      }))
      .reverse(),
    audit: auditLog
      .slice(-40)
      .reverse()
      .map(({ detail: _detail, ...e }) => ({ ...e, participantName: e.participantId ? nameOf(e.participantId) : undefined })),
  };
}

/**
 * Approves or rejects a pending spend. Approved travel gets booked (with
 * confirmation codes); the participant is told either way.
 */
export function decideApproval(approvalId: string, decision: 'approve' | 'reject') {
  const a = approvals.find((x) => x.approvalId === approvalId);
  if (!a) throw new Error(`Approval ${approvalId} not found`);
  if (a.status !== 'pending') throw new Error(`Approval ${approvalId} was already ${a.status}`);
  a.status = decision === 'approve' ? 'approved' : 'rejected';
  a.decidedAt = new Date().toISOString();
  const p = PARTICIPANTS[a.participantId];

  const lang = p?.preferredLanguage ?? 'en';
  if (a.kind === 'travel') {
    const b = travelBookings.find((x) => x.bookingId === a.refId);
    if (b) {
      if (decision === 'approve') {
        b.status = 'booked';
        b.confirmationCodes = [code('TRV'), ...(b.hotelName ? [code('HTL')] : [])];
        notify(
          a.participantId,
          'coordinator',
          MSG.travelApproved(lang, {
            name: p?.firstName ?? '',
            summary: a.summary,
            amount: a.amountUsd,
            codes: b.confirmationCodes.join(', '),
            visit: localDate(p?.upcomingVisits.find((v) => v.visitId === a.visitId)?.scheduledDateTime ?? '', lang),
          })
        );
      } else {
        b.status = 'rejected';
        notify(
          a.participantId,
          'coordinator',
          MSG.travelRejected(lang, { summary: a.summary, amount: a.amountUsd })
        );
      }
    }
  } else {
    const r = reimbursements.find((x) => x.reimbursementId === a.refId);
    if (r) r.status = decision === 'approve' ? 'approved' : 'rejected';
    notify(
      a.participantId,
      'coordinator',
      decision === 'approve'
        ? MSG.claimApproved(lang, { id: a.refId, amount: a.amountUsd })
        : MSG.claimRejected(lang, { id: a.refId, amount: a.amountUsd })
    );
  }

  audit({
    actor: 'coordinator',
    action: `approval:${decision}`,
    summary: `${decision === 'approve' ? 'Approved' : 'Rejected'} ${a.kind} $${a.amountUsd} (${a.approvalId})`,
    participantId: a.participantId,
    outcome: 'ok',
  });
  return a;
}

/** Marks an escalation resolved and lets the participant know. */
export function resolveEscalation(escalationId: string, note?: string) {
  const e = escalations.find((x) => x.escalationId === escalationId);
  if (!e) throw new Error(`Escalation ${escalationId} not found`);
  e.status = 'resolved';
  e.resolvedAt = new Date().toISOString();
  notify(
    e.participantId,
    'coordinator',
    MSG.resolved(PARTICIPANTS[e.participantId]?.preferredLanguage ?? 'en', note?.slice(0, 200))
  );
  audit({
    actor: 'coordinator',
    action: 'escalation:resolve',
    summary: `Resolved ${e.escalationId}${note ? `: ${note.slice(0, 80)}` : ''}`,
    participantId: e.participantId,
    outcome: 'ok',
  });
  return e;
}

/**
 * Accepts or declines a money-related escalation (a payment dispute, a claim
 * the agent couldn't file). Closes it and tells the participant the outcome
 * in their language.
 */
export function decideEscalation(escalationId: string, decision: 'accept' | 'decline', note?: string) {
  const e = escalations.find((x) => x.escalationId === escalationId);
  if (!e) throw new Error(`Escalation ${escalationId} not found`);
  if (e.status === 'resolved') throw new Error(`Escalation ${escalationId} was already ${e.decision ?? 'resolved'}`);
  e.status = 'resolved';
  e.resolvedAt = new Date().toISOString();
  e.decision = decision === 'accept' ? 'accepted' : 'declined';
  const lang = PARTICIPANTS[e.participantId]?.preferredLanguage ?? 'en';
  const args = { amount: amountMentioned(e.reason), note: note?.slice(0, 200) };
  notify(e.participantId, 'coordinator', decision === 'accept' ? MSG.moneyAccepted(lang, args) : MSG.moneyDeclined(lang, args));
  audit({
    actor: 'coordinator',
    action: `escalation:${decision}`,
    summary: `${decision === 'accept' ? 'Accepted' : 'Declined'} money request ${e.escalationId}${args.amount ? ` ($${args.amount})` : ''}`,
    participantId: e.participantId,
    outcome: 'ok',
  });
  return e;
}
