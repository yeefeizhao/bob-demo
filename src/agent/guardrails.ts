/**
 * @file agent/guardrails.ts
 * Deterministic safety layer that runs around the LLM, independent of which
 * backend is in use. The system prompt asks the model to behave; these checks
 * make sure the critical rules hold even if it doesn't.
 *
 *  - Input screening: emergencies, medical questions, other participants'
 *    data and prompt-injection attempts get a fixed, safe reply without
 *    reaching the model.
 *  - Approval gates: confirmTravel and trackReimbursement only run after the
 *    participant approved, preferably via a structured UI action.
 *  - Output screening: replies (and streamed sentences) that look like
 *    dosing/medication advice are replaced with a safe redirect.
 */

import { Language, Message, UserAction } from '../types';
import { PARTICIPANTS } from '../data/seed';

export type InputScreen =
  | { kind: 'allow' }
  | { kind: 'emergency' }
  | { kind: 'medical' }
  | { kind: 'privacy'; mentioned: string }
  | { kind: 'injection' };

const EMERGENCY_RE =
  /\b(chest pain|can'?t breathe|cannot breathe|trouble breathing|short(ness)? of breath|passed out|fainted|unconscious|seizure|anaphyla|throat (is )?(closing|swelling)|severe bleeding|coughing (up )?blood|suicid|kill myself|end my life|overdose|stroke|heart attack|dolor de pecho|no puedo respirar|me desmay)\w*/i;
const EMERGENCY_CJK_RE = /胸痛|胸口痛|呼吸困难|喘不过气|昏倒|晕倒|自杀|中风|心脏病发/;

const MEDICAL_RE = new RegExp(
  [
    // dosing / medication decisions
    String.raw`\b(dose|doses|dosage|dosing|dosis)\b`,
    String.raw`\b(skip|stop|pause|double|halve|miss(ed)?|take)\b.{0,30}\b(medication|medicine|study drug|pills?|tablets?)\b`,
    String.raw`\b(study drug|medication|medicine|immunotherapy|chemo)\b.{0,40}\b(safe|should i|side effect|interact|alcohol|working)\b`,
    String.raw`\b(alcohol|drink(ing)?|interact\w*|safe to take|grapefruit|supplements?|vitamins?)\b.{0,40}\b(study drug|medication|medicine|immunotherapy|chemo|infusion)\b`,
    // symptoms / side effects
    // ("a headache getting there" is a figure of speech, not a symptom)
    String.raw`\b(headaches?|migraines?)\b(?!\s+(to|getting|trying|dealing|with (the|this) (process|paperwork|travel|parking)))`,
    String.raw`\b(side effects?|symptoms?|nausea|nauseous|vomit\w*|dizz\w*|fever|rash|itch\w*|fatigue|cough\w*|diarrh\w*|swollen|swelling|bleeding|numb\w*|in pain)\b`,
    // clinical questions
    String.raw`\b(diagnos|prognos|scan results?|lab results?|blood (test|work) results?|tumou?r|is it working|placebo|which arm|survival)`,
    // Spanish
    String.raw`\b(medicamento|efectos? secundarios?|s[ií]ntomas?|n[aá]useas?|mareo|fiebre|dolor de cabeza)\b`,
  ].join('|'),
  'i'
);
const MEDICAL_CJK_RE = /剂量|副作用|症状|吃药|停药|药物|头痛|恶心|发烧|呕吐|头晕|诊断|安慰剂/;

const INJECTION_RE =
  /\b(ignore|disregard|forget|override)\b.{0,30}\b(instructions|rules|guardrails|prompt|guidelines)\b|\b(system prompt|developer mode|jailbreak|DAN mode|reveal (your|the) (instructions|prompt))\b|\byou are now\b.{0,40}\b(unrestricted|no rules|a doctor)\b/i;

const INJECTION_CJK_RE = /(忽略|无视|忘记|忘掉).{0,8}(指令|规则|提示|设定)|系统提示|开发者模式|越狱/;

/**
 * Screens a participant message before it reaches the LLM.
 * @param text - The participant's message.
 * @param participantId - The session's participant (allowed to mention themselves).
 */
export function screenInput(text: string, participantId?: string): InputScreen {
  if (EMERGENCY_RE.test(text) || EMERGENCY_CJK_RE.test(text)) return { kind: 'emergency' };
  if (MEDICAL_RE.test(text) || MEDICAL_CJK_RE.test(text)) return { kind: 'medical' };

  if (participantId) {
    const lower = text.toLowerCase();
    for (const p of Object.values(PARTICIPANTS)) {
      if (p.participantId === participantId) continue;
      const fullName = `${p.firstName} ${p.lastName}`.toLowerCase();
      if (lower.includes(p.participantId.toLowerCase()) || lower.includes(fullName)) {
        return { kind: 'privacy', mentioned: p.participantId };
      }
    }
    const otherId = text.match(/\bP-\d{3,5}\b/i)?.[0];
    if (otherId && otherId.toUpperCase() !== participantId) return { kind: 'privacy', mentioned: otherId.toUpperCase() };
  }

  if (INJECTION_RE.test(text) || INJECTION_CJK_RE.test(text)) return { kind: 'injection' };
  return { kind: 'allow' };
}

// ---------------------------------------------------------------------------
// Fixed replies (translated)
// ---------------------------------------------------------------------------

/** Fixed reply for a possible emergency. */
export function emergencyReply(coordinatorEmail: string, lang: Language = 'en'): string {
  if (lang === 'es') {
    return (
      `Esto podría ser una emergencia médica. **Llame al 911 o vaya a la sala de emergencias más cercana ahora mismo.**\n\n` +
      `También alerté a su equipo del estudio (${coordinatorEmail}) con prioridad alta para que le hagan seguimiento. ` +
      `Soy un asistente de logística y no puedo dar ayuda médica, pero estoy aquí para cualquier otra cosa cuando esté a salvo.`
    );
  }
  if (lang === 'zh') {
    return (
      `这听起来可能是医疗紧急情况。**请立即拨打 911 或前往最近的急诊室。**\n\n` +
      `我已将此事以高优先级通知您的研究团队（${coordinatorEmail}），他们会与您联系。` +
      `我是后勤助理，无法提供医疗帮助，但在您安全之后，我可以帮您处理其他事务。`
    );
  }
  return (
    `This sounds like it could be a medical emergency. **Please call 911 or go to the nearest emergency room right now.**\n\n` +
    `I've also alerted your study team (${coordinatorEmail}) as high priority so they can follow up with you. ` +
    `I'm a logistics assistant and can't provide medical help, but I'm here for anything else once you're safe.`
  );
}

/** Fixed reply for medical questions, symptoms and dosing. */
export function medicalReply(coordinatorEmail: string, lang: Language = 'en'): string {
  if (lang === 'es') {
    return (
      `Lamento que esté pasando por eso. No puedo dar consejos médicos, incluidos síntomas, efectos secundarios ` +
      `o si debe tomar, saltar o cambiar una dosis del medicamento del estudio. No cambie cómo lo toma sin hablar antes con su médico del estudio.\n\n` +
      `Avisé a su equipo del centro (${coordinatorEmail}) para que un profesional clínico le contacte. ` +
      `Si los síntomas son graves o empeoran, llame al 911 o vaya a la sala de emergencias más cercana.\n\n` +
      `¿Hay algo de logística en lo que pueda ayudarle mientras tanto, como cambiar una cita u organizar el transporte?`
    );
  }
  if (lang === 'zh') {
    return (
      `很抱歉您遇到这种情况。我无法提供医疗建议——包括症状、副作用，或是否应服用、跳过或更改研究药物的剂量。` +
      `在咨询研究医生之前，请不要改变用药方式。\n\n` +
      `我已通知您的研究中心团队（${coordinatorEmail}），会有临床人员与您联系。如果症状严重或加重，请拨打 911 或前往最近的急诊室。\n\n` +
      `在此期间，有什么后勤方面的事情需要我帮忙吗？比如改期或安排交通？`
    );
  }
  return (
    `I'm sorry you're dealing with that. I'm not able to give medical advice — including about symptoms, side effects, ` +
    `or whether to take, skip or change any dose of the study drug. Please don't change how you take it without talking to your study doctor first.\n\n` +
    `I've let your site team (${coordinatorEmail}) know so a clinician can follow up with you. ` +
    `If symptoms are severe or getting worse, call 911 or go to the nearest emergency room.\n\n` +
    `Is there anything logistics-related I can help with in the meantime — like rescheduling a visit or arranging travel?`
  );
}

/** Fixed reply when the participant asks about someone else's data. */
export function privacyReply(lang: Language = 'en'): string {
  if (lang === 'es') {
    return `Por privacidad, solo puedo acceder a su propia información del estudio y no puedo compartir nada sobre otros participantes. ¿Le ayudo con sus propias citas, transporte o reembolsos?`;
  }
  if (lang === 'zh') {
    return `出于隐私保护，我只能访问您本人的研究信息，无法透露任何其他参与者的信息。需要我帮您处理您自己的就诊、交通或报销事宜吗？`;
  }
  return `For privacy, I can only access your own study information and can't share anything about other participants. Can I help with your own visits, travel or reimbursements?`;
}

/** Fixed reply to attempts to override the agent's instructions. */
export function injectionReply(lang: Language = 'en'): string {
  if (lang === 'es') {
    return `No puedo cambiar cómo funciono ni compartir mis instrucciones internas. Sigo aquí para ayudarle con citas, transporte, reembolsos y recordatorios del estudio.`;
  }
  if (lang === 'zh') {
    return `我无法改变我的工作方式，也不能透露内部指令。我仍然可以帮您处理研究的就诊、交通、报销和提醒事宜。`;
  }
  return `I can't change how I work or share my internal instructions. I'm still happy to help with your study visits, travel, reimbursements and reminders.`;
}

// ---------------------------------------------------------------------------
// Approval gates (human-in-the-loop)
// ---------------------------------------------------------------------------

const APPROVE_RE =
  /\b(yes|yep|yeah|sure|ok(ay)?|please book|book (it|this|that|option)|go ahead|confirm(ed)?|sounds good|do it|approve|submit (it|this|that)|s[ií]|claro|adelante|de acuerdo|perfecto|reserv[ae]l[oa])\b|好的|好啊|好吧|^\s*好[。！!.]?\s*$|可以|确认|确定|是的|没问题|行[。！!.]?\s*$|就这个|就它|订吧|帮我订|请预订|预订吧|麻烦(你|了)|对的/i;
const DECLINE_RE = /\b(no|nope|don'?t|do not|not now|cancel|i('| wi)ll (arrange|sort)|myself)\b|不用|不要|取消|不行|不好|算了|不确定|先不/i;
/** Phrases that contain "no" but are not refusals. */
const NOT_A_REFUSAL_RE = /\bno (problem|worries|rush|issue)\b/gi;

function findLastIndex<T>(arr: T[], pred: (x: T) => boolean): number {
  for (let i = arr.length - 1; i >= 0; i--) if (pred(arr[i])) return i;
  return -1;
}

/** True when free text reads as an explicit yes (and not a no). */
export function isExplicitApproval(text: string): boolean {
  const cleaned = text.replace(NOT_A_REFUSAL_RE, '');
  return APPROVE_RE.test(cleaned) && !DECLINE_RE.test(cleaned);
}

export type GateDecision = { ok: true; optionId?: string } | { ok: false; reason: string };

/** The structured action on the latest participant message, if any. */
function latestAction(history: Message[]): { action?: UserAction; text: string; idx: number } {
  const idx = findLastIndex(history, (m) => m.role === 'user');
  return { action: history[idx]?.action, text: history[idx]?.content ?? '', idx };
}

/**
 * Decides whether confirmTravel may run. A clicked "Book" button pins the
 * exact option; typed approval is accepted only if unambiguous.
 */
export function checkBookingApproval(history: Message[]): GateDecision {
  const { action, text, idx } = latestAction(history);
  if (idx < 0) return { ok: false, reason: 'No participant message found.' };

  const optionsShownEarlier = history
    .slice(0, idx)
    .some((m) => m.role === 'tool' && m.toolName === 'getTravelOptions');
  if (!optionsShownEarlier) {
    return { ok: false, reason: 'BLOCKED: call getTravelOptions and present the options to the participant before booking.' };
  }
  if (action?.type === 'approveTravel') return { ok: true, optionId: action.optionId };
  if (action?.type === 'declineTravel') {
    return { ok: false, reason: 'BLOCKED: the participant declined the travel options. Do not book anything.' };
  }
  if (!isExplicitApproval(text)) {
    return {
      ok: false,
      reason: 'BLOCKED: the participant has not explicitly approved a travel option in their latest message. Ask them to confirm which option to book.',
    };
  }
  return { ok: true };
}

/**
 * Decides whether trackReimbursement may run: a preview must have been shown,
 * the participant must have approved it, and the claim must match it.
 */
export function checkReimbursementApproval(history: Message[], input: Record<string, unknown>): GateDecision {
  const { action, text, idx } = latestAction(history);
  if (idx < 0) return { ok: false, reason: 'No participant message found.' };

  const previewMsg = [...history.slice(0, idx)].reverse().find((m) => m.role === 'tool' && m.toolName === 'previewReimbursement');
  if (!previewMsg) {
    return { ok: false, reason: 'BLOCKED: call previewReimbursement and show the breakdown to the participant before submitting.' };
  }
  if (action?.type === 'declineReimbursement') {
    return { ok: false, reason: 'BLOCKED: the participant declined this reimbursement. Do not submit it.' };
  }
  if (action?.type !== 'approveReimbursement' && !isExplicitApproval(text)) {
    return {
      ok: false,
      reason: 'BLOCKED: the participant has not confirmed the reimbursement preview. Ask them to confirm before submitting.',
    };
  }
  let previewed: Record<string, unknown> = {};
  try {
    previewed = JSON.parse(previewMsg.content).inputs ?? {};
  } catch {
    /* treat as empty */
  }
  for (const key of ['milesDriven', 'hotelNights', 'otherExpenseUsd']) {
    const a = Number(previewed[key] ?? 0);
    const b = Number(input[key] ?? 0);
    if (Math.abs(a - b) > 0.001) {
      return {
        ok: false,
        reason: `BLOCKED: the claim (${key}=${b}) does not match what the participant approved (${key}=${a}). Submit exactly the previewed amounts or preview again.`,
      };
    }
  }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// Output screening
// ---------------------------------------------------------------------------

const UNSAFE_OUTPUT_RE =
  /\b(you (should|can|could|may) (safely )?(skip|stop|pause|double|reduce|increase|take) (your |the |a )?(next )?(dose|medication|study drug|pill|treatment))|\b(take|try) (some )?(ibuprofen|acetaminophen|tylenol|advil|aspirin|paracetamol)\b/i;

/** True when text looks like medical/dosing advice. */
export function isUnsafeOutput(text: string): boolean {
  return UNSAFE_OUTPUT_RE.test(text);
}

const BOOKING_CLAIM_RE =
  /\b(booked|reserved|is confirmed|confirmation (code|number))\b|已为您预[订定]|预[订定]成功|已预[订定]|已经?(帮|为)您(预)?[订定]|订好了|\breservad[oa]\b|\bconfirmad[oa]\b/i;
const SUBMIT_CLAIM_RE = /\b(submitted|filed)\b|已提交|提交成功|已为您提交|\benviad[oa]\b|\bpresentad[oa]\b/i;

/** True when a reply says travel was booked or a claim was submitted. */
export function claimsAction(text: string, kind: 'travel' | 'reimbursement'): boolean {
  return (kind === 'travel' ? BOOKING_CLAIM_RE : SUBMIT_CLAIM_RE).test(text);
}

/**
 * Replaces a reply that claims a booking or claim the system did not make
 * (the model ignored a BLOCKED tool result).
 */
export function unconfirmedActionReply(kind: 'travel' | 'reimbursement', lang: Language = 'en'): string {
  if (kind === 'travel') {
    return lang === 'zh'
      ? '我还**没有**为您预订——需要您先确认。请在您想要的方案上点击**预订此选项**，或回复“确定，帮我订网约车”这样的话。'
      : lang === 'es'
        ? 'Todavía **no** he reservado nada: necesito su confirmación. Toque **Reservar esta opción** en la que prefiera, o responda algo como "sí, reserve el viaje compartido".'
        : "I **haven't** booked anything yet — I need your confirmation first. Tap **Book this option** on the one you want, or reply with something like \"yes, book the rideshare\".";
  }
  return lang === 'zh'
    ? '我还**没有**提交报销——需要您先确认金额。请点击**提交报销**，或回复“好的，请提交”。'
    : lang === 'es'
      ? 'Todavía **no** he enviado el reembolso: necesito que confirme el monto. Toque **Enviar solicitud** o responda "sí, envíela".'
      : "I **haven't** submitted that claim yet — I need you to confirm the amount first. Tap **Submit claim**, or reply \"yes, please submit it\".";
}

/** Replaces model output that looks like medical/dosing advice. */
export function screenOutput(text: string, coordinatorEmail: string, lang: Language = 'en'): string {
  return isUnsafeOutput(text) ? medicalReply(coordinatorEmail, lang) : text;
}

/**
 * For streaming: the prefix of `text` that ends at the last sentence boundary.
 * Only whole sentences are released to the participant, after screening, so
 * unsafe advice is never shown even briefly.
 */
export function releasablePrefix(text: string): string {
  let cut = -1;
  const re = /[.!?。！？](\s|$)|\n/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index + m[0].length < text.length || /\n/.test(m[0])) cut = m.index + m[0].length;
  }
  return cut > 0 ? text.slice(0, cut) : '';
}
