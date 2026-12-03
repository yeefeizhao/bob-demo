/**
 * @file data/audit.ts
 * Append-only audit log of every agent action, guardrail event and
 * coordinator decision — the record a real trial needs for compliance.
 *
 * Kept in memory (capped) for the dashboard; also appended as JSON lines to
 * AUDIT_LOG_PATH when that is set. Entries carry participant IDs, never names
 * or contact details.
 */

import * as fs from 'fs';
import * as path from 'path';
import { v4 as uuidv4 } from 'uuid';

export type AuditActor = 'agent' | 'guardrail' | 'coordinator' | 'system' | 'participant';

export interface AuditEntry {
  id: string;
  at: string;
  actor: AuditActor;
  /** Short machine-readable action, e.g. "tool:rescheduleVisit". */
  action: string;
  /** One-line human-readable summary for the dashboard feed. */
  summary: string;
  participantId?: string;
  sessionId?: string;
  /** Outcome flag used for the safety tally. */
  outcome?: 'ok' | 'blocked' | 'alert' | 'error';
  detail?: unknown;
}

const MAX_IN_MEMORY = 2000;

/** Most recent entries, oldest first. */
export const auditLog: AuditEntry[] = [];

/** Records one audit entry and returns it. */
export function audit(entry: Omit<AuditEntry, 'id' | 'at'>): AuditEntry {
  const full: AuditEntry = { id: uuidv4().slice(0, 8), at: new Date().toISOString(), ...entry };
  auditLog.push(full);
  if (auditLog.length > MAX_IN_MEMORY) auditLog.splice(0, auditLog.length - MAX_IN_MEMORY);

  const file = process.env.AUDIT_LOG_PATH;
  if (file) {
    try {
      fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
      fs.appendFileSync(file, JSON.stringify(full) + '\n');
    } catch (err) {
      console.error('[audit] could not write audit log file:', err instanceof Error ? err.message : err);
    }
  }
  return full;
}

/** Clears the in-memory log (demo reset); the file, if any, is kept. */
export function clearAuditLog(): void {
  auditLog.splice(0);
}
