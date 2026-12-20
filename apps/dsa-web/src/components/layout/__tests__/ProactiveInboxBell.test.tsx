import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { ProactiveInboxBell } from '../ProactiveInboxBell';

const { listInbox, markAllRead } = vi.hoisted(() => ({
  listInbox: vi.fn(),
  markAllRead: vi.fn().mockResolvedValue(1),
}));

vi.mock('../../../api/inbox', () => ({
  INBOX_UPDATED_EVENT: 'dsa-inbox-updated',
  inboxApi: {
    list: listInbox,
    unreadCount: vi.fn().mockResolvedValue(1),
    markRead: vi.fn().mockResolvedValue(1),
    markAllRead,
    markUnread: vi.fn().mockResolvedValue(1),
  },
}));

function LocationProbe() {
  const location = useLocation();
  return <div data-testid="location">{`${location.pathname}${location.search}`}</div>;
}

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

describe('ProactiveInboxBell', () => {
  beforeEach(() => {
    listInbox.mockReset();
    markAllRead.mockReset().mockResolvedValue(1);
    listInbox.mockResolvedValue({
      items: [item()],
      unreadCount: 1,
      total: 1,
      counts: {
        total: 1,
        unread: 1,
        byType: { event: { total: 1, unread: 1 } },
      },
      page: 1,
      pageSize: 8,
      hasMore: false,
    });
  });

  it('shows the unread badge and opens the messages panel', async () => {
    render(
      <MemoryRouter>
        <ProactiveInboxBell />
        <LocationProbe />
      </MemoryRouter>,
    );

    expect(await screen.findByTestId('inbox-unread-badge')).toHaveTextContent('1');
    fireEvent.click(screen.getByRole('button', { name: '站内消息' }));
    expect(await screen.findByText('长青科技（001324）跌破 MA20')).toBeInTheDocument();
    expect(listInbox).toHaveBeenCalledWith({ unreadOnly: true, pageSize: 8 });
  });

  it('navigates to the inbox page from view all and message rows instead of opening a modal', async () => {
    render(
      <MemoryRouter initialEntries={['/']}>
        <ProactiveInboxBell />
        <LocationProbe />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '站内消息' }));
    fireEvent.click(await screen.findByRole('button', { name: '查看全部消息' }));
    expect(screen.getByTestId('location')).toHaveTextContent('/inbox');

    fireEvent.click(screen.getByRole('button', { name: '站内消息' }));
    fireEvent.click(await screen.findByText('长青科技（001324）跌破 MA20'));
    expect(screen.getByTestId('location')).toHaveTextContent('/inbox?message=1');
  });

  it('routes notification deep links to the inbox page', async () => {
    render(
      <MemoryRouter initialEntries={['/?inbox=1']}>
        <ProactiveInboxBell />
        <LocationProbe />
      </MemoryRouter>,
    );

    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('/inbox?message=1'));
  });

  it('marks all items read from the panel header', async () => {
    render(
      <MemoryRouter>
        <ProactiveInboxBell />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: '站内消息' }));
    fireEvent.click(await screen.findByRole('button', { name: '全部已读' }));

    await waitFor(() => expect(markAllRead).toHaveBeenCalledTimes(1));
  });
});
