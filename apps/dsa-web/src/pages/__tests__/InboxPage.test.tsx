import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, RouterProvider, createMemoryRouter } from 'react-router-dom';
import { Toast } from '../../components/common';
import InboxPage from '../InboxPage';

const { listInbox, markRead, markUnread, markAllRead, addToWatchlist, continueInChat } = vi.hoisted(() => ({
  listInbox: vi.fn(),
  markRead: vi.fn().mockResolvedValue(1),
  markUnread: vi.fn().mockResolvedValue(1),
  markAllRead: vi.fn().mockResolvedValue(1),
  addToWatchlist: vi.fn().mockResolvedValue([]),
  continueInChat: vi.fn(),
}));

vi.mock('../../api/inbox', () => ({
  INBOX_UPDATED_EVENT: 'dsa-inbox-updated',
  inboxApi: {
    list: listInbox,
    unreadCount: vi.fn().mockResolvedValue(1),
    markRead,
    markUnread,
    markAllRead,
    continueInChat,
  },
}));

vi.mock('../../api/systemConfig', () => ({
  systemConfigApi: { addToWatchlist },
}));

function item(overrides: Record<string, unknown> = {}) {
  return {
    id: 1,
    sessionId: '',
    type: 'event',
    typeLabel: '事件',
    title: '长青科技（001324）跌破 MA20',
    preview: '现价 18.51 < MA20 18.76。',
    content: '## 长青科技（001324）跌破 MA20\n\n现价 18.51 < MA20 18.76。',
    stockCode: '001324',
    createdAt: '2026-11-05T14:32:00+08:00',
    read: false,
    readAt: null,
    ...overrides,
  };
}

function inboxResult(items: ReturnType<typeof item>[], countsOverride?: Record<string, unknown>) {
  return {
    items,
    unreadCount: items.filter((entry) => !entry.read).length,
    total: items.length,
    counts: countsOverride ?? {
      total: items.length,
      unread: items.filter((entry) => !entry.read).length,
      byType: {
        event: { total: items.length, unread: items.filter((entry) => !entry.read).length },
      },
    },
    page: 1,
    pageSize: 20,
    hasMore: false,
  };
}

describe('InboxPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    markRead.mockResolvedValue(1);
    markUnread.mockResolvedValue(1);
    markAllRead.mockResolvedValue(1);
    continueInChat.mockResolvedValue({
      status: 'ok',
      sessionId: 'proactive_chat:1',
      messageId: 1,
      created: true,
    });
    listInbox.mockResolvedValue(inboxResult([item()]));
  });

  it('renders the overview summary and message list', async () => {
    const weekly = item({
      id: 2,
      type: 'weekly',
      typeLabel: '周复盘',
      title: '每周复盘 · 2026-11-06',
      content: '# 每周复盘',
      stockCode: null,
      read: true,
      createdAt: '2026-11-06T15:30:00+08:00',
    });
    listInbox.mockResolvedValue(inboxResult([item(), weekly], {
      total: 2,
      unread: 1,
      byType: {
        event: { total: 1, unread: 1 },
        weekly: { total: 1, unread: 0 },
      },
    }));

    render(
      <MemoryRouter>
        <InboxPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('共 2 条消息，1 条未读')).toBeInTheDocument();
    expect(screen.getByText('长青科技（001324）跌破 MA20')).toBeInTheDocument();
    expect(screen.getByText('每周复盘 · 2026-11-06')).toBeInTheDocument();
    const overview = screen.getByRole('region', { name: '消息概览' });
    expect(within(overview).getByRole('button', { name: /事件/ })).toBeInTheDocument();
    expect(within(overview).getByRole('button', { name: /周复盘/ })).toBeInTheDocument();
  });

  it('opens a message inline, marks it read and supports marking unread', async () => {
    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <InboxPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('inbox-item-1'));

    await waitFor(() => expect(markRead).toHaveBeenCalledWith([1]));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
    expect(await screen.findByTestId('inbox-detail-markdown')).toHaveTextContent('MA20');
    expect(screen.getByText('已读')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '标记未读' }));
    await waitFor(() => expect(markUnread).toHaveBeenCalledWith([1]));
  });

  it('opens a message from a deep link and marks it read', async () => {
    const target = item({ id: 2, title: '机会扫描 · 2026-11-06', type: 'opportunity', typeLabel: '机会' });
    listInbox.mockImplementation((query: { id?: number } = {}) => {
      if (query.id === 2) return Promise.resolve(inboxResult([target]));
      return Promise.resolve(inboxResult([item(), target]));
    });

    render(
      <MemoryRouter initialEntries={['/inbox?message=2']}>
        <InboxPage />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('inbox-detail-markdown')).toHaveTextContent('MA20');
    await waitFor(() => expect(markRead).toHaveBeenCalledWith([2]));
    expect(await screen.findByText('已读')).toBeInTheDocument();
    expect(listInbox).toHaveBeenCalledWith({ id: 2, pageSize: 1 });
  });

  it('adds a message stock to the watchlist from the detail pane', async () => {
    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <InboxPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('inbox-item-1'));
    const addButton = await screen.findByRole('button', { name: '加入自选' });
    fireEvent.click(addButton);

    await waitFor(() => expect(addToWatchlist).toHaveBeenCalledWith('001324'));
    expect(await screen.findByRole('button', { name: '已加入自选' })).toBeDisabled();
  });

  it('continues a proactive message in the Ask-stock chat session', async () => {
    const router = createMemoryRouter(
      [
        { path: '/inbox', element: <InboxPage /> },
        { path: '/chat', element: <div data-testid="chat-route" /> },
      ],
      { initialEntries: ['/inbox'] },
    );
    render(<RouterProvider router={router} />);

    fireEvent.click(await screen.findByTestId('inbox-item-1'));
    fireEvent.click(await screen.findByRole('button', { name: '继续追问' }));

    await waitFor(() => expect(continueInChat).toHaveBeenCalledWith(1));
    await waitFor(() => expect(router.state.location.pathname).toBe('/chat'));
    expect(router.state.location.search).toBe('?session=proactive_chat%3A1');
  });

  it('adds a fund message using the fund marker', async () => {
    listInbox.mockResolvedValue(inboxResult([
      item({
        id: 3,
        title: 'FUND:003096（FUND:003096）浮亏 -21.39%',
        content: '## FUND:003096（FUND:003096）浮亏 -21.39%',
        stockCode: 'fund:003096',
      }),
    ]));

    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <InboxPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('inbox-item-3'));
    fireEvent.click(await screen.findByRole('button', { name: '加入自选' }));

    await waitFor(() => expect(addToWatchlist).toHaveBeenCalledWith('fund:003096'));
    expect(await screen.findByRole('button', { name: '已加入自选' })).toBeDisabled();
  });

  it('shows an error toast and keeps the button retryable when adding fails', async () => {
    addToWatchlist.mockRejectedValueOnce(new Error('invalid stock code'));
    const toastSpy = vi.spyOn(Toast, 'error').mockImplementation(() => 'toast-id');

    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <InboxPage />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByTestId('inbox-item-1'));
    const addButton = await screen.findByRole('button', { name: '加入自选' });
    fireEvent.click(addButton);

    await waitFor(() => expect(toastSpy).toHaveBeenCalledTimes(1));
    expect(toastSpy.mock.calls[0][0]).toMatchObject({
      error: { title: '加入自选失败' },
    });
    expect(screen.getByRole('button', { name: '加入自选' })).not.toBeDisabled();
    toastSpy.mockRestore();
  });

  it('filters by unread status and marks all messages read', async () => {
    listInbox.mockImplementation(() => Promise.resolve(
      inboxResult([item()], {
        total: 1,
        unread: 1,
        byType: { event: { total: 1, unread: 1 } },
      }),
    ));

    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <InboxPage />
      </MemoryRouter>,
    );

    await screen.findByTestId('inbox-item-1');
    fireEvent.click(screen.getByRole('button', { name: /只看未读/ }));
    await waitFor(() => expect(listInbox).toHaveBeenLastCalledWith(expect.objectContaining({
      unreadOnly: true,
      page: 1,
    })));

    fireEvent.click(screen.getByRole('button', { name: '全部已读' }));
    await waitFor(() => expect(markAllRead).toHaveBeenCalledTimes(1));
  });

  it('renders monitor plan messages in the overview and list', async () => {
    const monitor = item({
      id: 4,
      type: 'monitor',
      typeLabel: '监控计划',
      title: '宁德时代监控',
      content: '## 监控计划命中\n\n- **300750** · 价格下穿 180（当前 179，阈值 180）· 代码 300750',
      stockCode: '300750',
    });
    listInbox.mockResolvedValue(inboxResult([monitor], {
      total: 1,
      unread: 1,
      byType: { monitor: { total: 1, unread: 1 } },
    }));

    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <InboxPage />
      </MemoryRouter>,
    );

    expect(await screen.findByText('宁德时代监控')).toBeInTheDocument();
    const overview = screen.getByRole('region', { name: '消息概览' });
    expect(within(overview).getByRole('button', { name: /监控计划/ })).toBeInTheDocument();
  });
});
