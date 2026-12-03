/**
 * @file agent/outreach.ts
 * Proactive outreach: the part that makes this a retention tool rather than
 * a chatbot that waits to be asked. A sweep (run on startup, hourly, or from
 * the coordinator dashboard):
 *
 *  - sends reminders 7, 3 and 1 day(s) before each visit,
 *  - flags visits whose date passed while still "scheduled" as missed,
 *    escalates them and offers the participant a rebooking,
 *  - checks in with high-risk participants, offering travel help.
 *
 * Messages are queued as notifications and shown at the participant's next
 * session (or live, if a session is open).
 */

import { v4 as uuidv4 } from 'uuid';
import { today } from '../data/clock';
import { PARTICIPANTS, TRIALS, reminders, notifications, Notification, addDays } from '../data/seed';
import { sendReminder, escalateToCoordinator } from '../tools';
import { audit } from '../data/audit';
import { computeRisk } from './risk';
import { MSG } from './i18n';

/** Reminder thresholds, in days before the visit. */
export const REMINDER_DAYS = [1, 3, 7];

export interface OutreachResult {
  remindersSent: number;
  missedDetected: number;
  checkIns: number;
  messages: Array<{ participantId: string; kind: Notification['kind']; text: string }>;
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T12:00:00Z`) - Date.parse(`${fromIso}T12:00:00Z`)) / 86_400_000);
}

/** Queues a proactive message for the participant. */
export function notify(participantId: string, kind: Notification['kind'], text: string): Notification {
  const n: Notification = {
    notificationId: `NTF-${uuidv4().slice(0, 8).toUpperCase()}`,
    participantId,
    kind,
    text,
    createdAt: new Date().toISOString(),
    delivered: false,
  };
  notifications.push(n);
  return n;
}

/** Runs one outreach sweep over every participant. Safe to run repeatedly. */
export function runOutreachSweep(): OutreachResult {
  const t = today();
  const result: OutreachResult = { remindersSent: 0, missedDetected: 0, checkIns: 0, messages: [] };
  const push = (participantId: string, kind: Notification['kind'], text: string) => {
    notify(participantId, kind, text);
    result.messages.push({ participantId, kind, text });
  };

  for (const p of Object.values(PARTICIPANTS)) {
    const trial = TRIALS[p.enrolledTrialId];
    const lang = p.preferredLanguage ?? 'en';
    for (const v of p.upcomingVisits) {
      if (!['scheduled', 'rescheduled'].includes(v.status)) continue;
      const date = v.scheduledDateTime.slice(0, 10);

      // Missed visit: date passed and nobody marked it completed.
      if (date < t) {
        v.status = 'missed';
        result.missedDetected++;
        escalateToCoordinator({
          participantId: p.participantId,
          visitId: v.visitId,
          reason: `Missed ${v.visitType} visit on ${date} (auto-detected by outreach sweep).`,
          urgency: 'medium',
        });
        audit({ actor: 'system', action: 'outreach:missed_visit', summary: `Missed visit ${v.visitId} detected`, participantId: p.participantId, outcome: 'alert' });
        const open = v.window.latestDate >= t;
        push(
          p.participantId,
          'missed_visit',
          open
            ? MSG.missedOpen(lang, { name: p.firstName, date, latest: v.window.latestDate })
            : MSG.missedClosed(lang, { name: p.firstName, date })
        );
        continue;
      }

      // Reminders: send the tightest threshold reached, once.
      const until = daysBetween(t, date);
      const threshold = REMINDER_DAYS.find((d) => until <= d);
      if (threshold === undefined) continue;
      const already = reminders.some(
        (r) => r.participantId === p.participantId && r.visitId === v.visitId && r.source === 'outreach' && r.daysBeforeVisit === threshold
      );
      if (already) continue;
      sendReminder(
        { participantId: p.participantId, visitId: v.visitId, channel: p.preferredChannel ?? 'email', daysBeforeVisit: threshold },
        'outreach'
      );
      result.remindersSent++;
      audit({ actor: 'system', action: 'outreach:reminder', summary: `${threshold}-day reminder for ${v.visitId}`, participantId: p.participantId, outcome: 'ok' });
      push(
        p.participantId,
        'reminder',
        MSG.reminder(lang, { days: until, dateTime: v.scheduledDateTime, site: v.siteLocation.split(',')[0] })
      );
    }

    // High-risk check-in, at most once per day.
    const risk = computeRisk(p, trial);
    const checkedInToday = notifications.some(
      (n) => n.participantId === p.participantId && n.kind === 'check_in' && n.createdAt.slice(0, 10) === new Date().toISOString().slice(0, 10)
    );
    if (risk.level === 'high' && !checkedInToday) {
      result.checkIns++;
      audit({ actor: 'system', action: 'outreach:check_in', summary: `High-risk check-in (score ${risk.score})`, participantId: p.participantId, outcome: 'alert', detail: risk.factors });
      push(p.participantId, 'check_in', MSG.checkIn(lang, p.firstName));
    }
  }
  return result;
}

/** Next sweep time for display: tomorrow 8am site time (approximate). */
export function nextSweepDate(): string {
  return addDays(today(), 1);
}
