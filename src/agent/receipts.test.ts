/**
 * @file agent/receipts.test.ts
 * Unit tests for receipt parsing and upload validation.
 */

import { parseReceiptJson, isValidImageDataUrl, extractReceipt } from './receipts';

describe('parseReceiptJson', () => {
  it('reads JSON wrapped in a code fence and coerces the total', () => {
    const r = parseReceiptJson('```json\n{"merchant":"Icon Parking","date":"2026-11-19","totalUsd":"24.00","category":"parking","confidence":"high"}\n```');
    expect(r).toMatchObject({ merchant: 'Icon Parking', totalUsd: 24, category: 'parking' });
  });

  it('falls back to "other" for an unknown category', () => {
    expect(parseReceiptJson('{"merchant":"X","totalUsd":5,"category":"souvenirs","confidence":"low"}').category).toBe('other');
  });

  it('throws when there is no JSON', () => {
    expect(() => parseReceiptJson('I cannot read this')).toThrow();
  });
});

describe('isValidImageDataUrl', () => {
  it('accepts image data URLs and rejects anything else', () => {
    expect(isValidImageDataUrl('data:image/png;base64,iVBORw0KGgo=')).toBe(true);
    expect(isValidImageDataUrl('data:text/html;base64,PGgxPg==')).toBe(false);
    expect(isValidImageDataUrl('https://example.com/a.png')).toBe(false);
  });
});

describe('extractReceipt', () => {
  it('returns clearly labelled sample data when no vision model is configured', async () => {
    const old = process.env.MOCK_LLM;
    process.env.MOCK_LLM = 'true';
    try {
      const r = await extractReceipt('data:image/png;base64,iVBORw0KGgo=');
      expect(r.simulated).toBe(true);
      expect(r.totalUsd).toBeGreaterThan(0);
    } finally {
      process.env.MOCK_LLM = old;
    }
  });
});
