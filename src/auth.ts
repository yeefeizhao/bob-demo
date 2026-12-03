/**
 * @file auth.ts
 * Access rule for the coordinator API (approvals, money decisions, escalation
 * follow-ups, demo reset). It fails closed: without COORDINATOR_KEY the API
 * only answers requests from this machine, unless the operator opts in with
 * COORDINATOR_OPEN=true for a throwaway demo.
 */

import { timingSafeEqual } from 'crypto';

export type CoordinatorAccess = 'ok' | 'unauthorized' | 'disabled';

/** True for IPv4/IPv6 loopback addresses, including IPv4-mapped IPv6. */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  return address === '::1' || address === '127.0.0.1' || address.startsWith('127.') || address === '::ffff:127.0.0.1';
}

function sameKey(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Decides whether a coordinator request may proceed.
 * @param opts.configuredKey - COORDINATOR_KEY, if set.
 * @param opts.providedKey - The X-Coordinator-Key header.
 * @param opts.remoteAddress - The socket address (never X-Forwarded-For, which clients can forge).
 * @param opts.openDemo - COORDINATOR_OPEN=true: allow keyless access from anywhere.
 */
export function coordinatorAccess(opts: {
  configuredKey?: string;
  providedKey?: string;
  remoteAddress?: string;
  openDemo?: boolean;
}): CoordinatorAccess {
  if (opts.configuredKey) {
    return opts.providedKey && sameKey(opts.providedKey, opts.configuredKey) ? 'ok' : 'unauthorized';
  }
  if (opts.openDemo || isLoopback(opts.remoteAddress)) return 'ok';
  return 'disabled';
}
