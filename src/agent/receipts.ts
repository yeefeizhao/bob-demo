/**
 * @file agent/receipts.ts
 * Reads a photographed receipt with a vision-capable model (Gemini or any
 * OpenAI-compatible multimodal model) and returns structured fields the
 * agent can turn into a reimbursement preview.
 *
 * Without a vision-capable backend (mock / watsonx), a clearly labelled
 * sample result is returned so the demo flow still works.
 */

import { z } from 'zod';
import { llmMode, OpenAiCompatibleLlmClient, geminiConfig, openAiConfig } from './llmClient';

export const RECEIPT_CATEGORIES = ['parking', 'rideshare', 'taxi', 'transit', 'tolls', 'fuel', 'hotel', 'meal', 'other'] as const;

const ReceiptSchema = z.object({
  merchant: z.string().min(1).max(120),
  date: z.string().nullable().optional(),
  totalUsd: z.coerce.number().min(0).max(100000),
  category: z.enum(RECEIPT_CATEGORIES).catch('other'),
  confidence: z.enum(['high', 'medium', 'low']).catch('medium'),
});

export type ReceiptExtraction = z.infer<typeof ReceiptSchema> & {
  /** True when no vision model was available and sample data was returned. */
  simulated?: boolean;
};

const PROMPT =
  'You read receipts for a clinical-trial travel reimbursement system. Look at the image and reply with ONLY a JSON object: ' +
  '{"merchant": string, "date": "YYYY-MM-DD" or null, "totalUsd": number (the final total paid), ' +
  `"category": one of ${JSON.stringify(RECEIPT_CATEGORIES)}, "confidence": "high"|"medium"|"low"}. ` +
  'If the image is not a receipt, reply {"merchant":"not a receipt","date":null,"totalUsd":0,"category":"other","confidence":"low"}.';

/** Extracts the first JSON object from a model reply (tolerates code fences). */
export function parseReceiptJson(text: string): ReceiptExtraction {
  const match = text.match(/\{[\s\S]*\}/);
  if (!match) throw new Error('The model did not return receipt data.');
  return ReceiptSchema.parse(JSON.parse(match[0]));
}

/** Allowed upload: a base64 image data URL up to ~5 MB. */
export function isValidImageDataUrl(dataUrl: unknown): dataUrl is string {
  return (
    typeof dataUrl === 'string' &&
    /^data:image\/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(dataUrl) &&
    dataUrl.length < 7_000_000
  );
}

/** Reads a receipt image and returns its merchant, date, total and category. */
export async function extractReceipt(imageDataUrl: string): Promise<ReceiptExtraction> {
  const mode = llmMode();
  if (mode !== 'gemini' && mode !== 'openai') {
    return { merchant: 'Icon Parking — E 34th St', date: null, totalUsd: 24, category: 'parking', confidence: 'medium', simulated: true };
  }
  const client = new OpenAiCompatibleLlmClient(mode === 'gemini' ? geminiConfig() : openAiConfig());
  const reply = await client.describeImage(PROMPT, imageDataUrl);
  return parseReceiptJson(reply);
}
