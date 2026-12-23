import { create } from 'zustand';
import { agentApi, isAbortError } from '../api/agent';
import type {
  AgentMessageFeedback,
  ChatSessionDetail,
  ChatSessionItem,
  ChatSessionMessage,
  ChatSessionStockContext,
  ChatStreamRequest,
} from '../api/agent';
import {
  createParsedApiError,
  getParsedApiError,
  isApiRequestError,
  isParsedApiError,
  type ParsedApiError,
} from '../api/error';
import { generateUUID } from '../utils/uuid';
import {
  parseActionProposalEvent,
  type ActionProposal,
} from '../types/actionProposal';
import {
  parseActionExecutedEvent,
  parseActionTaskEvent,
  type ActionExecuted,
  type ActionTask,
} from '../types/agentAction';
import {
  parseAgentMessageFeedback,
  parseMessageEvidence,
  type AgentMessageEvidence,
} from '../utils/agentInsights';

const STORAGE_KEY_SESSION = 'dsa_chat_session_id';
const STORAGE_KEY_SEEN_SESSIONS = 'dsa_chat_seen_sessions';
const STORAGE_KEY_SEEN_INITIALIZED = 'dsa_chat_seen_initialized';

const loadSeenSessions = (): Record<string, string> => {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY_SEEN_SESSIONS);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
};

// 实时进度步骤保留上限。完整详情在完成时仍会随 thinkingSteps 落进对应消息，
// 这里只限制「运行中」状态条的常驻数组长度，避免长任务（尤其 codex）无界累积。
const MAX_LIVE_PROGRESS_STEPS = 200;

export interface ProgressStep {
  type: string;
  step?: number;
  stage?: string;
  tool?: string;
  display_name?: string;
  status?: string;
  success?: boolean;
  duration?: number;
  elapsed?: number;
  timeout?: number;
  remaining?: number;
  minimum?: number;
  reason?: string;
  message?: string;
  content?: string;
  delta?: string;
  /** stage_done 附带：该阶段的结论摘要（技术面/情报面/风险面/技能）。 */
  summary?: string;
  /** stage_done 附带：该阶段的结构化信号与置信度。 */
  signal?: string;
  confidence?: number;
  meta?: Record<string, unknown>;
  backend?: string;
  error_code?: string;
  request_id?: string;
  session_id?: string;
}

export interface ProactiveMessageRef {
  messageId: number;
  type: string;
  typeLabel: string;
  title: string;
  createdAt?: string;
}

export interface Message {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  skills?: string[];
  skill?: string;
  skillNames?: string[];
  skillName?: string;
  thinkingSteps?: ProgressStep[];
  backend?: string;
  model?: string;
  provider?: string;
  totalSteps?: number;
  totalTokens?: number;
  /** 从会话历史接口恢复的消息（区别于当前页面实时流式产生的消息）。 */
  restored?: boolean;
  /**
   * 写操作提案（告警/持仓录入/自选增删），等待用户在卡片上确认。
   *
   * 数组而不是单值：一轮对话里可以有多次提案工具调用（例如「把这三只加入自选」会对每只各发一次），
   * 后端每次调用发一个事件，并行路径下顺序还是完成顺序——只留最后一个会静默丢掉其余提案。
   *
   * 每项的 `proposal` 是后端原样的 snake_case 请求体，snake→camel 转换与断言在
   * `utils/actionProposal` 的 apply 分支里做。
   */
  actionProposals?: ActionProposal[];
  /** 本轮已执行完的写操作，用于渲染结果卡片。 */
  actionExecutions?: ActionExecuted[];
  /** 本轮已提交到后台的长任务，用于渲染进度卡片。 */
  actionTasks?: ActionTask[];
  /** 用户贴的图（仅会话内存在；刷新即失，与"不存二进制"一致）。 */
  imageDataUrl?: string;
  /** 原图 base64/mime：只留在当前页面内存里，用于失败重试/重新生成时原样重发。 */
  imageBase64?: string;
  imageMime?: string;
  /** 由站内主动提醒转入会话时的来源标记。 */
  proactive?: ProactiveMessageRef;
  /** Deep Research 持久化回合标记与子问题来源。 */
  research?: boolean;
  researchSources?: string[];
  /** 回答依据：工具来源、时间戳与数据缺失提示。 */
  evidence?: AgentMessageEvidence;
  /** 用户对助手回复的赞/踩与失败归因。 */
  feedback?: AgentMessageFeedback | null;
}

export type SessionStockContext = ChatSessionStockContext;

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.filter((item): item is string => typeof item === 'string');
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.trim() === '') return undefined;
  return value;
}

function asFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function isProgressStep(value: unknown): value is ProgressStep {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && typeof (value as { type?: unknown }).type === 'string';
}

function parseActionEvents<T>(
  events: unknown,
  parser: (event: unknown) => T | undefined,
): T[] | undefined {
  if (!Array.isArray(events)) return undefined;
  const parsed = events
    .map((event) => parser(event))
    .filter((item): item is T => item !== undefined);
  return parsed.length > 0 ? parsed : undefined;
}

/** 允许数值 ID、数字字符串或普通字符串 ID；空值与 NaN/Infinity 一律忽略。 */
function normalizeMessageId(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed !== '') return trimmed;
  }
  return undefined;
}

export function normalizeStockContext(value: unknown): ChatSessionStockContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const stockCode = record.stock_code;
  if (typeof stockCode !== 'string' || stockCode.trim() === '') return null;
  const stockName = record.stock_name;
  if (typeof stockName === 'string' && stockName.trim() !== '') {
    return { stock_code: stockCode, stock_name: stockName };
  }
  return { stock_code: stockCode };
}

function parseProactiveMessageRef(value: unknown): ProactiveMessageRef | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  const rawMessageId = record.message_id ?? record.messageId;
  const messageId = typeof rawMessageId === 'number'
    ? rawMessageId
    : Number.parseInt(String(rawMessageId ?? ''), 10);
  if (!Number.isFinite(messageId) || messageId <= 0) return undefined;
  const createdAt = asNonEmptyString(record.created_at ?? record.createdAt);
  return {
    messageId,
    type: asNonEmptyString(record.type) ?? '',
    typeLabel: asNonEmptyString(record.type_label ?? record.typeLabel) ?? '',
    title: asNonEmptyString(record.title) ?? '',
    ...(createdAt ? { createdAt } : {}),
  };
}

/**
 * 把会话历史里的消息还原成页面使用的 Message：补齐技能、运行元数据、
 * 思考步骤与动作卡片，并标记 restored。缺失/非法字段一律忽略，兼容旧后端响应。
 */
export function mapChatSessionMessageToMessage(message: ChatSessionMessage): Message {
  const mapped: Message = {
    id: String(message.id),
    role: message.role,
    content: message.content,
    restored: true,
  };

  const metadata = message.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    return mapped;
  }

  const skills = asStringArray(metadata.skills);
  if (skills !== undefined) {
    mapped.skills = skills;
    if (skills.length > 0) mapped.skill = skills[0];
  }

  const skillNames = asStringArray(metadata.skill_names);
  if (skillNames !== undefined) {
    mapped.skillNames = skillNames;
    if (skillNames.length > 0) mapped.skillName = skillNames.join('、');
  }

  const backend = asNonEmptyString(metadata.backend);
  if (backend !== undefined) mapped.backend = backend;

  const model = asNonEmptyString(metadata.model);
  if (model !== undefined) mapped.model = model;

  const provider = asNonEmptyString(metadata.provider);
  if (provider !== undefined) mapped.provider = provider;

  const totalSteps = asFiniteNumber(metadata.total_steps);
  if (totalSteps !== undefined) mapped.totalSteps = totalSteps;

  const totalTokens = asFiniteNumber(metadata.total_tokens);
  if (totalTokens !== undefined) mapped.totalTokens = totalTokens;

  if (Array.isArray(metadata.thinking_steps)) {
    mapped.thinkingSteps = metadata.thinking_steps.filter(isProgressStep);
  }

  const actionProposals = parseActionEvents(metadata.action_proposals, parseActionProposalEvent);
  if (actionProposals !== undefined) mapped.actionProposals = actionProposals;

  const actionExecutions = parseActionEvents(metadata.action_executions, parseActionExecutedEvent);
  if (actionExecutions !== undefined) mapped.actionExecutions = actionExecutions;

  const actionTasks = parseActionEvents(metadata.action_tasks, parseActionTaskEvent);
  if (actionTasks !== undefined) mapped.actionTasks = actionTasks;

  const proactive = parseProactiveMessageRef(metadata.proactive);
  if (proactive !== undefined) mapped.proactive = proactive;

  if (metadata.research === true) mapped.research = true;
  const researchSources = asStringArray(metadata.research_sources);
  if (researchSources !== undefined) mapped.researchSources = researchSources;

  const evidence = parseMessageEvidence(metadata.evidence);
  if (evidence !== undefined) mapped.evidence = evidence;

  const feedback = parseAgentMessageFeedback(message.feedback, message.id);
  if (feedback !== undefined) mapped.feedback = feedback;

  return mapped;
}

export interface StreamMeta {
  skillNames?: string[];
  skillName?: string;
  /** 用户贴的图（仅用于会话内渲染；不上后端、不持久化）。 */
  imageDataUrl?: string;
  onAccepted?: (event: StreamAcceptedEvent) => void;
}

export interface StreamAcceptedEvent {
  type: 'accepted';
  backend: 'litellm' | 'codex_app_server';
  request_id: string;
  session_id: string;
  user_message_id?: number | string;
}

type StreamTerminalStatus = 'cancelled' | 'timeout' | null;

/**
 * 后端是否支持服务端取消（`POST /chat/stream/{request_id}/cancel`）。
 *
 * 两个后端都支持：codex 走 turn interrupt，litellm 由 run_agent_loop 在 step
 * 边界与流式 chunk 之间检查同一个 event。不支持的取值只有未来的新后端，所以
 * 这里显式列举，而不是默认 true —— 否则新后端会静默走进「发取消请求再等 20s
 * watchdog」的路径。
 */
function supportsServerCancellation(backend: StreamAcceptedEvent['backend']): boolean {
  return backend === 'litellm' || backend === 'codex_app_server';
}

type StreamFailureEvent = {
  type: string;
  success?: boolean;
  content?: string;
  error?: unknown;
  message?: unknown;
  backend?: string;
  error_code?: string;
};

type StreamDoneEvent = StreamFailureEvent & {
  user_message_id?: number | string;
  assistant_message_id?: number | string;
  model?: string;
  provider?: string;
  total_steps?: number;
  total_tokens?: number;
  evidence?: unknown;
};

function streamFailureFallback(event: StreamFailureEvent, defaultMessage: string): string {
  return event.backend === 'codex_app_server'
    ? 'Codex Agent 暂时无法完成本次问股，请查看 Agent 设置中的运行状态。'
    : defaultMessage;
}

function getFirstMeaningfulStreamError(...candidates: Array<unknown>): unknown {
  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      if (candidate.trim() !== '') {
        return candidate;
      }
      continue;
    }

    if (candidate != null) {
      return candidate;
    }
  }

  return undefined;
}

function getStreamFailureError(
  event: StreamFailureEvent,
  fallbackMessage: string,
): ParsedApiError {
  return getParsedApiError(
    getFirstMeaningfulStreamError(
      event.error,
      event.message,
      event.content,
      fallbackMessage,
    ),
  );
}

function applyUserIdToMessages(
  messages: Message[],
  currentUserId: string,
  nextUserId: string | undefined,
): Message[] {
  if (!nextUserId || nextUserId === currentUserId) return messages;
  const userIndex = messages.findIndex(
    (message) => message.role === 'user' && message.id === currentUserId,
  );
  if (userIndex < 0) return messages;
  if (messages.some((message, index) => index !== userIndex && message.id === nextUserId)) {
    return messages;
  }
  const next = [...messages];
  next[userIndex] = { ...next[userIndex], id: nextUserId };
  return next;
}

function resolveAssistantMessageId(
  currentId: string,
  backendId: string | undefined,
  messages: Message[],
): string {
  if (!backendId) return currentId;
  if (messages.some((message) => message.id === backendId)) return currentId;
  return backendId;
}

function sessionDetailHasMessages(detail: ChatSessionDetail): boolean {
  return Array.isArray(detail.messages) && detail.messages.length > 0;
}

interface SessionStream {
  messages: Message[];
  selectedSkillIds: string[] | null;
  loading: boolean;
  progressSteps: ProgressStep[];
  chatError: ParsedApiError | null;
  abortController: AbortController | null;
  activeRequestId: string | null;
  serverCancellation: boolean;
  stopping: boolean;
  terminalStatus: StreamTerminalStatus;
  stopError: boolean;
}

interface AgentChatState {
  messages: Message[];
  selectedSkillIds: string[] | null;
  loading: boolean;
  progressSteps: ProgressStep[];
  sessionId: string;
  sessions: ChatSessionItem[];
  sessionsQuery: string;
  sessionsLoading: boolean;
  /** 每个会话当前/最近一次关联的股票上下文（来自历史恢复或新流请求）。 */
  sessionStockContexts: Record<string, SessionStockContext>;
  /** Last time the user opened each session (ISO), used for the unread dot. */
  sessionSeenAt: Record<string, string>;
  chatError: ParsedApiError | null;
  currentRoute: string;
  completionBadge: boolean;
  hasInitialLoad: boolean;
  abortController: AbortController | null;
  activeRequestId: string | null;
  serverCancellation: boolean;
  stopping: boolean;
  terminalStatus: StreamTerminalStatus;
  stopError: boolean;
  /**
   * 按会话保存的流式运行态。切换到别的会话时，正在跑的 SSE 仍写入这里；
   * 当前会话的扁平字段只是它的镜像，供页面直接订阅。
   */
  sessionStreams: Record<string, SessionStream>;
}

interface AgentChatActions {
  setSelectedSkillIds: (skillIds: string[]) => void;
  setCurrentRoute: (path: string) => void;
  clearCompletionBadge: () => void;
  markSessionSeen: (sessionId: string) => void;
  updateMessageFeedback: (messageId: string, feedback: AgentMessageFeedback | null) => void;
  loadSessions: (query?: string) => Promise<void>;
  setSessionsQuery: (query: string) => Promise<void>;
  setSessionStockContext: (sessionId: string, context: SessionStockContext | null) => void;
  loadInitialSession: () => Promise<void>;
  switchSession: (targetSessionId: string, options?: { anchorMessageId?: number }) => Promise<void>;
  refreshSessionDetail: (targetSessionId: string) => Promise<void>;
  startNewChat: () => void;
  stopStream: () => Promise<void>;
  startStream: (payload: ChatStreamRequest, meta?: StreamMeta) => Promise<void>;
}

const getInitialSessionId = (): string =>
  typeof localStorage !== 'undefined'
    ? localStorage.getItem(STORAGE_KEY_SESSION) || generateUUID()
    : generateUUID();

let sessionsRequestSeq = 0;

export const useAgentChatStore = create<AgentChatState & AgentChatActions>((set, get) => {
  /**
   * 服务端确认取消后，等它把结束事件推回来的宽限时间。
   *
   * 取消被接受后本地会继续读这条 SSE（等后端的收尾事件），但如果后端卡住、
   * 连接半死，事件永远不来，`stopping` 就会停在 true：停止按钮一直 disabled、
   * 文案一直显示「正在停止…」，而分析实际还在跑。超过这个时限就由本地了断。
   *
   * 这个时限因此只兜「连接半死」这种异常，不能按秒级来卡：正在执行中的工具调用
   * （含数据源逐家超时重试的扇出）**不会**被打断，停止只会在它结束后落地，实测一次
   * 工具扇出里的停止要 90 秒才收尾。服务端自己的回合预算（默认 600 秒）加上 30 秒
   * 收尾余量就是它必然给出结束事件的上界，本地看门狗取在这个上界之外。
   */
  const SERVER_CANCEL_WATCHDOG_MS = 660_000;

  const cancelWatchdogTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearCancelWatchdog = (requestId: string) => {
    const timer = cancelWatchdogTimers.get(requestId);
    if (timer !== undefined) {
      clearTimeout(timer);
      cancelWatchdogTimers.delete(requestId);
    }
  };

  const createSessionStream = (overrides: Partial<SessionStream> = {}): SessionStream => ({
    messages: [],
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
    ...overrides,
  });

  const streamToFlatState = (stream: SessionStream) => ({
    messages: stream.messages,
    selectedSkillIds: stream.selectedSkillIds,
    loading: stream.loading,
    progressSteps: stream.progressSteps,
    chatError: stream.chatError,
    abortController: stream.abortController,
    activeRequestId: stream.activeRequestId,
    serverCancellation: stream.serverCancellation,
    stopping: stream.stopping,
    terminalStatus: stream.terminalStatus,
    stopError: stream.stopError,
  });

  /**
   * 把一次流式更新写到它所属的会话，而不是无条件写当前页面。
   * 当前会话同步镜像到扁平字段，其他会话只留在 sessionStreams 里。
   */
  const patchSessionStream = (
    targetSessionId: string,
    updater: Partial<SessionStream> | ((stream: SessionStream) => Partial<SessionStream>),
  ) => {
    set((state) => {
      const current = state.sessionStreams[targetSessionId] ?? createSessionStream();
      const patch = typeof updater === 'function' ? updater(current) : updater;
      const nextStream = { ...current, ...patch };
      const sessionStreams = { ...state.sessionStreams, [targetSessionId]: nextStream };
      return state.sessionId === targetSessionId
        ? { sessionStreams, ...streamToFlatState(nextStream) }
        : { sessionStreams };
    });
  };

  /**
   * 单测和旧调用方可能只设置了扁平字段；在切换/停止前把它补成一条会话运行态，
   * 否则后续 patch 会拿默认值覆盖掉正在进行的 loading / abortController。
   */
  const snapshotActiveSessionStream = () => {
    const state = get();
    if (state.sessionStreams[state.sessionId] || (!state.abortController && !state.loading)) {
      return;
    }
    set((s) => ({
      sessionStreams: {
        ...s.sessionStreams,
        [s.sessionId]: createSessionStream({
          messages: s.messages,
          selectedSkillIds: s.selectedSkillIds,
          loading: s.loading,
          progressSteps: s.progressSteps,
          chatError: s.chatError,
          abortController: s.abortController,
          activeRequestId: s.activeRequestId,
          serverCancellation: s.serverCancellation,
          stopping: s.stopping,
          terminalStatus: s.terminalStatus,
          stopError: s.stopError,
        }),
      },
    }));
  };

  const armCancelWatchdog = (sessionId: string, requestId: string) => {
    clearCancelWatchdog(requestId);
    cancelWatchdogTimers.set(requestId, setTimeout(() => {
      cancelWatchdogTimers.delete(requestId);
      const stream = get().sessionStreams[sessionId];
      // 流已经自己结束了、或已经换成了别的请求：什么都不用做。
      if (!stream || stream.activeRequestId !== requestId || !stream.loading) {
        return;
      }
      stream.abortController?.abort();
      patchSessionStream(sessionId, {
        loading: false,
        progressSteps: [],
        abortController: null,
        activeRequestId: null,
        serverCancellation: false,
        stopping: false,
        chatError: createParsedApiError({
          title: '停止超时',
          message: `已向服务端发出停止请求，但本地一直没有收到结束事件，已断开连接。服务端会在当前工具调用结束后收尾，刷新会话可以看到最终状态。`,
          rawMessage: `cancel accepted for ${requestId}, but the stream did not finish within ${SERVER_CANCEL_WATCHDOG_MS}ms`,
          category: 'upstream_timeout',
        }),
      });
    }, SERVER_CANCEL_WATCHDOG_MS));
  };

  const deliverServerCancellation = async (sessionId: string, requestId: string): Promise<void> => {
    try {
      await agentApi.cancelChatStream(requestId);
      armCancelWatchdog(sessionId, requestId);
    } catch {
      const stream = get().sessionStreams[sessionId];
      if (stream?.activeRequestId === requestId && stream.loading) {
        patchSessionStream(sessionId, { stopping: false, stopError: true });
      }
    }
  };

  const applySessionDetail = (targetSessionId: string, detail: ChatSessionDetail) => {
    const activeStock = normalizeStockContext(detail.session_state?.active_stock);
    set((state) => {
      const patch: Partial<AgentChatState> = {
        messages: (Array.isArray(detail.messages) ? detail.messages : [])
          .map(mapChatSessionMessageToMessage),
        selectedSkillIds: detail.session_state?.selected_skill_ids ?? null,
      };
      if (activeStock) {
        patch.sessionStockContexts = {
          ...state.sessionStockContexts,
          [targetSessionId]: activeStock,
        };
      }
      return patch;
    });
  };

  const syncSessionStockContextFromDetail = (targetSessionId: string, detail: ChatSessionDetail) => {
    const activeStock = normalizeStockContext(detail.session_state?.active_stock);
    if (!activeStock) return;
    set((state) => ({
      sessionStockContexts: {
        ...state.sessionStockContexts,
        [targetSessionId]: activeStock,
      },
    }));
  };

  return {
  messages: [],
  selectedSkillIds: null,
  loading: false,
  progressSteps: [],
  sessionId: getInitialSessionId(),
  sessions: [],
  sessionsQuery: '',
  sessionsLoading: false,
  sessionStockContexts: {},
  sessionSeenAt: loadSeenSessions(),
  chatError: null,
  currentRoute: '',
  completionBadge: false,
  hasInitialLoad: false,
  abortController: null,
  activeRequestId: null,
  serverCancellation: false,
  stopping: false,
  terminalStatus: null,
  stopError: false,
  sessionStreams: {},

  setSelectedSkillIds: (skillIds) => set({ selectedSkillIds: skillIds }),

  setCurrentRoute: (path) => set({ currentRoute: path }),

  clearCompletionBadge: () => set({ completionBadge: false }),

  updateMessageFeedback: (messageId, feedback) => {
    if (!messageId) return;
    set((state) => {
      const updateMessages = (messages: Message[]) => messages.map((message) => (
        message.id === messageId ? { ...message, feedback } : message
      ));
      const sessionStreams = Object.fromEntries(
        Object.entries(state.sessionStreams).map(([sessionId, stream]) => [
          sessionId,
          { ...stream, messages: updateMessages(stream.messages) },
        ]),
      );
      return {
        messages: updateMessages(state.messages),
        sessionStreams,
      };
    });
  },

  markSessionSeen: (sessionId) => {
    if (!sessionId) return;
    set((state) => {
      const next = { ...state.sessionSeenAt, [sessionId]: new Date().toISOString() };
      try {
        localStorage.setItem(STORAGE_KEY_SEEN_SESSIONS, JSON.stringify(next));
      } catch {
        // localStorage may be unavailable in private mode; keep the in-memory copy.
      }
      return { sessionSeenAt: next };
    });
  },

  loadSessions: async (query) => {
    const normalizedQuery = query !== undefined ? query.trim() : get().sessionsQuery;
    if (query !== undefined) {
      set({ sessionsQuery: normalizedQuery });
    }
    const requestId = ++sessionsRequestSeq;
    set({ sessionsLoading: true });
    try {
      const sessions = await agentApi.getChatSessions(50, normalizedQuery || undefined);
      // 搜索框快速输入会并发多个请求；只允许最新一次写入，避免旧响应覆盖新结果。
      if (requestId !== sessionsRequestSeq) return;
      set({ sessions });
    } catch {
      // Ignore load errors
    } finally {
      if (requestId === sessionsRequestSeq) {
        set({ sessionsLoading: false });
      }
    }
  },

  setSessionsQuery: async (query) => {
    const normalizedQuery = query.trim();
    set({ sessionsQuery: normalizedQuery });
    await get().loadSessions(normalizedQuery);
  },

  setSessionStockContext: (sessionId, context) => {
    if (!sessionId) return;
    const normalized = context ? normalizeStockContext(context) : null;
    set((state) => {
      if (!normalized) {
        if (!(sessionId in state.sessionStockContexts)) return {};
        const next = { ...state.sessionStockContexts };
        delete next[sessionId];
        return { sessionStockContexts: next };
      }
      return {
        sessionStockContexts: {
          ...state.sessionStockContexts,
          [sessionId]: normalized,
        },
      };
    });
  },

  loadInitialSession: async () => {
    const { hasInitialLoad } = get();
    if (hasInitialLoad) return;
    set({ hasInitialLoad: true, sessionsLoading: true });

    try {
      const sessionList = await agentApi.getChatSessions();
      set({ sessions: sessionList });

      // First run of the unread-dot feature: baseline every existing session as
      // already seen, otherwise all historical conversations light up at once.
      if (localStorage.getItem(STORAGE_KEY_SEEN_INITIALIZED) !== '1') {
        const baselineTime = new Date().toISOString();
        const baseline: Record<string, string> = {};
        for (const session of sessionList) {
          baseline[session.session_id] = baselineTime;
        }
        try {
          localStorage.setItem(STORAGE_KEY_SEEN_SESSIONS, JSON.stringify(baseline));
          localStorage.setItem(STORAGE_KEY_SEEN_INITIALIZED, '1');
        } catch {
          // Keep the in-memory baseline even when localStorage is unavailable.
        }
        set({ sessionSeenAt: baseline });
      }

      const savedId = localStorage.getItem(STORAGE_KEY_SESSION);
      if (savedId) {
        const sessionExists = sessionList.some((s) => s.session_id === savedId);
        if (sessionExists) {
          const detail = await agentApi.getChatSessionMessages(savedId);
          if (sessionDetailHasMessages(detail)) {
            applySessionDetail(savedId, detail);
          } else {
            syncSessionStockContextFromDetail(savedId, detail);
          }
        } else {
          const newId = generateUUID();
          set({ sessionId: newId, selectedSkillIds: null });
          localStorage.setItem(STORAGE_KEY_SESSION, newId);
        }
      } else {
        localStorage.setItem(STORAGE_KEY_SESSION, get().sessionId);
      }
      get().markSessionSeen(get().sessionId);
    } catch {
      // Ignore
    } finally {
      set({ sessionsLoading: false });
    }
  },

  switchSession: async (targetSessionId, options) => {
    const { sessionId, messages } = get();
    const anchorMessageId = options?.anchorMessageId;
    const hasAnchor = typeof anchorMessageId === 'number' && anchorMessageId > 0;
    if (targetSessionId === sessionId && messages.length > 0) {
      if (!hasAnchor) return;
      if (messages.some((message) => message.id === String(anchorMessageId))) return;
      if (get().loading || get().sessionStreams[targetSessionId]?.loading) return;
      try {
        const detail = await agentApi.getChatSessionMessages(targetSessionId, { anchorMessageId });
        if (get().sessionId !== targetSessionId) return;
        if (get().loading || get().sessionStreams[targetSessionId]?.loading) return;
        if (sessionDetailHasMessages(detail)) {
          applySessionDetail(targetSessionId, detail);
        }
      } catch {
        // Ignore
      }
      return;
    }

    const loadTargetDetail = () => (
      hasAnchor
        ? agentApi.getChatSessionMessages(targetSessionId, { anchorMessageId })
        : agentApi.getChatSessionMessages(targetSessionId)
    );

    // 切换不会中断任何流：旧会话的流继续写 sessionStreams[旧会话]。
    snapshotActiveSessionStream();
    const targetStream = get().sessionStreams[targetSessionId];

    set({
      sessionId: targetSessionId,
      ...streamToFlatState(targetStream ?? createSessionStream()),
    });
    localStorage.setItem(STORAGE_KEY_SESSION, targetSessionId);
    get().markSessionSeen(targetSessionId);

    if (targetStream) {
      if (targetStream.loading) {
        // 后台仍在跑：直接展示它的实时消息与进度，后续事件会继续镜像到扁平字段。
        return;
      }
      // 已结束的后台会话：成功结果直接沿用运行态（保留思考过程/操作卡片）；
      // 取消、超时或失败时服务端会落 "[已停止]"/失败说明，需要回读历史校正。
      const hasVisibleAnswer = targetStream.messages.some(
        (message) => message.role === 'assistant' && message.content.trim() !== '',
      );
      if (!hasVisibleAnswer || targetStream.terminalStatus || targetStream.chatError) {
        try {
          const detail = await loadTargetDetail();
          if (get().sessionId !== targetSessionId) {
            return;
          }
          if (sessionDetailHasMessages(detail)) {
            applySessionDetail(targetSessionId, detail);
          } else {
            syncSessionStockContextFromDetail(targetSessionId, detail);
          }
        } catch {
          // 保留运行态快照里的结果
        }
      }
      set((state) => {
        const sessionStreams = { ...state.sessionStreams };
        delete sessionStreams[targetSessionId];
        return { sessionStreams };
      });
      return;
    }

    try {
      const detail = await loadTargetDetail();
      if (get().sessionId !== targetSessionId) {
        return;
      }
      applySessionDetail(targetSessionId, detail);
    } catch {
      // Ignore
    }
  },

  refreshSessionDetail: async (targetSessionId) => {
    try {
      const detail = await agentApi.getChatSessionMessages(targetSessionId);
      if (get().sessionId !== targetSessionId) return;
      const targetStream = get().sessionStreams[targetSessionId];
      if (get().loading || targetStream?.loading) return;
      if (sessionDetailHasMessages(detail)) {
        applySessionDetail(targetSessionId, detail);
      } else {
        syncSessionStockContextFromDetail(targetSessionId, detail);
      }
    } catch {
      // Best-effort refresh (Deep Research persistence / background completion).
    }
  },

  startNewChat: () => {
    // 旧会话如果还在分析，保留它的运行态，不 abort。
    snapshotActiveSessionStream();
    const newId = generateUUID();
    set({
      sessionId: newId,
      ...streamToFlatState(createSessionStream()),
    });
    localStorage.setItem(STORAGE_KEY_SESSION, newId);
    get().markSessionSeen(newId);
  },

  stopStream: async () => {
    snapshotActiveSessionStream();
    const state = get();
    if (!state.loading || state.stopping) return;
    if (!state.serverCancellation || !state.activeRequestId) {
      state.abortController?.abort();
      return;
    }

    patchSessionStream(state.sessionId, { stopping: true, stopError: false });
    await deliverServerCancellation(state.sessionId, state.activeRequestId);
  },

  startStream: async (payload, meta) => {
    const storeSessionId = get().sessionId;
    const streamSessionId = payload.session_id || storeSessionId;
    if (get().loading || get().sessionStreams[streamSessionId]?.loading) return;

    const stockContext = normalizeStockContext(payload.context);

    const ac = new AbortController();
    const requestId = payload.request_id || generateUUID();
    const initialStream = createSessionStream({
      messages: streamSessionId === storeSessionId ? get().messages : [],
      selectedSkillIds: streamSessionId === storeSessionId ? get().selectedSkillIds : null,
      loading: true,
      abortController: ac,
      activeRequestId: requestId,
    });
    const replaceAssistantId = normalizeMessageId(payload.replace_assistant_message_id);
    const replaceUserId = normalizeMessageId(payload.replace_user_message_id);
    const replacedMessageIds = new Set<string>();
    if (replaceAssistantId) {
      const targetIndex = initialStream.messages.findIndex((message) => message.id === replaceAssistantId);
      if (targetIndex >= 0) {
        replacedMessageIds.add(initialStream.messages[targetIndex].id);
        for (let index = targetIndex - 1; index >= 0; index -= 1) {
          if (initialStream.messages[index].role === 'user') {
            replacedMessageIds.add(initialStream.messages[index].id);
            break;
          }
        }
      }
    }
    if (replaceUserId) {
      const targetIndex = initialStream.messages.findIndex((message) => message.id === replaceUserId);
      if (targetIndex >= 0) {
        for (let index = targetIndex; index < initialStream.messages.length; index += 1) {
          replacedMessageIds.add(initialStream.messages[index].id);
        }
      }
    }
    set((state) => ({
      sessionStreams: { ...state.sessionStreams, [streamSessionId]: initialStream },
      ...(state.sessionId === streamSessionId ? streamToFlatState(initialStream) : {}),
    }));

    const ownsStream = () => {
      const stream = get().sessionStreams[streamSessionId];
      return stream?.abortController === ac && stream?.activeRequestId === requestId;
    };
    const skillNames = meta?.skillNames?.length
      ? meta.skillNames
      : [meta?.skillName ?? '通用'];
    const skillName = skillNames.join('、');

    const userMessage: Message = {
      id: generateUUID(),
      role: 'user',
      content: payload.message,
      skills: payload.skills,
      skill: payload.skills?.[0],
      skillNames,
      skillName,
      imageDataUrl: meta?.imageDataUrl,
      ...(payload.image_base64 ? { imageBase64: payload.image_base64 } : {}),
      ...(payload.image_mime ? { imageMime: payload.image_mime } : {}),
    };

    // 揭示定时器的清理必须能在 finally 里执行，所以状态放在 try 之外。
    let revealTimer: ReturnType<typeof setInterval> | null = null;
    // 失败时把已收到的分片一次性补齐，避免「最慢的 40ms」把已有内容吞掉。
    let flushAllStreaming: (() => void) | null = null;
    const revealWaiters: Array<() => void> = [];
    const resolveRevealWaiters = () => {
      revealWaiters.splice(0).forEach((resolve) => resolve());
    };
    const stopRevealTimer = () => {
      if (revealTimer !== null) {
        clearInterval(revealTimer);
        revealTimer = null;
      }
    };

    try {
      const response = await agentApi.chatStream(
        { ...payload, session_id: streamSessionId, request_id: requestId },
        { signal: ac.signal },
      );
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      let finalContent: string | null = null;
      let finalBackend: string | undefined;
      let finalAssistantMessageId: string | undefined;
      let finalDoneUserId: string | undefined;
      let finalModel: string | undefined;
      let finalProvider: string | undefined;
      let finalTotalSteps: number | undefined;
      let finalTotalTokens: number | undefined;
      let finalEvidence: AgentMessageEvidence | undefined;
      let acceptedUserId: string | undefined;
      let receivedDoneEvent = false;
      let acceptedEvent: StreamAcceptedEvent | null = null;
      const currentProgressSteps: ProgressStep[] = [];
      // 提案事件里的待确认动作（一轮可能多个）；在 done 时挂到已提交的助手消息上，避免流中途改动消息。
      const pendingActionProposals: ActionProposal[] = [];
      const pendingExecutions: ActionExecuted[] = [];
      const pendingTasks: ActionTask[] = [];
      // Streaming text accumulation. content_delta events append to
      // ``streamingBuffer`` while the assistant bubble only renders the
      // revealed prefix.  Fast providers (deepseek-flash delivers ~500 chars
      // in about a second) would otherwise make the whole answer appear at
      // once; revealing at a readable cadence — but never falling more than
      // REVEAL_CATCHUP_SECONDS behind the received text — keeps it visibly
      // typing without holding the user back on a long answer.
      let streamingBuffer = '';
      let revealedLength = 0;
      let streamingMessageAppended = false;
      const REVEAL_TICK_MS = 40;
      const REVEAL_MIN_CPS = 45;
      const REVEAL_CATCHUP_SECONDS = 2;
      // Short replies finish inside one tick instead of being paced char by char.
      const REVEAL_INSTANT_THRESHOLD = 32;
      const appendStreamingMessage = () => {
        patchSessionStream(streamSessionId, (stream) => ({
          messages: [
            ...stream.messages,
            {
              id: generateUUID(),
              role: 'assistant',
              content: '',
              skills: payload.skills,
              skill: payload.skills?.[0],
              skillNames,
              skillName,
              backend: finalBackend,
            },
          ],
        }));
        streamingMessageAppended = true;
      };
      const flushStreaming = () => {
        if (!streamingMessageAppended) return;
        const content = streamingBuffer.slice(0, revealedLength);
        patchSessionStream(streamSessionId, (stream) => {
          const messages = [...stream.messages];
          const last = messages.length - 1;
          if (last >= 0 && messages[last].role === 'assistant') {
            messages[last] = { ...messages[last], content };
            return { messages };
          }
          return {};
        });
      };
      const revealTick = () => {
        if (!ownsStream() || ac.signal.aborted) {
          stopRevealTimer();
          resolveRevealWaiters();
          return;
        }
        const backlog = streamingBuffer.length - revealedLength;
        if (backlog <= 0) {
          stopRevealTimer();
          resolveRevealWaiters();
          return;
        }
        if (streamingBuffer.length <= REVEAL_INSTANT_THRESHOLD) {
          revealedLength = streamingBuffer.length;
        } else {
          const charsPerSecond = Math.max(
            REVEAL_MIN_CPS,
            backlog / REVEAL_CATCHUP_SECONDS,
          );
          const take = Math.max(
            1,
            Math.round(charsPerSecond * (REVEAL_TICK_MS / 1000)),
          );
          revealedLength = Math.min(streamingBuffer.length, revealedLength + take);
        }
        flushStreaming();
        if (revealedLength >= streamingBuffer.length) {
          stopRevealTimer();
          resolveRevealWaiters();
        }
      };
      const ensureRevealTimer = () => {
        if (revealTimer !== null) return;
        revealTimer = setInterval(revealTick, REVEAL_TICK_MS);
      };
      const waitForReveal = () => new Promise<void>((resolve) => {
        if (
          ac.signal.aborted
          || revealedLength >= streamingBuffer.length
        ) {
          resolve();
          return;
        }
        revealWaiters.push(resolve);
      });
      flushAllStreaming = () => {
        if (!streamingMessageAppended) return;
        revealedLength = streamingBuffer.length;
        stopRevealTimer();
        flushStreaming();
      };
      const protocolError = (message: string) => createParsedApiError({
        title: '请求未被接受',
        message: 'Agent 没有确认接收本次问题，请保留当前内容后重试。',
        rawMessage: message,
        category: 'upstream_network',
      });
      const processLine = (line: string) => {
        if (!line.startsWith('data: ') || !ownsStream() || ac.signal.aborted) return;

        const event = JSON.parse(line.slice(6)) as ProgressStep;
        if (event.type === 'accepted') {
          if (acceptedEvent) {
            throw protocolError('Agent stream emitted accepted more than once.');
          }
          if (
            (event.backend !== 'litellm' && event.backend !== 'codex_app_server')
            || event.request_id !== requestId
            || event.session_id !== streamSessionId
          ) {
            throw protocolError('Agent stream emitted an invalid accepted event.');
          }
          const accepted = event as unknown as StreamAcceptedEvent;
          acceptedEvent = accepted;
          finalBackend = accepted.backend;
          acceptedUserId = normalizeMessageId(accepted.user_message_id);
          const committedUserId = acceptedUserId ?? userMessage.id;
          patchSessionStream(streamSessionId, (stream) => ({
            messages: [
              ...stream.messages.filter((message) => !replacedMessageIds.has(message.id)),
              { ...userMessage, id: committedUserId, backend: accepted.backend },
            ],
            serverCancellation: supportsServerCancellation(accepted.backend),
          }));
          if (stockContext) {
            // 与服务端 accepted 提交点对齐：未被接受的请求不写入会话上下文缓存。
            get().setSessionStockContext(streamSessionId, stockContext);
          }
          set((s) => ({
            sessions: s.sessions.some((x) => x.session_id === streamSessionId)
              ? s.sessions
              : [
                  {
                    session_id: streamSessionId,
                    title: payload.message.slice(0, 60),
                    message_count: 1,
                    created_at: new Date().toISOString(),
                    last_active: new Date().toISOString(),
                  },
                  ...s.sessions,
                ],
          }));
          meta?.onAccepted?.(acceptedEvent);
          return;
        }
        if (!acceptedEvent) {
          throw protocolError(`Agent stream emitted ${event.type || 'an unknown event'} before accepted.`);
        }
        if (event.type === 'content_delta') {
          const delta = event.delta ?? '';
          if (!delta) return;
          if (!streamingMessageAppended) {
            appendStreamingMessage();
          }
          streamingBuffer += delta;
          ensureRevealTimer();
          return;
        }
        if (event.type === 'done') {
          patchSessionStream(streamSessionId, { stopError: false });
          receivedDoneEvent = true;
          const doneEvent = event as unknown as StreamDoneEvent;
          if (doneEvent.error_code === 'cancelled') {
            patchSessionStream(streamSessionId, { terminalStatus: 'cancelled' });
            return;
          }
          if (doneEvent.error_code === 'timeout') {
            patchSessionStream(streamSessionId, { terminalStatus: 'timeout' });
            return;
          }
          if (doneEvent.success === false) {
            throw getStreamFailureError(
              doneEvent,
              streamFailureFallback(doneEvent, '大模型调用出错，请检查 API Key 配置'),
            );
          }
          finalAssistantMessageId = normalizeMessageId(doneEvent.assistant_message_id);
          finalDoneUserId = normalizeMessageId(doneEvent.user_message_id);
          finalModel = asNonEmptyString(doneEvent.model);
          finalProvider = asNonEmptyString(doneEvent.provider);
          finalTotalSteps = asFiniteNumber(doneEvent.total_steps);
          finalTotalTokens = asFiniteNumber(doneEvent.total_tokens);
          finalEvidence = parseMessageEvidence(doneEvent.evidence);
          finalContent = doneEvent.content ?? '';
          return;
        }

        if (event.type === 'error') {
          patchSessionStream(streamSessionId, { stopError: false });
          const failureEvent = event as unknown as StreamFailureEvent;
          // 后端把整体超时以 error 事件上报（带 error_code:'timeout'）。
          // 与 done 事件的 timeout 分支保持一致：进入「已超时」终态而非普通错误。
          if (failureEvent.error_code === 'timeout') {
            receivedDoneEvent = true;
            patchSessionStream(streamSessionId, { terminalStatus: 'timeout' });
            return;
          }
          throw getStreamFailureError(
            failureEvent,
            streamFailureFallback(failureEvent, '分析出错'),
          );
        }

        if (event.type === 'action_proposal') {
          const proposal = parseActionProposalEvent(event);
          if (proposal) {
            pendingActionProposals.push(proposal);
          }
          return;
        }

        if (event.type === 'action_executed') {
          const executed = parseActionExecutedEvent(event);
          if (executed) pendingExecutions.push(executed);
          return;
        }

        if (event.type === 'action_task') {
          const task = parseActionTaskEvent(event);
          if (task) pendingTasks.push(task);
          return;
        }

        currentProgressSteps.push(event);
        patchSessionStream(streamSessionId, (stream) => {
          const liveSteps = stream.progressSteps;
          return {
            progressSteps: liveSteps.length >= MAX_LIVE_PROGRESS_STEPS
              ? [...liveSteps.slice(liveSteps.length - MAX_LIVE_PROGRESS_STEPS + 1), event]
              : [...liveSteps, event],
          };
        });
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += decoder.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';

        for (const line of lines) {
          try {
            processLine(line);
          } catch (parseErr: unknown) {
            if (isParsedApiError(parseErr) || isApiRequestError(parseErr)) {
              throw parseErr;
            }
          }
        }
      }

      if (buf.trim().startsWith('data: ')) {
        try {
          processLine(buf.trim());
        } catch (parseErr: unknown) {
          if (isParsedApiError(parseErr) || isApiRequestError(parseErr)) {
            throw parseErr;
          }
        }
      }

      if (!acceptedEvent && !ac.signal.aborted) {
        throw protocolError('Agent stream ended before accepted.');
      }

      if (!receivedDoneEvent && !ac.signal.aborted) {
        throw createParsedApiError({
          title: '回复未完整返回',
          message: 'Agent 流式响应在完成前中断，请重试。',
          rawMessage: 'Agent stream ended before a done event was received.',
          category: 'upstream_network',
        });
      }

      // Let the paced reveal finish before the loading state clears, so the
      // authoritative done.content never jumps in ahead of the visible text.
      if (finalContent !== null) {
        await waitForReveal();
      }

      const { currentRoute } = get();
      const shouldAppend = ownsStream() && !ac.signal.aborted && finalContent !== null;

      if (shouldAppend) {
        const committedContent = finalContent || streamingBuffer || '（无内容）';
        const runtimeFields: Pick<Message, 'model' | 'provider' | 'totalSteps' | 'totalTokens'> = {
          ...(finalModel !== undefined ? { model: finalModel } : {}),
          ...(finalProvider !== undefined ? { provider: finalProvider } : {}),
          ...(finalTotalSteps !== undefined ? { totalSteps: finalTotalSteps } : {}),
          ...(finalTotalTokens !== undefined ? { totalTokens: finalTotalTokens } : {}),
        };
        const currentUserId = acceptedUserId ?? userMessage.id;
        const finalUserId = acceptedUserId ?? finalDoneUserId;
        if (streamingMessageAppended) {
          // A placeholder was already appended while streaming: converge it to the
          // authoritative done.content (falls back to whatever streamed so far).
          patchSessionStream(streamSessionId, (stream) => {
            const messages = applyUserIdToMessages(
              [...stream.messages],
              currentUserId,
              finalUserId,
            );
            const last = messages.length - 1;
            if (last >= 0 && messages[last].role === 'assistant') {
              messages[last] = {
                ...messages[last],
                id: resolveAssistantMessageId(
                  messages[last].id,
                  finalAssistantMessageId,
                  messages,
                ),
                content: committedContent,
                thinkingSteps: [...currentProgressSteps],
                backend: finalBackend,
                ...runtimeFields,
                ...(finalEvidence ? { evidence: finalEvidence } : {}),
                actionProposals: pendingActionProposals.length > 0 ? pendingActionProposals : undefined,
                actionExecutions: pendingExecutions.length > 0 ? pendingExecutions : undefined,
                actionTasks: pendingTasks.length > 0 ? pendingTasks : undefined,
              };
              return { messages };
            }
            return {};
          });
        } else {
          patchSessionStream(streamSessionId, (stream) => {
            const messages = applyUserIdToMessages(
              [...stream.messages],
              currentUserId,
              finalUserId,
            );
            return {
              messages: [
                ...messages,
                {
                  id: resolveAssistantMessageId(
                    generateUUID(),
                    finalAssistantMessageId,
                    messages,
                  ),
                  role: 'assistant',
                  content: committedContent,
                  skills: payload.skills,
                  skill: payload.skills?.[0],
                  skillNames,
                  skillName,
                  thinkingSteps: [...currentProgressSteps],
                  backend: finalBackend,
                  ...runtimeFields,
                  ...(finalEvidence ? { evidence: finalEvidence } : {}),
                  actionProposals: pendingActionProposals.length > 0 ? pendingActionProposals : undefined,
                  actionExecutions: pendingExecutions.length > 0 ? pendingExecutions : undefined,
                  actionTasks: pendingTasks.length > 0 ? pendingTasks : undefined,
                },
              ],
            };
          });
        }
      }

      if (ownsStream() && !ac.signal.aborted && currentRoute !== '/chat' && get().sessionId === streamSessionId) {
        set({ completionBadge: true });
      }
    } catch (error: unknown) {
      if (isAbortError(error) || !ownsStream() || ac.signal.aborted) {
        // Aborted or superseded requests must not affect the active chat.
      } else {
        // 失败前已收到的分片要全部显示出来：保留用户已经看到的进度。
        flushAllStreaming?.();
        patchSessionStream(streamSessionId, { chatError: getParsedApiError(error) });
        const { currentRoute } = get();
        if (currentRoute !== '/chat' && get().sessionId === streamSessionId) {
          set({ completionBadge: true });
        }
      }
    } finally {
      stopRevealTimer();
      resolveRevealWaiters();
      clearCancelWatchdog(requestId);
      if (ownsStream()) {
        patchSessionStream(streamSessionId, {
          loading: false,
          progressSteps: [],
          abortController: null,
          activeRequestId: null,
          serverCancellation: false,
          stopping: false,
        });
        await get().loadSessions();
      }
    }
  },
  };
});
