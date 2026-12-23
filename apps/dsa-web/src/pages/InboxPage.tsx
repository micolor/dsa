import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  AlertTriangle,
  Bell,
  CalendarClock,
  CheckCheck,
  Inbox as InboxIcon,
  MailOpen,
  Newspaper,
  Radar,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';
import { getParsedApiError, type ParsedApiError } from '../api/error';
import { inboxApi, type InboxCounts, type InboxItem, type InboxType } from '../api/inbox';
import { systemConfigApi } from '../api/systemConfig';
import { ApiErrorAlert, AppPage, Button, Drawer, EmptyState, Loading, Pagination, Toast } from '../components/common';
import {
  INBOX_TYPE_ACCENT,
  INBOX_TYPE_ORDER,
  INBOX_TYPE_TONE,
  formatInboxTime,
  inboxTypeLabel,
} from '../components/inbox/inboxPresentation';
import { ReportMarkdownBody } from '../components/report/ReportMarkdownBody';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import { useInboxUnreadCount } from '../hooks/useInboxUnreadCount';
import { formatUiText } from '../i18n/uiText';
import { cn } from '../utils/cn';

const PAGE_SIZE = 20;
const EMPTY_COUNTS: InboxCounts = { total: 0, unread: 0, byType: {} };

type InboxTypeFilter = InboxType | 'all';
type InboxReadFilter = 'all' | 'unread';

const TYPE_ICONS: Record<InboxType, React.ComponentType<{ className?: string }>> = {
  event: AlertTriangle,
  opportunity: TrendingUp,
  scheduled: CalendarClock,
  monitor: Radar,
  weekly: CheckCheck,
  daily_brief: Newspaper,
};

function deriveCounts(items: InboxItem[], unreadCount: number): InboxCounts {
  const byType: InboxCounts['byType'] = {};
  for (const item of items) {
    const previous = byType[item.type] ?? { total: 0, unread: 0 };
    byType[item.type] = {
      total: previous.total + 1,
      unread: previous.unread + (item.read ? 0 : 1),
    };
  }
  return { total: items.length, unread: unreadCount, byType };
}

const InboxPage: React.FC = () => {
  const { language, t } = useUiLanguage();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const [unreadCount, setUnreadCount] = useInboxUnreadCount();
  const [items, setItems] = useState<InboxItem[]>([]);
  const [counts, setCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [typeFilter, setTypeFilter] = useState<InboxTypeFilter>('all');
  const [readFilter, setReadFilter] = useState<InboxReadFilter>('all');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<ParsedApiError | null>(null);
  const [selected, setSelected] = useState<InboxItem | null>(null);
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  const [continuing, setContinuing] = useState(false);
  const requestIdRef = useRef(0);
  const selectedIdRef = useRef<number | null>(null);
  const messageParam = searchParams.get('message');

  const loadList = useCallback(async (targetPage: number) => {
    const requestId = requestIdRef.current + 1;
    requestIdRef.current = requestId;
    setLoading(true);
    try {
      const result = await inboxApi.list({
        type: typeFilter === 'all' ? undefined : typeFilter,
        unreadOnly: readFilter === 'unread',
        page: targetPage,
        pageSize: PAGE_SIZE,
      });
      if (requestId !== requestIdRef.current) return;
      setItems(result.items);
      setTotal(result.total ?? result.items.length);
      setCounts(result.counts ?? deriveCounts(result.items, result.unreadCount));
      setPage(result.page ?? targetPage);
      setUnreadCount(result.unreadCount ?? 0);
      setError(null);
    } catch (loadError) {
      if (requestId !== requestIdRef.current) return;
      setError(getParsedApiError(loadError));
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
      }
    }
  }, [readFilter, setUnreadCount, typeFilter]);

  useEffect(() => {
    void loadList(1);
  }, [loadList]);

  useEffect(() => {
    document.title = `${t('layout.route.inbox.title')} - DSA`;
  }, [t]);

  const updateMessageParam = useCallback((messageId: number | null) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (messageId === null) next.delete('message');
      else next.set('message', String(messageId));
      return next;
    }, { replace: messageId === null });
  }, [setSearchParams]);

  const applyReadDelta = useCallback((item: InboxItem, read: boolean) => {
    const delta = read ? -1 : 1;
    setItems((current) => {
      if (read && readFilter === 'unread') {
        return current.filter((entry) => entry.id !== item.id);
      }
      return current.map((entry) => (entry.id === item.id ? { ...entry, read } : entry));
    });
    if (read && readFilter === 'unread') {
      setTotal((current) => Math.max(0, current - 1));
    }
    setSelected((current) => (current && current.id === item.id ? { ...current, read } : current));
    setCounts((current) => {
      const previous = current.byType[item.type] ?? { total: 0, unread: 0 };
      const nextUnread = Math.max(0, Math.min(previous.total, previous.unread + delta));
      const applied = nextUnread - previous.unread;
      return {
        total: current.total,
        unread: Math.max(0, current.unread + applied),
        byType: { ...current.byType, [item.type]: { ...previous, unread: nextUnread } },
      };
    });
    setUnreadCount((current) => Math.max(0, current + delta));
  }, [readFilter, setUnreadCount]);

  const markItemRead = useCallback(async (item: InboxItem): Promise<InboxItem> => {
    if (item.read) return item;
    try {
      await inboxApi.markRead([item.id]);
      applyReadDelta(item, true);
      return { ...item, read: true };
    } catch {
      return item;
    }
  }, [applyReadDelta]);

  const markItemUnread = useCallback(async (item: InboxItem): Promise<InboxItem> => {
    if (!item.read) return item;
    try {
      await inboxApi.markUnread([item.id]);
      applyReadDelta(item, false);
      return { ...item, read: false };
    } catch {
      return item;
    }
  }, [applyReadDelta]);

  const openItem = useCallback(async (item: InboxItem) => {
    setSelected(item);
    setAdded(false);
    setContinuing(false);
    updateMessageParam(item.id);
    if (!item.read) {
      const updated = await markItemRead(item);
      setSelected((current) => (current && current.id === item.id ? updated : current));
    }
  }, [markItemRead, updateMessageParam]);

  const closeDetail = useCallback(() => {
    setSelected(null);
    updateMessageParam(null);
  }, [updateMessageParam]);

  useEffect(() => {
    selectedIdRef.current = selected?.id ?? null;
  }, [selected?.id]);

  useEffect(() => {
    if (!messageParam) return undefined;
    const messageId = Number(messageParam);
    if (!Number.isFinite(messageId) || messageId <= 0) return undefined;
    if (selectedIdRef.current === messageId) return undefined;
    let cancelled = false;
    void (async () => {
      try {
        const result = await inboxApi.list({ id: messageId, pageSize: 1 });
        if (cancelled) return;
        const item = result.items[0];
        if (!item) return;
        setSelected(item);
        setAdded(false);
        if (!item.read) {
          try {
            await inboxApi.markRead([item.id]);
            if (cancelled) return;
            applyReadDelta(item, true);
            setSelected((current) => (current && current.id === item.id ? { ...current, read: true } : current));
          } catch {
            // keep the unread item visible; the user can retry from the detail actions
          }
        }
      } catch (loadError) {
        if (!cancelled) setError(getParsedApiError(loadError));
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [applyReadDelta, messageParam]);

  const markAllRead = useCallback(async () => {
    try {
      await inboxApi.markAllRead();
      setItems((current) => (
        readFilter === 'unread' ? [] : current.map((entry) => ({ ...entry, read: true }))
      ));
      if (readFilter === 'unread') setTotal(0);
      setSelected((current) => (current ? { ...current, read: true } : current));
      setCounts((current) => {
        const byType: InboxCounts['byType'] = {};
        for (const type of INBOX_TYPE_ORDER) {
          byType[type] = { total: current.byType[type]?.total ?? 0, unread: 0 };
        }
        return { total: current.total, unread: 0, byType };
      });
      setUnreadCount(0);
    } catch (markError) {
      setError(getParsedApiError(markError));
    }
  }, [readFilter, setUnreadCount]);

  const markSelectedUnread = useCallback(async () => {
    if (!selected) return;
    const updated = await markItemUnread(selected);
    setSelected((current) => (current && current.id === updated.id ? updated : current));
  }, [markItemUnread, selected]);

  const markSelectedRead = useCallback(async () => {
    if (!selected) return;
    const updated = await markItemRead(selected);
    setSelected((current) => (current && current.id === updated.id ? updated : current));
  }, [markItemRead, selected]);

  const addToWatchlist = useCallback(async () => {
    if (!selected?.stockCode || added) return;
    setAdding(true);
    try {
      await systemConfigApi.addToWatchlist(selected.stockCode);
      setAdded(true);
    } catch (addError) {
      const parsed = getParsedApiError(addError);
      Toast.error({
        error: { ...parsed, title: t('inbox.addFailed') },
      });
    } finally {
      setAdding(false);
    }
  }, [added, selected, t]);

  const continueInChat = useCallback(async () => {
    if (!selected || continuing) return;
    setContinuing(true);
    try {
      const result = await inboxApi.continueInChat(selected.id);
      const targetSessionId = result.sessionId?.trim();
      if (!targetSessionId) {
        throw new Error('missing_session_id');
      }
      navigate(`/chat?session=${encodeURIComponent(targetSessionId)}`);
    } catch (continueError) {
      const parsed = getParsedApiError(continueError);
      Toast.error({
        error: { ...parsed, title: t('inbox.continueInChatFailed') },
      });
    } finally {
      setContinuing(false);
    }
  }, [continuing, navigate, selected, t]);

  const typeOptions = useMemo(() => (
    INBOX_TYPE_ORDER.map((type) => ({
      value: type as InboxType,
      label: inboxTypeLabel(type, type, t),
      total: counts.byType[type]?.total ?? 0,
      unread: counts.byType[type]?.unread ?? 0,
    }))
  ), [counts.byType, t]);

  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

  return (
    <AppPage className="space-y-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-3xl text-sm text-secondary-text">{t('inbox.description')}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="secondary"
            size="sm"
            isLoading={loading}
            onClick={() => void loadList(page)}
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            {t('inbox.refresh')}
          </Button>
          <Button
            type="button"
            variant="primary"
            size="sm"
            disabled={unreadCount === 0}
            onClick={() => void markAllRead()}
          >
            <CheckCheck className="h-3.5 w-3.5" aria-hidden="true" />
            {t('inbox.markAllRead')}
          </Button>
        </div>
      </div>

      <section
        className="glass-card !border-transparent p-4 md:p-5"
        aria-label={t('inbox.overview')}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="h-4 w-4 text-primary" aria-hidden="true" />
            <h2 className="text-base font-semibold text-foreground">{t('inbox.overview')}</h2>
            <span className="text-xs text-secondary-text">
              {formatUiText(t('inbox.overviewHint'), {
                total: counts.total,
                unread: counts.unread,
              })}
            </span>
          </div>
        </div>

        <div className="mt-4 grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-6">
          <button
            type="button"
            aria-pressed={typeFilter === 'all'}
            onClick={() => setTypeFilter('all')}
            className={cn(
              'rounded-xl border p-3 text-left transition-colors',
              typeFilter === 'all'
                ? 'border-primary/40 bg-primary/10'
                : 'border-border/50 bg-card/40 hover:border-primary/20 hover:bg-hover/50',
            )}
          >
            <span className="flex items-center justify-between gap-2">
              <span className="flex items-center gap-1.5 text-xs font-medium text-secondary-text">
                <InboxIcon className="h-3.5 w-3.5 text-primary" aria-hidden="true" />
                {t('inbox.total')}
              </span>
              {counts.unread > 0 ? (
                <span className="rounded-full bg-danger/10 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-danger">
                  {counts.unread} {t('inbox.unread')}
                </span>
              ) : null}
            </span>
            <span className="mt-1.5 block text-2xl font-semibold tabular-nums text-foreground">
              {counts.total}
            </span>
          </button>

          {typeOptions.map((option) => {
            const Icon = TYPE_ICONS[option.value];
            const active = typeFilter === option.value;
            return (
              <button
                key={option.value}
                type="button"
                aria-pressed={active}
                onClick={() => setTypeFilter(option.value)}
                className={cn(
                  'rounded-xl border p-3 text-left transition-colors',
                  active
                    ? 'border-primary/40 bg-primary/10'
                    : 'border-border/50 bg-card/40 hover:border-primary/20 hover:bg-hover/50',
                )}
              >
                <span className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-secondary-text">
                    <Icon className={cn('h-3.5 w-3.5', INBOX_TYPE_ACCENT[option.value])} aria-hidden="true" />
                    {option.label}
                  </span>
                  {option.unread > 0 ? (
                    <span className="rounded-full bg-danger/10 px-1.5 py-0.5 text-[10px] font-medium tabular-nums text-danger">
                      {option.unread}
                    </span>
                  ) : null}
                </span>
                <span className="mt-1.5 block text-2xl font-semibold tabular-nums text-foreground">
                  {option.total}
                </span>
              </button>
            );
          })}
        </div>
      </section>

      <section className="glass-card !border-transparent p-4 md:p-5" aria-label={t('inbox.listTitle')}>
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1 rounded-xl border border-subtle bg-base/40 p-1">
              <button
                type="button"
                aria-pressed={readFilter === 'all'}
                onClick={() => {
                  setReadFilter('all');
                  setPage(1);
                }}
                className={cn(
                  'h-8 rounded-lg px-2.5 text-xs font-medium transition-colors',
                  readFilter === 'all'
                    ? 'bg-primary/15 text-primary shadow-inner'
                    : 'text-secondary-text hover:bg-hover hover:text-foreground',
                )}
              >
                {t('inbox.filter.all')}
              </button>
              <button
                type="button"
                aria-pressed={readFilter === 'unread'}
                onClick={() => {
                  setReadFilter('unread');
                  setPage(1);
                }}
                className={cn(
                  'h-8 rounded-lg px-2.5 text-xs font-medium transition-colors',
                  readFilter === 'unread'
                    ? 'bg-primary/15 text-primary shadow-inner'
                    : 'text-secondary-text hover:bg-hover hover:text-foreground',
                )}
              >
                {t('inbox.unreadOnly')}
                {counts.unread > 0 ? ` ${counts.unread}` : ''}
              </button>
            </div>
            <span className="text-xs text-secondary-text">
              {t('inbox.listTitle')} · {total}
            </span>
          </div>

          {error ? <ApiErrorAlert error={error} onDismiss={() => setError(null)} /> : null}

          {loading && items.length === 0 ? <Loading /> : null}

          {!error && !loading && items.length === 0 ? (
            <EmptyState
              title={typeFilter === 'all' && readFilter === 'all' ? t('inbox.empty') : t('inbox.emptyFiltered')}
              icon={<InboxIcon className="h-5 w-5" />}
              className="!border-border/50 !bg-card/40 !py-8 !shadow-none"
            />
          ) : null}

          <div className="space-y-2">
            {items.map((item) => {
              const active = selected?.id === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  data-testid={`inbox-item-${item.id}`}
                  onClick={() => void openItem(item)}
                  className={cn(
                    'flex w-full items-start gap-2.5 rounded-xl border p-3 text-left transition-colors',
                    active
                      ? 'border-primary/40 bg-primary/10'
                      : item.read
                        ? 'border-border/50 bg-card/40 hover:bg-hover/60'
                        : 'border-primary/20 bg-primary/5 hover:bg-primary/10',
                  )}
                >
                  <span
                    className={cn('mt-1.5 h-1.5 w-1.5 flex-shrink-0 rounded-full', item.read ? 'bg-subtle' : 'bg-danger')}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className="flex flex-wrap items-center gap-1.5">
                      <span className={cn('shrink-0 rounded-full border px-1.5 py-0.5 text-[10px]', INBOX_TYPE_TONE[item.type])}>
                        {inboxTypeLabel(item.type, item.typeLabel, t)}
                      </span>
                      <span className="truncate text-sm font-semibold text-foreground">{item.title}</span>
                    </span>
                    <span className="mt-1 line-clamp-2 block text-xs leading-relaxed text-secondary-text">
                      {item.preview}
                    </span>
                    <span className="mt-1.5 flex items-center gap-2 text-[10px] text-muted-text">
                      <span>{formatInboxTime(item.createdAt, language)}</span>
                      {!item.read ? <span className="text-primary">{t('inbox.unread')}</span> : null}
                    </span>
                  </span>
                </button>
              );
            })}
          </div>

          {total > PAGE_SIZE ? (
            <Pagination
              currentPage={page}
              totalPages={totalPages}
              onPageChange={(nextPage) => {
                setPage(nextPage);
                void loadList(nextPage);
              }}
              className="mt-4"
              disabled={loading}
            />
          ) : null}
      </section>

      <Drawer
        isOpen={Boolean(selected)}
        onClose={closeDetail}
        title={selected?.title}
        eyebrow={selected ? inboxTypeLabel(selected.type, selected.typeLabel, t) : t('inbox.title')}
        width="max-w-3xl"
        backdropClassName="bg-transparent backdrop-blur-none"
        panelClassName="!bg-background"
      >
        {selected ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border/50 pb-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className={cn('rounded-full border px-1.5 py-0.5 text-[10px]', INBOX_TYPE_TONE[selected.type])}>
                  {inboxTypeLabel(selected.type, selected.typeLabel, t)}
                </span>
                <span className="text-[11px] text-muted-text">
                  {formatInboxTime(selected.createdAt, language, { withYear: true })}
                </span>
                <span className={cn('text-[11px]', selected.read ? 'text-muted-text' : 'text-primary')}>
                  {selected.read ? t('inbox.read') : t('inbox.unread')}
                </span>
              </div>
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">
                <Button
                  type="button"
                  variant="primary"
                  size="sm"
                  isLoading={continuing}
                  onClick={() => void continueInChat()}
                >
                  {t('inbox.continueInChat')}
                </Button>
                {selected.stockCode ? (
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    isLoading={adding}
                    disabled={added}
                    onClick={() => void addToWatchlist()}
                  >
                    {added ? t('inbox.addedToWatchlist') : t('inbox.addToWatchlist')}
                  </Button>
                ) : null}
                {selected.read ? (
                  <Button type="button" variant="secondary" size="sm" onClick={() => void markSelectedUnread()}>
                    <MailOpen className="h-3.5 w-3.5" aria-hidden="true" />
                    {t('inbox.markUnread')}
                  </Button>
                ) : (
                  <Button type="button" variant="secondary" size="sm" onClick={() => void markSelectedRead()}>
                    {t('inbox.markRead')}
                  </Button>
                )}
              </div>
            </div>
            <ReportMarkdownBody content={selected.content} testId="inbox-detail-markdown" />
          </div>
        ) : null}
      </Drawer>
    </AppPage>
  );
};

export default InboxPage;
