import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentApi, type ResearchProgressEvent } from '../agent';

const { get, post, patch } = vi.hoisted(() => ({
  get: vi.fn(),
  post: vi.fn(),
  patch: vi.fn(),
}));

vi.mock('../index', () => ({
  default: {
    get,
    post,
    patch,
    delete: vi.fn(),
  },
}));

describe('agentApi', () => {
  beforeEach(() => {
    get.mockReset();
    post.mockReset();
    patch.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the shared camelCase Agent backend status contract', async () => {
    get.mockResolvedValueOnce({
      data: {
        backend: 'codex_app_server',
        available: false,
        experimental: true,
        version: '0.144.3',
        error_code: 'login_required',
        message: 'Codex login is required',
      },
    });

    const result = await agentApi.getStatus();

    expect(get).toHaveBeenCalledWith('/api/v1/agent/status');
    expect(result).toEqual({
      backend: 'codex_app_server',
      available: false,
      experimental: true,
      version: '0.144.3',
      errorCode: 'login_required',
      message: 'Codex login is required',
    });
  });

  it('returns session messages together with persisted Skill state', async () => {
    get.mockResolvedValueOnce({
      data: {
        session_id: 'session-1',
        messages: [
          { id: '1', role: 'user', content: '分析 AAPL', created_at: null },
        ],
        session_state: {
          selected_skill_ids: ['technical', 'risk'],
        },
      },
    });

    const result = await agentApi.getChatSessionMessages('session-1');

    expect(get).toHaveBeenCalledWith('/api/v1/agent/chat/sessions/session-1');
    expect(result.session_state.selected_skill_ids).toEqual(['technical', 'risk']);
  });

  it('passes anchor_message_id when loading an anchored message window', async () => {
    get.mockResolvedValueOnce({
      data: {
        session_id: 'session-1',
        messages: [
          { id: '42', role: 'assistant', content: '命中消息', created_at: null },
        ],
        session_state: { selected_skill_ids: null },
      },
    });

    const result = await agentApi.getChatSessionMessages('session-1', { anchorMessageId: 42 });

    expect(get).toHaveBeenCalledWith('/api/v1/agent/chat/sessions/session-1', {
      params: { anchor_message_id: 42 },
    });
    expect(result.messages[0].id).toBe('42');
  });

  it('preserves null when a legacy session has no persisted Skill state', async () => {
    get.mockResolvedValueOnce({
      data: {
        session_id: 'legacy-session',
        messages: [
          { id: '1', role: 'user', content: '继续分析', created_at: null },
        ],
        session_state: {
          selected_skill_ids: null,
        },
      },
    });

    const result = await agentApi.getChatSessionMessages('legacy-session');

    expect(result.session_state.selected_skill_ids).toBeNull();
  });

  it('passes a trimmed q param to getChatSessions only when non-empty', async () => {
    get.mockResolvedValueOnce({
      data: {
        sessions: [
          {
            session_id: 'session-1',
            title: '茅台分析',
            message_count: 2,
            created_at: null,
            last_active: null,
            pinned: true,
            custom_title: '自定义标题',
          },
        ],
      },
    });

    const sessions = await agentApi.getChatSessions(50, '  茅台 ');
    expect(get).toHaveBeenLastCalledWith('/api/v1/agent/chat/sessions', {
      params: { limit: 50, q: '茅台' },
    });
    expect(sessions[0]).toMatchObject({
      session_id: 'session-1',
      pinned: true,
      custom_title: '自定义标题',
    });

    get.mockResolvedValueOnce({ data: { sessions: [] } });
    await agentApi.getChatSessions(10, '   ');
    expect(get).toHaveBeenLastCalledWith('/api/v1/agent/chat/sessions', {
      params: { limit: 10 },
    });
  });

  it('updates session title and pinned state with PATCH', async () => {
    patch.mockResolvedValueOnce({
      data: {
        session_id: 'session-1',
        custom_title: '新标题',
        pinned: true,
      },
    });

    const result = await agentApi.updateChatSession('session-1', {
      title: '新标题',
      pinned: true,
    });

    expect(patch).toHaveBeenCalledWith('/api/v1/agent/chat/sessions/session-1', {
      title: '新标题',
      pinned: true,
    });
    expect(result).toEqual({
      session_id: 'session-1',
      custom_title: '新标题',
      pinned: true,
    });
  });
  it('posts Deep Research requests with an optional stock code', async () => {
    post.mockResolvedValueOnce({
      data: {
        success: true,
        content: '## 研究结论',
        sources: ['Sub-question 1: 行业景气度'],
        token_usage: 4321,
      },
    });

    const result = await agentApi.research('分析 AI 算力产业链', '600519');

    expect(post).toHaveBeenCalledWith(
      '/api/v1/agent/research',
      { question: '分析 AI 算力产业链', stock_code: '600519' },
      { timeout: 200000 },
    );
    expect(result.token_usage).toBe(4321);
    expect(result.sources).toEqual(['Sub-question 1: 行业景气度']);
  });

  it('omits stock_code from Deep Research requests when not provided', async () => {
    post.mockResolvedValueOnce({
      data: { success: true, content: '', sources: [], token_usage: 0 },
    });

    await agentApi.research('今天市场主线是什么');

    expect(post).toHaveBeenCalledWith(
      '/api/v1/agent/research',
      { question: '今天市场主线是什么' },
      { timeout: 200000 },
    );
  });

  it('sends session id, request id, and abort signal for Deep Research', async () => {
    post.mockResolvedValueOnce({
      data: {
        success: true,
        content: 'report',
        sources: [],
        token_usage: 10,
        session_id: 'session-1',
        assistant_message_id: 12,
      },
    });
    const controller = new AbortController();

    const result = await agentApi.research('分析 AI 算力产业链', '600519', {
      sessionId: 'session-1',
      requestId: 'research-1',
      signal: controller.signal,
    });

    expect(post).toHaveBeenCalledWith(
      '/api/v1/agent/research',
      {
        question: '分析 AI 算力产业链',
        stock_code: '600519',
        session_id: 'session-1',
        request_id: 'research-1',
      },
      { timeout: 200000, signal: controller.signal },
    );
    expect(result.assistant_message_id).toBe(12);
  });

  it('requests cooperative cancellation for Deep Research', async () => {
    post.mockResolvedValueOnce({ data: { accepted: true, request_id: 'research-1' } });

    const result = await agentApi.cancelResearch('research/1');

    expect(post).toHaveBeenCalledWith(
      '/api/v1/agent/research/research%2F1/cancel',
      {},
      { timeout: 15000 },
    );
    expect(result.accepted).toBe(true);
  });

  it('streams Deep Research progress and returns the final response', async () => {
    const encoder = new TextEncoder();
    const chunks = [
      `data: ${JSON.stringify({ type: 'progress', phase: 'decompose', message: 'Planning' })}\n\n`,
      `data: ${JSON.stringify({
        type: 'progress',
        phase: 'search',
        message: 'Searching',
        progress: 0.5,
        index: 1,
        total: 2,
        question: '行业景气度',
      })}\n\n`,
      `data: ${JSON.stringify({
        type: 'done',
        success: true,
        content: '## report',
        sources: ['Sub-question 1: q1'],
        token_usage: 42,
        request_id: 'research-1',
        session_id: 'session-1',
        user_message_id: 8,
        assistant_message_id: 9,
      })}\n\n`,
    ];
    const fetchMock = vi.fn().mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          for (const chunk of chunks) {
            controller.enqueue(encoder.encode(chunk));
          }
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    const progress: ResearchProgressEvent[] = [];
    const controller = new AbortController();

    const result = await agentApi.researchStream('分析 AI 算力产业链', '600519', {
      sessionId: 'session-1',
      requestId: 'research-1',
      signal: controller.signal,
      onProgress: (event) => progress.push(event),
    });

    expect(fetchMock).toHaveBeenCalledWith(
      expect.stringContaining('/api/v1/agent/research/stream'),
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        signal: controller.signal,
        body: JSON.stringify({
          question: '分析 AI 算力产业链',
          stock_code: '600519',
          session_id: 'session-1',
          request_id: 'research-1',
        }),
      }),
    );
    expect(progress).toEqual([
      { phase: 'decompose', message: 'Planning' },
      {
        phase: 'search',
        message: 'Searching',
        progress: 0.5,
        index: 1,
        total: 2,
        question: '行业景气度',
      },
    ]);
    expect(result).toMatchObject({
      success: true,
      content: '## report',
      sources: ['Sub-question 1: q1'],
      token_usage: 42,
      session_id: 'session-1',
      user_message_id: 8,
      assistant_message_id: 9,
    });
  });

  it('surfaces a Deep Research stream error event', async () => {
    const encoder = new TextEncoder();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(
            `data: ${JSON.stringify({ type: 'error', message: 'research failed' })}\n\n`,
          ));
          controller.close();
        },
      }),
      { status: 200, headers: { 'Content-Type': 'text/event-stream' } },
    )));

    await expect(agentApi.researchStream('分析 AI 算力产业链')).rejects.toThrow('research failed');
  });
});
