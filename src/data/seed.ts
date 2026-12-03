/**
 * @file data/seed.ts
 * In-memory store simulating a trial database (replaces real CTMS / EDC
 * integrations for the prototype).
 *
 * Visit dates are generated relative to today() so the demo never goes stale,
 * and resetStore() rebuilds everything in place (object identities are kept,
 * so live sessions holding a participant reference see the reset).
 */

import { Participant, ScheduledVisit, Trial, TransportMode } from '../types';
import { today } from './clock';

const SITE = 'NYU Langone Medical Center, 550 1st Ave, New York, NY 10016';

/** today() shifted by `days`, as YYYY-MM-DD. */
export function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** A visit whose target date is `offset` days from today, with a ±window. */
function visit(
  visitId: string,
  offset: number,
  time: string,
  travelMinutes: number,
  window: [number, number] = [-3, 4]
): ScheduledVisit {
  const t = today();
  const target = addDays(t, offset);
  return {
    visitId,
    visitType: 'treatment',
    scheduledDateTime: `${target}T${time}:00`,
    siteLocation: SITE,
    status: 'scheduled',
    estimatedTravelMinutes: travelMinutes,
    window: {
      targetDate: target,
      earliestDate: addDays(target, window[0]),
      latestDate: addDays(target, window[1]),
    },
  };
}

function buildTrials(): Record<string, Trial> {
  return {
    'ONCO-2024-001': {
      trialId: 'ONCO-2024-001',
      trialName: 'LUMINA-2: Adjuvant Immunotherapy in Stage III NSCLC',
      phase: 'II',
      therapeuticArea: 'Oncology',
      sponsorName: 'Meridian Biosciences',
      maxReschedulesPerVisit: 2,
      mileageRateUsd: 0.67,
      hotelRateUsd: 150,
      coordinatorEmail: 'support@email.com',
      spendingCapUsd: 350,
    },
  };
}

function buildParticipants(): Record<string, Participant> {
  return {
    'P-1042': {
      participantId: 'P-1042',
      firstName: 'Maria',
      lastName: 'Santos',
      contactEmail: 'maria.santos@example.com',
      contactPhone: '+1-555-0142',
      homeCity: 'Brooklyn',
      homeState: 'NY',
      enrolledTrialId: 'ONCO-2024-001',
      preferredChannel: 'email',
      history: { completedVisits: 3, missedVisits: 0 },
      upcomingVisits: [
        visit('V-1042-04', 1, '09:00', 45, [-3, 4]),
        visit('V-1042-05', 29, '09:00', 45, [-3, 4]),
      ],
    },
    'P-1087': {
      participantId: 'P-1087',
      firstName: 'James',
      lastName: 'Okafor',
      contactEmail: 'james.okafor@example.com',
      contactPhone: '+1-555-0187',
      homeCity: 'Philadelphia',
      homeState: 'PA',
      enrolledTrialId: 'ONCO-2024-001',
      preferredChannel: 'sms',
      history: { completedVisits: 2, missedVisits: 0 },
      upcomingVisits: [visit('V-1087-03', 4, '14:00', 120, [-3, 4])],
    },
    'P-1110': {
      participantId: 'P-1110',
      firstName: 'Harry',
      lastName: 'Li',
      contactEmail: 'harry.li@example.com',
      contactPhone: '+1-555-0110',
      homeCity: 'Flushing',
      homeState: 'NY',
      enrolledTrialId: 'ONCO-2024-001',
      preferredChannel: 'sms',
      preferredLanguage: 'zh',
      history: { completedVisits: 2, missedVisits: 0 },
      upcomingVisits: [visit('V-1110-03', 3, '10:30', 50, [-3, 4])],
    },
    'P-1103': {
      participantId: 'P-1103',
      firstName: 'Linda',
      lastName: 'Chen',
      contactEmail: 'linda.chen@example.com',
      contactPhone: '+1-555-0103',
      homeCity: 'Boston',
      homeState: 'MA',
      enrolledTrialId: 'ONCO-2024-001',
      preferredChannel: 'sms',
      history: { completedVisits: 1, missedVisits: 1 },
      upcomingVisits: [
        // Yesterday and still "scheduled": the outreach sweep flags it as missed.
        visit('V-1103-02', -1, '10:00', 240, [-3, 4]),
        visit('V-1103-03', 27, '10:00', 240, [-3, 4]),
      ],
    },
  };
}

/** Sample trials. */
export const TRIALS: Record<string, Trial> = buildTrials();

/** Sample participants. */
export const PARTICIPANTS: Record<string, Participant> = buildParticipants();

/**
 * Tracks how many times each visit has been rescheduled.
 * Key: `${participantId}:${visitId}`
 */
export const rescheduleCount: Record<string, number> = {};

/** A reimbursement claim. */
export interface ReimbursementRecord {
  reimbursementId: string;
  participantId: string;
  visitId: string;
  status: string;
  amountUsd: number;
  submittedAt: string;
  description?: string;
}

/** Reimbursement ledger. */
export const reimbursements: ReimbursementRecord[] = [];

/** An escalation to the site coordinator. */
export interface EscalationRecord {
  escalationId: string;
  participantId: string;
  visitId: string;
  reason: string;
  urgency: string;
  notifiedAt: string;
  status?: 'open' | 'resolved';
  resolvedAt?: string;
  /** Set when a coordinator accepted or declined a money-related request. */
  decision?: 'accepted' | 'declined';
}

/** Escalation log. */
export const escalations: EscalationRecord[] = [];

/** A travel booking (or one waiting for coordinator approval). */
export interface TravelBooking {
  bookingId: string;
  participantId: string;
  visitId: string;
  optionId: string;
  transportMode: TransportMode;
  costUsd: number;
  hotelName?: string;
  confirmationCodes: string[];
  status: 'booked' | 'pending_approval' | 'rejected';
  createdAt: string;
}

/** Travel bookings across all sessions. */
export const travelBookings: TravelBooking[] = [];

/** A reminder sent by the agent or by proactive outreach. */
export interface ReminderRecord {
  reminderId: string;
  participantId: string;
  visitId: string;
  channel: 'email' | 'sms';
  daysBeforeVisit: number;
  sentAt: string;
  source: 'agent' | 'outreach';
  message: string;
}

/** Reminders across all sessions. */
export const reminders: ReminderRecord[] = [];

/** A spend the agent could not approve on its own. */
export interface ApprovalRequest {
  approvalId: string;
  participantId: string;
  visitId: string;
  kind: 'travel' | 'reimbursement';
  /** bookingId or reimbursementId the decision applies to. */
  refId: string;
  amountUsd: number;
  summary: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt?: string;
}

/** Coordinator approval queue. */
export const approvals: ApprovalRequest[] = [];

/** A message the agent sends without being asked (reminders, follow-ups). */
export interface Notification {
  notificationId: string;
  participantId: string;
  kind: 'reminder' | 'missed_visit' | 'check_in' | 'coordinator';
  text: string;
  createdAt: string;
  /** Set once a participant session has shown it. */
  delivered: boolean;
}

/** Proactive messages waiting for the participant's next session. */
export const notifications: Notification[] = [];

/**
 * The visit a conversation is about by default: the first one that is still
 * actionable (not cancelled/completed and not in the past, unless missed).
 */
export function activeVisit(p: Participant): ScheduledVisit | undefined {
  const t = today();
  return (
    p.upcomingVisits.find((v) => v.status === 'missed' && v.window.latestDate >= t) ??
    p.upcomingVisits.find(
      (v) => !['cancelled', 'completed', 'missed'].includes(v.status) && v.scheduledDateTime.slice(0, 10) >= t
    ) ??
    p.upcomingVisits.find((v) => v.status !== 'cancelled') ??
    p.upcomingVisits[0]
  );
}

/**
 * Rebuilds all demo data relative to today, in place. Used by "Reset demo"
 * and by the eval harness between scenarios.
 */
export function resetStore(): void {
  const replace = <T extends object>(target: Record<string, T>, fresh: Record<string, T>) => {
    for (const k of Object.keys(target)) if (!(k in fresh)) delete target[k];
    for (const [k, v] of Object.entries(fresh)) {
      if (target[k]) Object.assign(target[k], v);
      else target[k] = v;
    }
  };
  replace(TRIALS, buildTrials());
  replace(PARTICIPANTS, buildParticipants());
  for (const k of Object.keys(rescheduleCount)) delete rescheduleCount[k];
  seedCounts();
  for (const list of [reimbursements, escalations, travelBookings, reminders, approvals, notifications]) {
    list.splice(0);
  }
}

/** James has already moved his visit once (feeds his risk score). */
function seedCounts(): void {
  rescheduleCount['P-1087:V-1087-03'] = 1;
}
seedCounts();
