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
import { PARTICIPANTS } from './seed';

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

/** Fields that only ever hold participant-facing prose or contact details. */
const DROPPED_KEYS = new Set(['message', 'contactEmail', 'contactPhone', 'firstName', 'lastName', 'name', 'participantName']);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
// +1-555-0142, (212) 555-0142, 212-555-0142 — but not ISO dates like 2026-11-23.
const PHONE_RE = /\+\d[\d\s().-]{6,}\d|\(?\b\d{3}\)?[\s.-]\d{3}[\s.-]\d{4}\b/g;
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Masks emails, phone numbers and participant names in a string. */
export function redactText(text: string): string {
  let out = text.replace(EMAIL_RE, '[email]').replace(PHONE_RE, '[phone]');
  for (const p of Object.values(PARTICIPANTS)) {
    // Full name anywhere; a first name only as a whole word (never short
    // surnames like "Li", which would mangle ordinary words).
    out = out.split(`${p.firstName} ${p.lastName}`).join('[name]');
    if (p.firstName.length >= 3) out = out.replace(new RegExp(`\\b${escapeRe(p.firstName)}\\b`, 'g'), '[name]');
  }
  return out;
}

/**
 * Deep copy of an audit detail with personal data removed: prose/contact
 * fields are dropped and remaining strings are masked. IDs are kept.
 */
export function redactDetail(value: unknown, depth = 0): unknown {
  if (depth > 6) return '[truncated]';
  if (typeof value === 'string') return redactText(value);
  if (Array.isArray(value)) return value.map((v) => redactDetail(v, depth + 1));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (!DROPPED_KEYS.has(k)) out[k] = redactDetail(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Records one audit entry (with personal data redacted) and returns it. */
export function audit(entry: Omit<AuditEntry, 'id' | 'at'>): AuditEntry {
  const full: AuditEntry = {
    id: uuidv4().slice(0, 8),
    at: new Date().toISOString(),
    ...entry,
    summary: redactText(entry.summary),
    ...(entry.detail !== undefined ? { detail: redactDetail(entry.detail) } : {}),
  };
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
