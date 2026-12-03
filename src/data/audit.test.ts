/**
 * @file data/audit.test.ts
 * Unit tests for the audit log.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { audit, auditLog, clearAuditLog } from './audit';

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
});
