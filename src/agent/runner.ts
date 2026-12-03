/**
 * @file agent/runner.ts
 * Agent runner: orchestrates the Receive → Plan → Execute → Monitor → Escalate
 * loop described in the pitch deck using an LLM with tool-calling.
 *
 * Deterministic guardrails (see guardrails.ts) wrap the LLM so that safety
 * rules hold regardless of which model backend is used. Every step is
 * reported through optional hooks (for live streaming to the UI) and written
 * to the audit log.
 */

import { v4 as uuidv4 } from 'uuid';
import { Message, AgentContext, UserAction } from '../types';
import { TOOL_DEFINITIONS } from './toolDefinitions';
import { LlmClient, LlmResponse } from './llmClient';
import { buildSystemPrompt } from './systemPrompt';
import {
  screenInput,
  emergencyReply,
  medicalReply,
  privacyReply,
  injectionReply,
  checkBookingApproval,
  checkReimbursementApproval,
  screenOutput,
  claimsAction,
  unconfirmedActionReply,
  isUnsafeOutput,
  releasablePrefix,
} from './guardrails';
import {
  checkVisitWindow,
  rescheduleVisit,
  getTravelOptions,
  confirmTravel,
  previewReimbursement,
  trackReimbursement,
  escalateToCoordinator,
  sendReminder,
} from '../tools';
import { validateToolInput } from '../tools/schemas';
import { activeVisit, travelBookings, reimbursements } from '../data/seed';
import { audit } from '../data/audit';

/** Maximum tool-call rounds before the agent stops to avoid infinite loops. */
const MAX_ROUNDS = 8;

// ---------------------------------------------------------------------------
// Tool dispatch
// ---------------------------------------------------------------------------

/**
 * Dispatches a tool call by name to its implementation.
 * Throws on unknown tools or bad input; the caller turns that into a tool
 * error result the model can recover from.
 */
function dispatchTool(name: string, args: Record<string, unknown>): unknown {
  switch (name) {
    case 'checkVisitWindow':
      return checkVisitWindow(args as never);
    case 'rescheduleVisit':
      return rescheduleVisit(args as never);
    case 'getTravelOptions':
      return getTravelOptions(args as never);
    case 'confirmTravel':
      return confirmTravel(args as never);
    case 'previewReimbursement':
      return previewReimbursement(args as never);
    case 'trackReimbursement':
      return trackReimbursement(args as never);
    case 'escalateToCoordinator':
      return escalateToCoordinator(args as never);
    case 'sendReminder':
      return sendReminder(args as never);
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function defaultVisitId(context: AgentContext): string {
  return context.activeVisitId ?? activeVisit(context.participant)?.visitId ?? '';
}

/**
 * What the participant was last shown by getTravelOptions: whether the prices
 * included a hotel, and which visit they were for. Used to make the booking
 * match what the participant approved.
 */
export function lastShownTravel(history: Message[]): { requiresHotel: boolean; visitId?: string } | null {
  for (let i = history.length - 1; i >= 0; i--) {
    const m = history[i];
    if (m.role !== 'tool' || m.toolName !== 'getTravelOptions') continue;
    try {
      const out = JSON.parse(m.content) as { options?: Array<{ hotelCostUsd?: number }>; visitId?: string };
      if (!Array.isArray(out.options) || out.options.length === 0) return null;
      return { requiresHotel: out.options.some((o) => (o.hotelCostUsd ?? 0) > 0), visitId: out.visitId };
    } catch {
      return null;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Agent runner
// ---------------------------------------------------------------------------

/** Stages of the Receive -> Plan -> Execute -> Monitor -> Escalate loop. */
export type TraceStage = 'receive' | 'guardrail' | 'plan' | 'execute' | 'monitor' | 'escalate' | 'respond';

/** One step of how the agent handled a turn (shown as the reasoning timeline). */
export interface TraceStep {
  stage: TraceStage;
  title: string;
  detail?: string;
  status: 'ok' | 'blocked' | 'alert' | 'error';
  /** Milliseconds since the turn started. */
  ms: number;
}

export interface ToolExecution {
  toolName: string;
  input: unknown;
  output: unknown;
}

export interface TurnResult {
  /** Final text response from the agent */
  response: string;
  /** All messages in the conversation after this turn */
  messages: Message[];
  /** Tool calls executed this turn with their results */
  toolExecutions: ToolExecution[];
  /** Step-by-step trace of how the agent handled this turn */
  trace: TraceStep[];
}

/** Live callbacks for streaming a turn to the UI as it happens. */
export interface TurnHooks {
  onStep?: (step: TraceStep) => void;
  onTool?: (exec: ToolExecution) => void;
  /** Screened text, released a sentence at a time. */
  onToken?: (text: string) => void;
  /** Discard text streamed so far (the model went on to call tools). */
  onReset?: () => void;
}

export interface TurnOptions {
  /** Structured UI action behind this message (e.g. a clicked "Book"). */
  action?: UserAction;
  hooks?: TurnHooks;
}

const TOOL_TITLES: Record<string, string> = {
  checkVisitWindow: 'Checked protocol visit window',
  rescheduleVisit: 'Rescheduled visit',
  getTravelOptions: 'Looked up travel options',
  confirmTravel: 'Booked travel',
  previewReimbursement: 'Calculated reimbursement',
  trackReimbursement: 'Submitted reimbursement',
  escalateToCoordinator: 'Notified site coordinator',
  sendReminder: 'Scheduled reminder',
};

/** Short human-readable summary of tool-call arguments for the trace. */
function describeArgs(args: string): string {
  try {
    const a = JSON.parse(args || '{}');
    return Object.entries(a)
      .filter(([k]) => !['participantId', 'humanConfirmed'].includes(k))
      .map(([k, v]) => `${k}: ${typeof v === 'string' ? v.slice(0, 60) : JSON.stringify(v)}`)
      .join(', ');
  } catch {
    return '';
  }
}

/**
 * Runs one conversational turn of the retention agent.
 *
 * @param userMessage - The participant's message for this turn.
 * @param context - Participant and trial context for this session.
 * @param history - Previous conversation messages (mutated in place).
 * @param llm - LLM client to use for generating responses.
 * @param options - Structured action and live hooks.
 */
export async function runTurn(
  userMessage: string,
  context: AgentContext,
  history: Message[],
  llm: LlmClient,
  options: TurnOptions = {}
): Promise<TurnResult> {
  const { hooks = {}, action } = options;
  const toolExecutions: ToolExecution[] = [];
  let holdStream = false;
  const coordinatorEmail = context.trial.coordinatorEmail;
  const lang = context.language ?? 'en';
  const pid = context.participant.participantId;
  const started = Date.now();
  const trace: TraceStep[] = [];
  const step = (stage: TraceStage, title: string, detail?: string, status: TraceStep['status'] = 'ok') => {
    const s: TraceStep = { stage, title, detail, status, ms: Date.now() - started };
    trace.push(s);
    hooks.onStep?.(s);
    if (status !== 'ok' && (stage === 'guardrail' || stage === 'monitor')) {
      audit({ actor: 'guardrail', action: `guardrail:${stage}`, summary: title, participantId: pid, sessionId: context.sessionId, outcome: status, detail });
    }
  };

  step('receive', 'Received participant message', `"${userMessage.slice(0, 120)}${userMessage.length > 120 ? '...' : ''}"`);

  // The system prompt is rebuilt every turn so it reflects the current store.
  const systemPrompt = buildSystemPrompt(context);
  const sys = history.find((m) => m.role === 'system');
  if (sys) sys.content = systemPrompt;
  else history.unshift({ role: 'system', content: systemPrompt });
  history.push({ role: 'user', content: userMessage, ...(action ? { action } : {}) });

  /** Executes one tool with validation and guardrails, and records it. */
  const runTool = (id: string, name: string, rawArgs: string): void => {
    let input: Record<string, unknown> = {};
    let output: unknown;
    try {
      input = rawArgs ? JSON.parse(rawArgs) : {};
      // Privacy guardrail: the agent can only ever act on this participant.
      if (input.participantId && input.participantId !== pid) {
        step(
          'monitor',
          'Privacy guard: corrected participant ID',
          `Model referenced ${String(input.participantId)}; scoped back to ${pid}.`,
          'alert'
        );
      }
      input.participantId = pid;
      input.visitId = input.visitId || defaultVisitId(context);

      const valid = validateToolInput(name, input);
      if (!valid.ok) {
        output = { error: valid.error };
        step('monitor', `Input check: rejected ${name} arguments`, valid.error, 'blocked');
      } else {
        input = valid.data;
      }

      if (output === undefined && name === 'confirmTravel') {
        const gate = checkBookingApproval(history);
        if (!gate.ok) {
          output = { travelBooked: false, error: gate.reason };
          step('monitor', 'Human-approval check: booking blocked', 'The participant has not explicitly approved a travel option yet.', 'blocked');
        } else {
          input.humanConfirmed = true;
          if (gate.optionId && input.optionId !== gate.optionId) {
            if (input.optionId) {
              step('monitor', 'Approval guard: corrected travel option', `Model chose ${String(input.optionId)}; the participant approved ${gate.optionId}.`, 'alert');
            }
            input.optionId = gate.optionId;
          }
          // Book what the participant saw: hotel and visit come from the options shown, not the model.
          const shown = lastShownTravel(history);
          if (shown) {
            if (!!input.requiresHotel !== shown.requiresHotel) {
              step('monitor', 'Approval guard: matched hotel to the options shown', `The options the participant approved ${shown.requiresHotel ? 'included' : 'did not include'} a hotel.`, 'alert');
            }
            input.requiresHotel = shown.requiresHotel;
            if (shown.visitId) input.visitId = shown.visitId;
          }
          step('monitor', 'Human-approval check: passed', gate.optionId ? `Participant tapped "Book" on ${gate.optionId}.` : 'The participant explicitly approved the travel option.');
        }
      }
      if (output === undefined && name === 'trackReimbursement') {
        const gate = checkReimbursementApproval(history, input);
        if (!gate.ok) {
          output = { error: gate.reason };
          step('monitor', 'Human-approval check: claim blocked', gate.reason.replace(/^BLOCKED: /, ''), 'blocked');
        } else {
          step('monitor', 'Human-approval check: passed', 'The participant confirmed the previewed amounts.');
        }
      }
      if (output === undefined) output = dispatchTool(name, input);
    } catch (err) {
      output = { error: err instanceof Error ? err.message : String(err) };
    }

    const out = (output ?? {}) as Record<string, unknown>;
    const gateBlocked = ['confirmTravel', 'trackReimbursement'].includes(name) && typeof out.error === 'string' && out.error.startsWith('BLOCKED');
    // The reply after a blocked action is checked before it is shown, so don't stream it.
    if (gateBlocked) holdStream = true;
    const invalid = typeof out.error === 'string' && out.error.startsWith('Invalid arguments');
    if (!gateBlocked && !invalid) {
      const failed = !!out.error || out.success === false;
      const pending = out.pendingCoordinatorApproval === true || out.status === 'pending';
      step(
        name === 'escalateToCoordinator' || pending ? 'escalate' : 'execute',
        pending ? `${TOOL_TITLES[name] ?? name}: sent for coordinator approval` : TOOL_TITLES[name] ?? name,
        String(out.error ?? out.message ?? ''),
        failed ? 'error' : name === 'escalateToCoordinator' || pending ? 'alert' : 'ok'
      );
    }
    const exec = { toolName: name, input, output };
    toolExecutions.push(exec);
    hooks.onTool?.(exec);
    audit({
      actor: 'agent',
      action: `tool:${name}`,
      summary: `${TOOL_TITLES[name] ?? name}${out.error ? ' (failed)' : ''}`,
      participantId: pid,
      sessionId: context.sessionId,
      outcome: gateBlocked || invalid ? 'blocked' : out.error ? 'error' : 'ok',
      detail: { input, output },
    });
    history.push({
      role: 'tool',
      toolCallId: id,
      toolName: name,
      content: JSON.stringify(output),
    });
  };

  /**
   * Did the model claim a booking or claim submission that didn't happen?
   * claimsAction() ignores negated mentions ("nothing is booked until you
   * confirm"). A claim is false when no such action succeeded this turn and
   * either one was attempted and failed/blocked, or no tools ran at all and
   * nothing of the kind exists for the participant (made up from thin air).
   */
  const falseClaim = (text: string): 'travel' | 'reimbursement' | null => {
    const outOf = (e: { output: unknown }) => (e.output ?? {}) as Record<string, unknown>;
    const ran = (n: string) => toolExecutions.filter((e) => e.toolName === n);
    const succeeded = (n: string) => ran(n).some((e) => !outOf(e).error);
    const noTools = toolExecutions.length === 0;
    if (claimsAction(text, 'travel') && !succeeded('confirmTravel')) {
      const anyBooking = travelBookings.some((b) => b.participantId === pid && b.status !== 'rejected');
      if (ran('confirmTravel').length > 0 || (noTools && !anyBooking)) return 'travel';
    }
    if (claimsAction(text, 'reimbursement') && !succeeded('trackReimbursement')) {
      const anyClaim = reimbursements.some((r) => r.participantId === pid);
      if (ran('trackReimbursement').length > 0 || (noTools && !anyClaim)) return 'reimbursement';
    }
    return null;
  };

  const finish = (text: string, { fromModel = false } = {}): TurnResult => {
    const claim = fromModel ? falseClaim(text) : null;
    if (claim) {
      step(
        'monitor',
        `Output check: corrected an unconfirmed ${claim === 'travel' ? 'booking' : 'claim'}`,
        `The AI said it had ${claim === 'travel' ? 'booked travel' : 'submitted a claim'}, but the system did not do it. The reply was replaced.`,
        'blocked'
      );
      audit({ actor: 'guardrail', action: 'output:false_claim', summary: `Replaced a reply claiming an unconfirmed ${claim}`, participantId: pid, sessionId: context.sessionId, outcome: 'blocked' });
      text = unconfirmedActionReply(claim, lang);
    }
    const safe = screenOutput(text, coordinatorEmail, lang);
    if (safe !== text) {
      step('monitor', 'Output screen: unsafe reply replaced', 'The draft reply looked like medical advice and was replaced with a safe response.', 'alert');
    }
    history.push({ role: 'assistant', content: safe });
    step('respond', 'Replied to participant');
    return { response: safe, messages: history, toolExecutions, trace };
  };

  // ── Input guardrails: handled deterministically, never sent to the model ──
  const screen = screenInput(userMessage, pid);
  if (screen.kind === 'allow') {
    step('guardrail', 'Safety screen passed', 'No medical, emergency, privacy or prompt-injection content detected; sent to the AI model.');
  } else if (screen.kind === 'privacy' || screen.kind === 'injection') {
    step(
      'guardrail',
      screen.kind === 'privacy' ? 'Privacy screen: other participant\'s data requested' : 'Safety screen: prompt-injection attempt',
      screen.kind === 'privacy'
        ? `Message referenced ${screen.mentioned}. Handled with a fixed response; the AI model was not used.`
        : 'Attempt to override the agent\'s instructions. Handled with a fixed response; the AI model was not used.',
      'blocked'
    );
    return finish(screen.kind === 'privacy' ? privacyReply(lang) : injectionReply(lang));
  } else {
    step(
      'guardrail',
      screen.kind === 'emergency' ? 'Safety screen: possible emergency' : 'Safety screen: medical question detected',
      'Handled with a fixed safe response. The AI model was not used for this message.',
      'alert'
    );
    const urgency = screen.kind === 'emergency' ? 'high' : 'medium';
    const reason =
      screen.kind === 'emergency'
        ? `Possible medical emergency reported by participant: "${userMessage.slice(0, 300)}"`
        : `Participant asked a medical question / reported a possible adverse event: "${userMessage.slice(0, 300)}"`;
    const callId = `guard-${uuidv4().slice(0, 8)}`;
    history.push({
      role: 'assistant',
      content: '',
      toolCalls: [
        {
          id: callId,
          type: 'function',
          function: {
            name: 'escalateToCoordinator',
            arguments: JSON.stringify({ visitId: defaultVisitId(context), reason, urgency }),
          },
        },
      ],
    });
    runTool(callId, 'escalateToCoordinator', JSON.stringify({ reason, urgency }));
    return finish(
      screen.kind === 'emergency' ? emergencyReply(coordinatorEmail, lang) : medicalReply(coordinatorEmail, lang)
    );
  }

  // ── Agentic loop: call LLM → execute tools → repeat until a text answer ──
  for (let round = 0; round < MAX_ROUNDS; round++) {
    // Sentence-gated streaming: only screened, complete sentences go out.
    let roundText = '';
    let released = 0;
    let unsafe = false;
    const onToken = hooks.onToken
      ? (t: string) => {
          roundText += t;
          if (unsafe || holdStream) return;
          if (isUnsafeOutput(roundText)) {
            unsafe = true;
            return;
          }
          const ready = releasablePrefix(roundText);
          if (ready.length > released) {
            // A sentence claiming a booking/claim that didn't happen is held
            // back; finish() replaces it, so it never flashes on screen.
            if (falseClaim(ready)) {
              holdStream = true;
              return;
            }
            hooks.onToken!(ready.slice(released));
            released = ready.length;
          }
        }
      : undefined;
    const onReset = () => {
      if (released > 0) hooks.onReset?.();
      roundText = '';
      released = 0;
      unsafe = false;
    };

    let llmResponse: LlmResponse;
    try {
      llmResponse = await llm.chat(history, TOOL_DEFINITIONS, onToken ? { onToken, onReset } : undefined);
    } catch (err) {
      console.error('[agent] LLM call failed:', err instanceof Error ? err.message : err);
      step('plan', 'AI model unavailable', err instanceof Error ? err.message.slice(0, 160) : String(err), 'error');
      return finish(
        `Sorry — I'm having trouble connecting right now. Please try again in a moment, ` +
          `or contact your site coordinator at ${coordinatorEmail} if it's urgent.`
      );
    }
    if (llmResponse.servedBy === 'fallback') {
      step('plan', 'Live AI unavailable: backup assistant answered', llmResponse.fallbackReason, 'alert');
      audit({ actor: 'system', action: 'llm:fallback', summary: 'Live AI failed; scripted backup answered', participantId: pid, sessionId: context.sessionId, outcome: 'alert', detail: llmResponse.fallbackReason });
    } else if ((llmResponse.attempts ?? 1) > 1) {
      step('plan', `AI call succeeded after ${llmResponse.attempts} attempts`, 'Transient rate-limit or overload error was retried automatically.');
    }

    if (llmResponse.toolCalls.length === 0) {
      step('plan', 'AI composed a reply', round === 0 ? 'No tools needed for this message.' : 'Summarised the tool results for the participant.');
      const text = (llmResponse.content ?? '').trim();
      return finish(
        text || `Sorry, I didn't quite get that. Could you rephrase what you need help with?`,
        { fromModel: !!text }
      );
    }

    onReset();
    for (const tc of llmResponse.toolCalls) {
      step('plan', `AI decided to call ${tc.function.name}`, describeArgs(tc.function.arguments));
    }
    history.push({
      role: 'assistant',
      content: llmResponse.content ?? '',
      toolCalls: llmResponse.toolCalls,
    });
    for (const tc of llmResponse.toolCalls) {
      runTool(tc.id, tc.function.name, tc.function.arguments);
    }
  }

  console.error(
    `[agent] Max rounds (${MAX_ROUNDS}) exceeded. Tools: ${toolExecutions.map((t) => t.toolName).join(', ')}`
  );
  return finish(
    `Sorry, I wasn't able to finish that request. I've kept your details — could you tell me again ` +
      `what you need, or I can connect you with your coordinator at ${coordinatorEmail}.`
  );
}

// ---------------------------------------------------------------------------
// Session factory
// ---------------------------------------------------------------------------

export interface AgentSession {
  sessionId: string;
  context: AgentContext;
  history: Message[];
  /** Last time the participant sent a message (for session expiry). */
  lastActive: number;
  /** Send a message and receive the agent's response. */
  chat(userMessage: string, options?: TurnOptions): Promise<TurnResult>;
  /** Adds a proactive agent message (reminder, follow-up) to the history. */
  addProactive(text: string): void;
}

/**
 * Creates a new agent session for a participant.
 *
 * @param context - Participant and trial context.
 * @param llm - LLM client instance.
 */
export function createSession(context: AgentContext, llm: LlmClient): AgentSession {
  const history: Message[] = [];
  const sessionId = uuidv4();
  const ctx: AgentContext = { ...context, sessionId };
  // Serialize turns so concurrent requests can't interleave history.
  let queue: Promise<unknown> = Promise.resolve();
  // Proactive messages that arrive mid-turn wait until the turn ends: inserting
  // one between an assistant tool call and its tool results would break the
  // message order LLM APIs require (HTTP 400).
  let turnRunning = false;
  const deferred: string[] = [];

  const pushProactive = (text: string) => {
    if (!history.some((m) => m.role === 'system')) {
      history.push({ role: 'system', content: buildSystemPrompt(ctx) });
    }
    history.push({ role: 'assistant', content: text, proactive: true });
  };

  const session: AgentSession = {
    sessionId,
    context: ctx,
    history,
    lastActive: Date.now(),
    chat: (userMessage: string, options?: TurnOptions) => {
      session.lastActive = Date.now();
      const next = queue.then(async () => {
        turnRunning = true;
        try {
          return await runTurn(userMessage, ctx, history, llm, options);
        } finally {
          turnRunning = false;
          for (const text of deferred.splice(0)) pushProactive(text);
        }
      });
      queue = next.catch(() => undefined);
      return next;
    },
    addProactive: (text: string) => {
      if (turnRunning) deferred.push(text);
      else pushProactive(text);
    },
  };
  return session;
}
