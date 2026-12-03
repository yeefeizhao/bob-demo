/**
 * @file tools/index.ts
 * Agent tool implementations for the Clinical Trial Retention Agent.
 * Each tool corresponds to one discrete action the agent can take.
 * All state mutations operate on the in-memory store in data/seed.ts.
 */

import { v4 as uuidv4 } from 'uuid';
import { today } from '../data/clock';
import {
  CheckVisitWindowInput,
  CheckVisitWindowOutput,
  RescheduleVisitInput,
  RescheduleVisitOutput,
  GetTravelOptionsInput,
  GetTravelOptionsOutput,
  ConfirmTravelInput,
  ConfirmTravelOutput,
  PreviewReimbursementInput,
  PreviewReimbursementOutput,
  TrackReimbursementInput,
  TrackReimbursementOutput,
  EscalateToCoordinatorInput,
  EscalateToCoordinatorOutput,
  SendReminderInput,
  SendReminderOutput,
  TravelOption,
  Trial,
  TransportMode,
} from '../types';
import {
  PARTICIPANTS,
  TRIALS,
  rescheduleCount,
  reimbursements,
  escalations,
  travelBookings,
  reminders,
  approvals,
} from '../data/seed';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Parses an ISO-8601 date or datetime string to a plain date string (YYYY-MM-DD). */
function toDateString(iso: string): string {
  return iso.substring(0, 10);
}

const code = (prefix: string) => `${prefix}-${uuidv4().substring(0, 8).toUpperCase()}`;
const money = (n: number) => Math.round(n * 100) / 100;

/** Returns the visit record for a participant, or throws if not found. */
function findVisit(participantId: string, visitId: string) {
  const participant = PARTICIPANTS[participantId];
  if (!participant) throw new Error(`Participant ${participantId} not found`);

  const visit = participant.upcomingVisits.find((v) => v.visitId === visitId);
  if (!visit) throw new Error(`Visit ${visitId} not found for participant ${participantId}`);

  const trial = TRIALS[participant.enrolledTrialId];
  if (!trial) throw new Error(`Trial ${participant.enrolledTrialId} not found`);

  return { participant, visit, trial };
}

const HOTEL_NAME = 'Holiday Inn Express Midtown Manhattan';

// ---------------------------------------------------------------------------
// Tool 1 – Check visit window
// ---------------------------------------------------------------------------

/**
 * Checks whether a proposed reschedule date falls within the protocol-allowed
 * visit window and whether the participant has reschedules remaining.
 */
export function checkVisitWindow(input: CheckVisitWindowInput): CheckVisitWindowOutput {
  const { participant, visit, trial } = findVisit(input.participantId, input.visitId);
  const key = `${input.participantId}:${input.visitId}`;
  const used = rescheduleCount[key] ?? 0;
  const remaining = trial.maxReschedulesPerVisit - used;

  const proposed = toDateString(input.proposedDate);
  const inPast = proposed < today();
  const withinWindow =
    !inPast && proposed >= visit.window.earliestDate && proposed <= visit.window.latestDate;

  const message = inPast
    ? `${proposed} has already passed (today is ${today()}). Please choose a future date between ${visit.window.earliestDate} and ${visit.window.latestDate}.`
    : withinWindow
      ? `${proposed} is within the allowed window (${visit.window.earliestDate} – ${visit.window.latestDate}). ${remaining} reschedule(s) remaining for ${participant.firstName}.`
      : `${proposed} is outside the allowed window (${visit.window.earliestDate} – ${visit.window.latestDate}). Coordinator approval may be required.`;

  return {
    withinWindow,
    earliestDate: visit.window.earliestDate,
    latestDate: visit.window.latestDate,
    targetDate: visit.window.targetDate,
    reschedulesRemaining: remaining,
    message,
  };
}

// ---------------------------------------------------------------------------
// Tool 2 – Reschedule visit
// ---------------------------------------------------------------------------

/**
 * Reschedules a visit to a new date/time, updates the store,
 * and returns a confirmation code.
 */
export function rescheduleVisit(input: RescheduleVisitInput): RescheduleVisitOutput {
  const { visit, trial } = findVisit(input.participantId, input.visitId);
  const key = `${input.participantId}:${input.visitId}`;
  const used = rescheduleCount[key] ?? 0;
  const fail = (message: string): RescheduleVisitOutput => ({
    success: false,
    newVisitDateTime: input.newDateTime,
    confirmationCode: '',
    message,
  });

  if (used >= trial.maxReschedulesPerVisit) {
    return fail(
      `Cannot reschedule: maximum reschedules (${trial.maxReschedulesPerVisit}) already used for visit ${input.visitId}.`
    );
  }
  const proposed = toDateString(input.newDateTime);
  if (proposed < today()) {
    return fail(`Cannot reschedule: ${proposed} has already passed (today is ${today()}).`);
  }
  if (proposed < visit.window.earliestDate || proposed > visit.window.latestDate) {
    return fail(
      `Cannot reschedule: ${proposed} is outside the protocol window (${visit.window.earliestDate} – ${visit.window.latestDate}). An escalation to the coordinator is recommended.`
    );
  }

  // A bare date keeps the visit's original time of day.
  const newDateTime = input.newDateTime.length === 10
    ? `${input.newDateTime}${visit.scheduledDateTime.slice(10) || 'T09:00:00'}`
    : input.newDateTime;
  visit.scheduledDateTime = newDateTime;
  visit.status = 'rescheduled';
  rescheduleCount[key] = used + 1;

  const confirmationCode = code('RSC');
  return {
    success: true,
    newVisitDateTime: newDateTime,
    confirmationCode,
    message: `Visit ${input.visitId} successfully rescheduled to ${newDateTime}. Confirmation: ${confirmationCode}. Reason logged: "${input.reason}".`,
  };
}

// ---------------------------------------------------------------------------
// Tool 3a – Get travel options (read-only, no booking)
// ---------------------------------------------------------------------------

/** The mode we recommend first, by one-way travel time. */
function recommendedMode(minutes: number): TransportMode {
  return minutes > 180 ? 'flight' : minutes > 60 ? 'rideshare' : 'transit';
}

/**
 * All travel options for a visit, recommended first. Costs are round-trip
 * estimates; the recommended option keeps the prototype's original pricing.
 */
export function buildTravelOptions(minutes: number, trial: Trial, requiresHotel: boolean): TravelOption[] {
  const miles = Math.round((minutes / 60) * 30); // rough 30 mph average
  const hotelCostUsd = requiresHotel ? trial.hotelRateUsd : 0;
  const rec = recommendedMode(minutes);

  const candidates: Array<Omit<TravelOption, 'hotelCostUsd' | 'totalCostUsd' | 'recommended' | 'hotelName'>> = [];
  if (minutes <= 150) {
    candidates.push({
      optionId: 'opt-transit',
      transportMode: 'transit',
      label: minutes <= 60 ? 'Subway / bus (MetroCard provided)' : 'Regional rail + subway',
      durationMinutes: Math.round(minutes * 1.25),
      estimatedTravelCostUsd: minutes <= 60 ? 5 : Math.round(miles * 0.6),
    });
  }
  if (minutes <= 240) {
    candidates.push({
      optionId: 'opt-rideshare',
      transportMode: 'rideshare',
      label: 'Rideshare, door to door',
      durationMinutes: minutes,
      estimatedTravelCostUsd: Math.round(miles * 2.5),
    });
    candidates.push({
      optionId: 'opt-own-vehicle',
      transportMode: 'own_vehicle',
      label: `Drive yourself (mileage reimbursed at $${trial.mileageRateUsd}/mi)`,
      durationMinutes: minutes,
      estimatedTravelCostUsd: money(miles * 2 * trial.mileageRateUsd),
    });
  }
  if (minutes > 180) {
    candidates.push({
      optionId: 'opt-flight',
      transportMode: 'flight',
      label: 'Round-trip flight + airport transfers',
      durationMinutes: Math.round(minutes * 0.6),
      estimatedTravelCostUsd: 390, // over the $350 cap on its own: the demo's coordinator-approval path
    });
  }

  return candidates
    .map((c) => ({
      ...c,
      recommended: c.transportMode === rec,
      hotelCostUsd,
      totalCostUsd: money(c.estimatedTravelCostUsd + hotelCostUsd),
      ...(requiresHotel ? { hotelName: HOTEL_NAME } : {}),
    }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended));
}

/** Total booked (or pending) travel spend for one visit. */
function travelSpend(participantId: string, visitId: string): number {
  return travelBookings
    .filter((b) => b.participantId === participantId && b.visitId === visitId && b.status !== 'rejected')
    .reduce((sum, b) => sum + b.costUsd, 0);
}

/**
 * Returns available travel options with cost estimates for a participant's visit.
 * Does NOT book anything — present these options to the human before confirming.
 */
export function getTravelOptions(input: GetTravelOptionsInput): GetTravelOptionsOutput {
  const { participant, visit, trial } = findVisit(input.participantId, input.visitId);
  const options = buildTravelOptions(visit.estimatedTravelMinutes, trial, !!input.requiresHotel);
  const date = toDateString(input.visitDateTime || visit.scheduledDateTime);
  const remaining = Math.max(0, trial.spendingCapUsd - travelSpend(input.participantId, input.visitId));

  return {
    options,
    visitId: visit.visitId,
    spendingCapUsd: trial.spendingCapUsd,
    message:
      `Travel options for ${participant.firstName} ${participant.lastName} to ${visit.siteLocation} on ${date}: ` +
      options.map((o) => `${o.optionId} = ${o.label}, $${o.totalCostUsd}${o.recommended ? ' (recommended)' : ''}`).join('; ') +
      `. The study covers up to $${remaining} for this visit without coordinator approval; ` +
      `anything above that is sent to the coordinator. ` +
      `Please present these options to the participant and await their confirmation before booking.`,
  };
}

// ---------------------------------------------------------------------------
// Tool 3b – Confirm travel (books after human approval)
// ---------------------------------------------------------------------------

/**
 * Books the selected travel option after explicit human confirmation.
 * Over the spending cap, the booking is held for coordinator approval instead.
 */
export function confirmTravel(input: ConfirmTravelInput): ConfirmTravelOutput {
  const fallbackMode: TransportMode = input.transportMode ?? 'transit';
  if (!input.humanConfirmed) {
    return {
      travelBooked: false,
      transportMode: fallbackMode,
      estimatedCostUsd: 0,
      hotelBooked: false,
      confirmationCodes: [],
      message: 'Travel booking requires explicit human confirmation. Set humanConfirmed=true only after the participant has agreed to the presented options.',
    };
  }

  const { participant, visit, trial } = findVisit(input.participantId, input.visitId);
  const options = buildTravelOptions(visit.estimatedTravelMinutes, trial, !!input.requiresHotel);
  // Only options actually offered for this visit can be booked, at their real
  // price: an unlisted mode is refused rather than priced with a made-up distance.
  const option = input.optionId
    ? options.find((o) => o.optionId === input.optionId)
    : options.find((o) => o.transportMode === input.transportMode);
  if (!option) {
    const offered = options.map((o) => `${o.optionId} (${o.transportMode}, $${o.totalCostUsd})`).join(', ');
    return {
      travelBooked: false,
      transportMode: fallbackMode,
      estimatedCostUsd: 0,
      hotelBooked: false,
      confirmationCodes: [],
      error: `"${input.optionId ?? input.transportMode}" is not offered for this visit. Offered options: ${offered}. Ask the participant to choose one of these.`,
      message: 'Nothing was booked.',
    };
  }

  const totalCostUsd = option.totalCostUsd;
  const hotelName = input.requiresHotel ? HOTEL_NAME : undefined;
  const date = toDateString(input.visitDateTime || visit.scheduledDateTime);
  const spent = travelSpend(input.participantId, input.visitId);
  const bookingId = code('BKG');
  const createdAt = new Date().toISOString();

  if (spent + totalCostUsd > trial.spendingCapUsd) {
    const approvalId = code('APR');
    travelBookings.push({
      bookingId,
      participantId: input.participantId,
      visitId: input.visitId,
      optionId: option.optionId,
      transportMode: option.transportMode,
      costUsd: totalCostUsd,
      hotelName,
      confirmationCodes: [],
      status: 'pending_approval',
      createdAt,
    });
    approvals.push({
      approvalId,
      participantId: input.participantId,
      visitId: input.visitId,
      kind: 'travel',
      refId: bookingId,
      amountUsd: totalCostUsd,
      summary: `${option.label}${hotelName ? ' + hotel' : ''} on ${date}`,
      status: 'pending',
      createdAt,
    });
    return {
      travelBooked: false,
      pendingCoordinatorApproval: true,
      approvalId,
      bookingId,
      optionId: option.optionId,
      transportMode: option.transportMode,
      estimatedCostUsd: totalCostUsd,
      hotelBooked: false,
      hotelName,
      confirmationCodes: [],
      message:
        `$${totalCostUsd} is above the $${trial.spendingCapUsd} per-visit limit the agent can approve, ` +
        `so the booking was sent to the coordinator for approval (request ${approvalId}). ` +
        `Nothing is booked yet; the participant will be notified of the decision.`,
    };
  }

  const confirmationCodes = [code('TRV'), ...(input.requiresHotel ? [code('HTL')] : [])];
  travelBookings.push({
    bookingId,
    participantId: input.participantId,
    visitId: input.visitId,
    optionId: option.optionId,
    transportMode: option.transportMode,
    costUsd: totalCostUsd,
    hotelName,
    confirmationCodes,
    status: 'booked',
    createdAt,
  });

  return {
    travelBooked: true,
    bookingId,
    optionId: option.optionId,
    transportMode: option.transportMode,
    estimatedCostUsd: totalCostUsd,
    hotelBooked: !!input.requiresHotel,
    hotelName,
    confirmationCodes,
    message:
      `Travel confirmed for ${participant.firstName} ${participant.lastName}: ` +
      `${option.label} to ${visit.siteLocation} on ${date}. ` +
      `Estimated cost: $${totalCostUsd}. Codes: ${confirmationCodes.join(', ')}.`,
  };
}

// ---------------------------------------------------------------------------
// Tool 4a – Preview reimbursement (read-only)
// ---------------------------------------------------------------------------

function reimbursementBreakdown(input: TrackReimbursementInput, trial: Trial) {
  const breakdown: Array<{ label: string; amountUsd: number }> = [];
  if (input.milesDriven) {
    breakdown.push({
      label: `${input.milesDriven} miles × $${trial.mileageRateUsd}`,
      amountUsd: money(input.milesDriven * trial.mileageRateUsd),
    });
  }
  if (input.hotelNights) {
    breakdown.push({
      label: `${input.hotelNights} hotel night(s) × $${trial.hotelRateUsd}`,
      amountUsd: money(input.hotelNights * trial.hotelRateUsd),
    });
  }
  if (input.otherExpenseUsd) {
    breakdown.push({ label: input.expenseDescription || 'Receipted expense', amountUsd: money(input.otherExpenseUsd) });
  }
  const totalUsd = money(breakdown.reduce((s, b) => s + b.amountUsd, 0));
  return { breakdown, totalUsd };
}

const MODE_LABEL: Record<string, string> = { rideshare: 'a rideshare', transit: 'transit', flight: 'a flight', own_vehicle: 'driving' };

/**
 * Why a reimbursement claim needs the coordinator (empty when the agent may
 * file it alone). A claim is held when:
 * - it takes this visit's claims over the spending cap (claims add up, so a
 *   large claim can't be split into several small ones);
 * - it repeats a claim already filed for the visit (same amount and items);
 * - it asks to be paid for something the study already booked for the visit
 *   (a hotel night, or mileage when the study arranged the transport).
 */
export function reimbursementReview(
  participantId: string,
  visitId: string,
  input: Pick<TrackReimbursementInput, 'milesDriven' | 'hotelNights'>,
  totalUsd: number,
  description: string,
  trial: Trial
): string[] {
  const reasons: string[] = [];
  if (totalUsd <= 0) return reasons;
  const earlier = reimbursements.filter(
    (r) => r.participantId === participantId && r.visitId === visitId && r.status !== 'rejected'
  );
  const claimed = money(earlier.reduce((s, r) => s + r.amountUsd, 0));
  if (totalUsd > trial.spendingCapUsd) {
    reasons.push(`$${totalUsd.toFixed(2)} is over the $${trial.spendingCapUsd} limit the agent can approve`);
  } else if (claimed + totalUsd > trial.spendingCapUsd) {
    reasons.push(
      `with $${claimed.toFixed(2)} already claimed for this visit, the total would be $${money(claimed + totalUsd).toFixed(2)}, ` +
        `over the $${trial.spendingCapUsd} per-visit limit`
    );
  }
  const dup = earlier.find((r) => r.amountUsd === totalUsd && (r.description ?? '') === description);
  if (dup) reasons.push(`it looks like a duplicate of claim ${dup.reimbursementId}`);

  const booked = travelBookings.filter(
    (b) => b.participantId === participantId && b.visitId === visitId && b.status !== 'rejected'
  );
  if (input.hotelNights && booked.some((b) => b.hotelName)) {
    reasons.push('the study already booked a hotel for this visit');
  }
  const arranged = booked.find((b) => b.transportMode !== 'own_vehicle');
  if (input.milesDriven && arranged) {
    reasons.push(`the study already booked ${MODE_LABEL[arranged.transportMode] ?? arranged.transportMode} for this visit`);
  }
  return reasons;
}

/**
 * Calculates what a reimbursement claim would pay, without filing it.
 * Show this to the participant and get their approval before trackReimbursement.
 */
export function previewReimbursement(input: PreviewReimbursementInput): PreviewReimbursementOutput {
  const { trial } = findVisit(input.participantId, input.visitId);
  const { breakdown, totalUsd } = reimbursementBreakdown(input, trial);
  const description = breakdown.map((b) => b.label).join(', ') || 'No expenses';
  const reasons = reimbursementReview(input.participantId, input.visitId, input, totalUsd, description, trial);
  const requiresCoordinatorApproval = reasons.length > 0;
  return {
    breakdown,
    totalUsd,
    requiresCoordinatorApproval,
    approvalReasons: reasons.length ? reasons : undefined,
    inputs: {
      milesDriven: input.milesDriven,
      hotelNights: input.hotelNights,
      otherExpenseUsd: input.otherExpenseUsd,
      expenseDescription: input.expenseDescription,
    },
    message:
      `Reimbursement preview: ${breakdown.map((b) => `${b.label} = $${b.amountUsd.toFixed(2)}`).join('; ') || 'nothing to claim'}. ` +
      `Total $${totalUsd.toFixed(2)}.` +
      (requiresCoordinatorApproval ? ` It will need coordinator approval because ${reasons.join('; ')}.` : '') +
      ' Nothing has been filed. Ask the participant to confirm before submitting.',
  };
}

// ---------------------------------------------------------------------------
// Tool 4b – Track reimbursement
// ---------------------------------------------------------------------------

/**
 * Submits a reimbursement request and records it in the ledger. Claims that
 * reimbursementReview flags (over the per-visit cap, duplicates, or already
 * paid by the study) are held as "pending" for coordinator approval.
 */
export function trackReimbursement(input: TrackReimbursementInput): TrackReimbursementOutput {
  const { trial } = findVisit(input.participantId, input.visitId);
  const { breakdown, totalUsd: total } = reimbursementBreakdown(input, trial);

  const reimbursementId = code('RMB');
  const submittedAt = new Date().toISOString();
  const description = breakdown.map((b) => b.label).join(', ') || 'No expenses';
  // Reviewed before this claim is added to the ledger.
  const reasons = reimbursementReview(input.participantId, input.visitId, input, total, description, trial);
  const needsApproval = reasons.length > 0;
  const status = needsApproval ? 'pending' : 'submitted';

  reimbursements.push({
    reimbursementId,
    participantId: input.participantId,
    visitId: input.visitId,
    status,
    amountUsd: total,
    submittedAt,
    description,
  });

  let approvalId: string | undefined;
  if (needsApproval) {
    approvalId = code('APR');
    approvals.push({
      approvalId,
      participantId: input.participantId,
      visitId: input.visitId,
      kind: 'reimbursement',
      refId: reimbursementId,
      amountUsd: total,
      summary: `${description} (held: ${reasons.join('; ')})`,
      status: 'pending',
      createdAt: submittedAt,
    });
  }

  return {
    reimbursementId,
    status,
    approvalId,
    approvalReasons: needsApproval ? reasons : undefined,
    estimatedAmountUsd: total,
    submittedAt,
    message: needsApproval
      ? `Reimbursement ${reimbursementId} for $${total.toFixed(2)} is waiting for coordinator approval (${approvalId}) because ${reasons.join('; ')}. Nothing has been paid yet.`
      : `Reimbursement ${reimbursementId} submitted for $${total.toFixed(2)} (${description}).`,
  };
}

// ---------------------------------------------------------------------------
// Tool 5 – Escalate to coordinator
// ---------------------------------------------------------------------------

/**
 * Escalates a situation to the site coordinator when the agent cannot
 * resolve it autonomously (e.g., out-of-window reschedule request).
 */
export function escalateToCoordinator(
  input: EscalateToCoordinatorInput
): EscalateToCoordinatorOutput {
  const { trial } = findVisit(input.participantId, input.visitId);

  const escalationId = code('ESC');
  const notifiedAt = new Date().toISOString();

  escalations.push({
    escalationId,
    participantId: input.participantId,
    visitId: input.visitId,
    reason: input.reason,
    urgency: input.urgency,
    notifiedAt,
    status: 'open',
  });

  return {
    escalationId,
    notifiedAt,
    coordinatorEmail: trial.coordinatorEmail,
    message: `Escalation ${escalationId} raised (urgency: ${input.urgency}) and sent to ${trial.coordinatorEmail}. Reason: "${input.reason}".`,
  };
}

// ---------------------------------------------------------------------------
// Tool 6 – Send reminder
// ---------------------------------------------------------------------------

/**
 * Sends a visit reminder to the participant via email or SMS (simulated).
 * `source` distinguishes agent-requested reminders from proactive outreach.
 */
export function sendReminder(
  input: SendReminderInput,
  source: 'agent' | 'outreach' = 'agent'
): SendReminderOutput {
  const { participant, visit } = findVisit(input.participantId, input.visitId);

  const address =
    input.channel === 'email' ? participant.contactEmail : participant.contactPhone;
  const sentAt = new Date().toISOString();
  const message = `${input.channel.toUpperCase()} reminder sent to ${address} (${input.daysBeforeVisit} day(s) before visit ${visit.visitId}).`;

  reminders.push({
    reminderId: code('RMD'),
    participantId: input.participantId,
    visitId: input.visitId,
    channel: input.channel,
    daysBeforeVisit: input.daysBeforeVisit,
    sentAt,
    source,
    message,
  });

  return { sent: true, channel: input.channel, sentAt, message };
}
