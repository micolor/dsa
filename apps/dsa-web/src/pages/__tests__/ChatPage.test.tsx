import { act, fireEvent, screen, waitFor, within } from '@testing-library/react';
import { renderWithToastHost as render } from '../../testUtils/renderWithToastHost';
import { StrictMode, useState } from 'react';
import { createMemoryRouter, MemoryRouter, RouterProvider, useLocation } from 'react-router-dom';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import apiClient from '../../api';
import { createParsedApiError } from '../../api/error';
import { UiLanguageProvider } from '../../contexts/UiLanguageContext';
import { historyApi } from '../../api/history';
import type { ResearchProgressEvent } from '../../api/agent';
import type { Message, ProgressStep } from '../../stores/agentChatStore';
import { UI_LANGUAGE_STORAGE_KEY } from '../../utils/uiLanguage';
import ChatPage from '../ChatPage';
import { extractStockCodeFromMessage, extractStockCodesFromMessage } from '../../utils/chatStockCode';

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const {
  mockGetSkills,
  mockGetStatus,
  mockDeleteChatSession,
  mockUpdateChatSession,
  mockSendChat,
  mockResearch,
  mockCancelResearch,
  mockGetSystemConfig,
  mockUpdateSystemConfig,
  mockGetWatchlist,
  mockAddToWatchlist,
  mockRemoveFromWatchlist,
  mockDownloadSession,
  mockFormatSessionAsMarkdown,
  mockStockIndex,
  mockCreateAlertRule,
  mockTestNotificationChannel,
  mockGetMemories,
  mockCreateMemory,
  mockUpdateMemory,
  mockDeleteMemory,
  mockClearMemories,
  mockSubmitMessageFeedback,
  mockDeleteMessageFeedback,
} = vi.hoisted(() => ({
  mockGetSkills: vi.fn(),
  mockGetStatus: vi.fn(),
  mockDeleteChatSession: vi.fn(),
  mockUpdateChatSession: vi.fn(),
  mockSendChat: vi.fn(),
  mockResearch: vi.fn(),
  mockCancelResearch: vi.fn(),
  mockGetSystemConfig: vi.fn(),
  mockUpdateSystemConfig: vi.fn(),
  mockGetWatchlist: vi.fn(),
  mockAddToWatchlist: vi.fn(),
  mockRemoveFromWatchlist: vi.fn(),
  mockDownloadSession: vi.fn(),
  mockFormatSessionAsMarkdown: vi.fn(),
  mockCreateAlertRule: vi.fn(),
  mockTestNotificationChannel: vi.fn(),
  mockGetMemories: vi.fn(),
  mockCreateMemory: vi.fn(),
  mockUpdateMemory: vi.fn(),
  mockDeleteMemory: vi.fn(),
  mockClearMemories: vi.fn(),
  mockSubmitMessageFeedback: vi.fn(),
  mockDeleteMessageFeedback: vi.fn(),
  mockStockIndex: [
    { canonicalCode: '600519.SH', displayCode: '600519', nameZh: '贵州茅台', aliases: ['茅台'], market: 'CN', assetType: 'stock', active: true },
    { canonicalCode: '300750.SZ', displayCode: '300750', nameZh: '宁德时代', aliases: [], market: 'CN', assetType: 'stock', active: true },
    { canonicalCode: '03750.HK', displayCode: '03750', nameZh: '宁德时代', aliases: [], market: 'HK', assetType: 'stock', active: true },
    { canonicalCode: 'BABA', displayCode: 'BABA', nameZh: '阿里巴巴', aliases: [], market: 'US', assetType: 'stock', active: true },
    { canonicalCode: '09988.HK', displayCode: '09988', nameZh: '阿里巴巴', aliases: [], market: 'HK', assetType: 'stock', active: true },
  ],
}));

const mockLoadSessions = vi.fn();
const mockLoadInitialSession = vi.fn();
const mockSwitchSession = vi.fn();
const mockStartStream = vi.fn();
const mockStopStream = vi.fn();
const mockClearCompletionBadge = vi.fn();
const mockStartNewChat = vi.fn();
const mockSetSessionsQuery = vi.fn();
const mockSetSessionStockContext = vi.fn();
const mockRefreshSessionDetail = vi.fn();

const mockStoreState = {
  messages: [] as Message[],
  selectedSkillIds: null as string[] | null,
  loading: false,
  progressSteps: [] as ProgressStep[],
  sessionId: 'session-1',
  sessions: [
    {
      session_id: 'session-1',
      title: '请简要分析 600519',
      message_count: 2,
      created_at: '2026-03-15T09:00:00Z',
      last_active: '2026-03-15T09:05:00Z',
    },
  ],
  sessionsLoading: false,
  sessionsQuery: '',
  sessionStockContexts: {} as Record<string, { stock_code: string; stock_name?: string }>,
  sessionSeenAt: {} as Record<string, string>,
  chatError: null,
  stopping: false,
  terminalStatus: null as 'cancelled' | 'timeout' | null,
  stopError: false,
  loadSessions: mockLoadSessions,
  loadInitialSession: mockLoadInitialSession,
  switchSession: mockSwitchSession,
  stopStream: mockStopStream,
  startStream: mockStartStream,
  clearCompletionBadge: mockClearCompletionBadge,
  setSessionsQuery: mockSetSessionsQuery,
  setSessionStockContext: mockSetSessionStockContext,
  refreshSessionDetail: mockRefreshSessionDetail,
};

vi.mock('../../api/agent', () => ({
  agentApi: {
    getSkills: mockGetSkills,
    getStatus: mockGetStatus,
    deleteChatSession: mockDeleteChatSession,
    updateChatSession: mockUpdateChatSession,
    sendChat: mockSendChat,
    research: mockResearch,
    researchStream: mockResearch,
    cancelResearch: mockCancelResearch,
    getMemories: mockGetMemories,
    createMemory: mockCreateMemory,
    updateMemory: mockUpdateMemory,
    deleteMemory: mockDeleteMemory,
    clearMemories: mockClearMemories,
    submitMessageFeedback: mockSubmitMessageFeedback,
    deleteMessageFeedback: mockDeleteMessageFeedback,
  },
  isAbortError: (error: unknown) => (
    typeof error === 'object'
    && error !== null
    && 'name' in error
    && (error as { name?: string }).name === 'AbortError'
  ),
}));

vi.mock('../../api/systemConfig', () => ({
  systemConfigApi: {
    getConfig: mockGetSystemConfig,
    update: mockUpdateSystemConfig,
    getWatchlist: mockGetWatchlist,
    addToWatchlist: mockAddToWatchlist,
    removeFromWatchlist: mockRemoveFromWatchlist,
    testNotificationChannel: mockTestNotificationChannel,
  },
}));

vi.mock('../../utils/chatExport', () => ({
  downloadSession: mockDownloadSession,
  formatSessionAsMarkdown: mockFormatSessionAsMarkdown,
}));

vi.mock('../../api/alerts', () => ({
  alertsApi: {
    createRule: mockCreateAlertRule,
  },
}));

vi.mock('../../api/history', () => ({
  historyApi: {
    getDetail: vi.fn().mockResolvedValue({}),
  },
}));

vi.mock('../../hooks/useStockIndex', () => ({
  useStockIndex: () => ({
    index: mockStockIndex,
    loading: false,
    error: null,
    fallback: false,
    loaded: true,
  }),
}));

vi.mock('../../stores/agentChatStore', () => {
  type MockStore = typeof mockStoreState & {
    setSelectedSkillIds: (skillIds: string[]) => void;
  };
  const useAgentChatStore = (
    selector?: (state: MockStore) => unknown
  ) => {
    const [selectedSkillIds, setSelectedSkillIdsState] = useState(
      mockStoreState.selectedSkillIds,
    );
    const state: MockStore = {
      ...mockStoreState,
      selectedSkillIds,
      setSelectedSkillIds: (skillIds) => {
        setSelectedSkillIdsState(skillIds);
      },
    };
    return typeof selector === 'function' ? selector(state) : state;
  };

  useAgentChatStore.getState = () => ({
    startNewChat: mockStartNewChat,
    sessionId: mockStoreState.sessionId,
  });

  return { useAgentChatStore };
});

beforeAll(() => {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: query === '(prefers-color-scheme: dark)',
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });

  Object.defineProperty(window, 'requestAnimationFrame', {
    writable: true,
    value: (callback: FrameRequestCallback) => window.setTimeout(() => callback(0), 0),
  });

  Object.defineProperty(window, 'cancelAnimationFrame', {
    writable: true,
    value: (handle: number) => window.clearTimeout(handle),
  });

  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', {
    writable: true,
    value: vi.fn(),
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  window.localStorage.removeItem(UI_LANGUAGE_STORAGE_KEY);
  mockCreateAlertRule.mockReset();
  mockGetStatus.mockReset();
  mockStoreState.messages = [];
  mockStoreState.selectedSkillIds = null;
  mockStoreState.loading = false;
  mockStoreState.progressSteps = [];
  mockStoreState.chatError = null;
  mockStoreState.stopping = false;
  mockStoreState.terminalStatus = null;
  mockStoreState.stopError = false;
  mockStoreState.sessionsLoading = false;
  mockStoreState.sessionsQuery = '';
  mockStoreState.sessionStockContexts = {};
  mockStoreState.sessionSeenAt = {};
  mockStoreState.sessionId = 'session-1';
  mockStoreState.sessions = [
    {
      session_id: 'session-1',
      title: '请简要分析 600519',
      message_count: 2,
      created_at: '2026-03-15T09:00:00Z',
      last_active: '2026-03-15T09:05:00Z',
    },
  ];
  mockGetSkills.mockResolvedValue({
    skills: [
      { id: 'bull_trend', name: '趋势分析', description: '测试技能' },
    ],
    default_skill_id: 'bull_trend',
  });
  mockGetStatus.mockResolvedValue({
    backend: 'litellm',
    available: true,
    experimental: false,
    errorCode: null,
    message: null,
  });
  mockStartStream.mockImplementation(async (_payload, meta) => {
    meta?.onAccepted?.({
      type: 'accepted',
      backend: 'litellm',
      request_id: 'request-test',
      session_id: 'session-1',
    });
  });
  mockDeleteChatSession.mockResolvedValue(undefined);
  mockUpdateChatSession.mockResolvedValue(undefined);
  mockSendChat.mockResolvedValue({ success: true });
  mockCancelResearch.mockResolvedValue({ accepted: true, request_id: 'research-request' });
  mockRefreshSessionDetail.mockResolvedValue(undefined);
  mockGetMemories.mockResolvedValue([]);
  mockCreateMemory.mockImplementation(async (payload: { category: 'preference' | 'context'; content: string }) => ({
    id: 11,
    category: payload.category,
    content: payload.content,
    createdAt: null,
    updatedAt: null,
  }));
  mockSubmitMessageFeedback.mockImplementation(async (
    messageId: number | string,
    payload: { rating: 'up' | 'down'; reasonCode?: string | null; comment?: string | null },
  ) => ({
    messageId: Number(messageId),
    sessionId: 'session-1',
    rating: payload.rating,
    reasonCode: payload.reasonCode ?? null,
    comment: payload.comment ?? null,
    createdAt: null,
    updatedAt: null,
  }));
  mockGetWatchlist.mockResolvedValue([]);
  mockGetSystemConfig.mockResolvedValue({
    configVersion: 'cfg-v1',
    maskToken: 'mask-token',
    items: [
      {
        key: 'AGENT_CONTEXT_COMPRESSION_ENABLED',
        value: 'false',
        rawValueExists: true,
        isMasked: false,
      },
    ],
  });
  mockUpdateSystemConfig.mockResolvedValue({
    success: true,
    configVersion: 'cfg-v2',
    appliedCount: 1,
    skippedMaskedCount: 0,
    reloadTriggered: true,
    updatedKeys: ['AGENT_CONTEXT_COMPRESSION_ENABLED'],
    warnings: [],
  });
  mockDownloadSession.mockImplementation(() => {});
  mockFormatSessionAsMarkdown.mockReturnValue('# exported session');
});

describe('ChatPage', () => {
  it('shows an unread dot only for sessions updated after the last visit', () => {
    mockStoreState.sessions = [
      {
        session_id: 'session-1',
        title: '请简要分析 600519',
        message_count: 2,
        created_at: '2026-03-15T09:00:00Z',
        last_active: '2026-03-15T09:05:00Z',
      },
      {
        session_id: 'proactive:daily_brief',
        title: '助手日报',
        message_count: 2,
        created_at: '2026-03-15T10:00:00Z',
        last_active: '2026-03-15T11:00:00Z',
      },
    ];
    mockStoreState.sessionSeenAt = {
      'session-1': '2026-03-15T12:00:00Z',
    };

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(screen.getByTestId('session-unread-dot-proactive:daily_brief')).toBeInTheDocument();
    expect(screen.queryByTestId('session-unread-dot-session-1')).not.toBeInTheDocument();
  });

  it('opens the linked Ask-stock session requested by the inbox continue link', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?session=proactive_chat%3A1']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await waitFor(() => expect(mockSwitchSession).toHaveBeenCalledWith('proactive_chat:1'));
  });

  it('lets the user stop an active Codex analysis from the existing Chat composer', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    mockStoreState.loading = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: '停止分析' }));

    expect(mockStopStream).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '发送' })).not.toBeInTheDocument();
  });

  it('offers the same stop control while a default-model analysis is running', async () => {
    mockStoreState.loading = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '停止分析' }));

    expect(mockStopStream).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('button', { name: '发送' })).not.toBeInTheDocument();
  });

  it('labels the stop action in English when the UI language is English', async () => {
    window.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, 'en');
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    mockStoreState.loading = true;

    render(
      <UiLanguageProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPage />
        </MemoryRouter>
      </UiLanguageProvider>,
    );

    expect(await screen.findByRole('button', { name: 'Stop analysis' })).toBeInTheDocument();
  });

  it('shows a disabled stopping state until Codex confirms cleanup', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    mockStoreState.loading = true;
    mockStoreState.stopping = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const button = await screen.findByRole('button', { name: '正在停止…' });
    expect(button).toBeDisabled();
    // Codex 后端是真的把进程杀掉，收尾很快，不该显示 litellm 那条「工具调用不会被打断」的说明。
    expect(screen.queryByText('已向服务端发出停止请求；正在执行中的工具调用不会被打断，本轮会在它结束后立即收尾。')).not.toBeInTheDocument();
  });

  // 停止在 litellm 后端上是协作式的：正在跑的工具调用不中断，本轮要等它返回才收尾。
  // 这段时间界面必须给一句「为什么还没停」，而不是红着报「停止超时」。
  it('explains why a litellm stop is still waiting', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'litellm',
      available: true,
      experimental: false,
      errorCode: null,
      message: null,
    });
    mockStoreState.loading = true;
    mockStoreState.stopping = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: '正在停止…' })).toBeDisabled();
    expect(await screen.findByText('已向服务端发出停止请求；正在执行中的工具调用不会被打断，本轮会在它结束后立即收尾。')).toBeInTheDocument();
    // 等待期间还不是终态：不能提前宣布「已停止」，也不能报错。
    expect(screen.queryByText('本次分析已停止，后台任务也已结束。')).not.toBeInTheDocument();
  });

  it('shows a plain-language terminal status after cancellation', async () => {
    mockStoreState.terminalStatus = 'cancelled';

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('status')).toHaveTextContent('本次分析已停止，后台任务也已结束。');
  });

  it('shows the current backend in the existing Chat header', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Codex 当前可用范围')).toBeInTheDocument();
    expect(screen.getByText(/实时行情、新闻、市场热点/)).toBeInTheDocument();
    expect(screen.getByText(/Codex 将基于已保存的分析上下文和回测汇总回答/)).toBeInTheDocument();
    expect(screen.queryByText(/AI 将调用实时数据工具/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '切换问股方式' })).toBeInTheDocument();
    expect(mockGetStatus).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText(/分析 600519/)).toBeEnabled();
  });

  it('finishes the compatibility check when React Strict Mode remounts effects', async () => {
    render(
      <StrictMode>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPage />
        </MemoryRouter>
      </StrictMode>,
    );

    expect(await screen.findByPlaceholderText(/分析 600519/)).toBeEnabled();
    expect(screen.queryByText('正在确认问股运行环境')).not.toBeInTheDocument();
  });

  it('preserves the draft and disables sending while the compatibility check is pending', async () => {
    const status = createDeferred<{
      backend: string;
      available: boolean;
      experimental: boolean;
      errorCode: null;
      message: null;
    }>();
    mockGetStatus.mockReturnValueOnce(status.promise);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/分析 600519/);
    expect(input).toBeDisabled();
    expect(screen.getByRole('button', { name: '分析比亚迪趋势' })).toBeDisabled();
    status.resolve({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });

    await waitFor(() => expect(input).toBeEnabled());
    expect(screen.getByRole('button', { name: '分析比亚迪趋势' })).toBeEnabled();
    expect(mockGetStatus).toHaveBeenCalledTimes(1);
  });

  it('blocks sending only when backend status confirms unavailability and links to Agent settings', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: false,
      experimental: true,
      errorCode: 'command_not_found',
      message: 'Codex was not found',
    });
    const router = createMemoryRouter(
      [
        { path: '/chat', element: <ChatPage /> },
        { path: '/settings', element: <div>Agent settings destination</div> },
      ],
      { initialEntries: ['/chat'] },
    );
    render(<RouterProvider router={router} />);

    const input = await screen.findByPlaceholderText(/分析 600519/);
    expect(input).toBeDisabled();
    // 这条提示走全局右上角通道（状态 -> store -> 宿主渲染），比页内直接渲染晚一次提交。
    fireEvent.click(await screen.findByRole('button', { name: '前往 Agent 设置' }));
    expect(await screen.findByText('Agent settings destination')).toBeInTheDocument();
    expect(router.state.location.search).toBe('?category=agent');
  });

  it('keeps sending disabled when backend status cannot be established', async () => {
    mockGetStatus.mockRejectedValueOnce(new Error('temporary status failure'));
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('暂时无法读取问股运行状态')).toBeInTheDocument();
    expect(screen.getByPlaceholderText(/分析 600519/)).toBeDisabled();
    expect(mockGetStatus).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: '重新检查' }));
    await waitFor(() => expect(screen.getByPlaceholderText(/分析 600519/)).toBeEnabled());
    expect(mockGetStatus).toHaveBeenCalledTimes(2);
  });

  it('keeps the draft until the server accepts the turn', async () => {
    const stream = createDeferred<void>();
    let onAccepted: ((event: {
      type: 'accepted';
      backend: 'litellm' | 'codex_app_server';
      request_id: string;
      session_id: string;
    }) => void) | undefined;
    mockStartStream.mockImplementationOnce(async (_payload, meta) => {
      onAccepted = meta?.onAccepted;
      await stream.promise;
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/分析 600519/);
    fireEvent.change(input, { target: { value: '分析 AAPL' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));

    expect(input).toHaveValue('分析 AAPL');
    expect(onAccepted).toBeTypeOf('function');
    act(() => {
      onAccepted?.({
        type: 'accepted',
        backend: 'codex_app_server',
        request_id: 'request-accepted',
        session_id: 'session-1',
      });
    });
    expect(input).toHaveValue('');

    stream.resolve();
    await act(async () => {
      await stream.promise;
    });
  });

  it('renders the new Codex status copy in English when the UI language is English', async () => {
    window.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, 'en');
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: false,
      experimental: true,
      errorCode: 'command_not_found',
      message: 'Codex was not found',
    });

    render(
      <UiLanguageProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPage />
        </MemoryRouter>
      </UiLanguageProvider>,
    );

    expect(await screen.findByText('This device does not currently meet the basic Codex ask-stock requirements. Open Agent settings to check installation and Single Agent mode.')).toBeInTheDocument();
    expect(screen.queryByText(/当前不可用|前往 Agent 设置检查/)).not.toBeInTheDocument();
  });

  it('renders status-read failure copy in English', async () => {
    window.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, 'en');
    mockGetStatus.mockRejectedValueOnce(new Error('temporary status failure'));

    render(
      <UiLanguageProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPage />
        </MemoryRouter>
      </UiLanguageProvider>,
    );

    expect(await screen.findByText('Ask-stock status is temporarily unavailable')).toBeInTheDocument();
    expect(screen.getByText('The ask-stock runtime cannot be confirmed, so sending is paused. You can check again manually; your question will be preserved.')).toBeInTheDocument();
    expect(screen.queryByText('暂时无法读取问股运行状态')).not.toBeInTheDocument();
  });

  it('renders a fixed workspace shell with independent session and message viewports', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByTestId('chat-workspace')).toBeInTheDocument();
    expect(screen.getByTestId('chat-session-list-scroll')).toBeInTheDocument();
    expect(screen.getByTestId('chat-message-scroll')).toBeInTheDocument();
    expect(mockLoadInitialSession).toHaveBeenCalled();
    expect(mockClearCompletionBadge).toHaveBeenCalled();
  });

  it('loads and saves the global context compression setting from the chat input area', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const compressionToggle = await screen.findByRole('checkbox', { name: /上下文压缩/ });
    // 上下文压缩是全局设置：输入区必须显式标出「全局」并说明作用范围。
    const globalBadge = screen.getByText('全局', { exact: true });
    expect(globalBadge).toBeInTheDocument();
    fireEvent.mouseEnter(globalBadge.parentElement as HTMLElement);
    expect(await screen.findByRole('tooltip')).toHaveTextContent('对所有会话生效');

    await waitFor(() => {
      expect(compressionToggle).not.toBeDisabled();
    });

    expect(compressionToggle).not.toBeChecked();

    fireEvent.click(compressionToggle);

    await waitFor(() => {
      expect(mockUpdateSystemConfig).toHaveBeenCalledWith({
        configVersion: 'cfg-v1',
        maskToken: 'mask-token',
        reloadNow: true,
        items: [
          {
            key: 'AGENT_CONTEXT_COMPRESSION_ENABLED',
            value: 'true',
          },
        ],
      });
    });

    expect(compressionToggle).toBeChecked();
    expect(screen.getByText('已启用')).toBeInTheDocument();
  });

  it('rolls back the context compression switch when saving fails', async () => {
    mockGetSystemConfig.mockResolvedValue({
      configVersion: 'cfg-v1',
      maskToken: 'mask-token',
      items: [
        {
          key: 'AGENT_CONTEXT_COMPRESSION_ENABLED',
          value: 'true',
          rawValueExists: true,
          isMasked: false,
        },
      ],
    });
    mockUpdateSystemConfig.mockRejectedValue(
      createParsedApiError({
        title: '保存失败',
        message: '配置服务不可用',
        category: 'unknown',
      }),
    );

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const compressionToggle = await screen.findByRole('checkbox', { name: /上下文压缩/ });

    await waitFor(() => {
      expect(compressionToggle).toBeChecked();
      expect(compressionToggle).not.toBeDisabled();
    });

    fireEvent.click(compressionToggle);

    await waitFor(() => {
      expect(mockUpdateSystemConfig).toHaveBeenCalledWith(expect.objectContaining({
        items: [
          {
            key: 'AGENT_CONTEXT_COMPRESSION_ENABLED',
            value: 'false',
          },
        ],
      }));
      expect(compressionToggle).toBeChecked();
    });
    expect(screen.getByText('配置服务不可用')).toBeInTheDocument();
  });

  it('does not switch when clicking the current session card', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const sessionCard = await screen.findByRole('button', {
      name: /切换到对话 请简要分析 600519/,
    });

    fireEvent.click(sessionCard);
    expect(mockSwitchSession).not.toHaveBeenCalled();
    expect(sessionCard).toHaveAttribute('aria-pressed', 'true');
  });

  it('renders a separate delete button for each session and only asks for confirmation', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const deleteButton = await screen.findByRole('button', {
      name: /删除对话 请简要分析 600519/,
    });

    fireEvent.click(deleteButton);

    expect(mockSwitchSession).not.toHaveBeenCalled();
    expect(mockDeleteChatSession).not.toHaveBeenCalled();

    // 确认框要点名是哪条会话，否则列表里标题相近时无从判断自己删的是哪条。
    const dialog = await screen.findByRole('dialog', { name: '删除这条对话？' });
    expect(within(dialog).getByText('「请简要分析 600519」及其全部消息将被删除，删除后无法恢复。')).toBeInTheDocument();

    // 取消：什么都不删，会话还在列表里。
    fireEvent.click(within(dialog).getByRole('button', { name: '取消' }));
    expect(screen.queryByRole('dialog', { name: '删除这条对话？' })).not.toBeInTheDocument();
    expect(mockDeleteChatSession).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '删除对话 请简要分析 600519' })).toBeInTheDocument();
  });

  it('disables header actions when there are no messages', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByRole('button', { name: '历史对话' })).toBeInTheDocument();
    // Buttons always render (reserved space keeps layout stable on session switch);
    // they are disabled while the session has no messages.
    expect(screen.getByRole('button', { name: '导出会话为 Markdown 文件' })).toBeDisabled();
    const pushButton = screen.getByRole('button', { name: '发送到已配置的通知机器人/邮箱' });
    expect(pushButton).toBeDisabled();
    // 顶部按钮只负责把会话推送到通知渠道，可见文案不能再和输入框的「发送」混用。
    expect(pushButton).toHaveTextContent('推送到通知渠道');
    expect(pushButton).not.toHaveTextContent('发送');
    expect(screen.getByRole('button', { name: '发送' })).toBeInTheDocument();
  });

  it('exports the current session from the header action', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 600519' },
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强', skillName: '趋势分析' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: '导出会话为 Markdown 文件' }));

    expect(mockDownloadSession).toHaveBeenCalledWith(mockStoreState.messages);
    expect(mockFormatSessionAsMarkdown).not.toHaveBeenCalled();
  });

  it('renders assistant skill labels with shared badge semantics', async () => {
    mockStoreState.messages = [
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强', skillName: '趋势分析' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const skillBadge = await screen.findByLabelText('技能 趋势分析');
    expect(skillBadge).toBeInTheDocument();
    expect(skillBadge).toHaveTextContent('趋势分析');
  });

  it('renders assistant multi-skill labels with shared badge semantics', async () => {
    mockStoreState.messages = [
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '趋势偏强',
        skills: ['bull_trend', 'ma_golden_cross'],
        skillNames: ['趋势分析', '均线金叉'],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const skillBadge = await screen.findByLabelText('技能 趋势分析、均线金叉');
    expect(skillBadge).toBeInTheDocument();
    expect(skillBadge).toHaveTextContent('趋势分析、均线金叉');
  });

  it('renders failed stage_done progress as a non-success state', async () => {
    mockStoreState.loading = true;
    mockStoreState.progressSteps = [
      { type: 'stage_done', stage: 'risk', status: 'failed' },
    ];
    mockStoreState.messages = [
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Partial answer',
        thinkingSteps: [
          { type: 'stage_done', stage: 'risk', status: 'failed' },
        ],
      },
    ];

    const { container } = render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    // 实时进度按阶段归组后只显示阶段名（失败状态体现在样式上），
    // 完整文案「阶段未完成」只在已提交消息的折叠面板里出现一次。
    expect(await screen.findAllByText('阶段未完成')).toHaveLength(1);
    // 未展开折叠面板时，实时进度里已经有一行失败状态。
    expect(container.querySelectorAll('.chat-progress-item-danger')).toHaveLength(1);

    // 实时进度必须与消息行共用同一条阅读列宽，否则右侧会超出用户气泡。
    const progressColumn = container
      .querySelector('.chat-progress-item-danger')
      ?.closest('.mx-auto');
    expect(progressColumn).not.toBeNull();
    expect(progressColumn).toHaveClass(
      'max-w-[52rem]',
      'xl:max-w-[64rem]',
      '2xl:max-w-[72rem]',
    );

    const thinkingToggle = container.querySelector('button[class*="mb-2"][class*="w-full"]') as HTMLButtonElement;
    fireEvent.click(thinkingToggle);

    const failedStage = screen.getAllByText('阶段未完成').find((node) =>
      node.closest('.chat-progress-item'),
    );
    expect(failedStage).toBeDefined();
    expect(failedStage?.closest('.chat-progress-item')).toHaveClass('chat-progress-item-danger');
    expect(failedStage?.closest('.chat-progress-item')).not.toHaveClass('chat-progress-item-success');
  });

  it('renders pipeline budget skip progress without timeout severity', async () => {
    mockStoreState.loading = true;
    mockStoreState.progressSteps = [
      { type: 'pipeline_budget_skipped', stage: 'decision' },
    ];
    mockStoreState.messages = [
      {
        id: 'assistant-1',
        role: 'assistant',
        content: 'Partial answer',
        thinkingSteps: [
          { type: 'pipeline_budget_skipped', stage: 'decision' },
        ],
      },
    ];

    const { container } = render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    // 预算跳过不是阶段开始/结束事件，实时进度面板不展示它；
    // 只在已提交消息的折叠面板里出现。
    expect(await screen.findAllByText('阶段因剩余预算不足被跳过')).toHaveLength(1);
    expect(screen.queryByText('阶段超时')).not.toBeInTheDocument();

    const thinkingToggle = container.querySelector('button[class*="mb-2"][class*="w-full"]') as HTMLButtonElement;
    fireEvent.click(thinkingToggle);

    const budgetSkipped = screen.getAllByText('阶段因剩余预算不足被跳过').find((node) =>
      node.closest('.chat-progress-item'),
    );
    expect(budgetSkipped).toBeDefined();
    expect(budgetSkipped?.closest('.chat-progress-item')).toHaveClass('chat-progress-item-muted');
    expect(budgetSkipped?.closest('.chat-progress-item')).not.toHaveClass('chat-progress-item-danger');
  });

  it('shows a finished stage conclusion while the pipeline is still running', async () => {
    mockStoreState.loading = true;
    mockStoreState.progressSteps = [
      { type: 'stage_start', stage: 'technical' },
      {
        type: 'stage_done',
        stage: 'technical',
        status: 'completed',
        summary: '均线多头排列，量能温和放大。',
      },
      { type: 'stage_start', stage: 'intel' },
    ];
    mockStoreState.messages = [];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    // 技术面已完成而情报面仍在跑：结论必须已经可见，而不是等整条流水线结束。
    expect(await screen.findByText('均线多头排列，量能温和放大。')).toBeInTheDocument();
  });

  it('groups live progress by stage instead of listing raw tool calls', async () => {
    mockStoreState.loading = true;
    const longReasoning = '很长的推理内容'.repeat(20);
    mockStoreState.progressSteps = [
      { type: 'stage_start', stage: 'technical', message: '技术面进行中...' },
      {
        type: 'tool_done',
        stage: 'technical',
        tool: 'analyze_trend',
        display_name: '趋势分析',
        duration: 48,
        success: true,
      },
      {
        type: 'stage_done',
        stage: 'technical',
        status: 'completed',
        message: '技术面完成',
        duration: 49.4,
        signal: 'buy',
        confidence: 0.72,
        summary: longReasoning,
      },
      { type: 'stage_start', stage: 'intel', message: '情报面进行中...' },
    ];
    mockStoreState.messages = [];

    const { container } = render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    // 每个阶段一行：标题 + 耗时 + 信号/置信度；正在跑的阶段显示「进行中」。
    expect(await screen.findByText('技术面')).toBeInTheDocument();
    expect(screen.getByText('49.4s')).toBeInTheDocument();
    expect(screen.getByText('看多 72%')).toBeInTheDocument();
    expect(screen.getByText('情报面 · 进行中')).toBeInTheDocument();
    // 原始工具调用不再逐条铺进实时面板（页面其他位置的「趋势分析」技能名不算）。
    const liveItems = [...container.querySelectorAll('.chat-progress-item')];
    expect(liveItems.some((node) => node.textContent?.includes('趋势分析'))).toBe(false);
    // 结论限制为一行：超长推理被截断，避免实时面板被整段文本淹没。
    expect(screen.getByText(`${longReasoning.slice(0, 80)}…`)).toBeInTheDocument();
    expect(screen.queryByText(longReasoning)).not.toBeInTheDocument();
  });

  it('selects the default skill after loading skills', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByRole('checkbox', { name: '趋势分析' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '通用分析' })).not.toBeChecked();
  });

  it('keeps the restored session skills when the Skill catalog finishes loading', async () => {
    mockStoreState.selectedSkillIds = ['ma_golden_cross'];
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'bull_trend', name: '趋势分析', description: '默认趋势' },
        { id: 'ma_golden_cross', name: '均线金叉', description: '均线交叉' },
      ],
      default_skill_id: 'bull_trend',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByRole('checkbox', { name: '均线金叉' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: '趋势分析' })).not.toBeChecked();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续分析' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({ skills: ['ma_golden_cross'] }),
        expect.any(Object),
      );
    });
  });

  it('omits skills for an untouched new session so the server resolves its default', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByRole('checkbox', { name: '趋势分析' })).toBeChecked();
    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 AAPL' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalled());
    expect(mockStartStream.mock.calls.at(-1)?.[0]).not.toHaveProperty('skills');
  });

  it('omits skills when continuing a legacy session without persisted Skill state', async () => {
    mockStoreState.messages = [
      { id: 'legacy-user', role: 'user', content: '分析 AAPL' },
      { id: 'legacy-assistant', role: 'assistant', content: '历史分析结果' },
    ];
    mockStoreState.selectedSkillIds = null;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByRole('checkbox', { name: '趋势分析' })).toBeChecked();
    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续分析' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalled());
    expect(mockStartStream.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        message: '继续分析',
        session_id: 'session-1',
      }),
    );
    expect(mockStartStream.mock.calls.at(-1)?.[0]).not.toHaveProperty('skills');
  });

  it('sends multiple selected skills in order', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'bull_trend', name: '趋势分析', description: '默认趋势' },
        { id: 'ma_golden_cross', name: '均线金叉', description: '均线交叉' },
      ],
      default_skill_id: 'bull_trend',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('checkbox', { name: '均线金叉' }));
    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 600519' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '分析 600519',
          skills: ['bull_trend', 'ma_golden_cross'],
        }),
        expect.objectContaining({
          skillNames: ['趋势分析', '均线金叉'],
          skillName: '趋势分析、均线金叉',
        }),
      );
    });
  });

  it('groups empty-state quick questions by capability', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'chan_theory', name: '缠论', description: '结构分析' },
        { id: 'wave_theory', name: '波浪理论', description: '波浪分析' },
        { id: 'bull_trend', name: '趋势分析', description: '趋势分析' },
        { id: 'box_oscillation', name: '箱体震荡', description: '震荡区间' },
        { id: 'emotion_cycle', name: '情绪周期', description: '情绪周期' },
      ],
      default_skill_id: 'bull_trend',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByText('为你推荐')).toBeInTheDocument();
    expect(screen.getByText('趋势与结构')).toBeInTheDocument();
    expect(screen.getByText('震荡与周期')).toBeInTheDocument();
    expect(screen.getByText('跨市场')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '用缠论分析茅台' })).toBeInTheDocument();
  });

  it('adds the quick-question stock context only for Codex', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    mockGetSkills.mockResolvedValue({
      skills: [{ id: 'chan_theory', name: '缠论', description: '结构分析' }],
      default_skill_id: 'chan_theory',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );
    fireEvent.click(await screen.findByRole('button', { name: '用缠论分析茅台' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          context: { stock_code: '600519', stock_name: '贵州茅台' },
        }),
        expect.any(Object),
      );
    });
  });

  it('collapses the mobile skill picker by default and keeps selected skills when sending', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'bull_trend', name: '趋势分析', description: '默认趋势' },
        { id: 'ma_golden_cross', name: '均线金叉', description: '均线交叉' },
      ],
      default_skill_id: 'bull_trend',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const mobileToggle = await screen.findByRole('button', { name: '展开策略选择' });
    const skillPanel = screen.getByTestId('chat-skill-picker-panel');
    expect(mobileToggle).toHaveAttribute('aria-expanded', 'false');
    expect(skillPanel).toHaveClass('hidden');

    fireEvent.click(mobileToggle);

    expect(screen.getByRole('button', { name: '收起策略选择' })).toHaveAttribute('aria-expanded', 'true');
    expect(skillPanel).not.toHaveClass('hidden');
    expect(skillPanel).toHaveClass('flex');

    fireEvent.click(screen.getByRole('checkbox', { name: '均线金叉' }));
    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 600519' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '分析 600519',
          skills: ['bull_trend', 'ma_golden_cross'],
        }),
        expect.objectContaining({
          skillName: '趋势分析、均线金叉',
        }),
      );
    });

    expect(screen.getByRole('button', { name: '展开策略选择' })).toHaveAttribute('aria-expanded', 'false');
    expect(skillPanel).toHaveClass('hidden');
  });

  it('sends an explicit empty skills list when all concrete skills are cleared', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('checkbox', { name: '趋势分析' }));
    expect(screen.getByRole('checkbox', { name: '通用分析' })).toBeChecked();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 AAPL' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalled();
    });
    const lastCall = mockStartStream.mock.calls[mockStartStream.mock.calls.length - 1];
    expect(lastCall[0]).toEqual(expect.objectContaining({
      message: '分析 AAPL',
      skills: [],
    }));
    expect(lastCall[1]).toEqual(expect.objectContaining({
      skillNames: ['通用'],
      skillName: '通用',
    }));
  });

  it('caps concrete skill selection at three and re-enables choices after unselecting', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'bull_trend', name: '趋势分析', description: '默认趋势' },
        { id: 'ma_golden_cross', name: '均线金叉', description: '均线交叉' },
        { id: 'chan_theory', name: '缠论', description: '结构分析' },
        { id: 'wave_theory', name: '波浪理论', description: '波浪分析' },
      ],
      default_skill_id: 'bull_trend',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('checkbox', { name: '均线金叉' }));
    fireEvent.click(screen.getByRole('checkbox', { name: '缠论' }));

    const wave = screen.getByRole('checkbox', { name: '波浪理论' });
    expect(wave).toBeDisabled();

    fireEvent.click(screen.getByRole('checkbox', { name: '均线金叉' }));
    expect(wave).not.toBeDisabled();
  });

  it('quick questions override the current multi-skill selection', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'bull_trend', name: '趋势分析', description: '默认趋势' },
        { id: 'ma_golden_cross', name: '均线金叉', description: '均线交叉' },
        { id: 'chan_theory', name: '缠论', description: '结构分析' },
      ],
      default_skill_id: 'bull_trend',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('checkbox', { name: '均线金叉' }));
    fireEvent.click(screen.getByRole('button', { name: '用缠论分析茅台' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '用缠论分析茅台',
          skills: ['chan_theory'],
        }),
        expect.objectContaining({
          skillNames: ['缠论'],
          skillName: '缠论',
        }),
      );
    });
    expect(mockStartStream.mock.calls.at(-1)?.[0]?.context).toBeUndefined();
  });

  it('keeps a quick question in the input until the server accepts it', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [{ id: 'chan_theory', name: '缠论', description: '结构分析' }],
      default_skill_id: 'chan_theory',
    });
    mockStartStream.mockResolvedValueOnce(undefined);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const quickQuestion = await screen.findByRole('button', { name: '用缠论分析茅台' });
    await waitFor(() => expect(quickQuestion).toBeEnabled());
    fireEvent.click(quickQuestion);

    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));
    expect(screen.getByPlaceholderText(/分析 600519/)).toHaveValue('用缠论分析茅台');
  });

  it('submits the A-share SMIC quick question with an unambiguous stock context', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    mockGetSkills.mockResolvedValue({
      skills: [{ id: 'box_oscillation', name: '箱体震荡', description: '震荡区间' }],
      default_skill_id: 'box_oscillation',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await screen.findByText('Codex 当前可用范围');
    fireEvent.click(await screen.findByRole('button', { name: '用箱体震荡分析 A 股中芯国际 688981' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '用箱体震荡分析 A 股中芯国际 688981',
          skills: ['box_oscillation'],
          context: {
            stock_code: '688981',
            stock_name: '中芯国际',
          },
        }),
        expect.objectContaining({
          skillNames: ['箱体震荡'],
          skillName: '箱体震荡',
        }),
      );
    });
  });

  it('reuses the stock index for one unambiguous stock name', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.change(await screen.findByPlaceholderText(/分析 600519/), {
      target: { value: '茅台现在适合买入吗？' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.any(Object),
      );
    });
  });

  it('does not guess when one stock name maps to multiple markets', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.change(await screen.findByPlaceholderText(/分析 600519/), {
      target: { value: '分析阿里巴巴' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({ context: undefined }),
        expect.any(Object),
      );
    });
  });

  it('keeps assistant message actions directly activatable in the DOM', async () => {
    mockStoreState.messages = [
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强', skillName: '趋势分析' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const exportButton = await screen.findByRole('button', { name: '导出此条消息为 Markdown' });
    const actionGroup = exportButton.parentElement;

    expect(actionGroup).toHaveClass('chat-message-actions');
    expect(actionGroup?.className).not.toMatch(/pointer-events-none|opacity-0/);
  });

  it('sends exported markdown to notification channel and shows success feedback', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 600519' },
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强', skillName: '趋势分析' },
    ];
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: false,
      experimental: true,
      errorCode: 'command_not_found',
      message: 'Codex was not found',
    });
    mockFormatSessionAsMarkdown.mockReturnValue('# exported markdown');

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: '发送到已配置的通知机器人/邮箱' }));

    await waitFor(() => {
      expect(mockFormatSessionAsMarkdown).toHaveBeenCalledWith(mockStoreState.messages);
      expect(mockSendChat).toHaveBeenCalledWith('# exported markdown');
    });

    expect(await screen.findByText('已发送到通知渠道')).toBeInTheDocument();
  });

  it('shows parsed error feedback when notification delivery fails', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 AAPL' },
      { id: 'assistant-1', role: 'assistant', content: '短线震荡', skillName: '趋势分析' },
    ];
    mockSendChat.mockRejectedValue(
      createParsedApiError({
        title: '发送失败',
        message: '通知渠道不可用',
        category: 'unknown',
      }),
    );

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: '发送到已配置的通知机器人/邮箱' }));

    expect(await screen.findByText('通知渠道不可用')).toBeInTheDocument();
  });

  it('prevents duplicate notification sends while the request is in flight', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 TSLA' },
      { id: 'assistant-1', role: 'assistant', content: '波动较大', skillName: '趋势分析' },
    ];
    const deferred = createDeferred<{ success: boolean }>();
    mockSendChat.mockImplementation(() => deferred.promise);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const sendButton = await screen.findByRole('button', { name: '发送到已配置的通知机器人/邮箱' });
    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(mockSendChat).toHaveBeenCalledTimes(1);
      expect(sendButton).toBeDisabled();
    });

    fireEvent.click(sendButton);
    expect(mockSendChat).toHaveBeenCalledTimes(1);

    deferred.resolve({ success: true });

    await waitFor(() => {
      expect(sendButton).not.toBeDisabled();
    });
  });

  it('allows sending with base follow-up context before report hydration completes', async () => {
    const deferred = createDeferred<Awaited<ReturnType<typeof historyApi.getDetail>>>();

    vi.mocked(historyApi.getDetail).mockImplementation(() => deferred.promise);

    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0&recordId=1']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    const sendButton = screen.getByRole('button', { name: /^(发送|处理中\.\.\.)$/ });
    expect(sendButton).not.toBeDisabled();
    expect(screen.getByText('正在加载历史分析上下文；现在可直接发送追问。')).toBeInTheDocument();

    fireEvent.click(sendButton);

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '请深入分析 贵州茅台(600519)',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });

    deferred.resolve({
      meta: {
        id: 1,
        queryId: 'q-1',
        stockCode: '600519',
        stockName: '贵州茅台',
        reportType: 'detailed',
        createdAt: '2026-03-18T08:00:00Z',
        currentPrice: 1523.6,
        changePct: 1.8,
      },
      summary: {
        analysisSummary: '趋势延续',
        operationAdvice: '继续观察',
        trendPrediction: '高位震荡',
        sentimentScore: 78,
      },
      strategy: {
        stopLoss: '1450',
      },
    });

    await waitFor(() => {
      expect(screen.queryByText('正在加载历史分析上下文；现在可直接发送追问。')).not.toBeInTheDocument();
    });

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续分析成交量' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续分析成交量',
          context: expect.objectContaining({
            stock_code: '600519',
            stock_name: '贵州茅台',
          }),
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '如果不考虑 TTM 呢' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '如果不考虑 TTM 呢',
          context: expect.objectContaining({
            stock_code: '600519',
            stock_name: '贵州茅台',
          }),
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('uses hydrated report context when it finishes before sending', async () => {
    vi.mocked(historyApi.getDetail).mockResolvedValue({
      meta: {
        id: 1,
        queryId: 'q-1',
        stockCode: '600519',
        stockName: '贵州茅台',
        reportType: 'detailed',
        createdAt: '2026-03-18T08:00:00Z',
        currentPrice: 1523.6,
        changePct: 1.8,
      },
      summary: {
        analysisSummary: '趋势延续',
        operationAdvice: '继续观察',
        trendPrediction: '高位震荡',
        sentimentScore: 78,
      },
      strategy: {
        stopLoss: '1450',
      },
    });

    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0&recordId=1']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    await waitFor(() => {
      expect(screen.queryByText('正在加载历史分析上下文；现在可直接发送追问。')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '请深入分析 贵州茅台(600519)',
          context: expect.objectContaining({
            stock_code: '600519',
            stock_name: '贵州茅台',
            previous_price: 1523.6,
            previous_change_pct: 1.8,
            previous_strategy: expect.objectContaining({
              stopLoss: '1450',
            }),
          }),
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('falls back to base stock context when recordId is missing', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=AAPL']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 AAPL')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '请深入分析 AAPL',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
    expect(historyApi.getDetail).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看估值' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看估值',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches active stock context for explicit switch messages', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '换成 AAPL 看看' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '换成 AAPL 看看',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches Codex stock context when an explicit switch names one stock', async () => {
    mockGetStatus.mockResolvedValueOnce({
      backend: 'codex_app_server',
      available: true,
      experimental: true,
      errorCode: null,
      message: null,
    });
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析宁德时代' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '分析宁德时代',
          context: {
            stock_code: '300750',
            stock_name: '宁德时代',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches active stock context when a message names one new stock code', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '300750 怎么样' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '300750 怎么样',
          context: {
            stock_code: '300750',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看支撑位' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看支撑位',
          context: {
            stock_code: '300750',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches active stock context for a single new stock code question', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '300750 能买吗' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '300750 能买吗',
          context: {
            stock_code: '300750',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('resolves stock names for the default backend and prefers the CN listing over HK', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.change(await screen.findByPlaceholderText(/分析 600519/), {
      target: { value: '宁德时代怎么样' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '宁德时代怎么样',
          context: {
            stock_code: '300750',
            stock_name: '宁德时代',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('does not guess stock names when a default-backend message mentions two stocks', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析贵州茅台和宁德时代哪个好' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '分析贵州茅台和宁德时代哪个好',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('preserves hydrated report context when a follow-up mentions the active stock name', async () => {
    vi.mocked(historyApi.getDetail).mockResolvedValue({
      meta: {
        id: 1,
        queryId: 'q-1',
        stockCode: '600519',
        stockName: '贵州茅台',
        reportType: 'detailed',
        createdAt: '2026-03-18T08:00:00Z',
        currentPrice: 1523.6,
        changePct: 1.8,
      },
      summary: {
        analysisSummary: '趋势延续',
        operationAdvice: '继续观察',
        trendPrediction: '高位震荡',
        sentimentScore: 78,
      },
      strategy: {
        stopLoss: '1450',
      },
    });

    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0&recordId=1']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.queryByText('正在加载历史分析上下文；现在可直接发送追问。')).not.toBeInTheDocument();
    });

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '茅台现在能买吗' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '茅台现在能买吗',
          context: expect.objectContaining({
            stock_code: '600519',
            stock_name: '贵州茅台',
            previous_price: 1523.6,
            previous_change_pct: 1.8,
            previous_strategy: expect.objectContaining({
              stopLoss: '1450',
            }),
          }),
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches to the single new stock when the current stock appears first', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '先不看 600519，换成 AAPL 看看' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '先不看 600519，换成 AAPL 看看',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看支撑位' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看支撑位',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('keeps active stock context for compare messages', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '比较 600519 和 AAPL' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '比较 600519 和 AAPL',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('keeps active stock context for difference-style compare messages', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 600519 和 AAPL 的差异' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '分析 600519 和 AAPL 的差异',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('keeps active stock context when the compared stock appears first', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 AAPL 和 600519 的差异' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '分析 AAPL 和 600519 的差异',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('keeps active stock context for choice-style multi-stock messages', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: 'AAPL 和 TSLA 哪个更值得买' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: 'AAPL 和 TSLA 哪个更值得买',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches active stock context for single-stock difference phrasing', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析 AAPL 的差异化优势' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '分析 AAPL 的差异化优势',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('switches active stock context for lowercase US ticker switch messages', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '分析tsla' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '分析tsla',
          context: {
            stock_code: 'TSLA',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('keeps active stock context when clicking the current session', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '切换到对话 请简要分析 600519' }));
    expect(mockSwitchSession).not.toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看成交量' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看成交量',
          context: {
            stock_code: '600519',
            stock_name: '贵州茅台',
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('restores active stock context from loaded session messages', async () => {
    mockStoreState.messages = [
      { id: 'm-1', role: 'user', content: '请分析 600519' },
      { id: 'm-2', role: 'assistant', content: '600519 分析结果' },
      { id: 'm-3', role: 'user', content: '先不看 600519，换成 AAPL 看看' },
      { id: 'm-4', role: 'assistant', content: 'AAPL 分析结果' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByTestId('chat-workspace')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看支撑位' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看支撑位',
          context: {
            stock_code: 'AAPL',
            stock_name: null,
          },
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('clears active stock context when starting a new chat or switching sessions', async () => {
    mockStoreState.sessions = [
      ...mockStoreState.sessions,
      {
        session_id: 'session-2',
        title: '旧会话',
        message_count: 1,
        created_at: '2026-03-16T09:00:00Z',
        last_active: '2026-03-16T09:05:00Z',
      },
    ];

    const { unmount } = render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '开启新对话' }));
    expect(mockStartNewChat).toHaveBeenCalled();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看成交量' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看成交量',
          context: undefined,
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });

    unmount();
    mockStartStream.mockClear();

    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '切换到对话 旧会话' }));
    expect(mockSwitchSession).toHaveBeenCalledWith('session-2');

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看成交量' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看成交量',
          context: undefined,
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('deletes the session as soon as the confirmation is accepted', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '删除对话 请简要分析 600519' }));

    const dialog = await screen.findByRole('dialog', { name: '删除这条对话？' });
    expect(mockDeleteChatSession).not.toHaveBeenCalled();

    // 确认即删：不再有延迟窗口，也不需要等计时器。
    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(mockDeleteChatSession).toHaveBeenCalledWith('session-1'));
    expect(screen.queryByRole('dialog', { name: '删除这条对话？' })).not.toBeInTheDocument();
    // 删掉的正是当前会话，右侧对话区要跟着回到新对话。
    expect(mockStartNewChat).toHaveBeenCalled();
  });

  it('deletes the session whose delete button was clicked', async () => {
    mockStoreState.sessions = [
      ...mockStoreState.sessions,
      {
        session_id: 'session-2',
        title: '请简要分析 000001',
        message_count: 1,
        created_at: '2026-03-15T10:00:00Z',
        last_active: '2026-03-15T10:05:00Z',
      },
    ];
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    fireEvent.click(await screen.findByRole('button', { name: '删除对话 请简要分析 000001' }));

    // 确认框点名的是被点的那条，不是列表里的第一条。
    const dialog = await screen.findByRole('dialog', { name: '删除这条对话？' });
    expect(within(dialog).getByText('「请简要分析 000001」及其全部消息将被删除，删除后无法恢复。')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: '删除' }));

    await waitFor(() => expect(mockDeleteChatSession).toHaveBeenCalledWith('session-2'));
    expect(mockDeleteChatSession).not.toHaveBeenCalledWith('session-1');
  });

  it('reports a failed deletion and keeps the session in the list', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    mockDeleteChatSession.mockRejectedValueOnce(
      createParsedApiError({
        title: '删除失败',
        message: '会话不存在',
        category: 'unknown',
      }),
    );

    fireEvent.click(await screen.findByRole('button', { name: '删除对话 请简要分析 600519' }));
    fireEvent.click(within(await screen.findByRole('dialog', { name: '删除这条对话？' })).getByRole('button', { name: '删除' }));

    // 删除失败不能只写 console.error：列表里那条还在，用户唯一能看到的差别就是它没消失。
    expect(await screen.findByText('删除失败')).toBeInTheDocument();
    expect(screen.getByText('会话不存在')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '删除对话 请简要分析 600519' })).toBeInTheDocument();
    expect(mockStartNewChat).not.toHaveBeenCalled();
  });

  it('prefills the prompt query parameter without sending automatically', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?prompt=check%20my%20settings']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByDisplayValue('check my settings')).toBeInTheDocument();
    expect(mockStartStream).not.toHaveBeenCalled();
  });

  it('ignores malformed follow-up query params', async () => {
    render(
      <MemoryRouter initialEntries={['/chat?stock=%3Cscript%3E&name=Bad%0AName&recordId=abc']}>
        <ChatPage />
      </MemoryRouter>
    );

    expect(await screen.findByPlaceholderText(/分析 600519/)).toHaveValue('');
    expect(historyApi.getDetail).not.toHaveBeenCalled();
  });

  it('reprocesses follow-up query params when navigating to the same chat route again', async () => {
    const firstDeferred = createDeferred<Awaited<ReturnType<typeof historyApi.getDetail>>>();
    const secondDeferred = createDeferred<Awaited<ReturnType<typeof historyApi.getDetail>>>();

    vi.mocked(historyApi.getDetail)
      .mockImplementationOnce(() => firstDeferred.promise)
      .mockImplementationOnce(() => secondDeferred.promise);

    const router = createMemoryRouter(
      [{ path: '/chat', element: <ChatPage /> }],
      {
        initialEntries: ['/chat?stock=600519&name=%E8%B4%B5%E5%B7%9E%E8%8C%85%E5%8F%B0&recordId=1'],
      },
    );

    render(<RouterProvider router={router} />);

    expect(await screen.findByDisplayValue('请深入分析 贵州茅台(600519)')).toBeInTheDocument();
    expect(screen.getByText('正在加载历史分析上下文；现在可直接发送追问。')).toBeInTheDocument();

    await router.navigate('/chat?stock=AAPL&name=Apple&recordId=2');

    expect(await screen.findByDisplayValue('请深入分析 Apple(AAPL)')).toBeInTheDocument();

    firstDeferred.resolve({
      meta: {
        id: 1,
        queryId: 'q-1',
        stockCode: '600519',
        stockName: '贵州茅台',
        reportType: 'detailed',
        createdAt: '2026-03-18T08:00:00Z',
        currentPrice: 1523.6,
        changePct: 1.8,
      },
      summary: {
        analysisSummary: '趋势延续',
        operationAdvice: '继续观察',
        trendPrediction: '高位震荡',
        sentimentScore: 78,
      },
      strategy: {
        stopLoss: '1450',
      },
    });

    secondDeferred.resolve({
      meta: {
        id: 2,
        queryId: 'q-2',
        stockCode: 'AAPL',
        stockName: 'Apple',
        reportType: 'detailed',
        createdAt: '2026-03-18T09:00:00Z',
        currentPrice: 211.5,
        changePct: 2.4,
      },
      summary: {
        analysisSummary: '趋势走强',
        operationAdvice: '继续持有',
        trendPrediction: '短线偏强',
        sentimentScore: 81,
      },
      strategy: {
        stopLoss: '205',
      },
    });

    await waitFor(() => {
      expect(screen.queryByText('正在加载历史分析上下文；现在可直接发送追问。')).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '请深入分析 Apple(AAPL)',
          context: expect.objectContaining({
            stock_code: 'AAPL',
            stock_name: 'Apple',
            previous_price: 211.5,
            previous_change_pct: 2.4,
            previous_strategy: expect.objectContaining({
              stopLoss: '205',
            }),
          }),
        }),
        expect.objectContaining({
          skillName: '趋势分析',
        }),
      );
    });
  });

  it('shows a jump-to-latest action when new content arrives while the user is away from bottom', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 600519' },
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强', skillName: '趋势分析' },
    ];

    const { rerender } = render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const viewport = await screen.findByTestId('chat-message-scroll');
    Object.defineProperty(viewport, 'scrollTop', { configurable: true, value: 0 });
    Object.defineProperty(viewport, 'clientHeight', { configurable: true, value: 400 });
    Object.defineProperty(viewport, 'scrollHeight', { configurable: true, value: 1200 });

    fireEvent.scroll(viewport);

    mockStoreState.messages = [
      ...mockStoreState.messages,
      { id: 'assistant-2', role: 'assistant', content: '新的补充分析', skillName: '趋势分析' },
    ];

    rerender(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>
    );

    const jumpButton = await screen.findByRole('button', { name: '查看最新消息' });
    expect(jumpButton).toBeInTheDocument();

    fireEvent.click(jumpButton);

    expect(HTMLElement.prototype.scrollIntoView).toHaveBeenCalled();
  });

  it('keeps the composer editable and offers queueing while a reply is generating', async () => {
    mockStoreState.loading = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/分析 600519/);
    await waitFor(() => expect(input).toBeEnabled());
    expect(screen.getByRole('button', { name: '停止分析' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '排队发送' })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: '下一轮问题' } });

    expect(input).toHaveValue('下一轮问题');
    expect(screen.getByRole('button', { name: '排队发送' })).toBeEnabled();
  });

  it('queues the next message during loading and auto-sends it after the turn finishes', async () => {
    mockStoreState.loading = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/分析 600519/);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: '下一轮问题' } });
    fireEvent.click(screen.getByRole('button', { name: '排队发送' }));

    expect(screen.getByTestId('chat-queued-message')).toHaveTextContent('下一轮问题');
    expect(input).toHaveValue('');
    expect(screen.getByRole('button', { name: '取消排队' })).toBeInTheDocument();
    expect(mockStartStream).not.toHaveBeenCalled();

    mockStoreState.loading = false;
    fireEvent.change(input, { target: { value: '继续输入' } });

    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));
    expect(mockStartStream.mock.calls[0][0]).toEqual(expect.objectContaining({
      message: '下一轮问题',
      session_id: 'session-1',
    }));
    expect(screen.queryByTestId('chat-queued-message')).not.toBeInTheDocument();
    // 排队消息自动发出时，不能顺手擦掉用户已经在输入框里写的下一段草稿。
    expect(input).toHaveValue('继续输入');
  });

  it('preserves an attached image and selected skills when a queued message auto-sends', async () => {
    mockGetSkills.mockResolvedValue({
      skills: [
        { id: 'bull_trend', name: '趋势分析', description: '默认趋势' },
        { id: 'ma_golden_cross', name: '均线金叉', description: '均线交叉' },
      ],
      default_skill_id: 'bull_trend',
    });
    mockStoreState.loading = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('checkbox', { name: '均线金叉' }));
    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });
    await screen.findByAltText('待发送的图片');
    const input = screen.getByPlaceholderText(/分析 600519/);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: '带图继续问' } });
    fireEvent.click(screen.getByRole('button', { name: '排队发送' }));

    expect(screen.getByTestId('chat-queued-message')).toHaveTextContent('带图继续问');
    expect(screen.getByTestId('chat-queued-message')).toHaveTextContent('含图片');
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();

    mockStoreState.loading = false;
    fireEvent.change(input, { target: { value: 'x' } });

    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));
    const [payload, meta] = mockStartStream.mock.calls[0];
    expect(payload).toEqual(expect.objectContaining({
      message: '带图继续问',
      skills: ['bull_trend', 'ma_golden_cross'],
      image_mime: 'image/png',
      image_base64: 'iVBORw==',
    }));
    expect(meta).toEqual(expect.objectContaining({
      imageDataUrl: 'data:image/png;base64,iVBORw==',
    }));
  });

  it('drops a queued message when the user stops the current turn', async () => {
    mockStoreState.loading = true;

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/分析 600519/);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: '停止前排队' } });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByTestId('chat-queued-message')).toHaveTextContent('停止前排队');

    fireEvent.click(screen.getByRole('button', { name: '停止分析' }));

    expect(mockStopStream).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('chat-queued-message')).not.toBeInTheDocument();

    mockStoreState.loading = false;
    fireEvent.change(input, { target: { value: 'x' } });
    await act(async () => {});
    expect(mockStartStream).not.toHaveBeenCalled();
  });

  it('drops a queued message when switching sessions', async () => {
    mockStoreState.loading = true;
    mockStoreState.sessions = [
      ...mockStoreState.sessions,
      {
        session_id: 'session-2',
        title: '另一条对话',
        message_count: 1,
        created_at: '2026-03-15T10:00:00Z',
        last_active: '2026-03-15T10:05:00Z',
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = await screen.findByPlaceholderText(/分析 600519/);
    await waitFor(() => expect(input).toBeEnabled());
    fireEvent.change(input, { target: { value: '切换前排队' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(screen.getByTestId('chat-queued-message')).toHaveTextContent('切换前排队');

    fireEvent.click(screen.getByRole('button', { name: /切换到对话 另一条对话/ }));
    expect(mockSwitchSession).toHaveBeenCalledWith('session-2');
    expect(screen.queryByTestId('chat-queued-message')).not.toBeInTheDocument();

    await act(async () => {});
    mockStoreState.loading = false;
    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), { target: { value: 'x' } });
    await act(async () => {});
    expect(mockStartStream).not.toHaveBeenCalled();
  });
  it('runs deep research from the toolbar and renders the report with sources', async () => {
    mockResearch.mockResolvedValue({
      success: true,
      content: '## 研究结论\n\n景气度向上。',
      sources: ['Sub-question 1: 行业景气度', 'Sub-question 2: 主要风险'],
      token_usage: 1234,
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '打开深度研究' });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '深度研究' });
    fireEvent.change(within(dialog).getByLabelText('研究问题'), {
      target: { value: '分析 AI 算力产业链' },
    });
    fireEvent.change(within(dialog).getByLabelText(/关联股票代码/), {
      target: { value: 'sh600519' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始研究' }));

    await waitFor(() => expect(mockResearch).toHaveBeenCalledWith(
      '分析 AI 算力产业链',
      '600519',
      expect.objectContaining({
        sessionId: 'session-1',
        requestId: expect.stringMatching(/^research-/),
        signal: expect.any(AbortSignal),
      }),
    ));
    expect(await within(dialog).findByText('研究结论')).toBeInTheDocument();
    expect(within(dialog).getByText('消耗 1234 tokens')).toBeInTheDocument();
    expect(within(dialog).getByText('Sub-question 1: 行业景气度')).toBeInTheDocument();
    expect(within(dialog).getByText('Sub-question 2: 主要风险')).toBeInTheDocument();

    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: '深度研究' })).not.toBeInTheDocument();
  });

  it('shows the Deep Research failure reason returned by the API', async () => {
    mockResearch.mockResolvedValue({
      success: false,
      content: '',
      sources: [],
      token_usage: 0,
      error: 'Deep research timed out after 180s',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '打开深度研究' });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '深度研究' });
    fireEvent.change(within(dialog).getByLabelText('研究问题'), {
      target: { value: '分析 AI 算力产业链' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始研究' }));

    expect(await within(dialog).findByText('Deep research timed out after 180s')).toBeInTheDocument();
    expect(within(dialog).queryByText('研究结果')).not.toBeInTheDocument();
  });

  it('persists a completed Deep Research report and offers to continue the conversation', async () => {
    mockResearch.mockResolvedValue({
      success: true,
      content: '## 研究结论\n\n景气度向上。',
      sources: ['Sub-question 1: 行业景气度'],
      token_usage: 900,
      session_id: 'session-1',
      user_message_id: 100,
      assistant_message_id: 101,
      request_id: 'research-1',
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '打开深度研究' });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '深度研究' });
    fireEvent.change(within(dialog).getByLabelText('研究问题'), {
      target: { value: '分析 AI 算力产业链' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始研究' }));

    expect(await within(dialog).findByText('已保存到当前对话')).toBeInTheDocument();
    expect(mockRefreshSessionDetail).toHaveBeenCalledWith('session-1');
    expect(mockLoadSessions).toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: '继续追问' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '深度研究' })).not.toBeInTheDocument();
    });
    await waitFor(() => {
      expect(screen.getByPlaceholderText(/分析 600519/)).toHaveFocus();
    });
  });

  it('cancels an in-flight Deep Research request from the dialog', async () => {
    const deferred = createDeferred<{
      success: boolean;
      content: string;
      sources: string[];
      token_usage: number;
      error?: string;
      cancelled?: boolean;
    }>();
    mockResearch.mockReturnValue(deferred.promise);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '打开深度研究' });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '深度研究' });
    fireEvent.change(within(dialog).getByLabelText('研究问题'), {
      target: { value: '分析 AI 算力产业链' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始研究' }));

    const stopButton = await within(dialog).findByRole('button', { name: '停止研究' });
    fireEvent.click(stopButton);
    await waitFor(() => expect(mockCancelResearch).toHaveBeenCalledTimes(1));

    deferred.resolve({
      success: false,
      content: '',
      sources: [],
      token_usage: 0,
      error: 'Deep research cancelled',
      cancelled: true,
    });

    expect(await within(dialog).findByText('已取消深度研究。')).toBeInTheDocument();
    expect(within(dialog).queryByText('Deep research cancelled')).not.toBeInTheDocument();
  });

  it('cancels an in-flight Deep Research request when the dialog is closed', async () => {
    const deferred = createDeferred<Record<string, unknown>>();
    mockResearch.mockReturnValue(deferred.promise);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '打开深度研究' });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '深度研究' });
    fireEvent.change(within(dialog).getByLabelText('研究问题'), {
      target: { value: '分析 AI 算力产业链' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始研究' }));
    await within(dialog).findByRole('button', { name: '停止研究' });

    fireEvent.click(within(dialog).getByRole('button', { name: '关闭窗口' }));

    await waitFor(() => expect(mockCancelResearch).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('dialog', { name: '深度研究' })).not.toBeInTheDocument();
  });

  it('shows streamed Deep Research phase progress before the report arrives', async () => {
    const deferred = createDeferred<{
      success: boolean;
      content: string;
      sources: string[];
      token_usage: number;
    }>();
    let emitProgress: ((event: ResearchProgressEvent) => void) | undefined;
    mockResearch.mockImplementation((...args: unknown[]) => {
      const options = args[2] as { onProgress?: (event: ResearchProgressEvent) => void } | undefined;
      emitProgress = options?.onProgress;
      return deferred.promise;
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '打开深度研究' });
    await waitFor(() => expect(trigger).toBeEnabled());
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '深度研究' });
    fireEvent.change(within(dialog).getByLabelText('研究问题'), {
      target: { value: '分析 AI 算力产业链' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: '开始研究' }));
    await waitFor(() => expect(emitProgress).toBeDefined());

    act(() => emitProgress?.({ phase: 'decompose', message: '' }));
    expect(await within(dialog).findByText('正在拆解研究问题…')).toBeInTheDocument();

    act(() => emitProgress?.({
      phase: 'search',
      message: '',
      progress: 0.5,
      index: 1,
      total: 2,
      question: '行业景气度',
    }));
    expect(await within(dialog).findByText('正在研究第 1/2 个子问题：行业景气度')).toBeInTheDocument();
    expect(within(dialog).getByRole('progressbar')).toHaveAttribute('aria-valuenow', '51');

    deferred.resolve({ success: true, content: '## 报告', sources: [], token_usage: 10 });
    expect(await within(dialog).findByText('研究结果')).toBeInTheDocument();
  });

  it('renders expandable answer evidence with tool sources and data gaps', async () => {
    mockStoreState.messages = [
      {
        id: '42',
        role: 'assistant',
        content: '持仓整体稳健。',
        evidence: {
          generatedAt: '2026-12-20T10:00:00+08:00',
          tools: [
            {
              step: 1,
              tool: 'get_portfolio_snapshot',
              displayName: '获取持仓快照',
              argumentsPreview: '{"include_ledger":true}',
              success: true,
              duration: 0.2,
              cached: false,
              timeout: false,
              guarded: false,
              error: null,
              timestamp: '2026-12-20T10:00:00+08:00',
            },
          ],
          dataGaps: [
            { type: 'tool_timeout', displayName: '搜索股票新闻', message: '工具调用超时' },
          ],
        },
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const panel = await screen.findByTestId('chat-evidence-panel-42');
    expect(within(panel).getByText('回答依据')).toBeInTheDocument();
    expect(within(panel).getByText(/1 个工具调用/)).toBeInTheDocument();
    expect(within(panel).getByText(/1 项数据缺失/)).toBeInTheDocument();

    fireEvent.click(within(panel).getByRole('button', { expanded: false }));
    expect(within(panel).getByTestId('chat-evidence-tool')).toHaveTextContent('获取持仓快照');
    expect(within(panel).getByText(/工具调用超时/)).toBeInTheDocument();
  });

  it('collects negative feedback with a failure reason and comment', async () => {
    mockStoreState.messages = [{ id: '42', role: 'assistant', content: '回答' }];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const bar = await screen.findByTestId('chat-feedback-42');
    fireEvent.click(within(bar).getByRole('button', { name: '没有帮助' }));
    const reasons = await screen.findByTestId('chat-feedback-reasons');
    fireEvent.click(within(reasons).getByRole('button', { name: '数据错误' }));
    fireEvent.change(within(reasons).getByPlaceholderText('补充说明（可选）'), {
      target: { value: '价格不对' },
    });
    fireEvent.click(within(reasons).getByRole('button', { name: '提交反馈' }));

    await waitFor(() => expect(mockSubmitMessageFeedback).toHaveBeenCalledWith(42, {
      rating: 'down',
      reasonCode: 'wrong_data',
      comment: '价格不对',
    }));
  });

  it('opens the long-term memory dialog and adds a memory', async () => {
    mockGetMemories.mockResolvedValueOnce([
      {
        id: 1,
        category: 'preference',
        content: '回答先给结论',
        createdAt: null,
        updatedAt: null,
      },
    ]);

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('chat-memory-button'));
    const dialog = await screen.findByTestId('agent-memory-dialog');
    expect(await within(dialog).findByText('回答先给结论')).toBeInTheDocument();

    fireEvent.change(within(dialog).getByPlaceholderText('例如：回答尽量简洁，先给结论再列依据'), {
      target: { value: '关注半导体板块' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: /添加记忆/ }));

    await waitFor(() => expect(mockCreateMemory).toHaveBeenCalledWith({
      category: 'preference',
      content: '关注半导体板块',
    }));
  });
});

describe('extractStockCodeFromMessage', () => {
  it('returns 6-digit A-share code', () => {
    expect(extractStockCodeFromMessage('分析 600519 趋势')).toBe('600519');
    expect(extractStockCodeFromMessage('002460')).toBe('002460');
  });

  it('returns HK prefixed code (normalized)', () => {
    expect(extractStockCodeFromMessage('分析 hk00700')).toBe('HK00700');
  });

  it('returns .HK suffix code (normalized to canonical)', () => {
    expect(extractStockCodeFromMessage('00700.HK')).toBe('HK00700');
    expect(extractStockCodeFromMessage('1810.HK')).toBe('HK01810');
  });

  it('returns code with .SH/.SZ suffix (normalized)', () => {
    expect(extractStockCodeFromMessage('看 600519.SH')).toBe('600519');
    expect(extractStockCodeFromMessage('000001.SZ')).toBe('000001');
  });

  it('returns US ticker like AAPL', () => {
    expect(extractStockCodeFromMessage('分析 AAPL 走势')).toBe('AAPL');
    expect(extractStockCodeFromMessage('TSLA')).toBe('TSLA');
    expect(extractStockCodeFromMessage('分析 BRK.B')).toBe('BRK.B');
  });

  it('does NOT return finance abbreviations as tickers', () => {
    expect(extractStockCodeFromMessage('如果不考虑 TTM 呢')).toBeNull();
    expect(extractStockCodeFromMessage('市盈率 TTM 怎么看')).toBeNull();
    expect(extractStockCodeFromMessage('PE 怎么看')).toBeNull();
    expect(extractStockCodeFromMessage('MACD 还没金叉吗')).toBeNull();
    expect(extractStockCodeFromMessage('RSI 怎么看')).toBeNull();
    expect(extractStockCodeFromMessage('WHAT IS PE')).toBeNull();
    expect(extractStockCodeFromMessage('PE IS HIGH')).toBeNull();
    expect(extractStockCodeFromMessage('WHAT IS TTM')).toBeNull();
  });

  it('does NOT return contextual moving-average MA as a ticker', () => {
    expect(extractStockCodeFromMessage('分析 MA 均线')).toBeNull();
    expect(extractStockCodeFromMessage('看看 MA 怎么排列')).toBeNull();
    expect(extractStockCodesFromMessage('MA 和 RSI 的指标怎么看')).toEqual([]);
    expect(extractStockCodeFromMessage('分析 KDJ 指标')).toBeNull();
    expect(extractStockCodeFromMessage('KDJ 怎么看')).toBeNull();
  });

  it('skips finance abbreviations before a real ticker', () => {
    expect(extractStockCodeFromMessage('PE AAPL 怎么看')).toBe('AAPL');
    expect(extractStockCodeFromMessage('TTM AAPL 怎么看')).toBe('AAPL');
    expect(extractStockCodeFromMessage('MACD AAPL 怎么看')).toBe('AAPL');
    expect(extractStockCodeFromMessage('WHAT IS PE AAPL')).toBe('AAPL');
  });

  it('does NOT return exchange prefixes as tickers', () => {
    expect(extractStockCodeFromMessage('分析 SH 走势')).toBeNull();
    expect(extractStockCodeFromMessage('看看 BJ')).toBeNull();
    expect(extractStockCodeFromMessage('HK')).toBeNull();
    expect(extractStockCodeFromMessage('买入 SZ')).toBeNull();
    expect(extractStockCodeFromMessage('US 市场')).toBeNull();
    expect(extractStockCodeFromMessage('SS')).toBeNull();
  });

  it('returns null for messages without stock codes', () => {
    expect(extractStockCodeFromMessage('茅台现在适合买入吗')).toBeNull();
    expect(extractStockCodeFromMessage('大盘走势如何')).toBeNull();
  });

  it('matches prefixed code like SH600519 (normalized)', () => {
    expect(extractStockCodeFromMessage('分析 SH600519')).toBe('600519');
  });

  it('returns SZ-prefixed code when standalone (normalized)', () => {
    expect(extractStockCodeFromMessage('SZ000001')).toBe('000001');
  });

  it('returns all stock codes in message order', () => {
    expect(extractStockCodesFromMessage('分析 600519 和 AAPL 的差异')).toEqual(['600519', 'AAPL']);
    expect(extractStockCodesFromMessage('分析 AAPL 和 600519 的差异')).toEqual(['AAPL', '600519']);
    expect(extractStockCodesFromMessage('AAPL 和 TSLA 哪个更值得买')).toEqual(['AAPL', 'TSLA']);
    expect(extractStockCodesFromMessage('比较 BRK.B 和 AAPL')).toEqual(['BRK.B', 'AAPL']);
  });

  it('extracts lowercase tickers only with explicit stock intent hints', () => {
    expect(extractStockCodesFromMessage('分析tsla')).toEqual(['TSLA']);
    expect(extractStockCodesFromMessage('看看 tsla')).toEqual(['TSLA']);
    expect(extractStockCodesFromMessage('aapl 和 tsla 哪个更值得买')).toEqual(['AAPL', 'TSLA']);
    expect(extractStockCodesFromMessage('hello tsla')).toEqual([]);
  });

  it('returns all HK and A-share variants without exchange affix tokens', () => {
    expect(extractStockCodesFromMessage('比较 01810 和 AAPL')).toEqual(['HK01810', 'AAPL']);
    expect(extractStockCodesFromMessage('比较 1810.HK 和 AAPL')).toEqual(['HK01810', 'AAPL']);
    expect(extractStockCodesFromMessage('比较 600519.SH 和 AAPL')).toEqual(['600519', 'AAPL']);
    expect(extractStockCodesFromMessage('比较 000001.SZ 和 SS')).toEqual(['000001']);
    expect(extractStockCodesFromMessage('比较 SH600519 和 AAPL')).toEqual(['600519', 'AAPL']);
    expect(extractStockCodesFromMessage('比较 SZ000001 和 AAPL')).toEqual(['000001', 'AAPL']);
    expect(extractStockCodesFromMessage('比较 BJ920748 和 AAPL')).toEqual(['920748', 'AAPL']);
    expect(extractStockCodesFromMessage('比较 HK01810 和 AAPL')).toEqual(['HK01810', 'AAPL']);
  });

  it('does not return denied abbreviations in multi-code extraction', () => {
    expect(extractStockCodesFromMessage('如果不考虑 TTM 和 PE')).toEqual([]);
    expect(extractStockCodesFromMessage('MACD AAPL 和 RSI')).toEqual(['AAPL']);
    expect(extractStockCodesFromMessage('KDJ AAPL 怎么看')).toEqual(['AAPL']);
  });
});

describe('watchlist button with code variants', () => {
  // 首次加载失败时 watchlistCodes 保持空数组，按钮就渲染成「加入自选」——把「没读到」
  // 当成「不在自选里」这个结论展示给用户，而点击还会按这个错误前提去写。
  it('does not present "加入自选" as fact when the watchlist failed to load', async () => {
    mockGetWatchlist.mockRejectedValue(new Error('watchlist unavailable'));

    render(
      <MemoryRouter>
        <ChatPage />
      </MemoryRouter>,
    );

    const textarea = await screen.findByPlaceholderText(/例如/);
    fireEvent.change(textarea, { target: { value: '分析 600519.SH' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText(/自选列表加载失败/)).toBeInTheDocument();
    expect(screen.queryByText('加入自选')).not.toBeInTheDocument();
    expect(screen.queryByText('从自选删除')).not.toBeInTheDocument();

    // 重新加载成功后回到正常态：确实在自选里就显示「从自选删除」。
    mockGetWatchlist.mockResolvedValue(['600519']);
    fireEvent.click(screen.getByRole('button', { name: '重新加载自选' }));

    expect(await screen.findByText('从自选删除')).toBeInTheDocument();
    expect(screen.queryByText(/自选列表加载失败/)).not.toBeInTheDocument();
  });

  it('shows "从自选删除" when canonical code is in watchlist and user inputs variant', async () => {
    mockGetWatchlist.mockResolvedValue(['600519', 'HK01810']);

    render(
      <MemoryRouter>
        <ChatPage />
      </MemoryRouter>,
    );

    const textarea = await screen.findByPlaceholderText(/例如/);
    fireEvent.change(textarea, { target: { value: '分析 600519.SH' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText('从自选删除')).toBeInTheDocument();
  });

  it('does not send when Enter confirms an IME composition', async () => {
    render(
      <MemoryRouter>
        <ChatPage />
      </MemoryRouter>,
    );

    const textarea = await screen.findByPlaceholderText(/例如/);
    fireEvent.change(textarea, { target: { value: '分析 600519' } });
    mockStartStream.mockClear();

    const composingEnter = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    Object.defineProperty(composingEnter, 'isComposing', { value: true });
    fireEvent(textarea, composingEnter);

    expect(mockStartStream).not.toHaveBeenCalled();

    // 普通回车仍然发送。
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(mockStartStream).toHaveBeenCalledTimes(1);
  });

  it('shows "从自选删除" for HK variant codes', async () => {
    mockGetWatchlist.mockResolvedValue(['HK01810']);

    render(
      <MemoryRouter>
        <ChatPage />
      </MemoryRouter>,
    );

    const textarea = await screen.findByPlaceholderText(/例如/);
    fireEvent.change(textarea, { target: { value: '分析 1810.HK' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText('从自选删除')).toBeInTheDocument();
  });

  it('matches raw HK watchlist entries before rendering the watchlist action', async () => {
    mockGetWatchlist.mockResolvedValue(['01810']);

    render(
      <MemoryRouter>
        <ChatPage />
      </MemoryRouter>,
    );

    const textarea = await screen.findByPlaceholderText(/例如/);
    fireEvent.change(textarea, { target: { value: '分析 1810.HK' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });

    expect(await screen.findByText('从自选删除')).toBeInTheDocument();
  });

  it('removes the matched raw HK watchlist entry instead of adding a duplicate variant', async () => {
    mockGetWatchlist.mockResolvedValue(['00700']);
    mockRemoveFromWatchlist.mockResolvedValue([]);

    render(
      <MemoryRouter>
        <ChatPage />
      </MemoryRouter>,
    );

    const textarea = await screen.findByPlaceholderText(/例如/);
    fireEvent.change(textarea, { target: { value: '分析 00700.HK' } });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    fireEvent.click(await screen.findByText('从自选删除'));

    await waitFor(() => {
      expect(mockRemoveFromWatchlist).toHaveBeenCalledWith('00700');
    });
    expect(mockAddToWatchlist).not.toHaveBeenCalled();
  });

  it('renders an action proposal card and creates the rule on confirm', async () => {
    mockCreateAlertRule.mockResolvedValue({
      id: 1,
      name: '600519 price above 1800',
      targetScope: 'single_symbol',
      target: '600519',
      alertType: 'price_cross',
      parameters: { direction: 'above', price: 1800 },
      severity: 'info',
      enabled: true,
      source: 'api',
    });
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '分析 600519' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '建议关注该价格位',
        actionProposals: [
          {
            kind: 'alert_create',
            summary: '「600519」价格上穿 ¥1800',
            // proposal 是后端原样的 snake_case 请求体
            proposal: {
              name: '600519 price above 1800',
              target_scope: 'single_symbol',
              target: '600519',
              alert_type: 'price_cross',
              parameters: { direction: 'above', price: 1800 },
              severity: 'info',
            },
          },
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('「600519」价格上穿 ¥1800')).toBeInTheDocument();
    expect(screen.getByText('待确认操作')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    await waitFor(() => expect(mockCreateAlertRule).toHaveBeenCalledTimes(1));
    // apply 分支把 snake_case 转成客户端入参形状后再调 createRule
    expect(mockCreateAlertRule).toHaveBeenCalledWith(
      expect.objectContaining({ target: '600519', alertType: 'price_cross' }),
    );
    expect(await screen.findByText('已提交')).toBeInTheDocument();
  });

  it('shows config old-to-new previews and strips them before submitting', async () => {
    mockUpdateSystemConfig.mockResolvedValue({ success: true });
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '帮我把实时行情关掉' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已生成配置修改提案',
        actionProposals: [
          {
            kind: 'config_update',
            summary: '修改 1 项系统配置：ENABLE_REALTIME_QUOTE',
            proposal: {
              config_version: 'v1',
              items: [{ key: 'ENABLE_REALTIME_QUOTE', value: 'false' }],
              preview: [{ key: 'ENABLE_REALTIME_QUOTE', from: 'true', to: 'false' }],
            },
          },
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('将修改')).toBeInTheDocument();
    expect(screen.getAllByText(/ENABLE_REALTIME_QUOTE/).length).toBeGreaterThanOrEqual(2);
    expect(screen.getByText('true')).toBeInTheDocument();
    expect(screen.getByText('false')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    await waitFor(() => expect(mockUpdateSystemConfig).toHaveBeenCalledTimes(1));
    expect(mockUpdateSystemConfig).toHaveBeenCalledWith({
      configVersion: 'v1',
      items: [{ key: 'ENABLE_REALTIME_QUOTE', value: 'false' }],
    });
  });

  it('does not refetch the watchlist after a proposal', async () => {
    mockCreateAlertRule.mockResolvedValue({ id: 1 });
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '分析 600519' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已生成提案',
        actionProposals: [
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
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('「600519」价格上穿 ¥1800')).toBeInTheDocument();
    await waitFor(() => expect(mockGetWatchlist).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    await waitFor(() => expect(mockCreateAlertRule).toHaveBeenCalledTimes(1));
    expect(await screen.findByText('已提交')).toBeInTheDocument();
    // 交易/告警不碰这份状态，不该多打一次配置接口
    expect(mockGetWatchlist).toHaveBeenCalledTimes(1);
  });

  it('renders one card per proposal and tracks their status independently', async () => {
    mockAddToWatchlist.mockResolvedValue(['600519']);
    mockCreateAlertRule.mockResolvedValue({ id: 2 });
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '两只都处理一下' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已生成两条提案',
        actionProposals: [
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
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('为「600519」创建价格告警')).toBeInTheDocument();
    expect(screen.getByText('为「300750」创建价格告警')).toBeInTheDocument();
    // 两张卡片各自一个确认按钮
    const confirmButtons = screen.getAllByRole('button', { name: '确认' });
    expect(confirmButtons).toHaveLength(2);

    fireEvent.click(confirmButtons[0]);

    // 只提交被点的那一张，另一张仍在等待确认
    await waitFor(() => expect(mockCreateAlertRule).toHaveBeenCalledTimes(1));
    expect(mockCreateAlertRule).toHaveBeenCalledWith(expect.objectContaining({ name: '600519 price above 1800' }));
    expect(await screen.findByText('已提交')).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: '确认' })).toHaveLength(1);
  });

  it('keeps a failed proposal card actionable and shows why it failed', async () => {
    mockCreateAlertRule.mockRejectedValue(new Error('boom'));
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '给 600519 建价格告警' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已生成提案',
        actionProposals: [
          {
            kind: 'alert_create',
            summary: '为「600519」创建价格告警',
            proposal: { name: '600519 price above 1800' },
          },
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('为「600519」创建价格告警')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    // 失败原因来自 getParsedApiError（这里就是 Error('boom') 的 message），
    // 而不是诱导用户无限重试的通用文案。
    expect(await screen.findByText('boom')).toBeInTheDocument();
    // 失败态必须仍然可操作：确认（即重试）与取消都还在，用户不会被动卡死。
    expect(screen.getByRole('button', { name: '确认' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
  });

  it('renders a failure state when a notification test reports success: false', async () => {
    mockTestNotificationChannel.mockResolvedValue({
      success: false,
      message: 'feishu 通知测试失败',
      errorCode: 'send_failed',
      retryable: false,
    });
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '测试一下飞书通知' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已生成提案',
        actionProposals: [
          {
            kind: 'notification_test',
            summary: '向通知渠道「feishu」发送测试消息',
            proposal: { channel: 'feishu' },
          },
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('向通知渠道「feishu」发送测试消息')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '确认' }));

    // 2xx + success:false 必须进入失败态并展示渠道原因，而不是显示「已提交」。
    expect(await screen.findByText('feishu 通知测试失败')).toBeInTheDocument();
    expect(screen.queryByText('已提交')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '确认' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
  });

  it('dismisses an action proposal card on cancel', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '分析 600519' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '建议关注该价格位',
        actionProposals: [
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
        ],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('「600519」价格上穿 ¥1800')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    expect(screen.queryByText('「600519」价格上穿 ¥1800')).not.toBeInTheDocument();
    expect(mockCreateAlertRule).not.toHaveBeenCalled();
  });
});

describe('chat composer image input', () => {
  it('accepts a pasted image and shows a removable thumbnail', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    const textarea = screen.getByRole('textbox');
    fireEvent.paste(textarea, {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });

    // 缩略图出现，并且在发送前可以删掉
    expect(await screen.findByAltText('待发送的图片')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '移除图片' }));
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();
  });

  it('rejects an oversized image before sending', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    const textarea = screen.getByRole('textbox');
    fireEvent.paste(textarea, { clipboardData: { files: [big], items: [], types: ['Files'] } });

    expect(await screen.findByText(/图片过大/)).toBeInTheDocument();
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();
  });

  it('rejects an unsupported file type before sending', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const pdf = new File([new Uint8Array([0x25, 0x50, 0x44, 0x46])], 'report.pdf', { type: 'application/pdf' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [pdf], items: [], types: ['Files'] },
    });

    expect(await screen.findByText(/不支持的图片类型/)).toBeInTheDocument();
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();
  });

  it('keeps the send button enabled when only an image is attached', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });
    await screen.findByAltText('待发送的图片');

    // 只贴图不打字是受支持的一轮（后端为此把 message 改成可选），所以按钮必须可点
    expect(screen.getByRole('button', { name: '发送' })).toBeEnabled();
  });

  it('shows a reading-image state while the image is being processed', async () => {
    let capturedMeta: { onAccepted?: () => void } | undefined;
    mockStartStream.mockImplementation(async (_payload, meta) => { capturedMeta = meta; });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });
    await screen.findByAltText('待发送的图片');

    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    // 视觉前置最多 60 秒，没有这句用户看到的是一个死请求
    expect(await screen.findByText('正在读取图片…')).toBeInTheDocument();
    act(() => { capturedMeta?.onAccepted?.(); });
    expect(screen.queryByText('正在读取图片…')).not.toBeInTheDocument();
  });

  it('opens the sent image in a viewer when the bubble thumbnail is clicked', async () => {
    mockStoreState.messages = [
      { id: 'm-1', role: 'user', content: '这是什么', imageDataUrl: 'data:image/png;base64,iVBORw==' },
      { id: 'm-2', role: 'assistant', content: '一张 K 线图' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await screen.findByAltText('已发送的图片');
    // 关着的时候不能先有个 dialog 挂在那儿，否则下面测不出「点开」这个动作。
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '查看图片' }));

    const dialog = screen.getByRole('dialog');
    // 气泡和灯箱里各有一张 alt 相同的图，必须限定在 dialog 内取，否则取到的是气泡那张。
    const viewerImage = within(dialog).getByAltText('已发送的图片');
    expect(viewerImage).toHaveAttribute('src', 'data:image/png;base64,iVBORw==');
    expect(within(dialog).getByRole('heading')).toHaveTextContent('图片');

    // 打开时是原始视角：100%、不旋转。
    expect(within(dialog).getByText('100%')).toBeInTheDocument();
    expect(viewerImage.style.transform).toBe('rotate(0deg)');

    // 缩放按 25% 一档走；倍率落在 CSS zoom 上（放大后容器才有得滚，等价于平移）。
    fireEvent.click(within(dialog).getByRole('button', { name: '放大' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '放大' }));
    expect(within(dialog).getByText('150%')).toBeInTheDocument();
    expect(viewerImage.style.zoom).toBe('1.5');
    fireEvent.click(within(dialog).getByRole('button', { name: '缩小' }));
    expect(within(dialog).getByText('125%')).toBeInTheDocument();

    // 旋转是 90° 一档，往左转等于 +270°。
    fireEvent.click(within(dialog).getByRole('button', { name: '向右旋转' }));
    expect(viewerImage.style.transform).toBe('rotate(90deg)');
    fireEvent.click(within(dialog).getByRole('button', { name: '向左旋转' }));
    expect(viewerImage.style.transform).toBe('rotate(0deg)');

    // 重置把缩放和旋转一起收回初始态。
    fireEvent.click(within(dialog).getByRole('button', { name: '放大' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '重置' }));
    expect(within(dialog).getByText('100%')).toBeInTheDocument();
    expect(viewerImage.style.transform).toBe('rotate(0deg)');

    // Esc 是 Dialog 现成的行为，这里钉住它别在接这个交互时被改坏。
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('resets the image viewer zoom and rotation when it is reopened', async () => {
    mockStoreState.messages = [
      { id: 'm-1', role: 'user', content: '这是什么', imageDataUrl: 'data:image/png;base64,iVBORw==' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await screen.findByAltText('已发送的图片');
    fireEvent.click(screen.getByRole('button', { name: '查看图片' }));

    let dialog = screen.getByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: '放大' }));
    fireEvent.click(within(dialog).getByRole('button', { name: '向右旋转' }));

    // 关掉再打开：上一张图留下的缩放/旋转不能带到下一张。
    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: '查看图片' }));
    dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('100%')).toBeInTheDocument();
    expect(within(dialog).getByAltText('已发送的图片').style.transform).toBe('rotate(0deg)');
  });

  it('accepts an image dropped onto the composer', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    // 拖放与输入框共用 gate（loading / agentAvailable），所以先等 composer 就绪再拖，
    // 否则这里测到的是「agent 状态还没到」而不是拖放本身。
    await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.drop(screen.getByRole('textbox'), {
      dataTransfer: { files: [file], items: [], types: ['Files'] },
    });

    expect(await screen.findByAltText('待发送的图片')).toBeInTheDocument();
  });

  it('hides the reading-image banner once no request is in flight', async () => {
    // 永不 accepted 的流：把横幅留在「读图窗口」内，才能观察它被什么清掉。
    mockStartStream.mockImplementation(async () => {});

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });
    await screen.findByAltText('待发送的图片');
    fireEvent.click(screen.getByRole('button', { name: '发送' }));
    expect(await screen.findByText('正在读取图片…')).toBeInTheDocument();

    // 点 Stop / 切会话 / 新建对话都只让 store 的 loading 转 false，不会设 chatError
    //（abort 在 store 里是静默的）。横幅必须跟着消失，否则会永久挂在输入框上方。
    //
    // 手法说明：这个 stubbed store 是个普通函数、没有订阅，改 mockStoreState 不会自己触发
    // 重渲染（本文件其它用例都在 render 之前改它）。所以下面两处 fireEvent.change 只是借
    // textarea 的 onChange → setInput 强制重渲染一次，让组件重读 mockStoreState；'x' / 'xy'
    // 是任意值，断言不依赖它们。
    mockStoreState.loading = true;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } });
    expect(screen.getByText('正在读取图片…')).toBeInTheDocument();

    mockStoreState.loading = false;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'xy' } });
    expect(screen.queryByText('正在读取图片…')).not.toBeInTheDocument();
  });

  it('does not show the reading-image banner for a text-only send', async () => {
    // 同样永不 accepted：如果横幅被无条件打开，它就会一直留着，断言因此看得见它。
    mockStartStream.mockImplementation(async () => {});

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '分析 600519' } });
    // 等发送按钮真的可点（agent 状态到位）再点，否则 handleSend 会因为 agent 未就绪直接返回。
    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));
    expect(screen.queryByText('正在读取图片…')).not.toBeInTheDocument();
  });

  it('leaves a text-only paste to the textarea instead of swallowing it', () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    // fireEvent 返回 dispatchEvent 的结果：事件被 preventDefault 过就是 false。
    // 粘贴纯文字时不能拦默认行为，否则文字插不进输入框（jsdom 不实现插入本身，
    // 所以这里断言的是「没有拦」，而不是插进去的结果）。
    const notPrevented = fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [], items: [], types: ['text/plain'], getData: () => '分析 600519' },
    });

    expect(notPrevented).toBe(true);
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();
  });

  it('ignores a dropped image while a request is in flight', async () => {
    mockStoreState.loading = true;
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    // 等 agent 状态到位：否则 agentAvailable 也是 false，drop 被拦的原因就不是 loading 了。
    await waitFor(() => expect(mockGetStatus).toHaveBeenCalled());
    await act(async () => {});

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    const dropOnce = () => fireEvent.drop(screen.getByRole('textbox'), {
      dataTransfer: { files: [file], items: [], types: ['Files'] },
    });

    dropOnce();
    // FileReader 是异步的：不冲掉这一轮任务，断言在两条分支上都会先绿（空转）。
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

    // chip 一旦挂上，本轮发不出去却会静默作用于下一轮 —— 所以 gate 掉，而不是只灰按钮。
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();

    // 同一场景下只把 loading 放掉，drop 就该生效：证明上一条是 loading 拦下的，
    // 而不是这个环境里 drop 本来就挂不上。
    mockStoreState.loading = false;
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } });
    dropOnce();

    expect(await screen.findByAltText('待发送的图片')).toBeInTheDocument();
  });

  it('localizes the composer image chip and the image toasts', async () => {
    window.localStorage.setItem(UI_LANGUAGE_STORAGE_KEY, 'en');

    render(
      <UiLanguageProvider>
        <MemoryRouter initialEntries={['/chat']}>
          <ChatPage />
        </MemoryRouter>
      </UiLanguageProvider>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });

    expect(await screen.findByAltText('Image to send')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove image' })).toBeInTheDocument();

    // 上限跟着 CHAT_IMAGE_MAX_BYTES 走：改常量就会改这句话。
    const big = new File([new Uint8Array(2 * 1024 * 1024 + 1)], 'big.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [big], items: [], types: ['Files'] },
    });

    expect(await screen.findByText('Image too large (max 2MB). Compress it and try again.')).toBeInTheDocument();
  });

  it('clears the pending-image chip once the send is accepted', async () => {
    // 把流挂在 accepted 之后：chip 是在「流还没结束」时就被清掉的，还是等 await startStream
    // 返回才清的，只有这个形状能区分。
    const gate = createDeferred<void>();
    let capturedMeta: { onAccepted?: () => void } | undefined;
    mockStartStream.mockImplementation(async (_payload, meta) => {
      capturedMeta = meta;
      await gate.promise;
    });

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });
    await screen.findByAltText('待发送的图片');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '这是什么' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    // 请求在飞、还没被接受：这张图确实还没发出去，chip 必须还在。
    expect(screen.getByAltText('待发送的图片')).toBeInTheDocument();

    act(() => { capturedMeta?.onAccepted?.(); });

    // accepted 即消息气泡已经带着这张图提交了，composer 里再留一个缩略图会被读成「还排着队」。
    expect(screen.queryByAltText('待发送的图片')).not.toBeInTheDocument();

    gate.resolve();
    await act(async () => {});
  });
});

describe('chat image thread', () => {
  it('sends the pasted image with the message', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const file = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'shot.png', { type: 'image/png' });
    fireEvent.paste(screen.getByRole('textbox'), {
      clipboardData: { files: [file], items: [], types: ['Files'] },
    });
    await screen.findByAltText('待发送的图片');
    fireEvent.change(screen.getByRole('textbox'), { target: { value: '这是什么' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));
    const [payload, meta] = mockStartStream.mock.calls[0];
    expect(payload.message).toBe('这是什么');
    expect(payload.image_mime).toBe('image/png');
    expect(payload.image_base64).toBe('iVBORw==');
    // 图片只走 meta：后端没有 imageDataUrl 这个字段，混进 payload 会被静默忽略。
    expect(payload.imageDataUrl).toBeUndefined();
    expect(meta.imageDataUrl).toBe('data:image/png;base64,iVBORw==');
  });

  it('omits the image fields when no image is attached', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.change(screen.getByRole('textbox'), { target: { value: '分析 600519' } });
    await waitFor(() => expect(screen.getByRole('button', { name: '发送' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalledTimes(1));
    const [payload] = mockStartStream.mock.calls[0];
    // 后端要求两个字段成对出现，所以没有图时它们必须整个缺席（而不是空串）。
    expect('image_base64' in payload).toBe(false);
    expect('image_mime' in payload).toBe(false);
  });

  it('renders the sent image in the user bubble and nothing when the message has none', async () => {
    mockStoreState.messages = [
      { id: 'm-1', role: 'user', content: '这是什么', imageDataUrl: 'data:image/png;base64,iVBORw==' },
      { id: 'm-2', role: 'assistant', content: '一张 K 线图' },
      { id: 'm-3', role: 'user', content: '那明天呢' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('这是什么')).toBeInTheDocument();
    expect(screen.getByAltText('已发送的图片')).toHaveAttribute('src', 'data:image/png;base64,iVBORw==');

    // 对照：没有 imageDataUrl 的用户消息（刷新后还原的会话就是这一条形状）里不能冒出图片。
    const bubbleWithoutImage = screen.getByText('那明天呢').closest('.chat-bubble-user');
    expect(bubbleWithoutImage?.querySelector('img')).toBeNull();
  });

  it('collapses the injected image block in a restored user message', async () => {
    mockStoreState.messages = [
      {
        id: 'm-1',
        role: 'user',
        content: '【图片内容】\n一张 K 线截图\n【用户问题】这是什么',
      },
      { id: 'm-2', role: 'assistant', content: '这是 K 线图' },
      { id: 'm-3', role: 'user', content: '那明天呢' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    // 带图那一轮持久化的就是注入块，不能整段当成用户自己敲的话倒出来。
    const toggle = await screen.findByRole('button', { name: '[图片] 已由 AI 读取' });
    expect(screen.queryByText('一张 K 线截图')).not.toBeInTheDocument();
    expect(screen.queryByText('【图片内容】')).not.toBeInTheDocument();
    // 对照：普通消息照旧直接显示，也不带折叠按钮。
    expect(screen.getByText('那明天呢')).toBeInTheDocument();

    fireEvent.click(toggle);

    expect(await screen.findByText('【图片内容】')).toBeInTheDocument();
    expect(screen.getByText('【用户问题】这是什么')).toBeInTheDocument();
  });

  it('does not restore a compare-mode context from an injected image block', async () => {
    // 块里列了 2 个代码，用户真正问的是其中一只：只解析块会静默切进「对比模式」、丢掉上下文。
    mockStoreState.messages = [
      {
        id: 'm-1',
        role: 'user',
        content: '【图片内容】\n一张 K 线截图\n【图中股票】600519 贵州茅台；300750 宁德时代\n【用户问题】分析 300750',
      },
      { id: 'm-2', role: 'assistant', content: '300750 走势' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('chat-workspace')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看支撑位' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalled());
    const [payload] = mockStartStream.mock.calls[0];
    expect(payload.context).toEqual({ stock_code: '300750', stock_name: null });
  });

  it('keeps a normal multi-code message in compare mode', async () => {
    // 负对照：同样 ≥2 个代码，但这是用户自己敲的对比问题，仍然不能写进活跃标的。
    mockStoreState.messages = [
      { id: 'm-1', role: 'user', content: '600519 和 300750 有什么不同' },
      { id: 'm-2', role: 'assistant', content: '两者差别如下' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('chat-workspace')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看支撑位' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => expect(mockStartStream).toHaveBeenCalled());
    const [payload] = mockStartStream.mock.calls[0];
    expect(payload.context).toBeUndefined();
  });
});

describe('ChatPage action execution and task cards', () => {
  beforeEach(() => {
    mockStoreState.messages = [];
    mockStoreState.loading = false;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('renders executed and task cards from the assistant message', () => {
    mockStoreState.messages = [{
      id: 'm1',
      role: 'assistant',
      content: '完成',
      actionExecutions: [{
        kind: 'fx_refresh',
        summary: '已刷新汇率',
        result: { updated: 3 },
        undoHint: '再次刷新即可覆盖',
      }],
      actionTasks: [{
        kind: 'stock_analysis',
        summary: '已提交分析',
        taskId: 'task-1',
        statusEndpoint: '/api/v1/analysis/status/task-1',
        pollIntervalMs: 60000,
      }],
    }];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(screen.getByText('已刷新汇率')).toBeInTheDocument();
    expect(screen.getByText(/再次刷新即可覆盖/)).toBeInTheDocument();
    expect(screen.getByText('已提交分析')).toBeInTheDocument();
    expect(screen.getByText('等待中', { exact: false })).toBeInTheDocument();
  });

  it('polls the task status endpoint until a terminal state and then stops', async () => {
    const getSpy = vi.spyOn(apiClient, 'get')
      .mockResolvedValueOnce({ data: { status: 'running', message: '分析中' } } as never)
      .mockResolvedValueOnce({ data: { status: 'completed', message: '已完成' } } as never);

    mockStoreState.messages = [{
      id: 'm2',
      role: 'assistant',
      content: '已提交',
      actionTasks: [{
        kind: 'stock_analysis',
        summary: '已提交分析',
        taskId: 'task-2',
        statusEndpoint: '/api/v1/analysis/status/task-2',
        pollIntervalMs: 5,
      }],
    }];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('已提交分析')).toBeInTheDocument();
    await waitFor(() => expect(getSpy).toHaveBeenCalledTimes(2));
    expect(getSpy).toHaveBeenCalledWith('/api/v1/analysis/status/task-2');
    await waitFor(() => expect(screen.getByText('状态：completed · 已完成')).toBeInTheDocument());

    // 终态之后 effect 不再安排下一次请求。
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(getSpy).toHaveBeenCalledTimes(2);
  });

  it('re-arms polling after a failed status request and stops on terminal', async () => {
    vi.useFakeTimers();
    const getSpy = vi.spyOn(apiClient, 'get')
      .mockRejectedValueOnce(new Error('network error'))
      .mockResolvedValueOnce({ data: { status: 'completed', message: '已完成' } } as never);

    mockStoreState.messages = [{
      id: 'm3',
      role: 'assistant',
      content: '已提交',
      actionTasks: [{
        kind: 'stock_analysis',
        summary: '已提交分析',
        taskId: 'task-3',
        statusEndpoint: '/api/v1/analysis/status/task-3',
        pollIntervalMs: 10,
      }],
    }];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(getSpy).toHaveBeenCalledTimes(1);

    // 非 2xx / 网络错误不能终止轮询：下一轮成功并把状态渲染出来。
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(getSpy).toHaveBeenCalledTimes(2);
    expect(screen.getByText('状态：completed · 已完成')).toBeInTheDocument();
  });

  it('keeps a longer poll interval from being starved by a faster task', async () => {
    vi.useFakeTimers();
    const getSpy = vi.spyOn(apiClient, 'get')
      .mockResolvedValue({ data: { status: 'running' } } as never);

    mockStoreState.messages = [{
      id: 'm4',
      role: 'assistant',
      content: '已提交',
      actionTasks: [
        {
          kind: 'stock_analysis',
          summary: '快任务',
          taskId: 'fast',
          statusEndpoint: '/api/v1/analysis/status/fast',
          pollIntervalMs: 10,
        },
        {
          kind: 'market_review',
          summary: '慢任务',
          taskId: 'slow',
          statusEndpoint: '/api/v1/analysis/status/slow',
          pollIntervalMs: 50,
        },
      ],
    }];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const callsFor = (endpoint: string) => getSpy.mock.calls
      .filter(([url]) => url === endpoint).length;

    for (let i = 0; i < 3; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    }
    expect(callsFor('/api/v1/analysis/status/fast')).toBe(3);
    // 快任务每 10ms 的重排不能把慢任务的 50ms 计时清零。
    expect(callsFor('/api/v1/analysis/status/slow')).toBe(0);

    for (let i = 0; i < 2; i += 1) {
      await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    }
    expect(callsFor('/api/v1/analysis/status/fast')).toBe(5);
    expect(callsFor('/api/v1/analysis/status/slow')).toBe(1);
  });

  it('debounces sidebar session search into setSessionsQuery and clears it', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const search = await screen.findByRole('searchbox', { name: '搜索对话' });
    fireEvent.change(search, { target: { value: '茅台' } });
    expect(mockSetSessionsQuery).not.toHaveBeenCalled();

    await waitFor(() => expect(mockSetSessionsQuery).toHaveBeenCalledWith('茅台'));

    fireEvent.click(screen.getByRole('button', { name: '清除搜索' }));
    expect(search).toHaveValue('');
    expect(mockSetSessionsQuery).toHaveBeenLastCalledWith('');
  });

  it('distinguishes an empty search result from an empty history', async () => {
    mockStoreState.sessions = [];
    mockStoreState.sessionsQuery = '不存在';
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('没有匹配的对话')).toBeInTheDocument();
    expect(screen.queryByText('暂无历史对话')).not.toBeInTheDocument();
  });

  it('shows message-content search snippets and jumps to the matched message', async () => {
    mockStoreState.sessions = [
      {
        session_id: 'session-1',
        title: '请简要分析 600519',
        message_count: 2,
        created_at: '2026-03-15T09:00:00Z',
        last_active: '2026-03-15T09:05:00Z',
        match_message_id: 101,
        match_role: 'assistant',
        match_snippet: '财报里提到毛利率明显改善，需要关注持续性。',
      },
    ] as unknown as typeof mockStoreState.sessions;
    mockStoreState.sessionsQuery = '毛利率';
    mockStoreState.messages = [
      { id: '100', role: 'user', content: '分析贵州茅台' },
      { id: '101', role: 'assistant', content: '财报里提到毛利率明显改善，需要关注持续性。' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const snippet = await screen.findByTestId('session-match-snippet-session-1');
    expect(snippet).toHaveTextContent('毛利率明显改善');
    expect(snippet.querySelector('mark')).toHaveTextContent('毛利率');

    fireEvent.click(screen.getByRole('button', { name: '切换到对话 请简要分析 600519' }));
    expect(mockSwitchSession).toHaveBeenCalledWith('session-1', { anchorMessageId: 101 });
    await waitFor(() => {
      const target = document.querySelector('[data-message-id="101"]');
      expect(target).toHaveAttribute('data-highlighted', 'true');
    });
  });

  it('pins a session without switching to it', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const pinButton = await screen.findByRole('button', { name: '置顶对话 请简要分析 600519' });
    mockLoadSessions.mockClear();
    fireEvent.click(pinButton);

    await waitFor(() => {
      expect(mockUpdateChatSession).toHaveBeenCalledWith('session-1', { pinned: true });
    });
    await waitFor(() => expect(mockLoadSessions).toHaveBeenCalled());
    expect(mockSwitchSession).not.toHaveBeenCalled();
  });

  it('shows a pinned indicator and unpins a pinned session', async () => {
    mockStoreState.sessions = [
      {
        session_id: 'session-1',
        title: '请简要分析 600519',
        message_count: 2,
        created_at: '2026-03-15T09:00:00Z',
        last_active: '2026-03-15T09:05:00Z',
        pinned: true,
      },
    ] as unknown as typeof mockStoreState.sessions;
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('session-pinned-indicator-session-1')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: '取消置顶对话 请简要分析 600519' }));

    await waitFor(() => {
      expect(mockUpdateChatSession).toHaveBeenCalledWith('session-1', { pinned: false });
    });
    expect(mockSwitchSession).not.toHaveBeenCalled();
  });

  it('renames a session with a trimmed title and allows clearing it', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '重命名对话 请简要分析 600519' }));
    const dialog = await screen.findByRole('dialog', { name: '重命名对话' });
    const input = within(dialog).getByLabelText('对话名称');
    expect(input).toHaveValue('请简要分析 600519');

    fireEvent.change(input, { target: { value: '  茅台跟踪  ' } });
    fireEvent.click(within(dialog).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(mockUpdateChatSession).toHaveBeenCalledWith('session-1', { title: '茅台跟踪' });
    });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '重命名对话' })).not.toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole('button', { name: '重命名对话 请简要分析 600519' }));
    const reopened = await screen.findByRole('dialog', { name: '重命名对话' });
    fireEvent.change(within(reopened).getByLabelText('对话名称'), { target: { value: '   ' } });
    fireEvent.click(within(reopened).getByRole('button', { name: '保存' }));

    await waitFor(() => {
      expect(mockUpdateChatSession).toHaveBeenLastCalledWith('session-1', { title: null });
    });
  });

  it('renders restored action proposals as read-only history cards', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '给 600519 建价格告警' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '已生成提案',
        restored: true,
        actionProposals: [
          {
            kind: 'alert_create',
            summary: '为「600519」创建价格告警',
            proposal: { name: '600519 price above 1800' },
          },
        ],
      },
    ] as unknown as Message[];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('为「600519」创建价格告警')).toBeInTheDocument();
    expect(screen.getByText('历史操作提案')).toBeInTheDocument();
    expect(screen.getByText(/不可重复执行/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '取消' })).not.toBeInTheDocument();
  });

  it('renders compact runtime metadata on assistant messages', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '分析 600519' },
      {
        id: 'assistant-1',
        role: 'assistant',
        content: '趋势偏强',
        model: 'deepseek-chat',
        provider: 'litellm',
        totalSteps: 3,
        totalTokens: 1200,
      },
    ] as unknown as Message[];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const meta = await screen.findByTestId('chat-runtime-meta');
    expect(meta).toHaveTextContent('模型 deepseek-chat');
    expect(meta).toHaveTextContent('litellm');
    expect(meta).toHaveTextContent('3 步');
    expect(meta).toHaveTextContent('1.2k tokens');
  });

  it('retries the previous user message for a failed assistant reply', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 600519' },
      { id: 'assistant-1', role: 'assistant', content: '[分析失败] 上游超时' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const retryButton = await screen.findByRole('button', { name: '重试上一条' });
    await waitFor(() => expect(retryButton).toBeEnabled());
    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({ message: '请分析 600519' }),
        expect.any(Object),
      );
    });
  });

  it('retries a failed reply with its original image and replaces the persisted turn', async () => {
    mockStoreState.messages = [
      {
        id: '10',
        role: 'user',
        content: '',
        imageBase64: 'QUJD',
        imageMime: 'image/png',
        imageDataUrl: 'data:image/png;base64,QUJD',
      },
      { id: '11', role: 'assistant', content: '[分析失败] 上游超时' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const retryButton = await screen.findByRole('button', { name: '重试上一条' });
    await waitFor(() => expect(retryButton).toBeEnabled());
    fireEvent.click(retryButton);

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '',
          image_base64: 'QUJD',
          image_mime: 'image/png',
          replace_assistant_message_id: 11,
        }),
        expect.objectContaining({
          imageDataUrl: 'data:image/png;base64,QUJD',
        }),
      );
    });
  });

  it('regenerates the latest successful reply without clearing the composer draft', async () => {
    mockStoreState.messages = [
      { id: '20', role: 'user', content: '请分析 600519' },
      { id: '21', role: 'assistant', content: '趋势偏强' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = screen.getByPlaceholderText(/分析 600519/);
    fireEvent.change(input, { target: { value: '下一轮草稿' } });
    fireEvent.click(await screen.findByRole('button', { name: '重新生成这条回复' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '请分析 600519',
          replace_assistant_message_id: 21,
        }),
        expect.any(Object),
      );
    });
    expect(input).toHaveValue('下一轮草稿');
  });

  it('only offers regeneration for the latest non-research assistant reply', async () => {
    mockStoreState.messages = [
      { id: '20', role: 'user', content: '请分析 600519' },
      { id: '21', role: 'assistant', content: '趋势偏强' },
      { id: '22', role: 'user', content: '再看风险' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await screen.findByTestId('chat-workspace');
    expect(screen.queryByRole('button', { name: '重新生成这条回复' })).not.toBeInTheDocument();
  });

  it('renders a Deep Research badge for restored research replies', async () => {
    mockStoreState.messages = [
      { id: '30', role: 'user', content: '分析 AI 算力产业链' },
      {
        id: '31',
        role: 'assistant',
        content: '## 研究结论',
        research: true,
        researchSources: ['Sub-question 1: 行业景气度'],
      },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByLabelText('深度研究')).toBeInTheDocument();
  });

  it('puts a user message back into the composer for editing without sending', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 600519' },
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '重新编辑这条消息' }));
    const input = screen.getByPlaceholderText(/分析 600519/);
    expect(input).toHaveValue('请分析 600519');
    expect(input).toHaveFocus();
    expect(mockStartStream).not.toHaveBeenCalled();
  });

  it('replaces the edited message and later turns when resending from the composer', async () => {
    mockStoreState.messages = [
      { id: '20', role: 'user', content: '旧问题' },
      { id: '21', role: 'assistant', content: '旧回答' },
      { id: '22', role: 'user', content: '后续问题' },
      { id: '23', role: 'assistant', content: '后续回答' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const editButtons = await screen.findAllByRole('button', { name: '重新编辑这条消息' });
    fireEvent.click(editButtons[0]);
    expect(await screen.findByTestId('chat-editing-message')).toHaveTextContent('正在编辑历史消息');

    const input = screen.getByPlaceholderText(/分析 600519/);
    expect(input).toHaveValue('旧问题');
    fireEvent.change(input, { target: { value: '改写后的问题' } });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '改写后的问题',
          replace_user_message_id: 20,
        }),
        expect.any(Object),
      );
    });
    await waitFor(() => {
      expect(screen.queryByTestId('chat-editing-message')).not.toBeInTheDocument();
    });
  });

  it('restores the composer draft when cancelling an edit', async () => {
    mockStoreState.messages = [
      { id: '20', role: 'user', content: '旧问题' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const input = screen.getByPlaceholderText(/分析 600519/);
    fireEvent.change(input, { target: { value: '未发送草稿' } });
    fireEvent.click(await screen.findByRole('button', { name: '重新编辑这条消息' }));
    expect(input).toHaveValue('旧问题');
    expect(screen.getByTestId('chat-editing-message')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消编辑' }));
    expect(input).toHaveValue('未发送草稿');
    expect(screen.queryByTestId('chat-editing-message')).not.toBeInTheDocument();
  });

  it('restores active stock context from the store and persists next context on send', async () => {
    mockStoreState.sessionId = 'session-2';
    mockStoreState.sessions = [
      {
        session_id: 'session-2',
        title: '苹果跟踪',
        message_count: 2,
        created_at: '2026-03-15T09:00:00Z',
        last_active: '2026-03-15T09:05:00Z',
      },
    ];
    mockStoreState.sessionStockContexts = {
      'session-2': { stock_code: 'AAPL' },
    };
    mockStoreState.messages = [
      { id: 'm-1', role: 'user', content: '请分析 600519' },
      { id: 'm-2', role: 'assistant', content: '600519 分析结果' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    await screen.findByTestId('chat-workspace');
    fireEvent.change(screen.getByPlaceholderText(/分析 600519/), {
      target: { value: '继续看支撑位' },
    });
    fireEvent.click(screen.getByRole('button', { name: '发送' }));

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenLastCalledWith(
        expect.objectContaining({
          message: '继续看支撑位',
          context: { stock_code: 'AAPL', stock_name: null },
        }),
        expect.any(Object),
      );
    });
    expect(mockSetSessionStockContext).toHaveBeenCalledWith(
      'session-2',
      expect.objectContaining({ stock_code: 'AAPL' }),
    );
  });

  it('offers follow-up suggestions for the latest assistant reply and sends them', async () => {
    mockStoreState.sessionStockContexts = {
      'session-1': { stock_code: '600519', stock_name: '贵州茅台' },
    };
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '请分析 600519' },
      { id: 'assistant-1', role: 'assistant', content: '趋势偏强' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const suggestions = await screen.findByTestId('chat-follow-up-suggestions');
    expect(within(suggestions).getByRole('button', { name: '分析一下技术面' })).toBeInTheDocument();
    expect(within(suggestions).getByRole('button', { name: '主要风险有哪些？' })).toBeInTheDocument();
    expect(within(suggestions).getByRole('button', { name: '关键支撑和压力位' })).toBeInTheDocument();

    const techButton = within(suggestions).getByRole('button', { name: '分析一下技术面' });
    await waitFor(() => expect(techButton).toBeEnabled());
    fireEvent.click(techButton);

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({
          message: '分析一下技术面',
          context: expect.objectContaining({ stock_code: '600519' }),
        }),
        expect.any(Object),
      );
    });
  });

  it('offers site follow-up suggestions when no stock context is active', async () => {
    mockStoreState.messages = [
      { id: 'user-1', role: 'user', content: '今天怎么样' },
      { id: 'assistant-1', role: 'assistant', content: '市场整体平稳' },
    ];

    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const suggestions = await screen.findByTestId('chat-follow-up-suggestions');
    expect(within(suggestions).getByRole('button', { name: '查看我的持仓' })).toBeInTheDocument();
    expect(within(suggestions).getByRole('button', { name: '今天大盘怎么样' })).toBeInTheDocument();
    expect(within(suggestions).getByRole('button', { name: '最近有哪些资讯' })).toBeInTheDocument();
    expect(within(suggestions).queryByRole('button', { name: '分析一下技术面' })).not.toBeInTheDocument();
  });

  it('shows site-operation quick prompts on the empty state without changing skill selection', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('站内操作')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '我的持仓情况怎么样？' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '现在自选里有哪些股票？' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '今天大盘怎么样？' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '最近有哪些资讯？' })).toBeInTheDocument();

    const portfolioButton = screen.getByRole('button', { name: '我的持仓情况怎么样？' });
    await waitFor(() => expect(portfolioButton).toBeEnabled());
    fireEvent.click(portfolioButton);

    await waitFor(() => {
      expect(mockStartStream).toHaveBeenCalledWith(
        expect.objectContaining({ message: '我的持仓情况怎么样？' }),
        expect.any(Object),
      );
    });
    expect(screen.getByRole('checkbox', { name: '趋势分析' })).toBeChecked();
  });

  it('traps focus inside the mobile sidebar and restores it on Escape', async () => {
    render(
      <MemoryRouter initialEntries={['/chat']}>
        <ChatPage />
      </MemoryRouter>,
    );

    const trigger = await screen.findByRole('button', { name: '历史对话' });
    trigger.focus();
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog', { name: '历史对话' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog.contains(document.activeElement)).toBe(true);

    const buttons = within(dialog).getAllByRole('button');
    const first = buttons[0];
    const last = buttons[buttons.length - 1];

    last.focus();
    fireEvent.keyDown(document, { key: 'Tab' });
    expect(first).toHaveFocus();

    first.focus();
    fireEvent.keyDown(document, { key: 'Tab', shiftKey: true });
    expect(last).toHaveFocus();

    fireEvent.keyDown(document, { key: 'Escape' });
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: '历史对话' })).not.toBeInTheDocument();
    });
    expect(trigger).toHaveFocus();
  });

  /**
   * 悬浮助手（dock 形态）挂在任意路由上：它不能改当前页面标题，也不能消费/清空
   * 当前页面的查询串。整页形态靠这两段副作用承接报告页跳转，回归时只会在
   * 「从筛选页打开助手后筛选条件丢失」这种间接现象里暴露，所以单独钉住。
   */
  describe('dock variant', () => {
    const LocationProbe = () => {
      const location = useLocation();
      return (
        <div data-testid="location">
          {location.pathname}
          {location.search}
        </div>
      );
    };

    it('keeps the host page query string and title untouched', async () => {
      document.title = 'host page title';
      mockGetStatus.mockResolvedValue({
        backend: 'litellm',
        available: true,
        experimental: false,
        errorCode: null,
        message: null,
      });

      render(
        <MemoryRouter initialEntries={['/screening?tab=hotspot&page=2']}>
          <ChatPage variant="dock" />
          <LocationProbe />
        </MemoryRouter>,
      );

      await screen.findByRole('textbox');
      expect(screen.getByTestId('location')).toHaveTextContent('/screening?tab=hotspot&page=2');
      expect(document.title).toBe('host page title');
    });

    it('drops page-only chrome such as the history toolbar', async () => {
      mockGetStatus.mockResolvedValue({
        backend: 'litellm',
        available: true,
        experimental: false,
        errorCode: null,
        message: null,
      });

      render(
        <MemoryRouter initialEntries={['/portfolio']}>
          <ChatPage variant="dock" />
        </MemoryRouter>,
      );

      await screen.findByRole('textbox');
      expect(screen.queryByRole('button', { name: '导出会话为 Markdown 文件' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '历史对话' })).not.toBeInTheDocument();
    });

    it('offers site-operation suggestions instead of the full-page strategy prompts', async () => {
      mockGetStatus.mockResolvedValue({
        backend: 'litellm',
        available: true,
        experimental: false,
        errorCode: null,
        message: null,
      });

      render(
        <MemoryRouter initialEntries={['/portfolio']}>
          <ChatPage variant="dock" />
        </MemoryRouter>,
      );

      expect(await screen.findByRole('button', { name: '我的持仓情况怎么样？' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '把 600519 加入自选' })).toBeInTheDocument();
      // 整页的策略分析推荐问法在悬浮面板里既没有策略入口也没有足够宽度，不应出现。
      expect(screen.queryByRole('button', { name: '用缠论分析茅台' })).not.toBeInTheDocument();
    });
  });
});
