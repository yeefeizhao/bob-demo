/**
 * @file types.ts
 * Shared domain types for the Clinical Trial Retention Agent.
 */

// ---------------------------------------------------------------------------
// Trial / Participant data model
// ---------------------------------------------------------------------------

export type VisitType = 'screening' | 'baseline' | 'treatment' | 'follow_up' | 'final';
export type VisitStatus = 'scheduled' | 'completed' | 'missed' | 'rescheduled' | 'cancelled';
export type ReimbursementStatus = 'pending' | 'submitted' | 'approved' | 'paid' | 'rejected';
export type TransportMode = 'rideshare' | 'transit' | 'own_vehicle' | 'flight';
/** Languages the agent can reply in. */
export type Language = 'en' | 'es' | 'zh';

export interface VisitWindow {
  /** Earliest acceptable date for this visit (ISO-8601 date string) */
  earliestDate: string;
  /** Latest acceptable date for this visit (ISO-8601 date string) */
  latestDate: string;
  /** Protocol-mandated ideal date */
  targetDate: string;
}

export interface ScheduledVisit {
  visitId: string;
  visitType: VisitType;
  /** ISO-8601 datetime */
  scheduledDateTime: string;
  siteLocation: string;
  status: VisitStatus;
  window: VisitWindow;
  /** Estimated travel time from participant home in minutes */
  estimatedTravelMinutes: number;
}

export interface Participant {
  participantId: string;
  firstName: string;
  lastName: string;
  contactEmail: string;
  contactPhone: string;
  homeCity: string;
  homeState: string;
  enrolledTrialId: string;
  upcomingVisits: ScheduledVisit[];
  /** Preferred channel for proactive reminders. */
  preferredChannel?: 'email' | 'sms';
  /** Language the participant prefers (chat, reminders, coordinator updates). */
  preferredLanguage?: Language;
  /** Attendance before the visits listed here (feeds the retention-risk score). */
  history?: { completedVisits: number; missedVisits: number };
}

export interface Trial {
  trialId: string;
  trialName: string;
  phase: 'I' | 'II' | 'III' | 'IV';
  therapeuticArea: string;
  sponsorName: string;
  /** Maximum number of reschedules allowed per visit */
  maxReschedulesPerVisit: number;
  /** Reimbursement rate per mile (USD) */
  mileageRateUsd: number;
  /** Flat hotel rate per night (USD) */
  hotelRateUsd: number;
  coordinatorEmail: string;
  /**
   * Per-visit travel spend and per-claim reimbursement the agent may approve on
   * its own; anything above goes to the coordinator for approval.
   */
  spendingCapUsd: number;
}

// ---------------------------------------------------------------------------
// Agent tool inputs / outputs
// ---------------------------------------------------------------------------

export interface CheckVisitWindowInput {
  participantId: string;
  visitId: string;
  proposedDate: string; // ISO-8601 date
}

export interface CheckVisitWindowOutput {
  withinWindow: boolean;
  earliestDate: string;
  latestDate: string;
  targetDate: string;
  reschedulesRemaining: number;
  message: string;
}

export interface RescheduleVisitInput {
  participantId: string;
  visitId: string;
  newDateTime: string; // ISO-8601 datetime
  reason: string;
}

export interface RescheduleVisitOutput {
  success: boolean;
  newVisitDateTime: string;
  confirmationCode: string;
  message: string;
}

export interface GetTravelOptionsInput {
  participantId: string;
  visitId: string;
  visitDateTime?: string;
  /** Whether the participant needs hotel accommodation */
  requiresHotel: boolean;
}

export interface TravelOption {
  /** Stable id the participant approves (e.g. "opt-rideshare"). */
  optionId: string;
  transportMode: TransportMode;
  /** Short human-readable label, e.g. "Rideshare (door to door)". */
  label: string;
  /** Door-to-door travel time one way, in minutes. */
  durationMinutes: number;
  /** The option the agent suggests first. */
  recommended: boolean;
  estimatedTravelCostUsd: number;
  hotelCostUsd: number;
  totalCostUsd: number;
  hotelName?: string;
}

export interface GetTravelOptionsOutput {
  options: TravelOption[];
  /** The visit these options are priced for. */
  visitId?: string;
  /** Spend above this needs coordinator approval. */
  spendingCapUsd: number;
  message: string;
}

export interface ConfirmTravelInput {
  participantId: string;
  visitId: string;
  visitDateTime?: string;
  /** The option the participant approved (preferred over transportMode). */
  optionId?: string;
  transportMode?: TransportMode;
  requiresHotel: boolean;
  /** Must be true — the human operator explicitly approved this booking. */
  humanConfirmed: boolean;
}

export interface ConfirmTravelOutput {
  travelBooked: boolean;
  transportMode: TransportMode;
  optionId?: string;
  bookingId?: string;
  /** True when the cost is over the spending cap and awaits the coordinator. */
  pendingCoordinatorApproval?: boolean;
  approvalId?: string;
  estimatedCostUsd: number;
  hotelBooked: boolean;
  hotelName?: string;
  confirmationCodes: string[];
  message: string;
  /** Set when nothing was booked because the request was invalid. */
  error?: string;
}

export interface TrackReimbursementInput {
  participantId: string;
  visitId: string;
  /** Actual miles driven, if applicable */
  milesDriven?: number;
  /** Number of hotel nights, if applicable */
  hotelNights?: number;
  /** Other receipted expense (parking, taxi, meal...), in USD */
  otherExpenseUsd?: number;
  /** What the other expense was, e.g. "Parking at NYU Langone" */
  expenseDescription?: string;
}

/** Same inputs as a claim; nothing is filed. */
export type PreviewReimbursementInput = TrackReimbursementInput;

export interface PreviewReimbursementOutput {
  breakdown: Array<{ label: string; amountUsd: number }>;
  totalUsd: number;
  /** True when the claim will need coordinator approval (see approvalReasons). */
  requiresCoordinatorApproval: boolean;
  /** Why the coordinator must approve: over the per-visit cap, a duplicate, or already paid by the study. */
  approvalReasons?: string[];
  /** Echo of the inputs, so the approval gate can check the claim matches. */
  inputs: Omit<TrackReimbursementInput, 'participantId' | 'visitId'>;
  message: string;
}

export interface TrackReimbursementOutput {
  reimbursementId: string;
  status: ReimbursementStatus;
  /** Set when the claim waits for the coordinator. */
  approvalId?: string;
  /** Why the claim waits for the coordinator. */
  approvalReasons?: string[];
  estimatedAmountUsd: number;
  submittedAt: string;
  message: string;
}

export interface EscalateToCoordinatorInput {
  participantId: string;
  visitId: string;
  reason: string;
  urgency: 'low' | 'medium' | 'high';
}

export interface EscalateToCoordinatorOutput {
  escalationId: string;
  notifiedAt: string;
  coordinatorEmail: string;
  message: string;
}

export interface SendReminderInput {
  participantId: string;
  visitId: string;
  channel: 'email' | 'sms';
  /** Number of days before the visit */
  daysBeforeVisit: number;
}

export interface SendReminderOutput {
  sent: boolean;
  channel: 'email' | 'sms';
  sentAt: string;
  message: string;
}

// ---------------------------------------------------------------------------
// Agent conversation
// ---------------------------------------------------------------------------

export type MessageRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string; // JSON string
  };
  /**
   * Provider-specific data that must be echoed back unchanged on the next
   * request (e.g. Gemini's `extra_content.google.thought_signature`).
   */
  extraContent?: unknown;
}

/**
 * A structured choice the participant made in the UI (e.g. clicking "Book").
 * Guardrails trust these over free-text interpretation.
 */
export type UserAction =
  | { type: 'approveTravel'; optionId: string }
  | { type: 'declineTravel' }
  | { type: 'approveReimbursement' }
  | { type: 'declineReimbursement' };

export interface Message {
  role: MessageRole;
  content: string;
  /** For user messages: the structured UI action that produced this message. */
  action?: UserAction;
  /** For assistant messages: proactive outreach rather than a reply. */
  proactive?: boolean;
  /** For tool-result messages: the id of the tool call this answers. */
  toolCallId?: string;
  /** For tool-result messages: the tool that produced this result. */
  toolName?: string;
  /** For assistant messages: tool calls the model requested in this message. */
  toolCalls?: ToolCall[];
}

export interface AgentContext {
  participant: Participant;
  trial: Trial;
  /** Visit the current interaction is centred on */
  activeVisitId?: string;
  /** Language the agent replies in (default English). */
  language?: Language;
  /** Session this context belongs to (for the audit log). */
  sessionId?: string;
}
