/**
 * @file agent/llmClient.test.ts
 * Unit tests for streaming, retry/fallback and backend selection.
 */

import { readChatStream, ResilientLlmClient, LlmHttpError, LlmClient, LlmResponse, isRetryable, llmMode } from './llmClient';

/** Builds a ReadableStream from SSE lines, split awkwardly to test buffering. */
function sse(events: unknown[]): ReadableStream<Uint8Array> {
  const text = events.map((e) => `data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`).join('');
  const enc = new TextEncoder();
  const chunks = [text.slice(0, 17), text.slice(17, 60), text.slice(60)];
  return new ReadableStream({
    start(c) {
      chunks.forEach((ch) => c.enqueue(enc.encode(ch)));
      c.close();
    },
  });
}

describe('readChatStream', () => {
  it('forwards text deltas and returns the full content', async () => {
    const tokens: string[] = [];
    const r = await readChatStream(
      sse([{ choices: [{ delta: { content: 'Hello ' } }] }, { choices: [{ delta: { content: 'Maria.' }, finish_reason: 'stop' }] }, '[DONE]']),
      (t) => tokens.push(t)
    );
    expect(tokens.join('')).toBe('Hello Maria.');
    expect(r).toMatchObject({ content: 'Hello Maria.', finishReason: 'stop', toolCalls: [] });
  });

  it('assembles fragmented tool calls and keeps Gemini thought signatures', async () => {
    const r = await readChatStream(
      sse([
        { choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'checkVisitWindow', arguments: '{"proposed' } }] } }] },
        { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'Date":"2026-11-23"}' }, extra_content: { google: { thought_signature: 's' } } }] } }] },
        { choices: [{ delta: {}, finish_reason: 'tool_calls' }] },
      ]),
      () => undefined
    );
    expect(r.finishReason).toBe('tool_calls');
    expect(r.toolCalls[0]).toMatchObject({
      id: 'c1',
      function: { name: 'checkVisitWindow', arguments: '{"proposedDate":"2026-11-23"}' },
      extraContent: { google: { thought_signature: 's' } },
    });
  });
});

const ok: LlmResponse = { content: 'live', toolCalls: [], finishReason: 'stop' };
const backup: LlmClient = { chat: async () => ({ content: 'backup', toolCalls: [], finishReason: 'stop' }) };
const fast = { retries: 2, backoffMs: 1, cooldownMs: 60_000 };

describe('ResilientLlmClient', () => {
  it('retries a rate-limit error and then succeeds on the primary', async () => {
    let n = 0;
    const primary: LlmClient = { chat: async () => { if (n++ === 0) throw new LlmHttpError(429, 'slow down'); return ok; } };
    const r = await new ResilientLlmClient(primary, backup, fast).chat([], []);
    expect(r).toMatchObject({ content: 'live', servedBy: 'primary', attempts: 2 });
  });

  it('falls back immediately on a non-retryable error, then skips the primary while cooling down', async () => {
    const primary = { chat: jest.fn(async () => { throw new LlmHttpError(400, 'bad request'); }) };
    const client = new ResilientLlmClient(primary, backup, fast);
    const r1 = await client.chat([], []);
    expect(r1).toMatchObject({ content: 'backup', servedBy: 'fallback', attempts: 1 });
    const r2 = await client.chat([], []);
    expect(r2.servedBy).toBe('fallback');
    expect(primary.chat).toHaveBeenCalledTimes(1);
  });

  it('throws when there is no fallback', async () => {
    const primary: LlmClient = { chat: async () => { throw new LlmHttpError(503, 'down'); } };
    await expect(new ResilientLlmClient(primary, null, fast).chat([], [])).rejects.toThrow('503');
  });

  it('asks the UI to discard partial text before the fallback streams', async () => {
    const primary: LlmClient = { chat: async (_m, _t, o) => { o?.onToken?.('Half a sen'); throw new Error('ECONNRESET'); } };
    const onReset = jest.fn();
    await new ResilientLlmClient(primary, backup, fast).chat([], [], { onToken: () => undefined, onReset });
    expect(onReset).toHaveBeenCalled();
  });
});

describe('isRetryable / llmMode', () => {
  it('retries 429 and 5xx only', () => {
    expect(isRetryable(new LlmHttpError(429, ''))).toBe(true);
    expect(isRetryable(new LlmHttpError(503, ''))).toBe(true);
    expect(isRetryable(new LlmHttpError(401, ''))).toBe(false);
  });

  it('prefers watsonx, then Gemini, then OpenAI-compatible, else mock', () => {
    const saved = { ...process.env };
    try {
      for (const k of ['MOCK_LLM', 'WATSONX_API_KEY', 'WATSONX_PROJECT_ID', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'GROQ_API_KEY']) delete process.env[k];
      expect(llmMode()).toBe('mock');
      process.env.GROQ_API_KEY = 'x';
      expect(llmMode()).toBe('openai');
      process.env.GEMINI_API_KEY = 'x';
      expect(llmMode()).toBe('gemini');
      process.env.MOCK_LLM = 'true';
      expect(llmMode()).toBe('mock');
    } finally {
      process.env = saved;
    }
  });
});
