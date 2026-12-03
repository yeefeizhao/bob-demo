/**
 * @file agent/risk.ts
 * Explainable dropout-risk score per participant. Deliberately a transparent
 * points table rather than a model: coordinators can see exactly why someone
 * is flagged, and the factors map to things the agent can act on.
 */

import { Participant, Trial } from '../types';
import { rescheduleCount, escalations, reimbursements } from '../data/seed';

export interface RiskFactor {
  label: string;
  points: number;
}

export interface RiskScore {
  /** 0–100 */
  score: number;
  level: 'low' | 'medium' | 'high';
  factors: RiskFactor[];
}

/** Points per factor; kept together so the weighting is easy to review. */
export const RISK_POINTS = {
  perReschedule: 10,
  perMissedVisit: 25,
  travelOver90Min: 15,
  travelOver180Min: 25,
  perOpenEscalation: 10,
  perUrgentEscalation: 20,
  perPendingPayment: 5,
} as const;

/** Thresholds for the level label. */
export const RISK_LEVELS = { medium: 25, high: 50 } as const;

/**
 * Computes a participant's retention-risk score from their visit history,
 * travel burden and open issues.
 */
export function computeRisk(p: Participant, trial: Trial): RiskScore {
  const factors: RiskFactor[] = [];

  const reschedules = p.upcomingVisits.reduce(
    (n, v) => n + (rescheduleCount[`${p.participantId}:${v.visitId}`] ?? 0),
    0
  );
  if (reschedules) {
    factors.push({ label: `${reschedules} reschedule${reschedules > 1 ? 's' : ''} used`, points: reschedules * RISK_POINTS.perReschedule });
  }

  const missed = (p.history?.missedVisits ?? 0) + p.upcomingVisits.filter((v) => v.status === 'missed').length;
  if (missed) {
    factors.push({ label: `${missed} missed visit${missed > 1 ? 's' : ''}`, points: missed * RISK_POINTS.perMissedVisit });
  }

  const travel = Math.max(0, ...p.upcomingVisits.map((v) => v.estimatedTravelMinutes));
  if (travel > 180) {
    factors.push({ label: `Long journey to site (~${Math.round(travel / 60)}h each way)`, points: RISK_POINTS.travelOver180Min });
  } else if (travel > 90) {
    factors.push({ label: `Long journey to site (~${Math.round(travel / 60)}h each way)`, points: RISK_POINTS.travelOver90Min });
  }

  const open = escalations.filter((e) => e.participantId === p.participantId && e.status !== 'resolved');
  const urgent = open.filter((e) => e.urgency === 'high').length;
  const escPoints = Math.min(40, urgent * RISK_POINTS.perUrgentEscalation + (open.length - urgent) * RISK_POINTS.perOpenEscalation);
  if (open.length) {
    factors.push({ label: `${open.length} open escalation${open.length > 1 ? 's' : ''}${urgent ? ` (${urgent} urgent)` : ''}`, points: escPoints });
  }

  const pending = reimbursements.filter(
    (r) => r.participantId === p.participantId && ['pending', 'rejected'].includes(r.status)
  ).length;
  if (pending) {
    factors.push({ label: `${pending} payment${pending > 1 ? 's' : ''} pending or rejected`, points: pending * RISK_POINTS.perPendingPayment });
  }

  void trial; // reserved for trial-specific weighting
  const score = Math.min(100, factors.reduce((s, f) => s + f.points, 0));
  const level = score >= RISK_LEVELS.high ? 'high' : score >= RISK_LEVELS.medium ? 'medium' : 'low';
  return { score, level, factors: factors.sort((a, b) => b.points - a.points) };
}
