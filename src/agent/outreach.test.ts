/**
 * @file agent/outreach.test.ts
 * Unit tests for the proactive outreach sweep (today pinned to 2026-11-19).
 */

import { runOutreachSweep } from './outreach';
import { PARTICIPANTS, resetStore, notifications, reminders, escalations } from '../data/seed';

beforeEach(() => resetStore());

describe('runOutreachSweep', () => {
  it('flags a past, still-scheduled visit as missed, escalates it and offers a rebooking', () => {
    const r = runOutreachSweep();
    expect(r.missedDetected).toBe(1);
    expect(PARTICIPANTS['P-1103'].upcomingVisits[0].status).toBe('missed');
    expect(escalations.some((e) => e.participantId === 'P-1103' && /Missed/.test(e.reason))).toBe(true);
    const msg = notifications.find((n) => n.participantId === 'P-1103' && n.kind === 'missed_visit');
    expect(msg?.text).toContain('find a new time');
  });

  it('sends the tightest due reminder once, even when run repeatedly', () => {
    runOutreachSweep();
    runOutreachSweep();
    const maria = reminders.filter((x) => x.participantId === 'P-1042' && x.source === 'outreach');
    expect(maria).toHaveLength(1);
    expect(maria[0].daysBeforeVisit).toBe(1); // visit is tomorrow
    const james = reminders.filter((x) => x.participantId === 'P-1087' && x.source === 'outreach');
    expect(james.map((x) => x.daysBeforeVisit)).toEqual([7]); // 4 days out → 7-day reminder
  });

  it('checks in with high-risk participants at most once a day', () => {
    const first = runOutreachSweep();
    const second = runOutreachSweep();
    expect(first.checkIns).toBe(1);
    expect(second.checkIns).toBe(0);
    expect(notifications.filter((n) => n.kind === 'check_in').map((n) => n.participantId)).toEqual(['P-1103']);
  });

  it("writes proactive messages in the participant's preferred language", () => {
    runOutreachSweep();
    const harry = notifications.find((n) => n.participantId === 'P-1110' && n.kind === 'reminder');
    expect(harry?.text).toContain('提醒');
    expect(harry?.text).toContain('3 天后'); // visit is 3 days out
    expect(reminders.find((x) => x.participantId === 'P-1110')?.daysBeforeVisit).toBe(3);
    const maria = notifications.find((n) => n.participantId === 'P-1042' && n.kind === 'reminder');
    expect(maria?.text).toContain('Reminder');
  });
});
