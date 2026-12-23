import apiClient from './index';
import { API_BASE_URL } from '../utils/constants';
import { createApiError, isApiRequestError, parseApiError } from './error';
import { toCamelCase } from './utils';
import type { AgentBackendStatusResponse } from '../types/systemConfig';

export interface ChatStreamOptions {
  signal?: AbortSignal;
}

export function isAbortError(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && 'name' in error
    && error.name === 'AbortError';
}

export interface ChatRequest {
  message: string;
  skills?: string[];
  /** 贴图：base64 与原图 mime，成对出现（后端校验）。二进制不落盘。 */
  image_base64?: string;
  image_mime?: string;
}

export interface ChatStreamRequest extends ChatRequest {
  session_id?: string;
  request_id?: string;
  context?: unknown;
  /** 重试/重新生成时替换的上一轮 assistant 消息 id（数字字符串）。 */
  replace_assistant_message_id?: number;
  /** 编辑并重发时替换的 user 消息 id：删除该消息及之后的所有消息。 */
  replace_user_message_id?: number;
}

export interface CancelChatStreamResponse {
  accepted: boolean;
  request_id: string;
}

export interface ChatResponse {
  success: boolean;
  content: string;
  session_id: string;
  error?: string;
}

export type AgentStatusResponse = AgentBackendStatusResponse;

export interface SkillInfo {
  id: string;
  name: string;
  description: string;
}

export interface SkillsResponse {
  skills: SkillInfo[];
  default_skill_id: string;
}

export interface ChatSessionItem {
  session_id: string;
  title: string;
  message_count: number;
  created_at: string | null;
  last_active: string | null;
  pinned?: boolean;
  custom_title?: string | null;
  /** 搜索命中消息的片段与定位信息（仅在 q 命中消息正文时返回）。 */
  match_snippet?: string | null;
  match_message_id?: number | null;
  match_role?: string | null;
}

export interface ChatMessageMetadata {
  skills?: string[];
  skill_names?: string[];
  backend?: string;
  model?: string;
  provider?: string;
  total_steps?: number;
  total_tokens?: number;
  /** 原始进度事件；保持宽松类型，由 store 映射时校验并收窄为 ProgressStep[]。 */
  thinking_steps?: unknown[];
  /** 原始 SSE action_proposal 事件（kind/summary/proposal）。 */
  action_proposals?: unknown[];
  /** 原始 SSE action_executed 事件（kind/summary/result/undo_hint）。 */
  action_executions?: unknown[];
  /** 原始 SSE action_task 事件（kind/summary/task_id/status_endpoint/poll_interval_ms）。 */
  action_tasks?: unknown[];
  /** 回答依据（工具调用来源、时间戳、数据缺失提示）；由 store 校验映射。 */
  evidence?: unknown;
  /** 主动提醒转入问股会话时的来源信息。 */
  proactive?: unknown;
  /** Deep Research 持久化消息标记。 */
  research?: boolean;
  /** Deep Research 子问题来源。 */
  research_sources?: string[];
}

export interface ChatSessionStockContext {
  stock_code: string;
  stock_name?: string;
}

export type AgentFeedbackReasonCode =
  | 'wrong_data'
  | 'outdated_data'
  | 'missing_data'
  | 'wrong_analysis'
  | 'misunderstood'
  | 'tool_error'
  | 'too_slow'
  | 'other';

export interface AgentMessageFeedback {
  messageId: number;
  sessionId: string;
  rating: 'up' | 'down';
  reasonCode: AgentFeedbackReasonCode | null;
  comment: string | null;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AgentMemory {
  id: number;
  category: 'preference' | 'context';
  content: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface AgentMessageFeedbackInput {
  rating: 'up' | 'down';
  reasonCode?: AgentFeedbackReasonCode | null;
  comment?: string | null;
}

export interface ChatSessionMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string | null;
  metadata?: ChatMessageMetadata | null;
  /** 助手回复的用户反馈（raw snake_case，由 store 映射）。 */
  feedback?: unknown;
}

export interface ChatSessionDetail {
  session_id: string;
  messages: ChatSessionMessage[];
  session_state: {
    selected_skill_ids: string[] | null;
    active_stock?: ChatSessionStockContext | null;
  };
}

export interface ChatSessionUpdatePayload {
  title?: string | null;
  pinned?: boolean;
}

export interface ChatSessionUpdateResponse {
  session_id: string;
  custom_title: string | null;
  pinned: boolean;
}

export interface ResearchResponse {
  success: boolean;
  content: string;
  sources: string[];
  token_usage: number;
  error?: string | null;
  cancelled?: boolean;
  request_id?: string | null;
  session_id?: string | null;
  user_message_id?: number | null;
  assistant_message_id?: number | null;
}

export interface ResearchProgressEvent {
  phase: string;
  message: string;
  progress?: number;
  index?: number;
  total?: number;
  question?: string;
}

export interface ResearchOptions {
  sessionId?: string;
  requestId?: string;
  signal?: AbortSignal;
}

export interface ResearchStreamOptions extends ResearchOptions {
  onProgress?: (event: ResearchProgressEvent) => void;
}

export interface ResearchCancelResponse {
  accepted: boolean;
  request_id: string;
}

async function requestEventStream(
  url: string,
  payload: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const base = API_BASE_URL || '';
  const fullUrl = `${base}${url}`;
  try {
    const response = await fetch(fullUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      credentials: 'include',
      signal,
    });

    if (response.ok) {
      return response;
    }

    const contentType = response.headers.get('content-type') || '';
    let responseData: unknown = null;
    if (contentType.includes('application/json')) {
      responseData = await response.json().catch(() => null);
    } else {
      responseData = await response.text().catch(() => null);
    }

    const parsed = parseApiError({
      response: {
        status: response.status,
        statusText: response.statusText,
        data: responseData,
      },
    });
    throw createApiError(parsed, {
      response: {
        status: response.status,
        statusText: response.statusText,
        data: responseData,
      },
    });
  } catch (error: unknown) {
    if (isApiRequestError(error)) {
      throw error;
    }
    if (isAbortError(error)) {
      throw error;
    }

    const parsed = parseApiError(error);
    throw createApiError(parsed, { cause: error });
  }
}

export const agentApi = {
  async chat(payload: ChatRequest): Promise<ChatResponse> {
    const response = await apiClient.post<ChatResponse>('/api/v1/agent/chat', payload, {
      timeout: 120000,
    });
    return response.data;
  },
  async getSkills(): Promise<SkillsResponse> {
    const response = await apiClient.get<SkillsResponse>('/api/v1/agent/skills');
    return response.data;
  },
  async getStatus(): Promise<AgentStatusResponse> {
    const response = await apiClient.get<Record<string, unknown>>('/api/v1/agent/status');
    return toCamelCase<AgentStatusResponse>(response.data);
  },
  async getChatSessions(limit = 50, query?: string): Promise<ChatSessionItem[]> {
    const params: { limit: number; q?: string } = { limit };
    const normalizedQuery = query?.trim();
    if (normalizedQuery) {
      params.q = normalizedQuery;
    }
    const response = await apiClient.get<{ sessions: ChatSessionItem[] }>('/api/v1/agent/chat/sessions', { params });
    return response.data.sessions;
  },
  async getChatSessionMessages(
    sessionId: string,
    options?: { anchorMessageId?: number },
  ): Promise<ChatSessionDetail> {
    const anchorMessageId = options?.anchorMessageId;
    const response = typeof anchorMessageId === 'number' && anchorMessageId > 0
      ? await apiClient.get<ChatSessionDetail>(
        `/api/v1/agent/chat/sessions/${sessionId}`,
        { params: { anchor_message_id: anchorMessageId } },
      )
      : await apiClient.get<ChatSessionDetail>(`/api/v1/agent/chat/sessions/${sessionId}`);
    return response.data;
  },
  async updateChatSession(
    sessionId: string,
    payload: ChatSessionUpdatePayload,
  ): Promise<ChatSessionUpdateResponse> {
    const response = await apiClient.patch<ChatSessionUpdateResponse>(
      `/api/v1/agent/chat/sessions/${sessionId}`,
      payload,
    );
    return response.data;
  },
  async deleteChatSession(sessionId: string): Promise<void> {
    await apiClient.delete(`/api/v1/agent/chat/sessions/${sessionId}`);
  },
  async sendChat(content: string): Promise<{ success: boolean }> {
    const response = await apiClient.post<{
      success: boolean;
      error?: string;
      message?: string;
    }>('/api/v1/agent/chat/send', { content });
    const data = response.data;
    if (data.success === false) {
      throw new Error(data.message || '发送失败');
    }
    return { success: true };
  },
  async research(
    question: string,
    stockCode?: string,
    options?: ResearchOptions,
  ): Promise<ResearchResponse> {
    const response = await apiClient.post<ResearchResponse>(
      '/api/v1/agent/research',
      {
        question,
        ...(stockCode ? { stock_code: stockCode } : {}),
        ...(options?.sessionId ? { session_id: options.sessionId } : {}),
        ...(options?.requestId ? { request_id: options.requestId } : {}),
      },
      {
        timeout: 200000,
        ...(options?.signal ? { signal: options.signal } : {}),
      },
    );
    return response.data;
  },
  async researchStream(
    question: string,
    stockCode?: string,
    options?: ResearchStreamOptions,
  ): Promise<ResearchResponse> {
    const response = await requestEventStream(
      '/api/v1/agent/research/stream',
      {
        question,
        ...(stockCode ? { stock_code: stockCode } : {}),
        ...(options?.sessionId ? { session_id: options.sessionId } : {}),
        ...(options?.requestId ? { request_id: options.requestId } : {}),
      },
      options?.signal,
    );
    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('Deep research stream is unavailable.');
    }

    const decoder = new TextDecoder();
    let buffer = '';
    let finalResponse: ResearchResponse | null = null;

    const processLine = (rawLine: string) => {
      const line = rawLine.trim();
      if (!line.startsWith('data: ')) return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.slice(6));
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const record = parsed as Record<string, unknown>;
      const type = typeof record.type === 'string' ? record.type : '';
      if (type === 'progress') {
        options?.onProgress?.({
          phase: typeof record.phase === 'string' ? record.phase : 'research',
          message: typeof record.message === 'string' ? record.message : '',
          ...(typeof record.progress === 'number' ? { progress: record.progress } : {}),
          ...(typeof record.index === 'number' ? { index: record.index } : {}),
          ...(typeof record.total === 'number' ? { total: record.total } : {}),
          ...(typeof record.question === 'string' ? { question: record.question } : {}),
        });
        return;
      }
      if (type === 'done') {
        finalResponse = {
          success: record.success === true,
          content: typeof record.content === 'string' ? record.content : '',
          sources: Array.isArray(record.sources)
            ? record.sources.filter((item): item is string => typeof item === 'string')
            : [],
          token_usage: typeof record.token_usage === 'number' ? record.token_usage : 0,
          ...(typeof record.error === 'string' || record.error === null
            ? { error: record.error as string | null }
            : {}),
          cancelled: record.cancelled === true,
          ...(typeof record.request_id === 'string' ? { request_id: record.request_id } : {}),
          ...(typeof record.session_id === 'string' ? { session_id: record.session_id } : {}),
          ...(typeof record.user_message_id === 'number'
            ? { user_message_id: record.user_message_id }
            : {}),
          ...(typeof record.assistant_message_id === 'number'
            ? { assistant_message_id: record.assistant_message_id }
            : {}),
        };
        return;
      }
      if (type === 'error') {
        const message = typeof record.message === 'string' && record.message.trim()
          ? record.message
          : '深度研究失败，请稍后重试。';
        throw new Error(message);
      }
    };

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        processLine(line);
      }
    }
    if (buffer.trim()) {
      processLine(buffer);
    }

    if (!finalResponse) {
      throw new Error('Deep research stream ended before a result was returned.');
    }
    return finalResponse;
  },
  async cancelResearch(requestId: string): Promise<ResearchCancelResponse> {
    const response = await apiClient.post<ResearchCancelResponse>(
      `/api/v1/agent/research/${encodeURIComponent(requestId)}/cancel`,
      {},
      { timeout: 15000 },
    );
    return response.data;
  },
  async chatStream(
    payload: ChatStreamRequest,
    options?: ChatStreamOptions,
  ): Promise<Response> {
    return requestEventStream(
      '/api/v1/agent/chat/stream',
      payload,
      options?.signal,
    );
  },
  async cancelChatStream(requestId: string): Promise<CancelChatStreamResponse> {
    const response = await apiClient.post<CancelChatStreamResponse>(
      `/api/v1/agent/chat/stream/${encodeURIComponent(requestId)}/cancel`,
    );
    return response.data;
  },
  async getMemories(): Promise<AgentMemory[]> {
    const response = await apiClient.get<Record<string, unknown>>('/api/v1/agent/memories');
    return toCamelCase<{ items: AgentMemory[] }>(response.data).items ?? [];
  },
  async createMemory(payload: { category: AgentMemory['category']; content: string }): Promise<AgentMemory> {
    const response = await apiClient.post<Record<string, unknown>>('/api/v1/agent/memories', payload);
    return toCamelCase<{ memory: AgentMemory }>(response.data).memory;
  },
  async updateMemory(
    memoryId: number,
    payload: { category?: AgentMemory['category']; content?: string },
  ): Promise<AgentMemory> {
    const response = await apiClient.patch<Record<string, unknown>>(
      `/api/v1/agent/memories/${memoryId}`,
      payload,
    );
    return toCamelCase<{ memory: AgentMemory }>(response.data).memory;
  },
  async deleteMemory(memoryId: number): Promise<number> {
    const response = await apiClient.delete<Record<string, unknown>>(
      `/api/v1/agent/memories/${memoryId}`,
    );
    return Number(response.data.deleted ?? 0);
  },
  async clearMemories(category?: AgentMemory['category']): Promise<number> {
    const response = await apiClient.delete<Record<string, unknown>>('/api/v1/agent/memories', {
      params: category ? { category } : undefined,
    });
    return Number(response.data.deleted ?? 0);
  },
  async submitMessageFeedback(
    messageId: number | string,
    payload: AgentMessageFeedbackInput,
  ): Promise<AgentMessageFeedback> {
    const response = await apiClient.put<Record<string, unknown>>(
      `/api/v1/agent/messages/${encodeURIComponent(String(messageId))}/feedback`,
      {
        rating: payload.rating,
        ...(payload.reasonCode ? { reason_code: payload.reasonCode } : {}),
        ...(payload.comment ? { comment: payload.comment } : {}),
      },
    );
    return toCamelCase<{ feedback: AgentMessageFeedback }>(response.data).feedback;
  },
  async deleteMessageFeedback(messageId: number | string): Promise<void> {
    await apiClient.delete(
      `/api/v1/agent/messages/${encodeURIComponent(String(messageId))}/feedback`,
    );
  },
};
