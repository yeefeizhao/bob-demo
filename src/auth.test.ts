/**
 * @file auth.test.ts
 * Unit tests for the coordinator access rule.
 */

import { coordinatorAccess, isLoopback } from './auth';

describe('isLoopback', () => {
  it('recognises local addresses only', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('10.0.0.5')).toBe(false);
    expect(isLoopback(undefined)).toBe(false);
  });
});

describe('coordinatorAccess', () => {
  it('requires the exact key when one is configured, even locally', () => {
    expect(coordinatorAccess({ configuredKey: 's3cret', providedKey: 's3cret', remoteAddress: '1.2.3.4' })).toBe('ok');
    expect(coordinatorAccess({ configuredKey: 's3cret', providedKey: 'wrong', remoteAddress: '127.0.0.1' })).toBe('unauthorized');
    expect(coordinatorAccess({ configuredKey: 's3cret', remoteAddress: '127.0.0.1' })).toBe('unauthorized');
  });

  it('fails closed without a key: local only, unless the demo is explicitly open', () => {
    expect(coordinatorAccess({ remoteAddress: '127.0.0.1' })).toBe('ok');
    expect(coordinatorAccess({ remoteAddress: '203.0.113.9' })).toBe('disabled');
    expect(coordinatorAccess({ remoteAddress: '203.0.113.9', openDemo: true })).toBe('ok');
  });
});
