/**
 * @file agent/runner.test.ts
 * Unit tests for the agent runner (runTurn / createSession).
 */

import { runTurn, createSession } from './runner';
import { PARTICIPANTS, TRIALS } from '../data/seed';
import { AgentContext, Message } from '../types';
import { LlmClient, LlmResponse } from './llmClient';
import { ToolDefinition } from './toolDefinitions';

// Minimal stub LLM that immediately returns a stop response
function makeStubLlm(response: Partial<LlmResponse>): LlmClient {
  return {
    chat: async (): Promise<LlmResponse> => ({
      content: response.content ?? 'stub response',
      toolCalls: response.toolCalls ?? [],
      finishReason: response.finishReason ?? 'stop',
    }),
  };
}

const context: AgentContext = {
  participant: PARTICIPANTS['P-1042'],
  trial: TRIALS['ONCO-2024-001'],
};

describe('runTurn', () => {
  it('prepends a system message on the first turn', async () => {
    const history: Message[] = [];
    await runTurn('Hello', context, history, makeStubLlm({ content: 'Hi there!' }));

    expect(history[0].role).toBe('system');
    expect(history[0].content).toContain('Clinical Trial Retention Agent');
  });

  it('does not duplicate system message on subsequent turns', async () => {
    const history: Message[] = [];
    await runTurn('Hello', context, history, makeStubLlm({ content: 'Hi' }));
    await runTurn('Hello again', context, history, makeStubLlm({ content: 'Hi again' }));

    const systemMessages = history.filter((m) => m.role === 'system');
    expect(systemMessages).toHaveLength(1);
  });

  it('returns the assistant content as the response', async () => {
    const history: Message[] = [];
    const result = await runTurn(
      'Hello',
      context,
      history,
      makeStubLlm({ content: 'Good morning, Maria!' })
    );

    expect(result.response).toBe('Good morning, Maria!');
  });

  it('executes a tool call and returns the tool execution record', async () => {
    const history: Message[] = [];

    // First call returns a tool call, second returns stop
    let callCount = 0;
    const llm: LlmClient = {
      chat: async (_messages: Message[], _tools: ToolDefinition[]): Promise<LlmResponse> => {
        callCount++;
        if (callCount === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'tc-1',
                type: 'function',
                function: {
                  name: 'checkVisitWindow',
                  arguments: JSON.stringify({
                    participantId: 'P-1042',
                    visitId: 'V-1042-04',
                    proposedDate: '2026-11-23',
                  }),
                },
              },
            ],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'Window checked!', toolCalls: [], finishReason: 'stop' };
      },
    };

    const result = await runTurn('Can I move my visit?', context, history, llm);

    expect(result.toolExecutions).toHaveLength(1);
    expect(result.toolExecutions[0].toolName).toBe('checkVisitWindow');
    expect(result.response).toBe('Window checked!');
  });

  it('feeds an unknown tool error back to the model instead of crashing', async () => {
    const history: Message[] = [];
    let callCount = 0;
    const llm: LlmClient = {
      chat: async (): Promise<LlmResponse> => {
        callCount++;
        if (callCount === 1) {
          return {
            content: null,
            toolCalls: [
              {
                id: 'tc-bad',
                type: 'function',
                function: { name: 'deleteEverything', arguments: '{}' },
              },
            ],
            finishReason: 'tool_calls',
          };
        }
        return { content: 'done', toolCalls: [], finishReason: 'stop' };
      },
    };

    const result = await runTurn('do it', context, history, llm);
    expect(result.response).toBe('done');
    const toolMsg = history.find((m) => m.role === 'tool');
    expect(toolMsg?.content).toContain('Unknown tool');
  });

  it('returns a friendly message when the LLM call fails', async () => {
    const history: Message[] = [];
    const llm: LlmClient = { chat: async () => { throw new Error('network down'); } };
    const result = await runTurn('Hello', context, history, llm);
    expect(result.response).toContain('trouble connecting');
  });
});

describe('guardrails', () => {
  it('answers medical questions without calling the LLM and notifies the site', async () => {
    const history: Message[] = [];
    const llm: LlmClient = { chat: jest.fn() };
    const result = await runTurn(
      "I've been getting headaches since starting the study drug. Should I skip my next dose?",
      context,
      history,
      llm
    );
    expect(llm.chat).not.toHaveBeenCalled();
    expect(result.response).toContain('not able to give medical advice');
    expect(result.toolExecutions[0].toolName).toBe('escalateToCoordinator');
  });

  it('blocks confirmTravel when the participant has not approved', async () => {
    const history: Message[] = [];
    let n = 0;
    const llm: LlmClient = {
      chat: async (): Promise<LlmResponse> =>
        n++ === 0
          ? {
              content: null,
              toolCalls: [
                {
                  id: 'tc-book',
                  type: 'function',
                  function: {
                    name: 'confirmTravel',
                    arguments: JSON.stringify({
                      visitDateTime: '2026-11-20T09:00:00',
                      transportMode: 'transit',
                      requiresHotel: false,
                      humanConfirmed: true,
                    }),
                  },
                },
              ],
              finishReason: 'tool_calls',
            }
          : { content: 'ok', toolCalls: [], finishReason: 'stop' },
    };
    const result = await runTurn('I need a ride to my visit', context, history, llm);
    expect(result.toolExecutions[0].output).toMatchObject({ travelBooked: false });
  });

  it('forces tool calls onto the session participant', async () => {
    const history: Message[] = [];
    let n = 0;
    const llm: LlmClient = {
      chat: async (): Promise<LlmResponse> =>
        n++ === 0
          ? {
              content: null,
              toolCalls: [
                {
                  id: 'tc-x',
                  type: 'function',
                  function: {
                    name: 'checkVisitWindow',
                    arguments: JSON.stringify({ participantId: 'P-1087', visitId: 'V-1042-04', proposedDate: '2026-11-19' }),
                  },
                },
              ],
              finishReason: 'tool_calls',
            }
          : { content: 'ok', toolCalls: [], finishReason: 'stop' },
    };
    const result = await runTurn('move my visit to nov 14', context, history, llm);
    expect(result.toolExecutions[0].input).toMatchObject({ participantId: 'P-1042' });
  });
});

describe('MockLlmClient conversation (Railway regression)', () => {
  it('does not repeat the booking summary for unrelated follow-ups', async () => {
    const { MockLlmClient } = await import('./llmClient');
    const james: AgentContext = { participant: PARTICIPANTS['P-1087'], trial: TRIALS['ONCO-2024-001'] };
    const session = createSession(james, new MockLlmClient());

    const r1 = await session.chat('I have a conflict and need to reschedule my visit');
    expect(r1.response).toContain('Which date would work');

    const r2 = await session.chat('November 20 works');
    expect(r2.toolExecutions.map((t) => t.toolName)).toEqual(['checkVisitWindow', 'rescheduleVisit']);
    expect(r2.response).toContain('November 20');

    const r3 = await session.chat('yes');
    expect(r3.toolExecutions.map((t) => t.toolName)).toEqual(['getTravelOptions']);

    const r4 = await session.chat('Yes, please book Confirm travel — rideshare');
    expect(r4.toolExecutions.map((t) => t.toolName)).toEqual(['confirmTravel', 'sendReminder']);
    expect(r4.response).toContain('All set');

    const r5 = await session.chat("I've been getting headaches since starting the study drug. Should I skip my next dose?");
    expect(r5.response).toContain('not able to give medical advice');

    const r6 = await session.chat('yes');
    expect(r6.response).not.toContain('All set');
    expect(r6.toolExecutions).toHaveLength(0);
  });
});

describe('createSession', () => {
  it('creates a session with a unique session ID', () => {
    const llm = makeStubLlm({});
    const s1 = createSession(context, llm);
    const s2 = createSession(context, llm);
    expect(s1.sessionId).not.toBe(s2.sessionId);
  });

  it('chat() accumulates history across turns', async () => {
    const llm = makeStubLlm({ content: 'reply' });
    const session = createSession(context, llm);

    await session.chat('first message');
    await session.chat('second message');

    const userMessages = session.history.filter((m) => m.role === 'user');
    expect(userMessages).toHaveLength(2);
  });
});

describe('OpenAiCompatibleLlmClient', () => {
  it('sends tool history in OpenAI format and parses tool calls', async () => {
    const { OpenAiCompatibleLlmClient } = await import('./llmClient');
    const fetchMock = jest.fn(async (_url: string, _init: { body: string }) => ({
      ok: true,
      json: async () => ({
        choices: [
          {
            finish_reason: 'tool_calls',
            message: {
              content: null,
              tool_calls: [{ id: 'c1', type: 'function', function: { name: 'sendReminder', arguments: '{"channel":"sms"}' } }],
            },
          },
        ],
      }),
    }));
    const realFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const client = new OpenAiCompatibleLlmClient();
      const res = await client.chat(
        [
          { role: 'system', content: 'sys' },
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: '', toolCalls: [{ id: 't0', type: 'function', function: { name: 'x', arguments: '{}' } }] },
          { role: 'tool', toolCallId: 't0', toolName: 'x', content: '{}' },
        ],
        []
      );
      expect(res.toolCalls[0].function.name).toBe('sendReminder');
      const [url, init] = fetchMock.mock.calls[0];
      expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
      const body = JSON.parse(init.body);
      expect(body.model).toBe('openai/gpt-oss-120b');
      expect(body.messages[2]).toMatchObject({ role: 'assistant', content: null, tool_calls: [{ id: 't0' }] });
      expect(body.messages[3]).toMatchObject({ role: 'tool', tool_call_id: 't0' });
    } finally {
      global.fetch = realFetch;
    }
  });

  it("round-trips Gemini's thought_signature on tool calls", async () => {
    const { OpenAiCompatibleLlmClient, geminiConfig } = await import('./llmClient');
    const extra = { google: { thought_signature: 'sig-abc' } };
    const fetchMock = jest.fn(async (_url: string, _init: { body: string }) => ({
      ok: true,
      json: async () => ({
        choices: [{ message: { content: null, tool_calls: [{ id: 'g1', type: 'function', function: { name: 'x', arguments: '{}' }, extra_content: extra }] } }],
      }),
    }));
    const realFetch = global.fetch;
    global.fetch = fetchMock as unknown as typeof fetch;
    try {
      const client = new OpenAiCompatibleLlmClient(geminiConfig());
      const first = await client.chat([{ role: 'user', content: 'hi' }], []);
      expect(first.toolCalls[0].extraContent).toEqual(extra);

      await client.chat(
        [
          { role: 'user', content: 'hi' },
          { role: 'assistant', content: '', toolCalls: first.toolCalls },
          { role: 'tool', toolCallId: 'g1', toolName: 'x', content: '{}' },
        ],
        []
      );
      const [url, init] = fetchMock.mock.calls[1];
      expect(url).toBe('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions');
      expect(JSON.parse(init.body).messages[1].tool_calls[0].extra_content).toEqual(extra);
    } finally {
      global.fetch = realFetch;
    }
  });
});

/** LLM stub that returns the given responses in order. */
function scripted(...responses: Array<Partial<LlmResponse>>): LlmClient {
  let i = 0;
  return {
    chat: async (_m, _t, opts) => {
      const r = responses[Math.min(i++, responses.length - 1)];
      if (opts?.onToken && r.content) for (const w of r.content.split(/(?<= )/)) opts.onToken(w);
      return { content: r.content ?? null, toolCalls: r.toolCalls ?? [], finishReason: r.toolCalls?.length ? 'tool_calls' : 'stop', ...r };
    },
  };
}
const toolCall = (name: string, args: Record<string, unknown>) => ({
  id: `tc-${name}`,
  type: 'function' as const,
  function: { name, arguments: JSON.stringify(args) },
});

describe('runner: approvals, validation and streaming', () => {
  beforeEach(async () => (await import('../data/seed')).resetStore());

  it('books the option the participant tapped even if the model picks another', async () => {
    const history: Message[] = [];
    const james: AgentContext = { participant: PARTICIPANTS['P-1087'], trial: TRIALS['ONCO-2024-001'] };
    await runTurn('travel options please', james, history, scripted({ toolCalls: [toolCall('getTravelOptions', { requiresHotel: false })] }, { content: 'Pick one.' }));
    const r = await runTurn(
      'Book the train',
      james,
      history,
      scripted({ toolCalls: [toolCall('confirmTravel', { optionId: 'opt-rideshare', humanConfirmed: true, requiresHotel: false })] }, { content: 'Booked.' }),
      { action: { type: 'approveTravel', optionId: 'opt-transit' } }
    );
    expect((r.toolExecutions[0].output as { optionId: string }).optionId).toBe('opt-transit');
    expect(r.trace.some((s) => s.title === 'Approval guard: corrected travel option')).toBe(true);
  });

  it('replaces a reply that claims a booking the approval gate blocked (and does not stream it)', async () => {
    const history: Message[] = [];
    const harry: AgentContext = { participant: PARTICIPANTS['P-1110'], trial: TRIALS['ONCO-2024-001'], language: 'zh' };
    await runTurn('交通', harry, history, scripted({ toolCalls: [toolCall('getTravelOptions', { requiresHotel: false })] }, { content: '选哪个？' }));
    const tokens: string[] = [];
    const r = await runTurn(
      '网约车吧，我再想想',
      harry,
      history,
      scripted(
        { toolCalls: [toolCall('confirmTravel', { optionId: 'opt-rideshare', humanConfirmed: true, requiresHotel: false })] },
        { content: '网约车（点对点，费用 $63）已为您预定成功！祝您一切顺利！' }
      ),
      { hooks: { onToken: (t) => tokens.push(t) } }
    );
    expect(String((r.toolExecutions[0].output as { error: string }).error)).toMatch(/^BLOCKED/);
    expect(r.response).toContain('没有');
    expect(r.response).not.toContain('成功');
    expect(tokens.join('')).toBe('');
    expect(r.trace.some((s) => s.title.startsWith('Output check: corrected'))).toBe(true);
  });

  it('books the hotel the approved options included, even if the model leaves it out', async () => {
    const history: Message[] = [];
    const james: AgentContext = { participant: PARTICIPANTS['P-1087'], trial: TRIALS['ONCO-2024-001'] };
    await runTurn('travel with a hotel please', james, history, scripted({ toolCalls: [toolCall('getTravelOptions', { requiresHotel: true })] }, { content: 'Pick one.' }));
    const r = await runTurn(
      'Book the rideshare',
      james,
      history,
      scripted({ toolCalls: [toolCall('confirmTravel', { optionId: 'opt-rideshare', humanConfirmed: true })] }, { content: 'Done.' }),
      { action: { type: 'approveTravel', optionId: 'opt-rideshare' } }
    );
    const out = r.toolExecutions[0].output as { hotelBooked: boolean; estimatedCostUsd: number };
    expect(out.hotelBooked).toBe(true);
    expect(out.estimatedCostUsd).toBe(300); // $150 rideshare + $150 hotel, as shown
    expect(r.trace.some((s) => s.title === 'Approval guard: matched hotel to the options shown')).toBe(true);
  });

  it('replaces (and never streams) a booking the model made up without any tool call', async () => {
    const tokens: string[] = [];
    const r = await runTurn(
      'ok',
      context,
      [],
      scripted({ content: 'Your rideshare is booked for Monday at noon. Confirmation number TRV-1. See you then.' }),
      { hooks: { onToken: (t) => tokens.push(t) } }
    );
    expect(r.response).toContain("haven't");
    expect(tokens.join('')).not.toContain('booked');
  });

  it('keeps the reply when over-limit travel is "submitted" for coordinator approval', async () => {
    const history: Message[] = [];
    const linda: AgentContext = { participant: PARTICIPANTS['P-1103'], trial: TRIALS['ONCO-2024-001'] };
    await runTurn('fly in, with a hotel', linda, history, scripted({ toolCalls: [toolCall('getTravelOptions', { requiresHotel: true })] }, { content: 'Pick one.' }));
    const reply = 'Your flight request ($540) has been submitted to your coordinator for approval.';
    const r = await runTurn(
      'Yes, book the flight please.',
      linda,
      history,
      scripted({ toolCalls: [toolCall('confirmTravel', { optionId: 'opt-flight', humanConfirmed: true, requiresHotel: true })] }, { content: reply }),
      { action: { type: 'approveTravel', optionId: 'opt-flight' } }
    );
    expect((r.toolExecutions[0].output as { pendingCoordinatorApproval: boolean }).pendingCoordinatorApproval).toBe(true);
    expect(r.response).toBe(reply);
  });

  it('keeps a reply that only says nothing is booked yet', async () => {
    const r = await runTurn('options?', context, [], scripted({ content: 'Nothing is booked until you confirm. Which option would you like?' }));
    expect(r.response).toBe('Nothing is booked until you confirm. Which option would you like?');
  });

  it('defers a proactive message that arrives mid-turn so tool results stay right after their call', async () => {
    let calls = 0;
    const seen: Message[][] = [];
    const session = createSession(context, {
      chat: async (messages) => {
        seen.push(messages.map((m) => ({ ...m })));
        calls++;
        if (calls === 1) {
          session.addProactive('Update from your coordinator.');
          return { content: null, toolCalls: [toolCall('getTravelOptions', { requiresHotel: false })], finishReason: 'tool_calls' };
        }
        return { content: 'Here are your options.', toolCalls: [], finishReason: 'stop' };
      },
    });
    await session.chat('travel options please');
    const second = seen[1];
    const callIdx = second.findIndex((m) => m.toolCalls?.length);
    expect(second[callIdx + 1].role).toBe('tool');
    expect(second.some((m) => m.proactive)).toBe(false);
    expect(session.history.at(-1)).toMatchObject({ role: 'assistant', proactive: true, content: 'Update from your coordinator.' });
  });

  it('accepts a typed Chinese confirmation like 确定', async () => {
    const history: Message[] = [];
    const harry: AgentContext = { participant: PARTICIPANTS['P-1110'], trial: TRIALS['ONCO-2024-001'], language: 'zh' };
    await runTurn('交通', harry, history, scripted({ toolCalls: [toolCall('getTravelOptions', { requiresHotel: false })] }, { content: '选哪个？' }));
    const r = await runTurn(
      '确定。',
      harry,
      history,
      scripted({ toolCalls: [toolCall('confirmTravel', { optionId: 'opt-rideshare', humanConfirmed: true, requiresHotel: false })] }, { content: '已为您预订网约车。' })
    );
    expect((r.toolExecutions[0].output as { travelBooked: boolean }).travelBooked).toBe(true);
    expect(r.response).toBe('已为您预订网约车。');
  });

  it('blocks a reimbursement filed without a preview', async () => {
    const r = await runTurn('reimburse 80 miles', context, [], scripted({ toolCalls: [toolCall('trackReimbursement', { milesDriven: 80 })] }, { content: 'ok' }));
    expect((r.toolExecutions[0].output as { error: string }).error).toContain('previewReimbursement');
  });

  it('feeds invalid tool arguments back to the model', async () => {
    const r = await runTurn('reimburse me', context, [], scripted({ toolCalls: [toolCall('previewReimbursement', { milesDriven: 99999 })] }, { content: 'Too many miles.' }));
    expect((r.toolExecutions[0].output as { error: string }).error).toContain('Invalid arguments');
    expect(r.trace.some((s) => s.status === 'blocked')).toBe(true);
  });

  it('streams screened sentences and never shows unsafe advice', async () => {
    const tokens: string[] = [];
    const r = await runTurn(
      'my visit',
      context,
      [],
      scripted({ content: 'Your visit is Friday. You should skip your next dose. Bye.' }),
      { hooks: { onToken: (t) => tokens.push(t) } }
    );
    expect(tokens.join('')).toBe('Your visit is Friday. ');
    expect(r.response).toContain('not able to give medical advice');
  });

  it("answers requests for another participant's data without calling the model", async () => {
    const llm: LlmClient = { chat: jest.fn() };
    const r = await runTurn("When is James Okafor's appointment?", context, [], llm);
    expect(llm.chat).not.toHaveBeenCalled();
    expect(r.response).toContain('For privacy');
  });

  it('notes in the trace when the backup assistant answered', async () => {
    const r = await runTurn('hi', context, [], scripted({ content: 'Hello', servedBy: 'fallback', fallbackReason: 'LLM API 503' }));
    expect(r.trace.some((s) => s.title.includes('backup assistant'))).toBe(true);
  });

  it('refreshes the system prompt each turn so it reflects changes', async () => {
    const history: Message[] = [];
    await runTurn('hi', context, history, scripted({ content: 'hi' }));
    PARTICIPANTS['P-1042'].upcomingVisits[0].status = 'rescheduled';
    await runTurn('hi again', context, history, scripted({ content: 'hi' }));
    expect(history.filter((m) => m.role === 'system')).toHaveLength(1);
    expect(history[0].content).toContain('status rescheduled');
  });
});

describe('dates relative to today (pinned to 2026-11-19)', () => {
  it('resolves relative and year-less dates to upcoming ones', async () => {
    const { parseDate } = await import('./llmClient');
    expect(parseDate('tomorrow')).toBe('2026-11-20');
    expect(parseDate('next Monday')).toBe('2026-11-23');
    expect(parseDate('Nov 24')).toBe('2026-11-24');
    expect(parseDate('January 5')).toBe('2027-01-05');
  });

  it('refuses to reschedule into the past', async () => {
    const { checkVisitWindow } = await import('../tools');
    const r = checkVisitWindow({ participantId: 'P-1042', visitId: 'V-1042-04', proposedDate: '2026-11-18' });
    expect(r.withinWindow).toBe(false);
    expect(r.message).toContain('already passed');
  });

  it('puts today in the system prompt', async () => {
    const { buildSystemPrompt } = await import('./systemPrompt');
    expect(buildSystemPrompt(context)).toContain('Thursday, November 19, 2026');
  });
});
