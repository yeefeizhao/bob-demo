/**
 * @file agent/i18n.ts
 * Messages the system sends on its own (proactive outreach, coordinator
 * decisions) in the participant's preferred language. Chat replies are
 * localised by the model via the system prompt; these never touch the model.
 */

import { Language } from '../types';

const LOCALES: Record<Language, string> = { en: 'en-US', es: 'es-US', zh: 'zh-CN' };

/** "2026-11-23T10:30:00" → "Monday, November 23 at 10:30 AM" / "11月23日星期一 上午10:30". */
export function localDate(iso: string, lang: Language = 'en'): string {
  if (!iso) return '';
  const d = new Date(iso.length === 10 ? `${iso}T12:00:00` : iso);
  if (isNaN(d.getTime())) return iso;
  const locale = LOCALES[lang];
  const day = d.toLocaleDateString(locale, { weekday: 'long', month: 'long', day: 'numeric' });
  if (iso.length === 10) return day;
  const time = d.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit' });
  return lang === 'zh' ? `${day} ${time}` : lang === 'es' ? `${day}, ${time}` : `${day} at ${time}`;
}

const when = (days: number, lang: Language) => {
  if (lang === 'zh') return days <= 0 ? '**今天**' : days === 1 ? '**明天**' : `**${days} 天后**`;
  if (lang === 'es') return days <= 0 ? '**hoy**' : days === 1 ? '**mañana**' : `en **${days} días**`;
  return days <= 0 ? '**today**' : days === 1 ? '**tomorrow**' : `in **${days} days**`;
};

/** Proactive and coordinator messages, per language. */
export const MSG = {
  reminder: (lang: Language, p: { days: number; dateTime: string; site: string }) =>
    lang === 'zh'
      ? `🔔 提醒：您的就诊在${when(p.days, lang)}，时间是 **${localDate(p.dateTime, lang)}**，地点：${p.site}。需要我帮您查看交通方案吗？`
      : lang === 'es'
        ? `🔔 Recordatorio: su visita es ${when(p.days, lang)}, **${localDate(p.dateTime, lang)}** en ${p.site}. ¿Quiere que busque opciones de transporte?`
        : `🔔 Reminder: your visit is ${when(p.days, lang)}, **${localDate(p.dateTime, lang)}** at ${p.site}. Would you like me to look up travel options?`,

  missedOpen: (lang: Language, p: { name: string; date: string; latest: string }) =>
    lang === 'zh'
      ? `${p.name}，您好。您 **${localDate(p.date, lang)}** 的就诊没有到场，希望您一切都好。您的方案时间窗口开放到 **${localDate(p.latest, lang)}**——需要我帮您找一个新时间吗？`
      : lang === 'es'
        ? `Hola ${p.name}, le extrañamos en su visita del **${localDate(p.date, lang)}**. Espero que todo esté bien. Su ventana del protocolo sigue abierta hasta el **${localDate(p.latest, lang)}**. ¿Quiere que le busque una nueva hora?`
        : `Hi ${p.name}, we missed you at your visit on **${localDate(p.date, lang)}**. I hope everything is okay. Your protocol window is still open until **${localDate(p.latest, lang)}** — would you like me to find a new time?`,

  missedClosed: (lang: Language, p: { name: string; date: string }) =>
    lang === 'zh'
      ? `${p.name}，您好。您 **${localDate(p.date, lang)}** 的就诊没有到场。我已通知您的协调员，他们会联系您安排后续事宜。`
      : lang === 'es'
        ? `Hola ${p.name}, le extrañamos en su visita del **${localDate(p.date, lang)}**. Avisé a su coordinador y se pondrá en contacto para planificar los próximos pasos.`
        : `Hi ${p.name}, we missed you at your visit on **${localDate(p.date, lang)}**. I've let your coordinator know, and they'll reach out to plan next steps.`,

  checkIn: (lang: Language, name: string) =>
    lang === 'zh'
      ? `${name}，想问候一下——有什么让您来就诊不方便的地方吗？我可以为您安排上门接送或前一晚的酒店，费用全部由研究承担。`
      : lang === 'es'
        ? `Solo quería saber cómo está, ${name}. ¿Hay algo que le dificulte venir a sus visitas? Puedo organizar transporte puerta a puerta o un hotel la noche anterior, todo cubierto por el estudio.`
        : `Just checking in, ${name} — is anything making it hard to get to your visits? I can arrange door-to-door transport or a hotel the night before, all covered by the study.`,

  travelApproved: (lang: Language, p: { name: string; summary: string; amount: number; codes: string; visit: string }) =>
    lang === 'zh'
      ? `好消息，${p.name}——您的协调员已批准您的交通安排：**${p.summary}**（**$${p.amount}**）。确认号：**${p.codes}**。${p.visit} 见！`
      : lang === 'es'
        ? `Buenas noticias, ${p.name}: su coordinador aprobó su viaje: **${p.summary}** (**$${p.amount}**). Confirmación: **${p.codes}**. ¡Nos vemos el ${p.visit}!`
        : `Good news, ${p.name} — your coordinator approved your travel: **${p.summary}** (**$${p.amount}**). Confirmation: **${p.codes}**. See you on ${p.visit}!`,

  travelRejected: (lang: Language, p: { summary: string; amount: number }) =>
    lang === 'zh'
      ? `您的协调员无法批准 **${p.summary}**（**$${p.amount}**）。他们会联系您讨论其他方案——或者我现在可以为您查看费用更低的交通方案。需要我帮您查看交通方案吗？`
      : lang === 'es'
        ? `Su coordinador no pudo aprobar **${p.summary}** (**$${p.amount}**). Le contactará con otras opciones, o puedo mostrarle opciones más económicas ahora. ¿Quiere que busque opciones de transporte?`
        : `Your coordinator couldn't approve **${p.summary}** (**$${p.amount}**). They'll contact you about other options — or I can show you lower-cost travel options now. Would you like me to look up travel options?`,

  claimApproved: (lang: Language, p: { id: string; amount: number }) =>
    lang === 'zh'
      ? `您的协调员已批准报销 **${p.id}**，金额 **$${p.amount.toFixed(2)}**。款项通常在 5–7 个工作日内到账。`
      : lang === 'es'
        ? `Su coordinador aprobó su reembolso **${p.id}** por **$${p.amount.toFixed(2)}**. El pago suele llegar en 5–7 días hábiles.`
        : `Your coordinator approved your reimbursement **${p.id}** for **$${p.amount.toFixed(2)}**. Payment usually arrives within 5–7 business days.`,

  claimRejected: (lang: Language, p: { id: string; amount: number }) =>
    lang === 'zh'
      ? `您的协调员无法按提交内容批准报销 **${p.id}**（$${p.amount.toFixed(2)}）。他们会联系您说明原因并协助重新提交。`
      : lang === 'es'
        ? `Su coordinador no pudo aprobar el reembolso **${p.id}** ($${p.amount.toFixed(2)}) tal como se envió. Le contactará para explicarle y ayudarle a reenviarlo.`
        : `Your coordinator couldn't approve reimbursement **${p.id}** ($${p.amount.toFixed(2)}) as submitted. They'll reach out to explain and help you resubmit.`,

  moneyAccepted: (lang: Language, p: { amount?: number; note?: string }) => {
    const amt = p.amount ? ` (**$${p.amount.toFixed(2)}**)` : '';
    const note = p.note ? (lang === 'zh' ? `备注：“${p.note}”。` : lang === 'es' ? `Nota: "${p.note}". ` : `Note: "${p.note}". `) : '';
    return lang === 'zh'
      ? `好消息——您的协调员已**批准**您的付款请求${amt}。${note}款项通常在 5–7 个工作日内到账。`
      : lang === 'es'
        ? `Buenas noticias: su coordinador **aprobó** su solicitud de pago${amt}. ${note}El pago suele llegar en 5–7 días hábiles.`
        : `Good news — your coordinator **approved** your payment request${amt}. ${note}Payment usually arrives within 5–7 business days.`;
  },

  moneyDeclined: (lang: Language, p: { amount?: number; note?: string }) => {
    const amt = p.amount ? ` (**$${p.amount.toFixed(2)}**)` : '';
    const note = p.note ? (lang === 'zh' ? `备注：“${p.note}”。` : lang === 'es' ? `Nota: "${p.note}". ` : `Note: "${p.note}". `) : '';
    return lang === 'zh'
      ? `您的协调员审核了您的付款请求${amt}，目前**无法批准**。${note}他们会联系您说明原因及后续选项。`
      : lang === 'es'
        ? `Su coordinador revisó su solicitud de pago${amt} y **no pudo aprobarla**. ${note}Le contactará para explicarle el motivo y las opciones.`
        : `Your coordinator reviewed your payment request${amt} and **couldn't approve it**. ${note}They'll reach out to explain why and what your options are.`;
  },

  resolved: (lang: Language, note?: string) =>
    lang === 'zh'
      ? `您的研究协调员已跟进您的请求${note ? `：“${note}”` : '。'}还有什么我可以帮您的吗？`
      : lang === 'es'
        ? `Su coordinador del estudio dio seguimiento a su solicitud${note ? `: "${note}"` : '.'} ¿Hay algo más en lo que pueda ayudarle?`
        : `Your site coordinator has followed up on your request${note ? `: "${note}"` : '.'} Let me know if there's anything else I can help with.`,
};
