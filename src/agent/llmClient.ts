/**
 * @file agent/llmClient.ts
 * LLM backends behind one interface: IBM watsonx, any OpenAI-compatible API
 * (Gemini via Google AI Studio, Groq, OpenAI...) and the scripted mock.
 *
 * Live clients are wrapped in ResilientLlmClient, which retries transient
 * failures and then falls back to the mock so the participant never sees a
 * dead end. OpenAI-compatible clients stream tokens when asked.
 */

import { Message, ToolCall } from '../types';
import { ToolDefinition } from './toolDefinitions';
import { MockLlmClient } from './mockLlm';

export type { ToolCall };
export { MockLlmClient, parseDate, friendlyDate } from './mockLlm';

export interface LlmResponse {
  content: string | null;
  toolCalls: ToolCall[];
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
  /** Which client produced this (set by ResilientLlmClient). */
  servedBy?: 'primary' | 'fallback';
  /** Primary attempts made (set by ResilientLlmClient). */
  attempts?: number;
  /** Why the fallback was used. */
  fallbackReason?: string;
}

/** Per-call options. */
export interface ChatOptions {
  /** Receives text deltas as they arrive (enables streaming). */
  onToken?: (text: string) => void;
  /** Called when already-streamed text must be discarded (e.g. on fallback). */
  onReset?: () => void;
}

/** Common interface for any LLM backend. */
export interface LlmClient {
  chat(messages: Message[], tools: ToolDefinition[], opts?: ChatOptions): Promise<LlmResponse>;
}

/** HTTP error from an LLM API, with the status for retry decisions. */
export class LlmHttpError extends Error {
  constructor(readonly status: number, body: string) {
    super(`LLM API ${status}: ${body.slice(0, 500)}`);
    this.name = 'LlmHttpError';
  }
}

// ---------------------------------------------------------------------------
// Watsonx LLM client (live)
// ---------------------------------------------------------------------------

/**
 * Live IBM watsonx.ai client using the @ibm-cloud/watsonx-ai SDK's chat API
 * with native tool calling. (Not streamed; the final reply arrives whole.)
 */
export class WatsonxLlmClient implements LlmClient {
  readonly modelId: string;
  private projectId: string;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private client: any;

  constructor() {
    this.projectId = process.env.WATSONX_PROJECT_ID ?? '';
    this.modelId = process.env.WATSONX_MODEL_ID ?? 'meta-llama/llama-3-3-70b-instruct';

    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { WatsonXAI } = require('@ibm-cloud/watsonx-ai');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { IamAuthenticator } = require('@ibm-cloud/watsonx-ai/authentication');
    this.client = WatsonXAI.newInstance({
      version: '2024-05-31',
      serviceUrl: process.env.WATSONX_URL ?? 'https://us-south.ml.cloud.ibm.com',
      authenticator: new IamAuthenticator({ apikey: process.env.WATSONX_API_KEY ?? '' }),
    });
  }

  /** Sends the conversation to watsonx and returns its reply or tool calls. */
  async chat(messages: Message[], tools: ToolDefinition[]): Promise<LlmResponse> {
    const response = await this.client.textChat({
      modelId: this.modelId,
      projectId: this.projectId,
      messages: toOpenAiMessages(messages),
      tools,
      toolChoiceOption: 'auto',
      maxTokens: 1024,
      temperature: 0.2,
    });
    return fromOpenAiChoice(response.result?.choices?.[0]);
  }
}

// ---------------------------------------------------------------------------
// OpenAI-compatible client (Gemini, Groq, OpenAI, OpenRouter, ...)
// ---------------------------------------------------------------------------

/** Converts internal history to the OpenAI chat-completions message format. */
function toOpenAiMessages(messages: Message[]): unknown[] {
  return messages.map((m) => {
    if (m.role === 'tool') {
      return { role: 'tool', tool_call_id: m.toolCallId ?? '', content: m.content };
    }
    if (m.role === 'assistant' && m.toolCalls?.length) {
      return {
        role: 'assistant',
        content: m.content || null,
        tool_calls: m.toolCalls.map((tc) => ({
          id: tc.id,
          type: 'function',
          function: tc.function,
          // Gemini thinking models reject follow-ups without their thought_signature.
          ...(tc.extraContent !== undefined ? { extra_content: tc.extraContent } : {}),
        })),
      };
    }
    return { role: m.role, content: m.content ?? '' };
  });
}

/** Normalises one OpenAI-style `choices[0]` into an LlmResponse. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function fromOpenAiChoice(choice: any): LlmResponse {
  const msg = choice?.message ?? {};
  const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (tc: any, i: number): ToolCall => ({
      id: tc.id || `call-${Date.now().toString(36)}-${i}`,
      type: 'function',
      function: {
        name: tc.function?.name ?? '',
        arguments:
          typeof tc.function?.arguments === 'string'
            ? tc.function.arguments || '{}'
            : JSON.stringify(tc.function?.arguments ?? {}),
      },
      ...(tc.extra_content !== undefined ? { extraContent: tc.extra_content } : {}),
    })
  );
  return {
    content: msg.content ?? null,
    toolCalls,
    finishReason: toolCalls.length ? 'tool_calls' : choice?.finish_reason === 'length' ? 'length' : 'stop',
  };
}

/**
 * Reads an OpenAI-style server-sent-events stream, forwarding text deltas and
 * assembling tool calls (which arrive in fragments keyed by index).
 */
export async function readChatStream(
  body: ReadableStream<Uint8Array>,
  onToken: (text: string) => void
): Promise<LlmResponse> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let content = '';
  let finish: string | undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const calls: any[] = [];

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const handle = (j: any) => {
    const choice = j.choices?.[0];
    const delta = choice?.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      content += delta.content;
      onToken(delta.content);
    }
    for (const tc of delta.tool_calls ?? []) {
      let i = typeof tc.index === 'number' ? tc.index : calls.length;
      if (tc.id && calls[i]?.id && calls[i].id !== tc.id) i = calls.length;
      calls[i] ??= { id: '', type: 'function', function: { name: '', arguments: '' } };
      if (tc.id) calls[i].id = tc.id;
      if (tc.function?.name) calls[i].function.name += tc.function.name;
      if (tc.function?.arguments !== undefined) {
        calls[i].function.arguments +=
          typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
      }
      if (tc.extra_content !== undefined) calls[i].extra_content = tc.extra_content;
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
  };

  for (;;) {
    const { value, done } = await reader.read();
    if (value) buffer += decoder.decode(value, { stream: true });
    const lines = buffer.split(/\r?\n/);
    buffer = done ? '' : lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith('data:')) continue;
      const payload = trimmed.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      try {
        handle(JSON.parse(payload));
      } catch {
        /* ignore keep-alives and partial lines */
      }
    }
    if (done) break;
  }
  return fromOpenAiChoice({ message: { content: content || null, tool_calls: calls.filter(Boolean) }, finish_reason: finish });
}

const DEFAULT_OPENAI_BASE_URL = 'https://api.groq.com/openai/v1';
const DEFAULT_OPENAI_MODEL = 'openai/gpt-oss-120b';

/** Google AI Studio's OpenAI-compatibility endpoint. */
const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/openai';
/** Google alias for the current Flash-Lite model: fast and reliable on the free tier. */
const DEFAULT_GEMINI_MODEL = 'gemini-flash-lite-latest';

export interface OpenAiCompatibleConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

/** Gemini via Google AI Studio (GEMINI_API_KEY, optional GEMINI_MODEL). */
export function geminiConfig(): OpenAiCompatibleConfig {
  return {
    baseUrl: GEMINI_BASE_URL,
    apiKey: process.env.GEMINI_API_KEY ?? '',
    model: process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL,
  };
}

/** Generic OpenAI-compatible provider (defaults to Groq). */
export function openAiConfig(): OpenAiCompatibleConfig {
  return {
    baseUrl: process.env.OPENAI_BASE_URL ?? DEFAULT_OPENAI_BASE_URL,
    apiKey: process.env.OPENAI_API_KEY ?? process.env.GROQ_API_KEY ?? '',
    model: process.env.OPENAI_MODEL ?? DEFAULT_OPENAI_MODEL,
  };
}

/**
 * Calls any OpenAI-compatible /chat/completions endpoint with native tool
 * calling, optionally streamed.
 */
export class OpenAiCompatibleLlmClient implements LlmClient {
  readonly model: string;
  private baseUrl: string;
  private apiKey: string;
  private timeoutMs = Number(process.env.LLM_TIMEOUT_MS ?? 25_000);

  constructor(config: OpenAiCompatibleConfig = openAiConfig()) {
    this.model = config.model;
    this.baseUrl = config.baseUrl.replace(/\/+$/, '');
    this.apiKey = config.apiKey;
  }

  private async post(body: Record<string, unknown>): Promise<Response> {
    const res = await fetch(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({ model: this.model, ...body }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new LlmHttpError(res.status, await res.text().catch(() => ''));
    return res;
  }

  /** Sends the conversation; streams text through opts.onToken when given. */
  async chat(messages: Message[], tools: ToolDefinition[], opts?: ChatOptions): Promise<LlmResponse> {
    const stream = !!opts?.onToken;
    const res = await this.post({
      messages: toOpenAiMessages(messages),
      tools,
      tool_choice: 'auto',
      temperature: 0.2,
      max_tokens: 1024,
      ...(stream ? { stream: true } : {}),
    });
    if (stream && res.body) return readChatStream(res.body, opts!.onToken!);
    const data = (await res.json()) as { choices?: unknown[] };
    return fromOpenAiChoice(data.choices?.[0]);
  }

  /** One-shot multimodal prompt (text + image data URL); returns the text reply. */
  async describeImage(prompt: string, imageDataUrl: string): Promise<string> {
    const res = await this.post({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: imageDataUrl } },
          ],
        },
      ],
      temperature: 0,
      max_tokens: 400,
    });
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    return data.choices?.[0]?.message?.content ?? '';
  }
}

// ---------------------------------------------------------------------------
// Resilience: retry, then fall back to the scripted assistant
// ---------------------------------------------------------------------------

/** Transient failures worth retrying: rate limits, overload, network. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof LlmHttpError) return err.status === 429 || err.status >= 500;
  const name = (err as { name?: string })?.name ?? '';
  return name === 'TypeError' || /ECONNRESET|fetch failed/i.test(String((err as Error)?.message ?? ''));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface ResilienceOptions {
  /** Extra attempts for retryable errors. */
  retries: number;
  /** Base backoff in ms (multiplied by the attempt number). */
  backoffMs: number;
  /** After a failure, skip the primary for this long (circuit breaker). */
  cooldownMs: number;
}

/**
 * Wraps a live client: retries transient errors, then answers with the
 * fallback. After a failure the primary is skipped for a cool-down period so
 * participants aren't left waiting on repeated timeouts.
 */
export class ResilientLlmClient implements LlmClient {
  private downUntil = 0;

  constructor(
    private primary: LlmClient,
    private fallback: LlmClient | null,
    private opts: ResilienceOptions = { retries: 2, backoffMs: 700, cooldownMs: 60_000 }
  ) {}

  /** Tries the primary (with retries), then the fallback. */
  async chat(messages: Message[], tools: ToolDefinition[], opts?: ChatOptions): Promise<LlmResponse> {
    let lastErr: unknown;
    let attempts = 0;
    let emitted = false;
    const wrapped: ChatOptions | undefined = opts?.onToken
      ? { onToken: (t) => { emitted = true; opts.onToken!(t); }, onReset: opts.onReset }
      : undefined;

    if (Date.now() >= this.downUntil) {
      for (;;) {
        attempts++;
        try {
          const r = await this.primary.chat(messages, tools, wrapped);
          return { ...r, servedBy: 'primary', attempts };
        } catch (err) {
          lastErr = err;
          if (emitted || !isRetryable(err) || attempts > this.opts.retries) break;
          await sleep(this.opts.backoffMs * attempts);
        }
      }
      this.downUntil = Date.now() + this.opts.cooldownMs;
    } else {
      lastErr = new Error('live AI is cooling down after a recent failure');
    }

    if (!this.fallback) throw lastErr;
    if (emitted) opts?.onReset?.();
    const reason = lastErr instanceof Error ? lastErr.message : String(lastErr);
    console.error('[llm] primary failed, using fallback:', reason.slice(0, 200));
    const r = await this.fallback.chat(messages, tools, opts);
    return { ...r, servedBy: 'fallback', attempts, fallbackReason: reason.slice(0, 200) };
  }
}

// ---------------------------------------------------------------------------
// Factory
// ---------------------------------------------------------------------------

export type LlmMode = 'watsonx' | 'gemini' | 'openai' | 'mock';

/**
 * Which backend createLlmClient() will use, based on env:
 * MOCK_LLM=true → mock; watsonx keys → watsonx; GEMINI_API_KEY → gemini;
 * OpenAI-compatible key → openai; otherwise mock.
 */
export function llmMode(): LlmMode {
  if (process.env.MOCK_LLM === 'true') return 'mock';
  if (process.env.WATSONX_API_KEY && process.env.WATSONX_PROJECT_ID) return 'watsonx';
  if (process.env.GEMINI_API_KEY) return 'gemini';
  if (process.env.OPENAI_API_KEY || process.env.GROQ_API_KEY) return 'openai';
  return 'mock';
}

/** Human-readable model name for the active backend. */
export function llmModelName(): string {
  switch (llmMode()) {
    case 'watsonx':
      return process.env.WATSONX_MODEL_ID ?? 'meta-llama/llama-3-3-70b-instruct';
    case 'gemini':
      return geminiConfig().model;
    case 'openai':
      return openAiConfig().model;
    default:
      return 'scripted-mock';
  }
}

/** The raw live client for the configured backend, or null in mock mode. */
export function createPrimaryClient(): LlmClient | null {
  switch (llmMode()) {
    case 'watsonx':
      return new WatsonxLlmClient();
    case 'gemini':
      return new OpenAiCompatibleLlmClient(geminiConfig());
    case 'openai':
      return new OpenAiCompatibleLlmClient(openAiConfig());
    default:
      return null;
  }
}

/**
 * Returns the client for the configured backend. Live clients fall back to
 * the scripted mock on failure unless LLM_FALLBACK=false.
 */
export function createLlmClient(): LlmClient {
  const primary = createPrimaryClient();
  if (!primary) return new MockLlmClient();
  return new ResilientLlmClient(primary, process.env.LLM_FALLBACK === 'false' ? null : new MockLlmClient());
}
