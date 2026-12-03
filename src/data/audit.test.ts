/**
 * @file data/audit.test.ts
 * Unit tests for the audit log.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { audit, auditLog, clearAuditLog, redactText } from './audit';

beforeEach(() => clearAuditLog());

describe('audit', () => {
  it('records entries with an id and timestamp', () => {
    const e = audit({ actor: 'agent', action: 'tool:sendReminder', summary: 'Scheduled reminder', participantId: 'P-1042', outcome: 'ok' });
    expect(e.id).toHaveLength(8);
    expect(Date.parse(e.at)).not.toBeNaN();
    expect(auditLog).toEqual([e]);
  });

  it('appends JSON lines to AUDIT_LOG_PATH when set', () => {
    const file = path.join(os.tmpdir(), `audit-${Date.now()}.jsonl`);
    process.env.AUDIT_LOG_PATH = file;
    try {
      audit({ actor: 'coordinator', action: 'approval:approve', summary: 'Approved', outcome: 'ok' });
      const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
      expect(JSON.parse(lines[0]).action).toBe('approval:approve');
    } finally {
      delete process.env.AUDIT_LOG_PATH;
      fs.rmSync(file, { force: true });
    }
  });

  it('keeps names and contact details out of entries, but keeps IDs, dates and amounts', () => {
    const e = audit({
      actor: 'agent',
      action: 'tool:sendReminder',
      summary: 'Reminder for Harry Li',
      participantId: 'P-1110',
      detail: {
        input: { participantId: 'P-1110', visitId: 'V-1110-03', reason: 'Maria Santos called from 212-555-0142 about $53.60' },
        output: { message: 'SMS reminder sent to +1-555-0110 for Harry Li', contactEmail: 'harry.li@example.com', newVisitDateTime: '2026-11-23T10:30:00' },
      },
    });
    const json = JSON.stringify(e);
    for (const leak of ['Harry', 'Maria', 'Santos', '555-0142', '555-0110', 'example.com', 'SMS reminder']) expect(json).not.toContain(leak);
    expect(json).toContain('P-1110');
    expect(json).toContain('V-1110-03');
    expect(json).toContain('2026-11-23T10:30:00');
    expect(json).toContain('$53.60');
    expect(e.summary).toBe('Reminder for [name]');
  });
});

describe('redactText', () => {
  it('does not mangle words that contain a short surname', () => {
    expect(redactText('Linda needs a Limit check')).toBe('[name] needs a Limit check');
  });
});
