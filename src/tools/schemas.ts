/**
 * @file tools/schemas.ts
 * Runtime validation of tool arguments coming from the LLM. Models sometimes
 * send numbers as strings, invent fields or pass absurd values; a validation
 * error goes back to the model as the tool result so it can correct itself.
 */

import { z } from 'zod';

const id = z.string().min(1);
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}/, 'must start with an ISO date like 2026-11-23');
const bool = z.preprocess((v) => (v === 'true' ? true : v === 'false' ? false : v), z.boolean());
const transportMode = z.enum(['rideshare', 'transit', 'own_vehicle', 'flight']);

const expenseFields = {
  participantId: id,
  visitId: id,
  milesDriven: z.coerce
    .number()
    .min(0)
    .max(1000, 'over 1000 miles cannot be claimed through the assistant; escalate to the coordinator instead')
    .optional(),
  hotelNights: z.coerce.number().int().min(0).max(14, 'more than 14 hotel nights needs the coordinator').optional(),
  otherExpenseUsd: z.coerce
    .number()
    .min(0)
    .max(2000, 'expenses over $2000 cannot be claimed through the assistant; escalate to the coordinator')
    .optional(),
  expenseDescription: z.string().max(200).optional(),
};

/** Schema per tool name. */
export const TOOL_SCHEMAS: Record<string, z.ZodTypeAny> = {
  checkVisitWindow: z.object({ participantId: id, visitId: id, proposedDate: isoDate }),
  rescheduleVisit: z.object({
    participantId: id,
    visitId: id,
    newDateTime: isoDate,
    reason: z.string().min(1).max(500).default('Participant request'),
  }),
  getTravelOptions: z.object({
    participantId: id,
    visitId: id,
    visitDateTime: isoDate.optional(),
    requiresHotel: bool.default(false),
  }),
  confirmTravel: z
    .object({
      participantId: id,
      visitId: id,
      visitDateTime: isoDate.optional(),
      optionId: z.string().optional(),
      transportMode: transportMode.optional(),
      requiresHotel: bool.default(false),
      humanConfirmed: bool.default(false),
    })
    .refine((v) => v.optionId || v.transportMode, 'give the optionId the participant approved'),
  previewReimbursement: z.object(expenseFields),
  trackReimbursement: z.object(expenseFields),
  escalateToCoordinator: z.object({
    participantId: id,
    visitId: id,
    reason: z.string().min(1).max(1000),
    urgency: z.enum(['low', 'medium', 'high']).default('medium'),
  }),
  sendReminder: z.object({
    participantId: id,
    visitId: id,
    channel: z.enum(['email', 'sms']),
    daysBeforeVisit: z.coerce.number().int().min(0).max(30),
  }),
};

export type ValidationResult =
  | { ok: true; data: Record<string, unknown> }
  | { ok: false; error: string };

/**
 * Validates and normalises tool arguments. Unknown tools pass through so the
 * dispatcher can report them.
 */
export function validateToolInput(name: string, input: Record<string, unknown>): ValidationResult {
  const schema = TOOL_SCHEMAS[name];
  if (!schema) return { ok: true, data: input };
  const parsed = schema.safeParse(input);
  if (parsed.success) return { ok: true, data: parsed.data as Record<string, unknown> };
  const issues = parsed.error.issues
    .map((i) => `${i.path.join('.') || 'input'}: ${i.message}`)
    .join('; ');
  return { ok: false, error: `Invalid arguments for ${name} — ${issues}` };
}
