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
  /** Deep Research 持久化消息标记。 */
  research?: boolean;
  /** Deep Research 子问题来源。 */
  research_sources?: string[];
}

export interface ChatSessionStockContext {
  stock_code: string;
  stock_name?: string;
}

export interface ChatSessionMessage {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  created_at: string | null;
  metadata?: ChatMessageMetadata | null;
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

export interface ResearchOptions {
  sessionId?: string;
  requestId?: string;
  signal?: AbortSignal;
}

export interface ResearchCancelResponse {
  accepted: boolean;
  request_id: string;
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
  async getChatSessionMessages(sessionId: string): Promise<ChatSessionDetail> {
    const response = await apiClient.get<ChatSessionDetail>(`/api/v1/agent/chat/sessions/${sessionId}`);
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
    const base = API_BASE_URL || '';
    const url = `${base}/api/v1/agent/chat/stream`;
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        credentials: 'include',
        signal: options?.signal,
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
  },
  async cancelChatStream(requestId: string): Promise<CancelChatStreamResponse> {
    const response = await apiClient.post<CancelChatStreamResponse>(
      `/api/v1/agent/chat/stream/${encodeURIComponent(requestId)}/cancel`,
    );
    return response.data;
  },
};
