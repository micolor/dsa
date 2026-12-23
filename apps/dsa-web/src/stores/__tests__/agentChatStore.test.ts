import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mapChatSessionMessageToMessage, useAgentChatStore } from '../agentChatStore';

vi.mock('../../api/agent', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../api/agent')>();
  return {
    ...actual,
    agentApi: {
      getChatSessions: vi.fn(async () => []),
      getChatSessionMessages: vi.fn(async (sessionId: string) => ({
        session_id: sessionId,
        messages: [],
        session_state: { selected_skill_ids: [] },
      })),
      chatStream: vi.fn(),
      cancelChatStream: vi.fn(),
    },
  };
});

const { agentApi } = await import('../../api/agent');
const encoder = new TextEncoder();

function createStreamResponse(lines: string[]) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(lines.join('\n')));
        controller.close();
      },
    }),
    {
      status: 200,
      headers: { 'Content-Type': 'text/event-stream' },
    },
  );
}

function accepted(
  requestId: string,
  sessionId = 'session-test',
  backend: 'litellm' | 'codex_app_server' = 'litellm',
  userMessageId?: number | string,
) {
  return `data: ${JSON.stringify({
    type: 'accepted',
    backend,
    request_id: requestId,
    session_id: sessionId,
    ...(userMessageId !== undefined ? { user_message_id: userMessageId } : {}),
  })}`;
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  useAgentChatStore.setState({
    messages: [],
    selectedSkillIds: null,
    loading: false,
    progressSteps: [],
    sessionId: 'session-test',
    sessions: [],
    sessionsQuery: '',
    sessionsLoading: false,
    sessionStockContexts: {},
    sessionSeenAt: {},
    chatError: null,
    currentRoute: '/chat',
    completionBadge: false,
    hasInitialLoad: true,
    abortController: null,
    activeRequestId: null,
    serverCancellation: false,
    stopping: false,
    terminalStatus: null,
    stopError: false,
    sessionStreams: {},
  });
  vi.clearAllMocks();
  // mockClear 不会清掉 mockResolvedValue，给每个用例一个空历史基线。
  vi.mocked(agentApi.getChatSessions).mockResolvedValue([]);
  vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
    session_id: 'session-test',
    messages: [],
    session_state: { selected_skill_ids: [] },
  });
});

describe('agentChatStore.startStream', () => {
  it('aborts locally before the server has accepted the request', () => {
    const ac = new AbortController();
    useAgentChatStore.setState({
      loading: true,
      abortController: ac,
      activeRequestId: 'request-before-accepted',
      serverCancellation: false,
    });

    void useAgentChatStore.getState().stopStream();

    expect(ac.signal.aborted).toBe(true);
    expect(agentApi.cancelChatStream).not.toHaveBeenCalled();
  });

  it('asks the server to stop an accepted Codex request and keeps SSE open for cleanup', async () => {
    const ac = new AbortController();
    const cancellation = createDeferred<{ accepted: boolean; request_id: string }>();
    vi.mocked(agentApi.cancelChatStream).mockReturnValue(cancellation.promise);
    useAgentChatStore.setState({
      loading: true,
      abortController: ac,
      activeRequestId: 'request-accepted',
      serverCancellation: true,
      stopping: false,
    });

    const stopPromise = useAgentChatStore.getState().stopStream();

    expect(ac.signal.aborted).toBe(false);
    expect(useAgentChatStore.getState().stopping).toBe(true);
    expect(agentApi.cancelChatStream).toHaveBeenCalledWith('request-accepted');
    cancellation.resolve({ accepted: true, request_id: 'request-accepted' });
    await stopPromise;

    expect(useAgentChatStore.getState().loading).toBe(true);
    expect(useAgentChatStore.getState().stopping).toBe(true);
    expect(ac.signal.aborted).toBe(false);
  });

  it('derives server-side stopping from the backend in accepted', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const acceptedReceived = createDeferred<void>();
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));
    vi.mocked(agentApi.cancelChatStream).mockResolvedValue({
      accepted: true,
      request_id: 'request-live-codex',
    });

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-live-codex',
      },
      { onAccepted: () => acceptedReceived.resolve() },
    );
    streamController.enqueue(encoder.encode(
      `${accepted('request-live-codex', 'session-test', 'codex_app_server')}\n`,
    ));
    await acceptedReceived.promise;

    expect(useAgentChatStore.getState().serverCancellation).toBe(true);
    await useAgentChatStore.getState().stopStream();
    expect(agentApi.cancelChatStream).toHaveBeenCalledWith('request-live-codex');
    expect(useAgentChatStore.getState().abortController?.signal.aborted).toBe(false);

    streamController.enqueue(encoder.encode(
      'data: {"type":"done","success":false,"content":"","backend":"codex_app_server","error_code":"cancelled"}\n',
    ));
    streamController.close();
    await streamPromise;
    expect(useAgentChatStore.getState().terminalStatus).toBe('cancelled');
  });

  it('derives server-side stopping from a LiteLLM accepted event too', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const acceptedReceived = createDeferred<void>();
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));
    vi.mocked(agentApi.cancelChatStream).mockResolvedValue({
      accepted: true,
      request_id: 'request-live-litellm',
    });

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-live-litellm',
      },
      { onAccepted: () => acceptedReceived.resolve() },
    );
    streamController.enqueue(encoder.encode(
      `${accepted('request-live-litellm', 'session-test', 'litellm')}\n`,
    ));
    await acceptedReceived.promise;

    // 默认模型不再只做本地 abort：本地 abort 会留下刷新后才出现的「幽灵回复」。
    expect(useAgentChatStore.getState().serverCancellation).toBe(true);
    await useAgentChatStore.getState().stopStream();
    expect(agentApi.cancelChatStream).toHaveBeenCalledWith('request-live-litellm');
    expect(useAgentChatStore.getState().abortController?.signal.aborted).toBe(false);

    streamController.enqueue(encoder.encode(
      'data: {"type":"done","success":false,"content":"","backend":"litellm","error_code":"cancelled"}\n',
    ));
    streamController.close();
    await streamPromise;
    expect(useAgentChatStore.getState().terminalStatus).toBe('cancelled');
  });

  it('does not create a session or user message when stopped before accepted', async () => {
    vi.mocked(agentApi.chatStream).mockImplementation((_payload, options) => (
      new Promise((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => {
          reject(new DOMException('Aborted', 'AbortError'));
        });
      })
    ));

    const streamPromise = useAgentChatStore.getState().startStream({
      message: '立即停止',
      session_id: 'session-test',
      request_id: 'request-before-accepted',
    });
    await Promise.resolve();

    expect(useAgentChatStore.getState().messages).toEqual([]);
    expect(useAgentChatStore.getState().sessions).toEqual([]);
    await useAgentChatStore.getState().stopStream();
    await streamPromise;

    expect(agentApi.cancelChatStream).not.toHaveBeenCalled();
    expect(useAgentChatStore.getState().messages).toEqual([]);
    expect(useAgentChatStore.getState().chatError).toBeNull();
  });

  it('keeps a background stream out of the active session and restores it on switch back', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const onAccepted = vi.fn();
    useAgentChatStore.setState({ currentRoute: '/dashboard' });
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-old-session',
      },
      { onAccepted },
    );
    await Promise.resolve();
    await useAgentChatStore.getState().switchSession('session-next');

    streamController.enqueue(encoder.encode([
      accepted('request-old-session', 'session-test'),
      'data: {"type":"thinking","message":"旧请求处理中"}',
      'data: {"type":"done","success":true,"content":"旧请求结果"}',
    ].join('\n')));
    streamController.close();
    await streamPromise;

    let state = useAgentChatStore.getState();
    expect(state.sessionId).toBe('session-next');
    expect(state.messages).toEqual([]);
    expect(state.progressSteps).toEqual([]);
    expect(state.chatError).toBeNull();
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(state.sessionStreams['session-test']?.messages.at(-1)?.content).toBe('旧请求结果');

    await useAgentChatStore.getState().switchSession('session-test');
    state = useAgentChatStore.getState();
    expect(state.messages.map((m) => m.content)).toContain('旧请求结果');
    expect(state.loading).toBe(false);
  });

  it('keeps a background stream alive after starting a new chat', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const onAccepted = vi.fn();
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-old-chat',
      },
      { onAccepted },
    );
    await Promise.resolve();
    useAgentChatStore.getState().startNewChat();
    const newSessionId = useAgentChatStore.getState().sessionId;

    streamController.enqueue(encoder.encode([
      accepted('request-old-chat', 'session-test'),
      'data: {"type":"thinking","message":"旧请求处理中"}',
      'data: {"type":"done","success":true,"content":"旧请求结果"}',
    ].join('\n')));
    streamController.close();
    await streamPromise;

    let state = useAgentChatStore.getState();
    expect(state.sessionId).toBe(newSessionId);
    expect(state.sessionId).not.toBe('session-test');
    expect(state.messages).toEqual([]);
    expect(state.progressSteps).toEqual([]);
    expect(state.chatError).toBeNull();
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(state.sessionStreams['session-test']?.messages.at(-1)?.content).toBe('旧请求结果');

    await useAgentChatStore.getState().switchSession('session-test');
    state = useAgentChatStore.getState();
    expect(state.messages.map((m) => m.content)).toContain('旧请求结果');
  });

  it('commits the user turn once on accepted and uses its actual backend', async () => {
    const onAccepted = vi.fn();
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-success', 'session-test', 'codex_app_server'),
        'data: {"type":"thinking","step":1,"message":"分析中"}',
        'data: {"type":"tool_done","tool":"quote","display_name":"行情","success":true,"duration":0.3}',
        'data: {"type":"done","success":true,"content":"最终分析结果","backend":"codex_app_server"}',
      ]),
    );

    await useAgentChatStore.getState().startStream(
      {
        message: '分析茅台',
        session_id: 'session-test',
        request_id: 'request-success',
      },
      { skillName: '趋势技能', onAccepted },
    );

    const state = useAgentChatStore.getState();
    expect(onAccepted).toHaveBeenCalledTimes(1);
    expect(onAccepted).toHaveBeenCalledWith({
      type: 'accepted',
      backend: 'codex_app_server',
      request_id: 'request-success',
      session_id: 'session-test',
    });
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]).toMatchObject({
      role: 'user',
      content: '分析茅台',
      skillName: '趋势技能',
      backend: 'codex_app_server',
    });
    expect(state.messages[1]).toMatchObject({
      role: 'assistant',
      content: '最终分析结果',
      skillName: '趋势技能',
      backend: 'codex_app_server',
    });
    expect(state.messages[1].thinkingSteps).toHaveLength(2);
    expect(state.chatError).toBeNull();
  });

  it('streams content_delta into one assistant message and converges to done.content', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-stream'),
        'data: {"type":"content_delta","delta":"第一段"}',
        'data: {"type":"content_delta","delta":"第二段"}',
        'data: {"type":"done","success":true,"content":"权威终稿","backend":"litellm"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '问股',
      session_id: 'session-test',
      request_id: 'request-stream',
    });

    const state = useAgentChatStore.getState();
    // user + exactly one assistant placeholder (no duplicate append)
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1]).toMatchObject({ role: 'assistant', backend: 'litellm' });
    // done.content is authoritative over whatever streamed so far
    expect(state.messages[1].content).toBe('权威终稿');
  });

  it('paces a long reply instead of revealing it in one frame', async () => {
    vi.useFakeTimers();
    try {
      const longAnswer = '答'.repeat(300);
      vi.mocked(agentApi.chatStream).mockResolvedValue(
        createStreamResponse([
          accepted('request-paced'),
          `data: ${JSON.stringify({ type: 'content_delta', delta: longAnswer })}`,
          `data: ${JSON.stringify({ type: 'done', success: true, content: longAnswer, backend: 'litellm' })}`,
        ]),
      );

      const streamPromise = useAgentChatStore.getState().startStream({
        message: '问股',
        session_id: 'session-test',
        request_id: 'request-paced',
      });

      // 第一帧只揭示一小段：provider 一次吐完 300 字时不能整段瞬间出现。
      await vi.advanceTimersByTimeAsync(80);
      const partial = useAgentChatStore.getState().messages[1]?.content ?? '';
      expect(partial.length).toBeGreaterThan(0);
      expect(partial.length).toBeLessThan(longAnswer.length);

      // 揭示追上后仍需提交权威的 done.content。
      await vi.advanceTimersByTimeAsync(5000);
      await streamPromise;
      expect(useAgentChatStore.getState().messages[1].content).toBe(longAnswer);
    } finally {
      vi.useRealTimers();
    }
  });

  it('attaches an action_proposal event to the committed assistant message', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-alert-proposal'),
        // 先有一段正文，让流式占位消息先被 append，从而逼出 streaming-placeholder 那个 attach 点
        // （没有 content_delta 时只走 fresh-append 那一处）。
        'data: {"type":"content_delta","delta":"先导"}',
        'data: {"type":"action_proposal","kind":"alert_create","proposal":{"name":"600519 price above 1800","target_scope":"single_symbol","target":"600519","alert_type":"price_cross","parameters":{"direction":"above","price":1800},"severity":"info"},"summary":"「600519」价格上穿 ¥1800"}',
        'data: {"type":"done","success":true,"content":"建议关注该价格位","backend":"litellm"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '茅台价格会突破吗',
      session_id: 'session-test',
      request_id: 'request-alert-proposal',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(2);
    const assistant = state.messages[1];
    // toEqual 而非 toMatchObject：钉住「恰好是后端原样的 snake_case 请求体，没有多加东西」，
    // 转换交给 utils/actionProposal 的 apply 分支。
    expect(assistant.actionProposals).toEqual([
      {
        kind: 'alert_create',
        summary: '「600519」价格上穿 ¥1800',
        proposal: {
          name: '600519 price above 1800',
          target_scope: 'single_symbol',
          target: '600519',
          alert_type: 'price_cross',
          parameters: { direction: 'above', price: 1800 },
          severity: 'info',
        },
      },
    ]);
  });

  it('accumulates every action_proposal event in one turn instead of keeping only the last', async () => {
    // 同一轮里模型对多只股票各调一次提案工具，后端每次调用发一个事件；
    // 只留最后一个会静默丢掉其余卡片，且并行路径下顺序是完成顺序、丢哪个不确定。
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-multi-proposal'),
        'data: {"type":"content_delta","delta":"先导"}',
        'data: {"type":"action_proposal","kind":"alert_create","proposal":{"name":"600519 price above 1800"},"summary":"为「600519」创建价格告警"}',
        'data: {"type":"action_proposal","kind":"alert_create","proposal":{"name":"300750 price above 200"},"summary":"为「300750」创建价格告警"}',
        'data: {"type":"done","success":true,"content":"已生成两条提案","backend":"litellm"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '给这两只都建价格告警',
      session_id: 'session-test',
      request_id: 'request-multi-proposal',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1].actionProposals).toEqual([
      {
        kind: 'alert_create',
        summary: '为「600519」创建价格告警',
        proposal: { name: '600519 price above 1800' },
      },
      {
        kind: 'alert_create',
        summary: '为「300750」创建价格告警',
        proposal: { name: '300750 price above 200' },
      },
    ]);
  });

  it('ignores an action_proposal event whose kind is not in the whitelist', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-bad-proposal'),
        'data: {"type":"action_proposal","kind":"drop_table","summary":"x","proposal":{"a":1}}',
        'data: {"type":"done","success":true,"content":"ok","backend":"litellm"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '问股',
      session_id: 'session-test',
      request_id: 'request-bad-proposal',
    });

    expect(useAgentChatStore.getState().messages[1].actionProposals).toBeUndefined();
  });

  it('attaches executed and task actions to the assistant message', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(createStreamResponse([
      accepted('req-1'),
      `data: ${JSON.stringify({
        type: 'action_executed', kind: 'fx_refresh', summary: '已刷新汇率',
        result: { updated: 3 }, undo_hint: '再次刷新即可覆盖',
      })}`,
      `data: ${JSON.stringify({
        type: 'action_task', kind: 'stock_analysis', summary: '已提交分析',
        task_id: 'abc', status_endpoint: '/api/v1/analysis/status/abc',
        poll_interval_ms: 2000,
      })}`,
      `data: ${JSON.stringify({ type: 'done', success: true, content: '完成' })}`,
    ]));
    await useAgentChatStore.getState().startStream({
      message: '刷新汇率并分析 600519',
      session_id: 'session-test',
      request_id: 'req-1',
    });
    const message = useAgentChatStore.getState().messages.at(-1);
    expect(message?.actionExecutions?.[0].kind).toBe('fx_refresh');
    expect(message?.actionTasks?.[0].taskId).toBe('abc');
  });

  it('keeps streamed text when the stream fails after content_delta', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-stream-fail'),
        'data: {"type":"content_delta","delta":"已经生成的部分"}',
        'data: {"type":"error","message":"分析出错"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '问股',
      session_id: 'session-test',
      request_id: 'request-stream-fail',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[1].role).toBe('assistant');
    expect(state.messages[1].content).toBe('已经生成的部分');
  });

  it('sends the store session id when the caller omits session_id', async () => {
    useAgentChatStore.setState({ sessionId: 'session-from-store' });
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-store-session', 'session-from-store'),
        'data: {"type":"done","success":true,"content":"分析完成"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      request_id: 'request-store-session',
    });

    expect(agentApi.chatStream).toHaveBeenCalledWith(
      expect.objectContaining({
        session_id: 'session-from-store',
        request_id: 'request-store-session',
      }),
      expect.any(Object),
    );
    expect(useAgentChatStore.getState().chatError).toBeNull();
  });

  it('rejects a duplicate accepted event without duplicating the user turn', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-duplicate'),
        accepted('request-duplicate'),
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-duplicate',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(1);
    expect(state.chatError).toMatchObject({
      title: '请求未被接受',
      rawMessage: 'Agent stream emitted accepted more than once.',
    });
  });

  it('rejects a terminal event before accepted without creating a ghost message', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        'data: {"type":"done","success":false,"error":"context failed"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-not-accepted',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toEqual([]);
    expect(state.sessions).toEqual([]);
    expect(state.chatError).toMatchObject({
      title: '请求未被接受',
      rawMessage: 'Agent stream emitted done before accepted.',
    });
  });

  it('treats an accepted cancelled turn as a terminal state, not an error', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-cancelled', 'session-test', 'codex_app_server'),
        'data: {"type":"done","success":false,"content":"","error":"本次 Codex Agent 问股已取消。","backend":"codex_app_server","error_code":"cancelled"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-cancelled',
    });

    const state = useAgentChatStore.getState();
    expect(state.terminalStatus).toBe('cancelled');
    expect(state.chatError).toBeNull();
    expect(state.messages).toHaveLength(1);
  });

  it('preserves multiple selected skills on accepted user and assistant messages', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-skills'),
        'data: {"type":"done","success":true,"content":"多策略分析结果"}',
      ]),
    );

    await useAgentChatStore.getState().startStream(
      {
        message: '分析茅台',
        session_id: 'session-test',
        request_id: 'request-skills',
        skills: ['bull_trend', 'ma_golden_cross'],
      },
      { skillNames: ['趋势分析', '均线金叉'] },
    );

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]).toMatchObject({
      role: 'user',
      skills: ['bull_trend', 'ma_golden_cross'],
      skill: 'bull_trend',
      skillNames: ['趋势分析', '均线金叉'],
      skillName: '趋势分析、均线金叉',
    });
    expect(state.messages[1]).toMatchObject({
      role: 'assistant',
      content: '多策略分析结果',
      skills: ['bull_trend', 'ma_golden_cross'],
      skill: 'bull_trend',
      skillNames: ['趋势分析', '均线金叉'],
      skillName: '趋势分析、均线金叉',
    });
  });

  it('carries the pasted image onto the committed user message', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-image'),
        'data: {"type":"done","success":true,"content":"这是一张 K 线图"}',
      ]),
    );

    await useAgentChatStore.getState().startStream(
      {
        message: '这是什么',
        session_id: 'session-test',
        request_id: 'request-image',
        image_base64: 'iVBORw==',
        image_mime: 'image/png',
      },
      { imageDataUrl: 'data:image/png;base64,iVBORw==' },
    );

    const state = useAgentChatStore.getState();
    expect(state.messages[0]).toMatchObject({
      role: 'user',
      content: '这是什么',
      imageDataUrl: 'data:image/png;base64,iVBORw==',
    });
    // 图只属于用户那一轮，不是每轮都挂上。
    expect(state.messages[1].role).toBe('assistant');
    expect(state.messages[1].imageDataUrl).toBeUndefined();
  });

  it('reports an interrupted accepted stream without appending an empty assistant message', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-interrupted'),
        'data: {"type":"thinking","step":1,"message":"分析中"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-interrupted',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(1);
    expect(state.chatError).toMatchObject({
      title: '回复未完整返回',
      message: 'Agent 流式响应在完成前中断，请重试。',
      category: 'upstream_network',
    });
  });

  it('preserves parsed error details after accepted', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-failure'),
        'data: {"type":"done","success":false,"error":"Agent LLM: no effective primary model configured"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-failure',
    });

    expect(useAgentChatStore.getState().chatError).toMatchObject({
      title: '系统没有配置可用的 LLM 模型',
      category: 'llm_not_configured',
      rawMessage: 'Agent LLM: no effective primary model configured',
    });
  });

  it('uses the shared parser for an accepted SSE error event', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-timeout'),
        'data: {"type":"error","message":"connect timeout while calling upstream provider"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-timeout',
    });

    expect(useAgentChatStore.getState().chatError).toMatchObject({
      title: '连接上游服务超时',
      category: 'upstream_timeout',
      rawMessage: 'connect timeout while calling upstream provider',
    });
  });

  it('uses a Codex-specific fallback after Codex was accepted', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-codex-error', 'session-test', 'codex_app_server'),
        'data: {"type":"error","backend":"codex_app_server","error_code":"login_required","error":"","message":""}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-codex-error',
    });

    const error = useAgentChatStore.getState().chatError;
    expect(error?.message).toContain('Codex Agent');
    expect(error?.message).toContain('Agent 设置');
    expect(error?.message).not.toContain('API Key');
  });
});

describe('agentChatStore.stopStream', () => {
  // 停止在「正在跑工具调用」时是**设计上要等**的：工具不会被打断，取消只在它返回后落地，
  // 服务端在等待期间也不再推 SSE。等待窗口必须盖住这个非可中断区间，否则停止本身工作正常，
  // 前端却会先弹一个红色的「停止超时」——这正是实测中发现的那个误报。
  it('keeps waiting instead of failing while a tool call is still in flight', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const acceptedReceived = createDeferred<void>();
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));
    vi.mocked(agentApi.cancelChatStream).mockResolvedValue({
      accepted: true,
      request_id: 'request-slow-tool',
    });

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-slow-tool',
      },
      { onAccepted: () => acceptedReceived.resolve() },
    );
    streamController.enqueue(encoder.encode(
      `${accepted('request-slow-tool', 'session-test', 'litellm')}\n`,
    ));
    await acceptedReceived.promise;
    // 让读循环真正挂到未决的 read 上。
    await Promise.resolve();

    vi.useFakeTimers();
    try {
      await useAgentChatStore.getState().stopStream();
      expect(useAgentChatStore.getState().stopping).toBe(true);

      // 数据源扇出实测要 90 秒才收尾，这段时间里既不该断开连接，也不该报错。
      await vi.advanceTimersByTimeAsync(120_000);

      const waiting = useAgentChatStore.getState();
      expect(waiting.stopping).toBe(true);
      expect(waiting.loading).toBe(true);
      expect(waiting.chatError).toBeNull();
      expect(waiting.abortController).not.toBeNull();
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
    void streamPromise.catch(() => {});
  });

  // 服务端确认取消后，如果这条 SSE 一直不结束（后端卡在收尾、连接半死），
  // stopping 会永远停在 true：停止按钮 disabled、「正在停止…」永不消失，
  // 而分析其实还在跑。这里守住「本地必须能自己了断」。
  it('gives up on a cancel the server accepted but never finishes', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const acceptedReceived = createDeferred<void>();
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));
    vi.mocked(agentApi.cancelChatStream).mockResolvedValue({
      accepted: true,
      request_id: 'request-stuck-cancel',
    });

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-stuck-cancel',
      },
      { onAccepted: () => acceptedReceived.resolve() },
    );
    streamController.enqueue(encoder.encode(
      `${accepted('request-stuck-cancel', 'session-test', 'codex_app_server')}\n`,
    ));
    await acceptedReceived.promise;
    // 让读循环真正挂到未决的 read 上。
    await Promise.resolve();

    vi.useFakeTimers();
    try {
      await useAgentChatStore.getState().stopStream();
      expect(useAgentChatStore.getState().stopping).toBe(true);

      // 服务端一直不发结束事件：本地必须在有限时间内解除停止态。
      // 这个时限在看门狗窗口之外，跨过它才算「不再等了」。
      await vi.advanceTimersByTimeAsync(720_000);

      const state = useAgentChatStore.getState();
      expect(state.stopping).toBe(false);
      expect(state.loading).toBe(false);
      expect(state.abortController).toBeNull();
      expect(state.chatError).not.toBeNull();
    } finally {
      vi.runOnlyPendingTimers();
      vi.useRealTimers();
    }
    // 流本身永远不结束，这里不 await，只确保没有未处理的拒绝。
    void streamPromise.catch(() => {});
  });
});

describe('agentChatStore.switchSession', () => {
  it('does not abort an in-flight stream when switching sessions', async () => {
    const ac = new AbortController();
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'session-2',
      messages: [
        { id: 'msg-2', role: 'assistant', content: '历史回复', created_at: null },
      ],
      session_state: { selected_skill_ids: ['risk'] },
    });
    useAgentChatStore.setState({
      loading: true,
      progressSteps: [{ type: 'thinking', message: '正在制定分析路径...' }],
      abortController: ac,
      activeRequestId: 'request-running',
      chatError: {
        title: '请求失败',
        message: '旧错误',
        category: 'unknown',
        rawMessage: '旧错误',
      },
    });

    await useAgentChatStore.getState().switchSession('session-2');

    const state = useAgentChatStore.getState();
    expect(ac.signal.aborted).toBe(false);
    expect(state.sessionId).toBe('session-2');
    expect(state.loading).toBe(false);
    expect(state.progressSteps).toEqual([]);
    expect(state.abortController).toBeNull();
    expect(state.chatError).toBeNull();
    expect(state.messages).toEqual([
      { id: 'msg-2', role: 'assistant', content: '历史回复', restored: true },
    ]);
    expect(state.selectedSkillIds).toEqual(['risk']);
    expect(state.sessionStreams['session-test']?.abortController).toBe(ac);
    expect(state.sessionStreams['session-test']?.loading).toBe(true);
  });

  it('loads a message window around the search anchor when switching sessions', async () => {
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'session-old',
      messages: [
        { id: '42', role: 'assistant', content: '早期命中消息', created_at: null },
      ],
      session_state: { selected_skill_ids: null },
    });

    await useAgentChatStore.getState().switchSession('session-old', { anchorMessageId: 42 });

    expect(agentApi.getChatSessionMessages).toHaveBeenCalledWith('session-old', {
      anchorMessageId: 42,
    });
    expect(useAgentChatStore.getState().messages).toEqual([
      { id: '42', role: 'assistant', content: '早期命中消息', restored: true },
    ]);
  });

  it('restores live progress when switching back to a running session', async () => {
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    const acceptedReceived = createDeferred<void>();
    vi.mocked(agentApi.chatStream).mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          streamController = controller;
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));

    const streamPromise = useAgentChatStore.getState().startStream(
      {
        message: '分析 AAPL',
        session_id: 'session-test',
        request_id: 'request-running-background',
      },
      { onAccepted: () => acceptedReceived.resolve() },
    );
    streamController.enqueue(encoder.encode(
      `${accepted('request-running-background', 'session-test')}\n`,
    ));
    await acceptedReceived.promise;
    streamController.enqueue(encoder.encode(
      'data: {"type":"content_delta","delta":"部分回答"}\n',
    ));
    // 等一次揭示 tick，让后台会话的运行态里已经有可见正文。
    await new Promise((resolve) => setTimeout(resolve, 120));

    const ac = useAgentChatStore.getState().abortController;
    await useAgentChatStore.getState().switchSession('session-2');
    expect(ac?.signal.aborted).toBe(false);

    await useAgentChatStore.getState().switchSession('session-test');

    let state = useAgentChatStore.getState();
    expect(state.loading).toBe(true);
    expect(state.messages.some((m) => m.content === '部分回答')).toBe(true);
    expect(state.abortController).toBe(ac);

    streamController.enqueue(encoder.encode(
      'data: {"type":"done","success":true,"content":"完整回答"}\n',
    ));
    streamController.close();
    await streamPromise;

    state = useAgentChatStore.getState();
    expect(state.loading).toBe(false);
    expect(state.messages.at(-1)?.content).toBe('完整回答');
  });

  it('keeps two sessions streaming independently', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.mocked(agentApi.chatStream).mockImplementation(() => Promise.resolve(new Response(
      new ReadableStream({
        start(controller) {
          controllers.push(controller);
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )));

    const acceptedA = createDeferred<void>();
    const streamA = useAgentChatStore.getState().startStream(
      { message: '问题 A', session_id: 'session-a', request_id: 'request-a' },
      { onAccepted: () => acceptedA.resolve() },
    );
    controllers[0].enqueue(encoder.encode(`${accepted('request-a', 'session-a')}\n`));
    await acceptedA.promise;

    await useAgentChatStore.getState().switchSession('session-b');

    const acceptedB = createDeferred<void>();
    const streamB = useAgentChatStore.getState().startStream(
      { message: '问题 B', session_id: 'session-b', request_id: 'request-b' },
      { onAccepted: () => acceptedB.resolve() },
    );
    controllers[1].enqueue(encoder.encode(`${accepted('request-b', 'session-b')}\n`));
    await acceptedB.promise;

    const streamAState = useAgentChatStore.getState().sessionStreams['session-a'];
    const streamBState = useAgentChatStore.getState().sessionStreams['session-b'];
    expect(streamAState?.abortController?.signal.aborted).toBe(false);
    expect(streamBState?.abortController?.signal.aborted).toBe(false);

    controllers[0].enqueue(encoder.encode(
      'data: {"type":"done","success":true,"content":"A 的最终答案"}\n',
    ));
    controllers[0].close();
    await streamA;
    expect(useAgentChatStore.getState().sessionId).toBe('session-b');
    expect(useAgentChatStore.getState().messages.map((m) => m.content)).not.toContain('A 的最终答案');

    controllers[1].enqueue(encoder.encode(
      'data: {"type":"done","success":true,"content":"B 的最终答案"}\n',
    ));
    controllers[1].close();
    await streamB;
    expect(useAgentChatStore.getState().messages.at(-1)?.content).toBe('B 的最终答案');

    await useAgentChatStore.getState().switchSession('session-a');
    expect(useAgentChatStore.getState().messages.at(-1)?.content).toBe('A 的最终答案');
  });

  it('stops only the active session stream', async () => {
    const controllers: ReadableStreamDefaultController<Uint8Array>[] = [];
    vi.mocked(agentApi.chatStream).mockImplementation(() => Promise.resolve(new Response(
      new ReadableStream({
        start(controller) {
          controllers.push(controller);
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )));
    vi.mocked(agentApi.cancelChatStream).mockResolvedValue({
      accepted: true,
      request_id: 'request-stop-b',
    });

    const acceptedA = createDeferred<void>();
    const streamA = useAgentChatStore.getState().startStream(
      { message: '问题 A', session_id: 'session-a', request_id: 'request-stop-a' },
      { onAccepted: () => acceptedA.resolve() },
    );
    controllers[0].enqueue(encoder.encode(`${accepted('request-stop-a', 'session-a')}\n`));
    await acceptedA.promise;
    await useAgentChatStore.getState().switchSession('session-b');

    const acceptedB = createDeferred<void>();
    const streamB = useAgentChatStore.getState().startStream(
      { message: '问题 B', session_id: 'session-b', request_id: 'request-stop-b' },
      { onAccepted: () => acceptedB.resolve() },
    );
    controllers[1].enqueue(encoder.encode(`${accepted('request-stop-b', 'session-b')}\n`));
    await acceptedB.promise;

    await useAgentChatStore.getState().stopStream();
    expect(agentApi.cancelChatStream).toHaveBeenCalledWith('request-stop-b');
    expect(agentApi.cancelChatStream).not.toHaveBeenCalledWith('request-stop-a');
    expect(useAgentChatStore.getState().sessionStreams['session-a']?.abortController?.signal.aborted)
      .toBe(false);

    controllers[1].enqueue(encoder.encode(
      'data: {"type":"done","success":false,"content":"","error_code":"cancelled"}\n',
    ));
    controllers[1].close();
    await streamB;

    controllers[0].enqueue(encoder.encode(
      'data: {"type":"done","success":true,"content":"A 的最终答案"}\n',
    ));
    controllers[0].close();
    await streamA;
    expect(useAgentChatStore.getState().sessionStreams['session-a']?.messages.at(-1)?.content)
      .toBe('A 的最终答案');
  });

  it('marks the target session as seen when switching', async () => {
    await useAgentChatStore.getState().switchSession('session-2');

    const state = useAgentChatStore.getState();
    expect(state.sessionSeenAt['session-2']).toBeTruthy();
    const stored = JSON.parse(localStorage.getItem('dsa_chat_seen_sessions') || '{}');
    expect(stored['session-2']).toBeTruthy();
  });

  it('does not let a late session history response overwrite the current session', async () => {
    const sessionA = createDeferred<Awaited<ReturnType<typeof agentApi.getChatSessionMessages>>>();
    const sessionB = createDeferred<Awaited<ReturnType<typeof agentApi.getChatSessionMessages>>>();
    vi.mocked(agentApi.getChatSessionMessages).mockImplementation((targetSessionId: string) => {
      if (targetSessionId === 'session-a') return sessionA.promise;
      if (targetSessionId === 'session-b') return sessionB.promise;
      return Promise.resolve({
        session_id: targetSessionId,
        messages: [],
        session_state: { selected_skill_ids: [] },
      });
    });

    const switchToA = useAgentChatStore.getState().switchSession('session-a');
    const switchToB = useAgentChatStore.getState().switchSession('session-b');

    sessionB.resolve({
      session_id: 'session-b',
      messages: [{ id: 'msg-b', role: 'assistant', content: 'B 回复', created_at: null }],
      session_state: { selected_skill_ids: ['risk'] },
    });
    await switchToB;

    sessionA.resolve({
      session_id: 'session-a',
      messages: [{ id: 'msg-a', role: 'assistant', content: 'A 回复', created_at: null }],
      session_state: { selected_skill_ids: ['technical'] },
    });
    await switchToA;

    const state = useAgentChatStore.getState();
    expect(state.sessionId).toBe('session-b');
    expect(state.messages).toEqual([
      { id: 'msg-b', role: 'assistant', content: 'B 回复', restored: true },
    ]);
    expect(state.selectedSkillIds).toEqual(['risk']);
  });
});

describe('agentChatStore session Skill state', () => {
  it('restores the saved Skill selection during the initial session load', async () => {
    localStorage.setItem('dsa_chat_session_id', 'saved-session');
    useAgentChatStore.setState({ hasInitialLoad: false });
    vi.mocked(agentApi.getChatSessions).mockResolvedValue([
      {
        session_id: 'saved-session',
        title: 'saved',
        message_count: 1,
        created_at: null,
        last_active: null,
      },
    ]);
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'saved-session',
      messages: [
        { id: 'msg-1', role: 'user', content: '分析 AAPL', created_at: null },
      ],
      session_state: { selected_skill_ids: ['technical', 'risk'] },
    });

    await useAgentChatStore.getState().loadInitialSession();

    expect(useAgentChatStore.getState().selectedSkillIds).toEqual([
      'technical',
      'risk',
    ]);
  });

  it('preserves null when an initial legacy session has no persisted Skill state', async () => {
    localStorage.setItem('dsa_chat_session_id', 'legacy-session');
    useAgentChatStore.setState({ hasInitialLoad: false });
    vi.mocked(agentApi.getChatSessions).mockResolvedValue([
      {
        session_id: 'legacy-session',
        title: 'legacy',
        message_count: 1,
        created_at: null,
        last_active: null,
      },
    ]);
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'legacy-session',
      messages: [
        { id: 'msg-1', role: 'user', content: '分析 AAPL', created_at: null },
      ],
      session_state: { selected_skill_ids: null },
    });

    await useAgentChatStore.getState().loadInitialSession();

    expect(useAgentChatStore.getState().selectedSkillIds).toBeNull();
  });

  it('clears the previous session Skill selection for a new chat', () => {
    useAgentChatStore.setState({ selectedSkillIds: ['risk'] });

    useAgentChatStore.getState().startNewChat();

    expect(useAgentChatStore.getState().selectedSkillIds).toBeNull();
  });
});

describe('agentChatStore restored rich session messages', () => {
  it('restores rich metadata and action cards from session history', async () => {
    localStorage.setItem('dsa_chat_session_id', 'rich-session');
    useAgentChatStore.setState({ hasInitialLoad: false });
    vi.mocked(agentApi.getChatSessions).mockResolvedValue([
      {
        session_id: 'rich-session',
        title: 'rich',
        message_count: 2,
        created_at: null,
        last_active: null,
        pinned: true,
        custom_title: '自定义标题',
      },
    ]);
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'rich-session',
      messages: [
        {
          id: 'm1',
          role: 'user',
          content: '分析 600519',
          created_at: null,
          metadata: {
            skills: ['technical'],
            skill_names: ['技术面'],
            backend: 'litellm',
            model: 'deepseek-chat',
            provider: 'deepseek',
            total_steps: 4,
            total_tokens: 321,
            thinking_steps: [
              { type: 'thinking', step: 1, message: '分析中' },
              null,
              'invalid',
            ],
            action_proposals: [
              {
                type: 'action_proposal',
                kind: 'alert_create',
                summary: '创建告警',
                proposal: { name: '600519 price above 1800' },
              },
              { type: 'action_proposal', kind: 'drop_table', summary: 'bad', proposal: {} },
            ],
            action_executions: [
              {
                type: 'action_executed',
                kind: 'fx_refresh',
                summary: '已刷新汇率',
                result: { updated: 3 },
                undo_hint: '再次刷新即可覆盖',
              },
              { type: 'action_executed', kind: 'unknown', summary: 'x', result: {}, undo_hint: 'y' },
            ],
            action_tasks: [
              {
                type: 'action_task',
                kind: 'stock_analysis',
                summary: '已提交分析',
                task_id: 'abc',
                status_endpoint: '/api/v1/analysis/status/abc',
                poll_interval_ms: 2000,
              },
              { type: 'action_task', kind: 'stock_analysis', summary: 'missing endpoint', task_id: 'bad' },
            ],
          },
        },
        {
          id: 'm2',
          role: 'assistant',
          content: '历史回复',
          created_at: null,
          metadata: null,
        },
      ],
      session_state: {
        selected_skill_ids: ['technical'],
        active_stock: { stock_code: '600519', stock_name: '贵州茅台' },
      },
    });

    await useAgentChatStore.getState().loadInitialSession();

    const state = useAgentChatStore.getState();
    expect(state.selectedSkillIds).toEqual(['technical']);
    expect(state.sessionStockContexts['rich-session']).toEqual({
      stock_code: '600519',
      stock_name: '贵州茅台',
    });
    const message = state.messages[0];
    expect(message).toMatchObject({
      id: 'm1',
      role: 'user',
      content: '分析 600519',
      skills: ['technical'],
      skill: 'technical',
      skillNames: ['技术面'],
      skillName: '技术面',
      backend: 'litellm',
      model: 'deepseek-chat',
      provider: 'deepseek',
      totalSteps: 4,
      totalTokens: 321,
      restored: true,
    });
    expect(message.thinkingSteps).toEqual([
      { type: 'thinking', step: 1, message: '分析中' },
    ]);
    expect(message.actionProposals).toEqual([
      {
        kind: 'alert_create',
        summary: '创建告警',
        proposal: { name: '600519 price above 1800' },
      },
    ]);
    expect(message.actionExecutions).toEqual([
      {
        kind: 'fx_refresh',
        summary: '已刷新汇率',
        result: { updated: 3 },
        undoHint: '再次刷新即可覆盖',
      },
    ]);
    expect(message.actionTasks).toEqual([
      {
        kind: 'stock_analysis',
        summary: '已提交分析',
        taskId: 'abc',
        statusEndpoint: '/api/v1/analysis/status/abc',
        pollIntervalMs: 2000,
      },
    ]);
    expect(state.messages[1]).toEqual({
      id: 'm2',
      role: 'assistant',
      content: '历史回复',
      restored: true,
    });
  });

  it('restores active_stock when switching sessions', async () => {
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'session-2',
      messages: [
        { id: 'm2', role: 'assistant', content: '历史回复', created_at: null },
      ],
      session_state: {
        selected_skill_ids: null,
        active_stock: { stock_code: '000001' },
      },
    });

    await useAgentChatStore.getState().switchSession('session-2');

    const state = useAgentChatStore.getState();
    expect(state.sessionStockContexts['session-2']).toEqual({ stock_code: '000001' });
    expect(state.messages).toEqual([
      { id: 'm2', role: 'assistant', content: '历史回复', restored: true },
    ]);
  });

  it('does not clobber an existing stock context when legacy detail omits active_stock', async () => {
    useAgentChatStore.setState({
      sessionStockContexts: {
        'session-2': { stock_code: '600519', stock_name: '贵州茅台' },
      },
    });
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'session-2',
      messages: [
        { id: 'm2', role: 'assistant', content: '历史回复', created_at: null },
      ],
      session_state: { selected_skill_ids: [] },
    });

    await useAgentChatStore.getState().switchSession('session-2');

    expect(useAgentChatStore.getState().sessionStockContexts['session-2']).toEqual({
      stock_code: '600519',
      stock_name: '贵州茅台',
    });
  });
});

describe('agentChatStore stream message ids and runtime metadata', () => {
  it('applies accepted user_message_id and done assistant_message_id and runtime fields', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-ids', 'session-test', 'litellm', 101),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: '最终分析结果',
          backend: 'litellm',
          assistant_message_id: 102,
          model: 'deepseek-chat',
          provider: 'deepseek',
          total_steps: 3,
          total_tokens: 456,
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-ids',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0]).toMatchObject({
      id: '101',
      role: 'user',
      content: '分析茅台',
      backend: 'litellm',
    });
    expect(state.messages[1]).toMatchObject({
      id: '102',
      role: 'assistant',
      content: '最终分析结果',
      model: 'deepseek-chat',
      provider: 'deepseek',
      totalSteps: 3,
      totalTokens: 456,
    });
  });

  it('applies ids and runtime fields when converging a streamed placeholder', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-placeholder-ids', 'session-test', 'litellm', '201'),
        'data: {"type":"content_delta","delta":"先导"}',
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: '流式收敛结果',
          backend: 'litellm',
          assistant_message_id: '202',
          model: 'deepseek-chat',
          provider: 'deepseek',
          total_steps: 5,
          total_tokens: 789,
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-placeholder-ids',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages).toHaveLength(2);
    expect(state.messages[0].id).toBe('201');
    expect(state.messages[1]).toMatchObject({
      id: '202',
      role: 'assistant',
      content: '流式收敛结果',
      model: 'deepseek-chat',
      provider: 'deepseek',
      totalSteps: 5,
      totalTokens: 789,
    });
  });

  it('falls back to done.user_message_id when accepted omits it', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-done-user-id', 'session-test'),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: 'ok',
          backend: 'litellm',
          user_message_id: 301,
          assistant_message_id: 302,
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '问股',
      session_id: 'session-test',
      request_id: 'request-done-user-id',
    });

    const state = useAgentChatStore.getState();
    expect(state.messages.map((message) => message.id)).toEqual(['301', '302']);
  });

  it('keeps a generated id when the assistant id duplicates an existing message', async () => {
    useAgentChatStore.setState({
      messages: [{ id: 'dup-id', role: 'assistant', content: '旧回复', restored: true }],
    });
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-duplicate-id', 'session-test', 'litellm', 401),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: '新回复',
          backend: 'litellm',
          assistant_message_id: 'dup-id',
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '问股',
      session_id: 'session-test',
      request_id: 'request-duplicate-id',
    });

    const state = useAgentChatStore.getState();
    const assistant = state.messages.at(-1);
    expect(state.messages[0].id).toBe('dup-id');
    expect(assistant?.content).toBe('新回复');
    expect(assistant?.id).not.toBe('dup-id');
    expect(assistant?.id).toBeTruthy();
  });
});

describe('agentChatStore session search and stock context', () => {
  it('passes a trimmed query to getChatSessions and reuses it on loadSessions', async () => {
    const getChatSessions = vi.mocked(agentApi.getChatSessions);
    getChatSessions.mockResolvedValue([]);

    await useAgentChatStore.getState().setSessionsQuery('  茅台  ');
    expect(useAgentChatStore.getState().sessionsQuery).toBe('茅台');
    expect(getChatSessions).toHaveBeenLastCalledWith(50, '茅台');

    getChatSessions.mockClear();
    await useAgentChatStore.getState().loadSessions();
    expect(getChatSessions).toHaveBeenCalledWith(50, '茅台');

    getChatSessions.mockClear();
    await useAgentChatStore.getState().loadSessions('  AAPL ');
    expect(useAgentChatStore.getState().sessionsQuery).toBe('AAPL');
    expect(getChatSessions).toHaveBeenCalledWith(50, 'AAPL');
  });

  it('omits q when the query is cleared', async () => {
    const getChatSessions = vi.mocked(agentApi.getChatSessions);
    getChatSessions.mockResolvedValue([]);

    await useAgentChatStore.getState().setSessionsQuery('茅台');
    getChatSessions.mockClear();
    await useAgentChatStore.getState().setSessionsQuery('   ');

    expect(useAgentChatStore.getState().sessionsQuery).toBe('');
    expect(getChatSessions).toHaveBeenCalledWith(50, undefined);
  });

  it('adds and removes session stock contexts', () => {
    const store = useAgentChatStore.getState();
    store.setSessionStockContext('session-a', { stock_code: '600519', stock_name: '贵州茅台' });
    store.setSessionStockContext('session-b', { stock_code: '000001' });

    expect(useAgentChatStore.getState().sessionStockContexts).toEqual({
      'session-a': { stock_code: '600519', stock_name: '贵州茅台' },
      'session-b': { stock_code: '000001' },
    });

    store.setSessionStockContext('session-a', null);

    expect(useAgentChatStore.getState().sessionStockContexts).toEqual({
      'session-b': { stock_code: '000001' },
    });
  });

  it('records stock context from the stream payload', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-stock-context', 'session-test'),
        'data: {"type":"done","success":true,"content":"ok"}',
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-test',
      request_id: 'request-stock-context',
      context: { stock_code: '600519', stock_name: '贵州茅台' },
    });

    expect(useAgentChatStore.getState().sessionStockContexts['session-test']).toEqual({
      stock_code: '600519',
      stock_name: '贵州茅台',
    });
  });

  it('ignores stale session search responses that arrive out of order', async () => {
    const getChatSessions = vi.mocked(agentApi.getChatSessions);
    const first = createDeferred<Awaited<ReturnType<typeof agentApi.getChatSessions>>>();
    const second = createDeferred<Awaited<ReturnType<typeof agentApi.getChatSessions>>>();
    getChatSessions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const firstCall = useAgentChatStore.getState().setSessionsQuery('茅');
    const secondCall = useAgentChatStore.getState().setSessionsQuery('茅台');
    second.resolve([
      {
        session_id: 'new-result',
        title: '茅台分析',
        message_count: 2,
        created_at: null,
        last_active: null,
      },
    ]);
    await secondCall;
    first.resolve([
      {
        session_id: 'stale-result',
        title: '旧结果',
        message_count: 1,
        created_at: null,
        last_active: null,
      },
    ]);
    await firstCall;

    expect(useAgentChatStore.getState().sessions.map((item) => item.session_id)).toEqual(['new-result']);
    expect(useAgentChatStore.getState().sessionsLoading).toBe(false);
  });

  it('does not record stock context when the stream fails before accepted', async () => {
    vi.mocked(agentApi.chatStream).mockRejectedValue(new Error('network down'));

    await useAgentChatStore.getState().startStream({
      message: '分析茅台',
      session_id: 'session-preaccept',
      request_id: 'request-preaccept',
      context: { stock_code: '600519', stock_name: '贵州茅台' },
    });

    expect(useAgentChatStore.getState().sessionStockContexts['session-preaccept']).toBeUndefined();
  });
});

describe('agentChatStore research persistence and turn replacement', () => {
  it('refreshes the active session with persisted Deep Research metadata', async () => {
    useAgentChatStore.setState({ sessionId: 'session-test', loading: false });
    vi.mocked(agentApi.getChatSessionMessages).mockResolvedValue({
      session_id: 'session-test',
      messages: [
        {
          id: '40',
          role: 'user',
          content: '分析 AI 算力产业链',
          created_at: null,
          metadata: { skills: [], skill_names: [], research: true },
        },
        {
          id: '41',
          role: 'assistant',
          content: '## 研究结论',
          created_at: null,
          metadata: {
            skills: [],
            skill_names: [],
            research: true,
            research_sources: ['Sub-question 1: 行业景气度'],
            total_tokens: 1234,
          },
        },
      ],
      session_state: { selected_skill_ids: [] },
    });

    await useAgentChatStore.getState().refreshSessionDetail('session-test');

    const messages = useAgentChatStore.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ id: '40', research: true });
    expect(messages[1]).toMatchObject({
      id: '41',
      research: true,
      researchSources: ['Sub-question 1: 行业景气度'],
      totalTokens: 1234,
    });
  });

  it('ignores a refresh that finishes after switching sessions', async () => {
    const detail = createDeferred<Awaited<ReturnType<typeof agentApi.getChatSessionMessages>>>();
    useAgentChatStore.setState({ sessionId: 'session-test', loading: false });
    vi.mocked(agentApi.getChatSessionMessages).mockReturnValue(detail.promise);

    const refresh = useAgentChatStore.getState().refreshSessionDetail('session-test');
    useAgentChatStore.setState({ sessionId: 'other-session', messages: [] });
    detail.resolve({
      session_id: 'session-test',
      messages: [
        { id: '50', role: 'user', content: '研究问题', created_at: null, metadata: null },
      ],
      session_state: { selected_skill_ids: [] },
    });

    await refresh;

    expect(useAgentChatStore.getState().messages).toEqual([]);
  });

  it('prunes the replaced assistant and its user turn before inserting the new reply', async () => {
    useAgentChatStore.setState({
      sessionId: 'session-test',
      messages: [
        { id: '10', role: 'user', content: '旧问题' },
        { id: '11', role: 'assistant', content: '[分析失败] 上游超时' },
      ],
    });
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-replace', 'session-test', 'litellm', 20),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: '新的回复',
          backend: 'litellm',
          assistant_message_id: 21,
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '旧问题',
      session_id: 'session-test',
      request_id: 'request-replace',
      replace_assistant_message_id: 11,
    });

    const messages = useAgentChatStore.getState().messages;
    expect(messages).toHaveLength(2);
    expect(messages[0]).toMatchObject({ id: '20', role: 'user', content: '旧问题' });
    expect(messages[1]).toMatchObject({ id: '21', role: 'assistant', content: '新的回复' });
    expect(messages.some((message) => message.id === '10' || message.id === '11')).toBe(false);
  });

  it('keeps image base64 fields on the optimistic user message for replay', async () => {
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-image', 'session-test', 'litellm', 60),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: '图片解读',
          backend: 'litellm',
          assistant_message_id: 61,
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream(
      {
        message: '',
        session_id: 'session-test',
        request_id: 'request-image',
        image_base64: 'QUJD',
        image_mime: 'image/png',
      },
      { imageDataUrl: 'data:image/png;base64,QUJD' },
    );

    const userMessage = useAgentChatStore.getState().messages[0];
    expect(userMessage).toMatchObject({
      id: '60',
      content: '',
      imageBase64: 'QUJD',
      imageMime: 'image/png',
      imageDataUrl: 'data:image/png;base64,QUJD',
    });
  });
});

describe('agentChatStore edit-and-resend replacement', () => {
  it('prunes the edited user message and every later turn before inserting the new reply', async () => {
    useAgentChatStore.setState({
      sessionId: 'session-test',
      messages: [
        { id: '10', role: 'user', content: 'first question' },
        { id: '11', role: 'assistant', content: 'first answer' },
        { id: '12', role: 'user', content: 'edited question' },
        { id: '13', role: 'assistant', content: 'edited answer' },
      ],
    });
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-edit-replace', 'session-test', 'litellm', 30),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: 'rewritten answer',
          backend: 'litellm',
          assistant_message_id: 31,
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: 'rewritten question',
      session_id: 'session-test',
      request_id: 'request-edit-replace',
      replace_user_message_id: 12,
    });

    const messages = useAgentChatStore.getState().messages;
    expect(messages).toHaveLength(4);
    expect(messages.map((message) => message.id)).toEqual(['10', '11', '30', '31']);
    expect(messages[3]).toMatchObject({ content: 'rewritten answer' });
  });
});


describe('agentChatStore evidence and feedback', () => {
  it('restores persisted evidence and feedback from session history metadata', () => {
    const message = mapChatSessionMessageToMessage({
      id: '77',
      role: 'assistant',
      content: '回答',
      created_at: null,
      metadata: {
        evidence: {
          generated_at: '2026-12-20T10:00:00+08:00',
          tools: [
            { tool: 'get_realtime_quote', display_name: '获取实时行情', success: true, duration: 0.2 },
          ],
          data_gaps: [{ type: 'tool_timeout', message: '工具超时' }],
        },
      },
      feedback: {
        message_id: 77,
        session_id: 'session-test',
        rating: 'down',
        reason_code: 'wrong_data',
        comment: '价格不对',
      },
    });

    expect(message.evidence).toMatchObject({
      generatedAt: '2026-12-20T10:00:00+08:00',
      tools: [{ tool: 'get_realtime_quote', displayName: '获取实时行情', success: true }],
      dataGaps: [{ type: 'tool_timeout', message: '工具超时' }],
    });
    expect(message.feedback).toMatchObject({
      messageId: 77,
      rating: 'down',
      reasonCode: 'wrong_data',
      comment: '价格不对',
    });
  });

  it('restores proactive inbox metadata and evidence on seeded assistant messages', () => {
    const message = mapChatSessionMessageToMessage({
      id: '88',
      role: 'assistant',
      content: '> 主动提醒 · 事件\n\n跌破 MA20',
      created_at: null,
      metadata: {
        proactive: {
          message_id: 12,
          type: 'event',
          type_label: '事件',
          title: '长青科技跌破 MA20',
          created_at: '2026-12-23T10:00:00+08:00',
        },
        evidence: {
          generated_at: '2026-12-23T10:00:00+08:00',
          tools: [
            { tool: 'proactive_event', display_name: '主动提醒 · 事件', success: true, duration: 0 },
          ],
          data_gaps: [],
        },
      },
    });

    expect(message.proactive).toEqual({
      messageId: 12,
      type: 'event',
      typeLabel: '事件',
      title: '长青科技跌破 MA20',
      createdAt: '2026-12-23T10:00:00+08:00',
    });
    expect(message.evidence?.tools[0]).toMatchObject({
      tool: 'proactive_event',
      displayName: '主动提醒 · 事件',
    });
  });

  it('attaches evidence from the stream done event', async () => {
    useAgentChatStore.setState({
      sessionId: 'session-evidence',
      messages: [],
      loading: false,
      sessionStreams: {},
    });
    vi.mocked(agentApi.chatStream).mockResolvedValue(
      createStreamResponse([
        accepted('request-evidence', 'session-evidence', 'litellm', 401),
        `data: ${JSON.stringify({
          type: 'done',
          success: true,
          content: '基于行情的回答',
          backend: 'litellm',
          assistant_message_id: 402,
          evidence: {
            generated_at: '2026-12-20T10:00:00+08:00',
            tools: [
              { tool: 'get_portfolio_snapshot', display_name: '获取持仓快照', success: true },
            ],
            data_gaps: [],
          },
        })}`,
      ]),
    );

    await useAgentChatStore.getState().startStream({
      message: '持仓怎么样',
      session_id: 'session-evidence',
      request_id: 'request-evidence',
    });

    const assistant = useAgentChatStore.getState().messages[1];
    expect(assistant.id).toBe('402');
    expect(assistant.evidence?.tools[0].displayName).toBe('获取持仓快照');
  });

  it('updates feedback on matching messages in active and cached streams', () => {
    useAgentChatStore.setState({
      messages: [{ id: '501', role: 'assistant', content: '回答' }],
      sessionStreams: {
        'session-test': {
          messages: [{ id: '501', role: 'assistant', content: '回答' }],
          selectedSkillIds: null,
          loading: false,
          progressSteps: [],
          chatError: null,
          abortController: null,
          activeRequestId: null,
          serverCancellation: false,
          stopping: false,
          terminalStatus: null,
          stopError: false,
        },
      },
    });

    useAgentChatStore.getState().updateMessageFeedback('501', {
      messageId: 501,
      sessionId: 'session-test',
      rating: 'up',
      reasonCode: null,
      comment: null,
      createdAt: null,
      updatedAt: null,
    });

    const state = useAgentChatStore.getState();
    expect(state.messages[0].feedback?.rating).toBe('up');
    expect(state.sessionStreams['session-test'].messages[0].feedback?.rating).toBe('up');
  });
});
