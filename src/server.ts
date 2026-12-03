/**
 * @file server.ts
 * Express server that exposes the Clinical Trial Retention Agent via a REST
 * + server-sent-events API and serves the participant chat, the coordinator
 * dashboard and the split-screen demo.
 *
 * Usage:
 *   npx ts-node src/server.ts   (or: npm run serve)
 *
 * Participant endpoints:
 *   GET  /api/health                     – status + which LLM backend is active
 *   GET  /api/participants               – list available participants
 *   POST /api/session                    – create a session (+ proactive messages)
 *   POST /api/session/:id/chat           – send a message (JSON reply)
 *   POST /api/session/:id/chat/stream    – send a message (live SSE events)
 *   GET  /api/session/:id/updates        – poll for state + new proactive messages
 *   POST /api/session/:id/receipt        – read a receipt photo
 * Coordinator endpoints (X-Coordinator-Key when COORDINATOR_KEY is set):
 *   GET  /api/coordinator/overview       – risk, queues, audit feed, evals
 *   POST /api/coordinator/approvals/:id  – approve / reject over-limit spend
 *   POST /api/coordinator/escalations/:id/resolve
 *   POST /api/coordinator/escalations/:id/decide  – accept / decline a money request
 *   POST /api/coordinator/outreach       – run the proactive outreach sweep
 *   POST /api/demo/reset                 – rebuild demo data
 * Pages: /  /coordinator  /demo
 */

import * as dotenv from 'dotenv';
dotenv.config();

import * as fs from 'fs';
import * as path from 'path';
import express, { NextFunction, Request, Response } from 'express';
import { z } from 'zod';
import {
  PARTICIPANTS,
  TRIALS,
  reimbursements,
  escalations,
  rescheduleCount,
  travelBookings,
  reminders,
  approvals,
  notifications,
  resetStore,
} from './data/seed';
import { audit, clearAuditLog } from './data/audit';
import { createLlmClient, llmMode, llmModelName } from './agent/llmClient';
import { createSession, AgentSession } from './agent/runner';
import { runOutreachSweep } from './agent/outreach';
import { buildOverview, decideApproval, resolveEscalation, decideEscalation } from './agent/coordinator';
import { extractReceipt, isValidImageDataUrl } from './agent/receipts';
import { today } from './data/clock';
import { AgentContext, Language } from './types';
import { coordinatorAccess } from './auth';

const app = express();
app.use(express.json({ limit: '8mb' }));

const WEB_DIR = path.join(__dirname, 'web');
app.use(express.static(WEB_DIR));
app.get('/coordinator', (_req, res) => res.sendFile(path.join(WEB_DIR, 'coordinator.html')));
app.get('/demo', (_req, res) => res.sendFile(path.join(WEB_DIR, 'demo.html')));

const MAX_MESSAGE_CHARS = 2000;
const SESSION_TTL_MS = 60 * 60 * 1000;

// In-memory session store: sessionId → AgentSession
const sessions = new Map<string, AgentSession>();

// ---------------------------------------------------------------------------
// Hardening: rate limit + session expiry
// ---------------------------------------------------------------------------

const hits = new Map<string, number[]>();
/** Simple sliding-window limiter (per IP) for endpoints that call the LLM. */
function rateLimit(limit: number, windowMs: number) {
  return (req: Request, res: Response, next: NextFunction) => {
    const key = `${req.ip}:${req.route?.path ?? req.path}`;
    const now = Date.now();
    const recent = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    if (recent.length >= limit) {
      res.status(429).json({ error: 'Too many messages — please wait a moment and try again.' });
      return;
    }
    recent.push(now);
    hits.set(key, recent);
    next();
  };
}

setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) if (now - s.lastActive > SESSION_TTL_MS) sessions.delete(id);
  for (const [k, v] of hits) if (!v.some((t) => now - t < 60_000)) hits.delete(k);
}, 5 * 60 * 1000).unref();

/** Requires X-Coordinator-Key when COORDINATOR_KEY is configured. */
function accessFor(req: Request) {
  return coordinatorAccess({
    configuredKey: process.env.COORDINATOR_KEY,
    providedKey: req.header('x-coordinator-key'),
    remoteAddress: req.socket.remoteAddress,
    openDemo: process.env.COORDINATOR_OPEN === 'true',
  });
}

function coordinatorAuth(req: Request, res: Response, next: NextFunction) {
  const access = accessFor(req);
  if (access === 'unauthorized') {
    res.status(401).json({ error: 'Coordinator key required' });
    return;
  }
  if (access === 'disabled') {
    res.status(403).json({ error: 'Coordinator access is disabled: set COORDINATOR_KEY on the server (or COORDINATOR_OPEN=true for a throwaway demo).' });
    return;
  }
  next();
}

// ---------------------------------------------------------------------------
// Session state for the participant UI
// ---------------------------------------------------------------------------

/** Snapshot of the participant's live logistics state, used by the UI sidebar. */
function sessionState(session: AgentSession) {
  const { participant, trial } = session.context;
  const pid = participant.participantId;
  return {
    today: today(),
    spendingCapUsd: trial.spendingCapUsd,
    visits: participant.upcomingVisits.map((v) => ({
      visitId: v.visitId,
      visitType: v.visitType,
      scheduledDateTime: v.scheduledDateTime,
      status: v.status,
      siteLocation: v.siteLocation,
      window: v.window,
      reschedulesUsed: rescheduleCount[`${pid}:${v.visitId}`] ?? 0,
      maxReschedules: trial.maxReschedulesPerVisit,
    })),
    travel: travelBookings
      .filter((b) => b.participantId === pid && b.status !== 'rejected')
      .map((b) => ({
        transportMode: b.transportMode,
        estimatedCostUsd: b.costUsd,
        hotelName: b.hotelName,
        confirmationCodes: b.confirmationCodes,
        status: b.status,
      })),
    reminders: reminders
      .filter((r) => r.participantId === pid)
      .map((r) => ({ channel: r.channel, sentAt: r.sentAt, message: r.message, source: r.source, daysBeforeVisit: r.daysBeforeVisit })),
    reimbursements: reimbursements
      .filter((r) => r.participantId === pid)
      .map((r) => ({ id: r.reimbursementId, amountUsd: r.amountUsd, status: r.status })),
    escalations: escalations
      .filter((e) => e.participantId === pid)
      .map((e) => ({ id: e.escalationId, urgency: e.urgency, reason: e.reason, notifiedAt: e.notifiedAt, status: e.status })),
    approvals: approvals
      .filter((a) => a.participantId === pid && a.status === 'pending')
      .map((a) => ({ id: a.approvalId, kind: a.kind, amountUsd: a.amountUsd, summary: a.summary })),
  };
}

/** Hands undelivered proactive messages to this session (once). */
function deliverNotifications(session: AgentSession) {
  const pid = session.context.participant.participantId;
  const fresh = notifications.filter((n) => n.participantId === pid && !n.delivered);
  for (const n of fresh) {
    n.delivered = true;
    session.addProactive(n.text);
  }
  return fresh.map((n) => ({ id: n.notificationId, kind: n.kind, text: n.text, createdAt: n.createdAt }));
}

function getSession(req: Request, res: Response): AgentSession | undefined {
  const session = sessions.get(String(req.params.id));
  if (!session) res.status(404).json({ error: 'Session not found', code: 'session_not_found' });
  return session;
}

const ActionSchema = z
  .discriminatedUnion('type', [
    z.object({ type: z.literal('approveTravel'), optionId: z.string().min(1).max(40) }),
    z.object({ type: z.literal('declineTravel') }),
    z.object({ type: z.literal('approveReimbursement') }),
    z.object({ type: z.literal('declineReimbursement') }),
  ])
  .optional();

/** Validates a chat body; responds with 400 and returns null when invalid. */
function parseChatBody(req: Request, res: Response) {
  const { message, action } = (req.body ?? {}) as { message?: unknown; action?: unknown };
  if (typeof message !== 'string' || message.trim() === '') {
    res.status(400).json({ error: 'message is required' });
    return null;
  }
  if (message.length > MAX_MESSAGE_CHARS) {
    res.status(400).json({ error: `Messages are limited to ${MAX_MESSAGE_CHARS} characters.` });
    return null;
  }
  const parsedAction = ActionSchema.safeParse(action);
  if (!parsedAction.success) {
    res.status(400).json({ error: 'Invalid action' });
    return null;
  }
  return { message: message.trim(), action: parsedAction.data };
}

// ---------------------------------------------------------------------------
// Participant API
// ---------------------------------------------------------------------------

/** Reports which LLM backend is active so the UI can show demo vs live mode. */
app.get('/api/health', (req: Request, res: Response) => {
  res.json({
    ok: true,
    llm: llmMode(),
    model: llmModelName(),
    fallback: llmMode() !== 'mock' && process.env.LLM_FALLBACK !== 'false',
    coordinatorKeyRequired: !!process.env.COORDINATOR_KEY,
    coordinatorAvailable: accessFor(req) !== 'disabled' || !!process.env.COORDINATOR_KEY,
  });
});

/** Returns the participants and their upcoming visits for the picker. */
app.get('/api/participants', (_req: Request, res: Response) => {
  const list = Object.values(PARTICIPANTS).map((p) => ({
    participantId: p.participantId,
    name: `${p.firstName} ${p.lastName}`,
    homeCity: p.homeCity,
    preferredLanguage: p.preferredLanguage ?? 'en',
    homeState: p.homeState,
    trialId: p.enrolledTrialId,
    trialName: TRIALS[p.enrolledTrialId]?.trialName ?? p.enrolledTrialId,
    upcomingVisits: p.upcomingVisits.map((v) => ({
      visitId: v.visitId,
      visitType: v.visitType,
      scheduledDateTime: v.scheduledDateTime,
      status: v.status,
      siteLocation: v.siteLocation,
    })),
    pendingMessages: notifications.filter((n) => n.participantId === p.participantId && !n.delivered).length,
  }));
  res.json(list);
});

/**
 * Creates a new agent session. Body: { participantId, language? }.
 * Any queued proactive messages are returned and added to the history.
 */
app.post('/api/session', (req: Request, res: Response) => {
  try {
    const { participantId, language } = (req.body ?? {}) as { participantId?: string; language?: string };
    if (!participantId) {
      res.status(400).json({ error: 'participantId is required' });
      return;
    }
    const participant = PARTICIPANTS[participantId];
    if (!participant) {
      res.status(404).json({ error: `Participant ${participantId} not found` });
      return;
    }
    const trial = TRIALS[participant.enrolledTrialId];
    if (!trial) {
      res.status(404).json({ error: `Trial ${participant.enrolledTrialId} not found` });
      return;
    }
    const lang: Language =
      language === 'en' || language === 'es' || language === 'zh' ? language : participant.preferredLanguage ?? 'en';

    const context: AgentContext = { participant, trial, language: lang };
    const session = createSession(context, createLlmClient());
    sessions.set(session.sessionId, session);
    const proactive = deliverNotifications(session);
    audit({ actor: 'participant', action: 'session:start', summary: `Session started (${lang})`, participantId, sessionId: session.sessionId, outcome: 'ok' });

    res.json({
      sessionId: session.sessionId,
      participantId,
      trialName: trial.trialName,
      language: lang,
      state: sessionState(session),
      proactive,
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error('[server] /api/session error:', message);
    res.status(500).json({ error: message });
  }
});

/** Sends a message and returns the full reply as JSON. */
app.post('/api/session/:id/chat', rateLimit(30, 60_000), async (req: Request, res: Response) => {
  const session = getSession(req, res);
  if (!session) return;
  const body = parseChatBody(req, res);
  if (!body) return;
  try {
    const result = await session.chat(body.message, { action: body.action });
    res.json({
      response: result.response,
      toolExecutions: result.toolExecutions,
      trace: result.trace,
      state: sessionState(session),
    });
  } catch (err) {
    console.error('[server] chat error:', err);
    res.status(500).json({ error: 'Agent error — see server logs' });
  }
});

/**
 * Sends a message and streams the turn as server-sent events:
 * step / tool / token / reset as they happen, then done (or error).
 */
app.post('/api/session/:id/chat/stream', rateLimit(30, 60_000), async (req: Request, res: Response) => {
  const session = getSession(req, res);
  if (!session) return;
  const body = parseChatBody(req, res);
  if (!body) return;

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = (event: string, data: unknown) => {
    if (!res.writableEnded) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  try {
    const result = await session.chat(body.message, {
      action: body.action,
      hooks: {
        onStep: (s) => send('step', s),
        onTool: (e) => send('tool', e),
        onToken: (t) => send('token', { t }),
        onReset: () => send('reset', {}),
      },
    });
    send('done', {
      response: result.response,
      toolExecutions: result.toolExecutions,
      trace: result.trace,
      state: sessionState(session),
    });
  } catch (err) {
    console.error('[server] stream chat error:', err);
    send('error', { error: 'Agent error — see server logs' });
  }
  res.end();
});

/** Polled by the chat UI: current state plus any new proactive messages. */
app.get('/api/session/:id/updates', (req: Request, res: Response) => {
  const session = getSession(req, res);
  if (!session) return;
  res.json({ state: sessionState(session), notifications: deliverNotifications(session) });
});

/** Reads a receipt photo. Body: { image: data URL }. */
app.post('/api/session/:id/receipt', rateLimit(10, 60_000), async (req: Request, res: Response) => {
  const session = getSession(req, res);
  if (!session) return;
  const image = (req.body ?? {}).image;
  if (!isValidImageDataUrl(image)) {
    res.status(400).json({ error: 'Please upload a PNG, JPEG, WebP or GIF image under 5 MB.' });
    return;
  }
  try {
    const receipt = await extractReceipt(image);
    audit({
      actor: 'agent',
      action: 'receipt:extract',
      summary: `Read receipt: ${receipt.merchant}, $${receipt.totalUsd}${receipt.simulated ? ' (sample)' : ''}`,
      participantId: session.context.participant.participantId,
      sessionId: session.sessionId,
      outcome: 'ok',
    });
    res.json({ receipt });
  } catch (err) {
    console.error('[server] receipt error:', err instanceof Error ? err.message : err);
    res.status(502).json({ error: "Sorry, I couldn't read that receipt. Try a clearer photo, or type the amount instead." });
  }
});

// ---------------------------------------------------------------------------
// Coordinator API
// ---------------------------------------------------------------------------

const EVAL_REPORT = path.resolve(process.cwd(), 'evals', 'latest.json');

function latestEvals(): unknown {
  try {
    return JSON.parse(fs.readFileSync(EVAL_REPORT, 'utf8'));
  } catch {
    return null;
  }
}

app.get('/api/coordinator/overview', coordinatorAuth, (_req: Request, res: Response) => {
  res.json({ ...buildOverview(), evals: latestEvals(), llm: { mode: llmMode(), model: llmModelName() }, today: today() });
});

app.get('/api/evals/latest', (_req: Request, res: Response) => {
  const report = latestEvals();
  if (!report) {
    res.status(404).json({ error: 'No eval report yet — run npm run eval' });
    return;
  }
  res.json(report);
});

app.post('/api/coordinator/approvals/:id', coordinatorAuth, (req: Request, res: Response) => {
  const decision = (req.body ?? {}).decision;
  if (decision !== 'approve' && decision !== 'reject') {
    res.status(400).json({ error: 'decision must be "approve" or "reject"' });
    return;
  }
  try {
    res.json({ approval: decideApproval(String(req.params.id), decision) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/coordinator/escalations/:id/resolve', coordinatorAuth, (req: Request, res: Response) => {
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    res.json({ escalation: resolveEscalation(String(req.params.id), note) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/coordinator/escalations/:id/decide', coordinatorAuth, (req: Request, res: Response) => {
  const decision = (req.body ?? {}).decision;
  if (decision !== 'accept' && decision !== 'decline') {
    res.status(400).json({ error: 'decision must be "accept" or "decline"' });
    return;
  }
  try {
    const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
    res.json({ escalation: decideEscalation(String(req.params.id), decision, note) });
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

app.post('/api/coordinator/outreach', coordinatorAuth, (_req: Request, res: Response) => {
  res.json(runOutreachSweep());
});

/** Rebuilds all demo data relative to today and ends open sessions. */
app.post('/api/demo/reset', coordinatorAuth, (_req: Request, res: Response) => {
  resetStore();
  clearAuditLog();
  sessions.clear();
  audit({ actor: 'system', action: 'demo:reset', summary: 'Demo data reset', outcome: 'ok' });
  const sweep = runOutreachSweep();
  res.json({ ok: true, sweep });
});

// ---------------------------------------------------------------------------
// Start
// ---------------------------------------------------------------------------

const PORT = Number(process.env.PORT ?? 3000);

if (process.env.OUTREACH_ON_START !== 'false') {
  const r = runOutreachSweep();
  console.log(`  Outreach sweep: ${r.remindersSent} reminder(s), ${r.missedDetected} missed visit(s), ${r.checkIns} check-in(s)`);
}
setInterval(() => runOutreachSweep(), 60 * 60 * 1000).unref();

// Bind to 0.0.0.0 so the server is reachable on Railway and other cloud hosts.
app.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Tendly — clinical trial retention agent`);
  console.log(`  Participant chat:   http://localhost:${PORT}`);
  console.log(`  Coordinator view:   http://localhost:${PORT}/coordinator`);
  console.log(`  Split-screen demo:  http://localhost:${PORT}/demo`);
  console.log(
    `  LLM backend: ${llmMode()} (${llmModelName()})${llmMode() === 'mock' ? ' - set GEMINI_API_KEY (free), GROQ_API_KEY or watsonx keys for live mode' : ''}\n`
  );
});
