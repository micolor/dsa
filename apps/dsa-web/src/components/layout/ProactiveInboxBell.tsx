import type React from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Bell, CheckCheck, Inbox, X } from 'lucide-react';
import { INBOX_UPDATED_EVENT, inboxApi, type InboxItem } from '../../api/inbox';
import { useInboxUnreadCount } from '../../hooks/useInboxUnreadCount';
import { Button } from '../common';
import {
  INBOX_TYPE_TONE,
  formatInboxTime,
  inboxTypeLabel,
} from '../inbox/inboxPresentation';
import { useUiLanguage } from '../../contexts/UiLanguageContext';
import { cn } from '../../utils/cn';

const DROPDOWN_UNREAD_LIMIT = 8;

export const ProactiveInboxBell: React.FC = () => {
  const { language, t } = useUiLanguage();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  const [unreadItems, setUnreadItems] = useState<InboxItem[]>([]);
  const [unreadCount, setUnreadCount] = useInboxUnreadCount();
  const [loadingUnread, setLoadingUnread] = useState(false);
  const [error, setError] = useState('');

  const loadUnread = useCallback(async () => {
    setLoadingUnread(true);
    setError('');
    try {
      const result = await inboxApi.list({ unreadOnly: true, pageSize: DROPDOWN_UNREAD_LIMIT });
      setUnreadItems(result.items);
      setUnreadCount(result.unreadCount);
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : t('inbox.errorTitle'));
    } finally {
      setLoadingUnread(false);
    }
  }, [setUnreadCount, t]);

  useEffect(() => {
    // Badge polling lives in the shared useInboxUnreadCount hook so the top
    // bar and sidebar do not each hit /inbox every minute. This listener only
    // keeps the open dropdown list in sync when another surface marks items.
    if (!open) {
      return undefined;
    }
    const handleInboxUpdated = () => {
      void loadUnread();
    };
    window.addEventListener(INBOX_UPDATED_EVENT, handleInboxUpdated);
    return () => window.removeEventListener(INBOX_UPDATED_EVENT, handleInboxUpdated);
  }, [loadUnread, open]);

  useEffect(() => {
    if (!open) return undefined;
    void loadUnread();
    const handlePointerDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [loadUnread, open]);

  // 推送里的旧深链（?inbox=<id>）统一落到站内消息页；消息详情不再用弹窗承载。
  useEffect(() => {
    const raw = searchParams.get('inbox');
    if (!raw) return;
    const messageId = Number(raw);
    const target = Number.isFinite(messageId) && messageId > 0
      ? `/inbox?message=${messageId}`
      : '/inbox';
    navigate(target, { replace: true });
  }, [navigate, searchParams]);

  const goToInbox = useCallback((messageId?: number) => {
    setOpen(false);
    navigate(messageId ? `/inbox?message=${messageId}` : '/inbox');
  }, [navigate]);

  const markAllRead = useCallback(async () => {
    try {
      await inboxApi.markAllRead();
      setUnreadItems([]);
      setUnreadCount(0);
    } catch {
      // keep state; the next open retries
    }
  }, [setUnreadCount]);

  const renderItem = (item: InboxItem) => (
    <button
      key={item.id}
      type="button"
      onClick={() => goToInbox(item.id)}
      className={cn(
        'flex w-full items-start gap-2.5 rounded-xl border p-2.5 text-left transition-colors',
        'border-transparent bg-transparent hover:border-primary/20 hover:bg-primary/5',
      )}
    >
      <span className="mt-1.5 h-1.5 w-1.5 flex-shrink-0 rounded-full bg-danger" aria-hidden="true" />
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-1.5">
          <span className={cn('shrink-0 rounded-full border px-1.5 py-0.5 text-[10px]', INBOX_TYPE_TONE[item.type])}>
            {inboxTypeLabel(item.type, item.typeLabel, t)}
          </span>
          <span className="truncate text-xs font-semibold text-foreground">{item.title}</span>
        </span>
        <span className="mt-0.5 line-clamp-2 block text-[11px] leading-relaxed text-secondary-text">
          {item.preview}
        </span>
        <span className="mt-1 block text-[10px] text-muted-text">
          {formatInboxTime(item.createdAt, language)}
        </span>
      </span>
    </button>
  );

  return (
    <div ref={rootRef} className="relative ml-auto">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-label={t('inbox.title')}
        aria-expanded={open}
        className="relative inline-flex h-7 w-7 items-center justify-center rounded-lg border border-border/60 bg-card/60 text-secondary-text transition-colors hover:bg-hover hover:text-foreground"
      >
        <Bell className="h-3.5 w-3.5" />
        {unreadCount > 0 ? (
          <span
            data-testid="inbox-unread-badge"
            className="absolute -right-1 -top-1 flex min-w-[1rem] items-center justify-center rounded-full bg-danger px-0.5 text-[10px] font-semibold leading-4 text-white"
          >
            {unreadCount > 99 ? '99+' : unreadCount}
          </span>
        ) : null}
      </button>

      {open ? (
        <div
          data-esc-layer="true"
          className="absolute right-0 top-full z-50 mt-2 w-[23rem] max-w-[calc(100vw-1.5rem)] overflow-hidden rounded-2xl border border-border/70 bg-card shadow-soft-card"
        >
          <div className="flex items-center justify-between gap-2 border-b border-border/50 px-3 py-2.5">
            <div className="flex items-center gap-2">
              <Inbox className="h-4 w-4 text-primary" />
              <span className="text-sm font-semibold text-foreground">{t('inbox.title')}</span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => void markAllRead()}
                disabled={unreadCount === 0}
                className="rounded-md p-1 text-muted-text transition-colors hover:text-foreground disabled:opacity-40"
                aria-label={t('inbox.markAllRead')}
              >
                <CheckCheck className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="rounded-md p-1 text-muted-text transition-colors hover:text-foreground"
                aria-label={t('common.close')}
              >
                <X className="h-4 w-4" />
              </button>
            </div>
          </div>

          <div className="max-h-[55vh] overflow-y-auto p-1.5">
            {error ? <p className="px-2 py-3 text-xs text-danger">{error}</p> : null}
            {loadingUnread && unreadItems.length === 0 ? (
              <p className="px-2 py-6 text-center text-xs text-muted-text">{t('common.loading')}</p>
            ) : null}
            {!error && unreadItems.length === 0 && !loadingUnread ? (
              <p className="px-2 py-6 text-center text-xs text-muted-text">{t('inbox.noNew')}</p>
            ) : null}
            <div className="space-y-0.5">{unreadItems.map(renderItem)}</div>
          </div>

          <div className="border-t border-border/50 p-2">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="w-full justify-center"
              onClick={() => goToInbox()}
            >
              <Inbox className="h-3.5 w-3.5" aria-hidden="true" />
              {t('inbox.viewAll')}
            </Button>
          </div>
        </div>
      ) : null}
    </div>
  );
};
