/**
 * @file agent/mockLlm.ts
 * Scripted, conversation-aware stand-in for a real LLM. Used when no API key
 * is configured, and as the automatic fallback when the live model fails, so
 * a demo never dead-ends. It speaks the same tool-calling protocol.
 */

import type { ChatOptions, LlmClient, LlmResponse } from './llmClient';
import type { ToolDefinition } from './toolDefinitions';
import { Message, TravelOption } from '../types';
import { PARTICIPANTS, TRIALS, reimbursements, activeVisit } from '../data/seed';
import { today } from '../data/clock';

// ---------------------------------------------------------------------------
// Date helpers
// ---------------------------------------------------------------------------

const MONTHS = ['january', 'february', 'march', 'april', 'may', 'june', 'july', 'august', 'september', 'october', 'november', 'december'];

/**
 * Parses a date like "Nov 20", "November 20th", "11/20", "2026-11-20",
 * "tomorrow" or "next Monday". Dates without a year resolve to the next
 * upcoming occurrence relative to today. Returns YYYY-MM-DD or null.
 */
export function parseDate(text: string): string | null {
  const now = today();
  const thisYear = +now.slice(0, 4);
  const pad = (n: number) => String(n).padStart(2, '0');
  const iso = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
  const base = new Date(`${now}T00:00:00Z`);
  const t = text.toLowerCase();

  // ISO first: "2026-11-20" must not be read as a weekday-less phrase.
  let m = t.match(/\b(20\d\d)-(\d{1,2})-(\d{1,2})\b/);
  if (m) return `${m[1]}-${pad(+m[2])}-${pad(+m[3])}`;

  if (/\btomorrow\b/.test(t)) return iso(new Date(base.getTime() + 86_400_000));
  const md = (month: number, day: number) => {
    const candidate = `${thisYear}-${pad(month)}-${pad(day)}`;
    return candidate < now && month < +now.slice(5, 7) ? `${thisYear + 1}-${pad(month)}-${pad(day)}` : candidate;
  };
  m = t.match(/\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/);
  if (m) {
    if (!m[3]) return md(+m[1], +m[2]);
    const y = m[3].length === 2 ? 2000 + +m[3] : +m[3];
    return `${y}-${pad(+m[1])}-${pad(+m[2])}`;
  }
  m = t.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b/);
  if (m) {
    const month = MONTHS.findIndex((mo) => mo.startsWith(m![1].slice(0, 3))) + 1;
    return md(month, +m[2]);
  }
  m = t.match(/\b(\d{1,2})(?:st|nd|rd|th)?\s+(?:of\s+)?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b/);
  if (m) {
    const month = MONTHS.findIndex((mo) => mo.startsWith(m![2])) + 1;
    return md(month, +m[1]);
  }
  const wd = t.match(/\b(?:next |this |on )?(sunday|monday|tuesday|wednesday|thursday|friday|saturday)\b/);
  if (wd) {
    const target = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'].indexOf(wd[1]);
    const diff = ((target - base.getUTCDay() + 7) % 7) || 7;
    return iso(new Date(base.getTime() + diff * 86_400_000));
  }
  return null;
}

/** "2026-11-23T14:00:00" → "Monday, November 23 at 2:00 PM" */
export function friendlyDate(iso: string): string {
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  if (isNaN(d.getTime())) return iso;
  const day = d.toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric' });
  if (iso.length === 10) return day;
  const time = d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  return `${day} at ${time}`;
}

const duration = (min: number) => (min >= 60 ? `${Math.floor(min / 60)}h${min % 60 ? ` ${min % 60}m` : ''}` : `${min} min`);

// ---------------------------------------------------------------------------
// Mock LLM
// ---------------------------------------------------------------------------

const AFFIRM = /\b(yes|yep|yeah|sure|ok(ay)?|please|go ahead|book|confirm|sounds good|do it|that works|correct|right|submit)\b/i;
const DECLINE = /\b(no|nope|not now|don'?t|do not|cancel|myself|never ?mind)\b/i;

/** Emits text in small chunks so demo mode streams like a live model. */
async function streamOut(text: string, onToken: (t: string) => void): Promise<void> {
  const parts = text.match(/\S+\s*/g) ?? [text];
  for (const p of parts) {
    onToken(p);
    await new Promise((r) => setTimeout(r, 12));
  }
}

/**
 * Scripted mock LLM for demos without credentials.
 *
 * It looks at (a) tools that ran during the *current* turn, to describe their
 * results, and (b) what the assistant last asked, to interpret short replies
 * like "yes". Medical, privacy and injection messages are handled by the
 * runner's guardrails before the mock is called.
 */
export class MockLlmClient implements LlmClient {
  /** Returns the scripted reply, streaming it when onToken is given. */
  async chat(messages: Message[], _tools: ToolDefinition[], opts?: ChatOptions): Promise<LlmResponse> {
    const r = this.respond(messages);
    if (opts?.onToken && r.content) await streamOut(r.content, opts.onToken);
    return r;
  }

  private respond(messages: Message[]): LlmResponse {
    // ── Context ───────────────────────────────────────────────────────────
    const system = messages.find((m) => m.role === 'system')?.content ?? '';
    const pid = system.match(/participantId: (\S+?)\)/)?.[1] ?? 'P-1042';
    const participant = PARTICIPANTS[pid] ?? Object.values(PARTICIPANTS)[0];
    const trial = TRIALS[participant.enrolledTrialId];
    const visit = activeVisit(participant) ?? participant.upcomingVisits[0];
    const first = participant.firstName;

    let lastUserIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') { lastUserIdx = i; break; }
    const userMsg = messages[lastUserIdx];
    const userText = userMsg?.content ?? '';
    const u = userText.toLowerCase();
    const action = userMsg?.action;

    const turn = messages.slice(lastUserIdx + 1);
    const turnTools = turn.filter((m) => m.role === 'tool');
    const lastTool = turnTools[turnTools.length - 1];

    const prevAssistant = [...messages.slice(0, Math.max(0, lastUserIdx))]
      .reverse()
      .find((m) => m.role === 'assistant' && m.content.trim() !== '')?.content.toLowerCase() ?? '';

    const say = (content: string): LlmResponse => ({ content, toolCalls: [], finishReason: 'stop' });
    let callN = 0;
    const call = (...calls: Array<[string, Record<string, unknown>]>): LlmResponse => ({
      content: null,
      toolCalls: calls.map(([name, args]) => ({
        id: `mock-${Date.now().toString(36)}-${callN++}`,
        type: 'function',
        function: { name, arguments: JSON.stringify({ participantId: pid, visitId: visit.visitId, ...args }) },
      })),
      finishReason: 'tool_calls',
    });
    const parse = (m?: Message) => { try { return JSON.parse(m?.content ?? '{}'); } catch { return {}; } };
    const argsOf = (name: string): Record<string, unknown> => {
      for (let i = messages.length - 1; i >= 0; i--) {
        const tc = messages[i].toolCalls?.find((c) => c.function.name === name);
        if (tc) { try { return JSON.parse(tc.function.arguments); } catch { return {}; } }
      }
      return {};
    };
    const lastResult = (name: string) => parse([...messages].reverse().find((m) => m.toolName === name));
    const windowText = `${friendlyDate(visit.window.earliestDate)} and ${friendlyDate(visit.window.latestDate)}`;
    const askDate = () => say(
      `I can help with that. Your ${visit.visitType} visit is ${visit.status === 'missed' ? 'marked as missed' : `currently on **${friendlyDate(visit.scheduledDateTime)}**`}. ` +
      `The protocol allows it between ${windowText}.\n\nWhich date would work for you?`
    );

    // ── 1. Describe results of tools that ran this turn ──────────────────
    if (lastTool) {
      const out = parse(lastTool);
      if (out.error) {
        if (lastTool.toolName === 'confirmTravel') {
          return say(`Before I book anything, I need your go-ahead. Which option would you like me to book? You can tap **Book** on one of the options above.`);
        }
        if (lastTool.toolName === 'trackReimbursement') {
          return say(`I haven't submitted anything yet. Please confirm the amounts above first — should I submit it?`);
        }
        return say(`Sorry, I ran into a problem with that: ${out.error}\n\nWould you like me to pass this to your coordinator?`);
      }
      switch (lastTool.toolName) {
        case 'checkVisitWindow': {
          const proposed = String(argsOf('checkVisitWindow').proposedDate ?? '');
          if (out.withinWindow && out.reschedulesRemaining > 0) {
            const time = visit.scheduledDateTime.slice(10) || 'T09:00:00';
            return call(['rescheduleVisit', { newDateTime: `${proposed}${time}`, reason: 'Participant scheduling conflict' }]);
          }
          if (String(out.message ?? '').includes('already passed')) {
            return say(`${friendlyDate(proposed)} has already passed. Your visit can be moved to any day between ${windowText} — which date works for you?`);
          }
          if (out.withinWindow) {
            return say(`${friendlyDate(proposed)} is inside your window, but this visit has no reschedules left under the protocol. I can ask your coordinator to review an exception — would you like me to do that?`);
          }
          return say(`Unfortunately ${friendlyDate(proposed)} is outside the protocol window for this visit, which runs between ${windowText}.\n\nWould you like to pick a date in that range, or should I ask your coordinator to review it?`);
        }
        case 'rescheduleVisit':
          if (out.success === false) return say(`I couldn't move it: ${out.message}\n\nWould you like me to pass this to your coordinator?`);
          return say(
            `Done — your visit is now on **${friendlyDate(out.newVisitDateTime)}** (confirmation **${out.confirmationCode}**).\n\n` +
            `Would you like me to look up travel options to the site for you?`
          );
        case 'getTravelOptions': {
          const lines = (out.options ?? []).map((o: TravelOption) =>
            `• **${o.label}** · ${duration(o.durationMinutes)} each way · **$${o.totalCostUsd}**` +
            (o.hotelCostUsd > 0 ? ` incl. hotel` : '') + (o.recommended ? ' — recommended' : '')
          );
          return say(
            `Here are your options for **${friendlyDate(visit.scheduledDateTime)}**:\n${lines.join('\n')}\n\n` +
            `The study covers up to **$${out.spendingCapUsd}** per visit; anything above that goes to your coordinator for approval. ` +
            `Which would you like me to book? Nothing is booked until you approve.`
          );
        }
        case 'confirmTravel':
        case 'sendReminder': {
          const travel = turnTools.find((m) => m.toolName === 'confirmTravel');
          const reminder = turnTools.find((m) => m.toolName === 'sendReminder');
          const t = travel ? parse(travel) : null;
          if (t?.pendingCoordinatorApproval) {
            return say(
              `That option comes to **$${t.estimatedCostUsd}**, which is above the study's **$${trial.spendingCapUsd}** limit I can approve on my own. ` +
              `I've sent it to your coordinator for approval (request **${t.approvalId}**). Nothing is booked yet — I'll let you know as soon as they decide.`
            );
          }
          const parts: string[] = [];
          if (t) parts.push(`• Travel booked: ${String(t.transportMode).replace('_', ' ')}, est. **$${t.estimatedCostUsd}**${t.hotelBooked ? ` (incl. ${t.hotelName})` : ''}. Confirmation: **${(t.confirmationCodes ?? []).join(', ')}**`);
          if (reminder) {
            const r = parse(reminder);
            parts.push(`• Reminder set by ${r.channel} ${argsOf('sendReminder').daysBeforeVisit ?? 3} days before your visit.`);
          }
          return say(`All set, ${first}!\n${parts.join('\n')}\n\nAnything else I can help with?`);
        }
        case 'previewReimbursement': {
          const lines = (out.breakdown ?? []).map((b: { label: string; amountUsd: number }) => `• ${b.label}: **$${b.amountUsd.toFixed(2)}**`);
          return say(
            `Here's what I'd submit for your ${visit.visitType} visit:\n${lines.join('\n')}\n**Total: $${Number(out.totalUsd).toFixed(2)}**` +
            (out.requiresCoordinatorApproval
              ? `\n\nYour coordinator will need to approve this, because ${(out.approvalReasons ?? [`it is above the $${trial.spendingCapUsd} limit`]).join('; ')}.`
              : '') +
            `\n\nShould I submit it?`
          );
        }
        case 'trackReimbursement':
          if (out.status === 'pending') {
            return say(`Submitted for review: your claim **${out.reimbursementId}** for **$${out.estimatedAmountUsd}** is over the study limit, so it's waiting for your coordinator's approval (**${out.approvalId}**). I'll let you know when they decide.`);
          }
          return say(`Submitted! Your reimbursement **${out.reimbursementId}** for **$${out.estimatedAmountUsd}** is now ${out.status}. Payments usually arrive within 5–7 business days after sponsor review.`);
        case 'escalateToCoordinator':
          return say(`I've flagged this for your site coordinator (${out.coordinatorEmail ?? trial.coordinatorEmail}), and they'll reach out to you directly. Is there anything you'd like me to add to the note?`);
      }
    }

    // ── 2. Follow-ups to what the assistant just asked ───────────────────
    const affirm = AFFIRM.test(u) && !DECLINE.test(u.replace(/\bno (problem|worries)\b/g, ''));
    const decline = DECLINE.test(u) && !AFFIRM.test(u.replace(/no thanks/, ''));

    if (action?.type === 'approveTravel' || action?.type === 'declineTravel' || prevAssistant.includes('would you like me to book')) {
      if (action?.type === 'declineTravel' || (!action && decline)) {
        return say(`No problem — nothing has been booked. Keep your receipts and I can help you submit them for reimbursement afterwards. Anything else?`);
      }
      if (action?.type === 'approveTravel' || affirm) {
        const opts = argsOf('getTravelOptions');
        const options: TravelOption[] = lastResult('getTravelOptions').options ?? [];
        const byMode = options.find((o) =>
          (o.transportMode === 'own_vehicle' && /\bdrive|own car|my car\b/.test(u)) || u.includes(o.transportMode)
        );
        const chosen =
          (action?.type === 'approveTravel' && options.find((o) => o.optionId === action.optionId)) || byMode || options[0];
        return call(
          ['confirmTravel', {
            optionId: chosen?.optionId ?? 'opt-transit',
            transportMode: chosen?.transportMode ?? 'transit',
            visitDateTime: visit.scheduledDateTime,
            requiresHotel: !!opts.requiresHotel,
            humanConfirmed: true,
          }],
          ['sendReminder', { channel: participant.preferredChannel ?? 'email', daysBeforeVisit: 3 }]
        );
      }
    }
    if (action?.type === 'approveReimbursement' || (prevAssistant.includes('should i submit') && affirm)) {
      const preview = lastResult('previewReimbursement');
      return call(['trackReimbursement', { ...(preview.inputs ?? {}) }]);
    }
    if (action?.type === 'declineReimbursement' || (prevAssistant.includes('should i submit') && decline)) {
      return say(`Okay — nothing was submitted. Let me know if you'd like to change the amounts or try again later.`);
    }
    if (prevAssistant.includes('look up travel options') && affirm) {
      return call(['getTravelOptions', { visitDateTime: visit.scheduledDateTime, requiresHotel: /hotel|overnight|stay|night before/.test(u) || visit.estimatedTravelMinutes > 180 }]);
    }
    if (prevAssistant.includes('find a new time') && affirm) return askDate();
    if (/which date|what date|pick a date|choose a date|new date/.test(prevAssistant)) {
      const d = parseDate(u);
      if (d) return call(['checkVisitWindow', { proposedDate: d }]);
    }
    if ((prevAssistant.includes('ask your coordinator') || prevAssistant.includes('pass this to your coordinator')) && affirm) {
      return call(['escalateToCoordinator', { reason: `Participant request following: "${prevAssistant.slice(0, 160)}"`, urgency: 'medium' }]);
    }
    if (prevAssistant.includes('how many miles')) {
      const miles = u.match(/(\d+)/)?.[1];
      if (miles) return call(['previewReimbursement', { milesDriven: +miles }]);
    }

    // ── 3. New intents ───────────────────────────────────────────────────
    if (/uploaded a receipt|上传了一张收据/.test(u)) {
      const amount = Number(userText.match(/\$\s?(\d+(?:\.\d{1,2})?)/)?.[1] ?? 0);
      const merchant = userText.match(/receipt from (.+?)(?: dated| for |\.|$)/i)?.[1] ?? userText.match(/收据[：:]\s*(.+?)[，,]/)?.[1] ?? 'receipt';
      const category = userText.match(/[(（]([^)）]+)[)）]/)?.[1] ?? 'expense';
      if (amount > 0) {
        return call(['previewReimbursement', { otherExpenseUsd: amount, expenseDescription: `${category[0].toUpperCase()}${category.slice(1)} — ${merchant}`.slice(0, 200) }]);
      }
      return say(`I couldn't read a total on that receipt. What was the amount, and what was it for?`);
    }
    if (/\b(speak|talk) (to|with) (a |someone|a person|a human|the coordinator)|\bhuman\b|\bcomplain|\bmistake\b|\bwrong\b|\burgent\b|escalate/.test(u)) {
      return call(['escalateToCoordinator', { reason: userText.slice(0, 300), urgency: /urgent|asap|right now/.test(u) ? 'high' : 'medium' }]);
    }
    if (/reimburs|mileage|\bmiles\b|expense|receipt|paid|payment/.test(u)) {
      if (/status|when|still|waiting|haven'?t|where is|how long/.test(u)) {
        const mine = reimbursements.filter((r) => r.participantId === pid);
        const last = mine[mine.length - 1];
        return say(last
          ? `Your most recent reimbursement (${last.reimbursementId}, $${last.amountUsd}) is **${last.status}**. Payments usually arrive 5–7 business days after sponsor review. If it's been longer than that, I can ask your coordinator to look into it — would you like that?`
          : `I don't see any reimbursement requests on file for you yet. Would you like to submit one? Just tell me how many miles you drove or how many hotel nights you paid for — or upload a photo of a receipt.`);
      }
      const miles = u.match(/(\d+)\s*(mi\b|miles?)/)?.[1];
      const nights = u.match(/(\d+)\s*(hotel )?nights?/)?.[1];
      if (miles || nights) {
        return call(['previewReimbursement', { ...(miles ? { milesDriven: +miles } : {}), ...(nights ? { hotelNights: +nights } : {}) }]);
      }
      return say(`Happy to help with that. How many miles did you drive to and from the site? You can also upload a photo of a receipt with the 📎 button.`);
    }
    if (/reschedul|rebook|conflict|can'?t (make|come|go|attend)|cannot (make|come|attend)|won'?t be able|not (be )?available|busy|move (my|the) (visit|appointment)|change (my|the) (visit|appointment|date|time)|different (day|date|time)|another (day|date)|push (it|my visit) back|missed/.test(u)) {
      const d = parseDate(u);
      if (d) return call(['checkVisitWindow', { proposedDate: d }]);
      return askDate();
    }
    if (/(move|change|switch).{0,20}\b(to|for)\b/.test(u) || /^(how about|what about|could we do|can we do)\b/.test(u.trim())) {
      const d = parseDate(u);
      if (d) return call(['checkVisitWindow', { proposedDate: d }]);
    }
    if (/travel|ride|uber|lyft|taxi|cab|car service|train|bus|flight|fly|hotel|transport|get there|getting there|get to the (site|hospital|clinic)|parking|pick me up|commute/.test(u)) {
      return call(['getTravelOptions', { visitDateTime: visit.scheduledDateTime, requiresHotel: /hotel|overnight|stay|night/.test(u) || visit.estimatedTravelMinutes > 180 }]);
    }
    if (/remind|reminder|notif/.test(u)) {
      const days = Number(u.match(/(\d+)\s*days?/)?.[1] ?? 3);
      return call(['sendReminder', { channel: /text|sms/.test(u) ? 'sms' : 'email', daysBeforeVisit: days }]);
    }
    if (/when is|what time|where is|next visit|my visit|appointment/.test(u)) {
      return say(`Your next visit is a ${visit.visitType} visit on **${friendlyDate(visit.scheduledDateTime)}** at ${visit.siteLocation}. Would you like help rescheduling it or arranging travel?`);
    }
    if (/^(hi|hello|hey|good (morning|afternoon|evening))\b/.test(u.trim())) {
      return say(`Hi ${first}! How can I help with your trial visits today?`);
    }
    if (/thank|thanks|thx|appreciate/.test(u)) {
      return say(`You're very welcome, ${first}! Let me know if there's anything else I can do.`);
    }
    if (decline && prevAssistant) {
      return say(`Okay, no problem. Is there anything else I can help with?`);
    }
    if (affirm && /anything (else|logistics)/.test(prevAssistant)) {
      return say(`Sure — what would you like to do? I can reschedule a visit, arrange travel, help with a reimbursement, set a reminder, or connect you with your coordinator.`);
    }
    if (/what can you|help|what do you do|capabilit/.test(u)) {
      return say(
        `Here's what I can help with, ${first}:\n` +
        `• **Reschedule a visit** within the protocol window\n` +
        `• **Arrange travel** (and a hotel if needed), booked only after you approve\n` +
        `• **Reimbursements**: mileage, hotel or a photo of a receipt\n` +
        `• **Reminders** by email or text\n` +
        `• **Connect you with your coordinator** for anything else`
      );
    }
    return say(
      `I'm a logistics assistant for your trial, so I can only help with visits, travel, reimbursements, reminders, ` +
      `or connecting you with your coordinator. Could you tell me which of those you need?`
    );
  }
}
