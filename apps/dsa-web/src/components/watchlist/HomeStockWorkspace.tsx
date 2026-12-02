import type React from 'react';
import { memo, useCallback, useMemo, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import {
  ArrowDownWideNarrow,
  CalendarDays,
  CheckCircle2,
  CircleAlert,
  Clock3,
  Loader2,
  Play,
  Plus,
  RefreshCw,
  Star,
} from 'lucide-react';
import { Badge, Button, Dialog, InlineAlert, Input, ListItemRow, ScrollArea, SentimentBadge, StatusDot, Tooltip, useToastSync } from '../common';
import { DashboardPanelHeader, DashboardStateBlock } from '../dashboard';
import { StockBar } from '../history';
import { useStockPoolStore } from '../../stores';
import type { StockBarItem, TaskInfo } from '../../types/analysis';
import { getSentimentColor } from '../../types/analysis';
import { buildDecisionActionLabelMap, getDecisionActionLabel, getDecisionActionTone } from '../../utils/decisionAction';
import { formatDateTime, formatRecentTime } from '../../utils/format';
import { areStockCodesEquivalent, stockCodeKey } from '../../utils/stockCode';
import { isStockCodeRedundantWithName, truncateStockName } from '../../utils/stockName';
import { useUiLanguage } from '../../contexts/UiLanguageContext';
import type { UiTextKey, UiTextParams } from '../../i18n/uiText';
import type { WatchlistOption } from '../../hooks/useWatchlist';
import { DEFAULT_WATCHLIST_ID } from '../../hooks/useWatchlist';

/** 由活动任务推导「代码 → 运行中任务」映射（排除大盘复盘与已结束状态）。 */
function buildActiveTaskByCode(tasks: TaskInfo[]): Map<string, TaskInfo> {
  const tasksByCode = new Map<string, TaskInfo>();
  for (const task of tasks) {
    if (!['pending', 'processing', 'cancel_requested'].includes(task.status)) {
      continue;
    }
    if (task.reportType === 'market_review') {
      continue;
    }
    const key = stockCodeKey(task.stockCode);
    if (key) {
      tasksByCode.set(key, task);
    }
  }
  return tasksByCode;
}

export type HomeWorkspaceTab = 'watchlist' | 'today' | 'history';
export type WatchlistAnalyzeMode = 'all' | 'pending';

export interface HomeWatchlistRow {
  code: string;
  latestItem?: StockBarItem;
  analyzedToday: boolean;
  isTodayStatusLoading?: boolean;
  isTodayStatusUnknown?: boolean;
  activeTask?: TaskInfo;
}

interface BatchStatus {
  variant: 'success' | 'warning' | 'danger';
  message: string;
}

interface HomeStockWorkspaceProps {
  activeTab: HomeWorkspaceTab;
  onTabChange: (tab: HomeWorkspaceTab) => void;
  watchlistRows: HomeWatchlistRow[];
  watchlistLoading: boolean;
  /** 自选股列表是否读取失败（与「列表为空」区分：失败时不能显示成「暂无自选股」）。 */
  watchlistLoadFailed: boolean;
  watchlistActioning: boolean;
  watchlistMessage: string | null;
  onAddToWatchlist: (code: string) => Promise<void>;
  onRemoveFromWatchlist: (code: string) => Promise<void>;
  onRefreshWatchlist: () => Promise<void>;
  onRefreshToday: () => void;
  onAnalyzeWatchlist: (mode: WatchlistAnalyzeMode) => Promise<void>;
  /** 单只自选股快捷分析（行内播放按钮）。 */
  onAnalyzeStock: (code: string) => void;
  /** 正在提交分析的自选股代码，用于行内 spinner。 */
  analyzingStockCode?: string | null;
  isBatchAnalyzing: boolean;
  batchStatus: BatchStatus | null;
  todayItems: StockBarItem[];
  isLoadingTodayItems: boolean;
  todayLoadError: boolean;
  watchlistAnalyzedTodayCount: number;
  historyItems: StockBarItem[];
  isLoadingHistory: boolean;
  selectedStockCode?: string;
  selectedRecordId?: number;
  onHistoryItemClick: (recordId: number) => void;
  onDeleteStock?: (stockCode: string) => Promise<void> | void;
  isDeleting?: boolean;
  className?: string;
  /** 命名自选列表选项；缺省时隐藏列表切换器（向后兼容）。 */
  watchlistOptions?: WatchlistOption[];
  /** 当前激活列表标识（默认列表为 DEFAULT_WATCHLIST_ID）。 */
  activeListId?: string;
  onSwitchList?: (listId: string) => Promise<void>;
  onCreateList?: (name: string) => Promise<boolean>;
}

function getTaskStatusLabel(task: TaskInfo | undefined, t: (key: UiTextKey, params?: UiTextParams) => string) {
  if (!task) return '';
  if (task.status === 'processing') return t('taskPanel.processing');
  if (task.status === 'pending') return t('taskPanel.pending');
  if (task.status === 'cancel_requested') return t('taskPanel.cancelRequested');
  return task.status;
}

const ScoreBadge: React.FC<{ item?: StockBarItem; operationLabel?: string }> = ({ item, operationLabel: resolvedOperationLabel }) => {
  const { t } = useUiLanguage();
  const score = typeof item?.sentimentScore === 'number' ? item.sentimentScore : null;
  const color = score !== null ? getSentimentColor(score) : null;
  if (score === null || !color) {
    return <span className="text-[11px] text-muted-text">{t('common.noData')}</span>;
  }

  const actionLabels = buildDecisionActionLabelMap(t);
  const operationLabel = resolvedOperationLabel ?? getDecisionActionLabel(
    item?.action,
    item?.actionLabel,
    item?.operationAdvice,
    t('history.sentiment'),
    actionLabels,
  );

  return <SentimentBadge color={color} operationLabel={operationLabel} score={score} />;
};

const ADVICE_TONE_TEXT: Record<'success' | 'warning' | 'danger' | 'default', string> = {
  success: 'text-success',
  danger: 'text-danger',
  warning: 'text-warning',
  default: 'text-muted-text',
};

/** 单行截断的一句话操作建议；无建议时不渲染（不占位，不影响卡片排版）。 */
const AdviceLine: React.FC<{ item?: StockBarItem }> = ({ item }) => {
  const advice = item?.operationAdvice?.trim();
  if (!advice) return null;
  const tone = getDecisionActionTone(item?.action, item?.actionLabel, advice);
  const color = ADVICE_TONE_TEXT[tone] ?? ADVICE_TONE_TEXT.default;
  return (
    <Tooltip content={advice} className="min-w-0 max-w-full">
      <span className={`block w-full truncate text-[11px] leading-snug ${color}`}>{advice}</span>
    </Tooltip>
  );
};

const WatchlistRowItemInner: React.FC<{
  row: HomeWatchlistRow;
  activeTask?: TaskInfo;
  onRemove: (code: string) => Promise<void>;
  onOpenDetail: (row: HomeWatchlistRow) => void;
  onAnalyze: (code: string) => void;
  isAnalyzing: boolean;
  disabled: boolean;
  selected: boolean;
}> = ({ row, activeTask, onRemove, onOpenDetail, onAnalyze, isAnalyzing, disabled, selected }) => {
  const { t } = useUiLanguage();
  const taskLabel = getTaskStatusLabel(activeTask, t);
  const isLatestDetailLoading = Boolean(row.isTodayStatusLoading);
  const isLatestDetailUnavailable = !isLatestDetailLoading && Boolean(row.isTodayStatusUnknown);
  // Keep showing the last-known detail during a refresh (so the row doesn't blank
  // out and jitter); loading only blocks opening it, preventing stale-detail clicks.
  const item = row.latestItem;
  const stockName = item?.stockName || row.code;
  // 名称与代码指向同一标的时（场外基金只回代码做名称），标题里已经是这串代码，
  // meta 里再展示一次就是同一行重复两遍。item 缺失时 stockName 也回退成 row.code，
  // 同属这种情况。
  const hasDistinctName = !isStockCodeRedundantWithName(stockName, row.code);
  const canOpenDetail = !isLatestDetailLoading && !isLatestDetailUnavailable && typeof item?.id === 'number';
  // 行尾的 ScoreBadge 已经展示了操作标签（如「观望」）；一句话建议与它
  // 完全相同时不再重复一遍，否则同一行会出现「观望 观望 54」。
  const rowActionLabels = buildDecisionActionLabelMap(t);
  const rowOperationLabel = getDecisionActionLabel(
    item?.action,
    item?.actionLabel,
    item?.operationAdvice,
    t('history.sentiment'),
    rowActionLabels,
  );
  const adviceText = item?.operationAdvice?.trim() ?? '';
  const showAdviceLine = Boolean(adviceText) && adviceText !== rowOperationLabel;

  const handleOpenDetail = () => {
    onOpenDetail(row);
  };

  const score = typeof item?.sentimentScore === 'number' ? item.sentimentScore : null;
  const color = score !== null ? getSentimentColor(score) : null;
  const leading = color ? (
    <div
      className="w-1 h-8 rounded-full flex-shrink-0"
      style={{ backgroundColor: color, boxShadow: `0 0 10px ${color}40` }}
    />
  ) : (
    <div className="w-1 h-8 rounded-full flex-shrink-0 bg-subtle" />
  );

  return (
    <ListItemRow
      wrapperClassName="home-history-item w-full min-w-0 flex-1"
      wrapperTestId={`watchlist-row-${row.code}`}
      buttonClassName={`w-full min-w-0 flex-1 text-left p-2.5 ${selected ? 'home-history-item-selected' : ''}`}
      pressed={selected}
      leading={leading}
      ariaLabel={canOpenDetail
        ? t('watchlist.openLatestDetailAria', { code: row.code })
        : isLatestDetailLoading
          ? t('watchlist.latestDetailLoadingAria', { code: row.code })
          : isLatestDetailUnavailable
            ? t('watchlist.latestDetailUnavailableAria', { code: row.code })
          : t('watchlist.noLatestDetailAria', { code: row.code })}
      onClick={handleOpenDetail}
      title={(
        <div className="flex min-w-0 flex-col gap-0.5">
          <div className="flex min-w-0 items-center gap-2">
            <Tooltip
              content={canOpenDetail ? t('common.details') : undefined}
              className="min-w-0"
            >
              <span className="truncate text-sm font-semibold text-foreground">
                {truncateStockName(stockName)}
              </span>
            </Tooltip>
            {row.isTodayStatusLoading ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-subtle px-1.5 py-0.5 text-[10px] leading-none text-muted-text"
                role="status"
                aria-label={t('watchlist.todayStatusLoading')}
              >
                <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                {t('watchlist.statusLoading')}
              </span>
            ) : row.isTodayStatusUnknown ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-warning/10 px-1.5 py-0.5 text-[10px] leading-none text-warning"
                role="status"
                aria-label={t('watchlist.todayStatusUnavailable')}
              >
                <CircleAlert className="h-3 w-3" aria-hidden="true" />
                {t('watchlist.statusUnknown')}
              </span>
            ) : row.analyzedToday ? (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-success/10 px-1.5 py-0.5 text-[10px] leading-none text-success"
                role="status"
                aria-label={t('watchlist.analyzedToday')}
              >
                <CheckCircle2 className="h-3 w-3" aria-hidden="true" />
                {t('watchlist.statusAnalyzed')}
              </span>
            ) : (
              <span
                className="inline-flex shrink-0 items-center gap-1 rounded-full bg-subtle px-1.5 py-0.5 text-[10px] leading-none text-muted-text"
                role="status"
                aria-label={t('watchlist.notAnalyzedToday')}
              >
                <Clock3 className="h-3 w-3" aria-hidden="true" />
                {t('watchlist.statusPending')}
              </span>
            )}
          </div>
          {showAdviceLine ? <AdviceLine item={item} /> : null}
        </div>
      )}
      trailing={(
        <div className="flex shrink-0 items-center gap-1">
          <ScoreBadge item={item} operationLabel={rowOperationLabel ?? undefined} />
          <Button
            type="button"
            size="xsm"
            variant="ghost"
            className="h-6 w-6 px-0 text-muted-text hover:text-primary"
            aria-label={t('watchlist.analyzeRowAria', { code: row.code })}
            title={t('watchlist.analyzeRowAria', { code: row.code })}
            disabled={disabled || isAnalyzing}
            onClick={(event) => {
              event.stopPropagation();
              onAnalyze(row.code);
            }}
          >
            {isAnalyzing ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <Play className="h-3.5 w-3.5" aria-hidden="true" />
            )}
          </Button>
        </div>
      )}
      onDelete={() => void onRemove(row.code)}
      deleteAriaLabel={t('watchlist.removeAria', { code: row.code })}
      deleteDisabled={disabled}
      meta={(
        <>
          {hasDistinctName ? (
            <span className="font-mono text-[11px] text-secondary-text">{row.code}</span>
          ) : null}
          {hasDistinctName && item?.lastAnalysisTime ? (
            <span className="h-1 w-1 rounded-full bg-subtle-hover" />
          ) : null}
          {item?.lastAnalysisTime ? (
            <span className="text-[11px] text-muted-text">{formatRecentTime(item.lastAnalysisTime, t)}</span>
          ) : null}
        </>
      )}
      actionsTestId="watchlist-row-actions"
      footer={activeTask ? (
        <div className="flex min-w-0 items-center gap-2 text-[11px] text-muted-text">
          <StatusDot
            tone={activeTask.status === 'processing' ? 'info' : 'neutral'}
            pulse={activeTask.status === 'processing'}
            className="h-1.5 w-1.5"
          />
          <span className="truncate">{t('watchlist.taskRunning', { status: taskLabel })}</span>
        </div>
      ) : undefined}
    />
  );
};

const WatchlistRowItem = memo(WatchlistRowItemInner);

const TodayItemInner: React.FC<{ item: StockBarItem; onClick: (recordId: number) => void; selected: boolean }> = ({ item, onClick, selected }) => {
  const { t } = useUiLanguage();
  const stockName = item.stockName || item.stockCode;
  // 名称与代码指向同一标的时，标题已经是这串代码，meta 里不再重复，
  // aria-label 也避免被读屏念两遍。
  const hasDistinctName = !isStockCodeRedundantWithName(stockName, item.stockCode);
  const score = typeof item.sentimentScore === 'number' ? item.sentimentScore : null;
  const color = score !== null ? getSentimentColor(score) : null;

  const leading = color ? (
    <div
      className="w-1 h-8 rounded-full flex-shrink-0"
      style={{ backgroundColor: color, boxShadow: `0 0 10px ${color}40` }}
    />
  ) : (
    <div className="w-1 h-8 rounded-full flex-shrink-0 bg-subtle" />
  );

  return (
    <ListItemRow
      wrapperClassName="home-history-item w-full min-w-0 flex-1"
      buttonClassName={`w-full min-w-0 flex-1 text-left p-2.5 ${selected ? 'home-history-item-selected' : ''}`}
      ariaLabel={hasDistinctName
        ? t('history.itemAria', { name: stockName, code: item.stockCode })
        : t('history.itemAriaSameName', { code: item.stockCode })}
      onClick={() => onClick(item.id)}
      leading={leading}
      title={(
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="block w-full truncate text-sm font-semibold text-foreground tracking-tight">
            {truncateStockName(stockName)}
          </span>
          <AdviceLine item={item} />
        </div>
      )}
      trailing={<ScoreBadge item={item} />}
      meta={(
        <>
          {hasDistinctName ? (
            <span className="text-[11px] text-secondary-text font-mono">{item.stockCode}</span>
          ) : null}
          {hasDistinctName && item.lastAnalysisTime ? (
            <span className="w-1 h-1 rounded-full bg-subtle-hover" />
          ) : null}
          {item.lastAnalysisTime ? (
            <span className="text-[11px] text-muted-text">{formatDateTime(item.lastAnalysisTime)}</span>
          ) : null}
        </>
      )}
    />
  );
};

const TodayItem = memo(TodayItemInner);

export const HomeStockWorkspace: React.FC<HomeStockWorkspaceProps> = ({
  activeTab,
  onTabChange,
  watchlistRows,
  watchlistLoading,
  watchlistLoadFailed,
  watchlistActioning,
  watchlistMessage,
  onAddToWatchlist,
  onRemoveFromWatchlist,
  onRefreshWatchlist,
  onRefreshToday,
  onAnalyzeWatchlist,
  onAnalyzeStock,
  analyzingStockCode = null,
  isBatchAnalyzing,
  batchStatus,
  todayItems,
  isLoadingTodayItems,
  todayLoadError,
  watchlistAnalyzedTodayCount,
  historyItems,
  isLoadingHistory,
  selectedStockCode,
  selectedRecordId,
  onHistoryItemClick,
  onDeleteStock,
  isDeleting = false,
  className = '',
  watchlistOptions,
  activeListId,
  onSwitchList,
  onCreateList,
}) => {
  const { t } = useUiLanguage();
  const activeTasks = useStockPoolStore(useShallow((state) => state.activeTasks));
  const stockBarRefreshFailed = useStockPoolStore((state) => state.stockBarRefreshFailed);
  const activeTaskByCode = useMemo(() => buildActiveTaskByCode(activeTasks), [activeTasks]);
  const [draftCode, setDraftCode] = useState('');
  const [workspaceNoticeCode, setWorkspaceNoticeCode] = useState<string | null>(null);
  const [createListOpen, setCreateListOpen] = useState(false);
  const [createListDraft, setCreateListDraft] = useState('');
  const [createListError, setCreateListError] = useState<string | null>(null);
  const [createListSubmitting, setCreateListSubmitting] = useState(false);
  const pendingWatchlistCount = watchlistRows
    .filter((row) => !row.analyzedToday && !row.isTodayStatusLoading && !row.isTodayStatusUnknown)
    .length;
  const isTodayStatusUnavailable = watchlistRows.some((row) => row.isTodayStatusLoading || row.isTodayStatusUnknown);
  const topTodayItem = todayItems[0];
  const tabs: Array<{ key: HomeWorkspaceTab; label: string }> = [
    { key: 'history', label: t('watchlist.tabHistory') },
    { key: 'watchlist', label: t('watchlist.tabWatchlist') },
    { key: 'today', label: t('watchlist.tabToday') },
  ];

  const visibleWorkspaceNotice = useMemo(() => {
    if (!workspaceNoticeCode) return null;
    const row = watchlistRows.find((item) => areStockCodesEquivalent(item.code, workspaceNoticeCode));
    if (!row) return null;
    if (row.isTodayStatusLoading) {
      return { message: t('watchlist.latestDetailLoading') };
    }
    if (row.isTodayStatusUnknown) {
      return { message: t('watchlist.latestDetailUnavailable') };
    }
    if (row.latestItem) return null;
    return { message: t('watchlist.noLatestDetail') };
  }, [t, watchlistRows, workspaceNoticeCode]);

  const handleAddSubmit = (event: React.FormEvent) => {
    event.preventDefault();
    const code = draftCode.trim();
    if (!code) return;
    // 正在执行自选操作时忽略提交，避免动作被跳过却仍清空输入框。
    if (watchlistActioning) return;
    setWorkspaceNoticeCode(null);
    void onAddToWatchlist(code).then(() => setDraftCode(''));
  };

  const handleWatchlistRowOpen = useCallback((row: HomeWatchlistRow) => {
    if (row.isTodayStatusLoading || row.isTodayStatusUnknown) {
      setWorkspaceNoticeCode(row.code);
      return;
    }
    const recordId = row.latestItem?.id;
    if (typeof recordId === 'number') {
      setWorkspaceNoticeCode(null);
      onHistoryItemClick(recordId);
      return;
    }
    setWorkspaceNoticeCode(row.code);
  }, [onHistoryItemClick]);

  // 稳定引用，配合 WatchlistRowItem 的 memo 让行在父重渲染时跳过。
  const handleRemoveFromWatchlist = useCallback(async (code: string) => {
    setWorkspaceNoticeCode(null);
    await onRemoveFromWatchlist(code);
  }, [onRemoveFromWatchlist]);

  const handleSwitchList = useCallback(async (listId: string) => {
    setWorkspaceNoticeCode(null);
    await onSwitchList?.(listId);
  }, [onSwitchList]);

  // 新建列表改用站内 Dialog：window.prompt 在 Electron 渲染进程里不实现，
  // 桌面端表现为「点了没反应、也没有任何提示」；同时它也无法做重名校验与失败反馈。
  const handleCreateList = useCallback(() => {
    setWorkspaceNoticeCode(null);
    setCreateListDraft('');
    setCreateListError(null);
    setCreateListOpen(true);
  }, []);

  const handleCreateListSubmit = useCallback(async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = createListDraft.trim();
    if (!trimmed) {
      setCreateListError(t('watchlist.createListNameRequired'));
      return;
    }
    if (watchlistOptions?.some((option) => option.name === trimmed)) {
      setCreateListError(t('watchlist.createListDuplicate'));
      return;
    }
    setCreateListError(null);
    setCreateListSubmitting(true);
    try {
      const ok = await onCreateList?.(trimmed);
      if (ok === false) {
        setCreateListError(t('watchlist.actionFailed'));
        return;
      }
      setCreateListOpen(false);
    } finally {
      setCreateListSubmitting(false);
    }
  }, [createListDraft, onCreateList, t, watchlistOptions]);

  const renderTabs = (
    <div className="grid grid-cols-3 gap-1 rounded-xl border border-subtle bg-base/40 p-1">
      {tabs.map((tab) => {
        const selected = activeTab === tab.key;
        return (
          <button
            key={tab.key}
            type="button"
            aria-pressed={selected}
            className={`h-8 rounded-lg px-2 text-xs font-medium transition-colors ${
              selected ? 'bg-primary/15 text-primary shadow-inner' : 'text-secondary-text hover:bg-hover hover:text-foreground'
            }`}
            onClick={() => {
              setWorkspaceNoticeCode(null);
              onTabChange(tab.key);
            }}
          >
            {tab.label}
          </button>
        );
      })}
    </div>
  );

  // 批量提交结果与自选股提示是操作结果，统一走全局右上角通道。
  // role="status"（polite）保持不变：它是对用户操作的回应，不该打断当前朗读。
  useToastSync('home-batch-status', batchStatus, (status) => ({
    role: 'status',
    variant: status.variant,
    message: status.message,
  }));
  useToastSync('home-watchlist-message', watchlistMessage, (message) => ({
    role: 'status',
    variant: 'info',
    message,
  }));

  return (
    <div className={`flex min-h-0 flex-1 flex-col gap-2 ${className}`}>
      {renderTabs}
      {activeTab === 'history' ? (
        <StockBar
          items={historyItems}
          isLoading={isLoadingHistory}
          hasError={stockBarRefreshFailed}
          selectedStockCode={selectedStockCode}
          selectedRecordId={selectedRecordId}
          onItemClick={onHistoryItemClick}
          onDeleteStock={onDeleteStock}
          isDeleting={isDeleting}
          className="flex-1 overflow-hidden"
        />
      ) : (
        <aside className="glass-card flex min-h-0 flex-1 flex-col overflow-hidden">
          <div className="space-y-2 border-b border-subtle px-3 py-3 sm:px-4">
            {activeTab === 'watchlist' ? (
          <>
            <DashboardPanelHeader
              className="mb-0"
              title={t('watchlist.title')}
              titleClassName="text-sm font-medium"
              headingClassName="items-center"
              leading={<Star className="h-4 w-4 text-primary" aria-hidden="true" />}
              actions={(
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-muted-text">{t('common.itemsCount', { count: watchlistRows.length })}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xsm"
                    className="h-7 w-7 px-0"
                    disabled={watchlistLoading}
                    onClick={() => {
                      setWorkspaceNoticeCode(null);
                      void onRefreshWatchlist();
                    }}
                    aria-label={t('watchlist.refreshAria')}
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            />
            {watchlistOptions && activeListId !== undefined && onSwitchList ? (
              <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5">
                <label className="flex min-w-0 items-center gap-1.5">
                  <span className="sr-only">{t('watchlist.listSwitcherLabel')}</span>
                  <select
                    value={activeListId}
                    onChange={(event) => void handleSwitchList(event.target.value)}
                    // 列表还在加载时不允许再切：切换中的多次点击只会让「显示」和「写入目标」
                    // 更难对齐，用户也没有理由在结果没回来前再切一次。
                    disabled={watchlistLoading}
                    className="h-8 w-full truncate rounded-lg border border-subtle bg-base/40 px-2 text-xs text-secondary-text disabled:cursor-not-allowed disabled:opacity-50"
                    aria-label={t('watchlist.listSwitcherLabel')}
                  >
                    {watchlistOptions.map((option) => (
                      <option key={option.key} value={option.key}>
                        {option.name}
                        {option.isDefault || option.count === 0 ? '' : ` (${option.count})`}
                      </option>
                    ))}
                  </select>
                </label>
                {onCreateList ? (
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="h-8 w-8 px-0"
                    onClick={handleCreateList}
                    aria-label={t('watchlist.createList')}
                  >
                    <Plus className="h-4 w-4" aria-hidden="true" />
                  </Button>
                ) : null}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-text">
              <span>
                {t('watchlist.todayCoverage')}{' '}
                <span className="font-medium text-secondary-text">{watchlistAnalyzedTodayCount}/{watchlistRows.length}</span>
              </span>
              <span className="h-1 w-1 rounded-full bg-subtle-hover" aria-hidden="true" />
              <span>
                {t('watchlist.pendingToday')}{' '}
                <span className="font-medium text-secondary-text">{pendingWatchlistCount}</span>
              </span>
            </div>
            {watchlistRows.length > 0 ? (
              <div
                className="h-1 w-full overflow-hidden rounded-full bg-subtle-hover"
                role="progressbar"
                aria-label={t('watchlist.todayCoverage')}
                aria-valuemin={0}
                aria-valuemax={watchlistRows.length}
                aria-valuenow={watchlistAnalyzedTodayCount}
              >
                <div
                  className="h-full rounded-full bg-success transition-[width] duration-300"
                  style={{
                    width: `${Math.round((watchlistAnalyzedTodayCount / watchlistRows.length) * 100)}%`,
                  }}
                />
              </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="home-action-ai"
                className="h-8 flex-1 whitespace-nowrap px-2 text-xs sm:flex-none"
                disabled={watchlistRows.length === 0 || isBatchAnalyzing}
                isLoading={isBatchAnalyzing}
                loadingText={t('watchlist.submitting')}
                onClick={() => void onAnalyzeWatchlist('all')}
              >
                <Play className="h-4 w-4" aria-hidden="true" />
                {t('watchlist.analyzeAll')}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="home-action-report"
                className="h-8 flex-1 whitespace-nowrap px-2 text-xs sm:flex-none"
                disabled={pendingWatchlistCount === 0 || isTodayStatusUnavailable || isBatchAnalyzing}
                onClick={() => void onAnalyzeWatchlist('pending')}
              >
                <CheckCircle2 className="h-4 w-4" aria-hidden="true" />
                {t('watchlist.analyzePending')}
              </Button>
            </div>
            <form className="grid grid-cols-[minmax(0,1fr)_auto] gap-2" onSubmit={handleAddSubmit}>
              <Input
                value={draftCode}
                onChange={(event) => setDraftCode(event.target.value)}
                placeholder={t('watchlist.addPlaceholder')}
                className="h-8 rounded-lg px-3 text-xs"
                disabled={watchlistActioning}
                aria-label={t('watchlist.addPlaceholder')}
              />
              <Button
                type="submit"
                size="sm"
                variant="secondary"
                className="h-8 w-8 px-0"
                disabled={!draftCode.trim() || watchlistActioning}
                isLoading={watchlistActioning}
                aria-label={t('watchlist.add')}
              >
                <Plus className="h-4 w-4" aria-hidden="true" />
              </Button>
            </form>
            {visibleWorkspaceNotice ? (
              <InlineAlert
                variant="warning"
                message={visibleWorkspaceNotice.message}
                className="rounded-xl px-3 py-2 text-xs shadow-none"
              />
            ) : null}
          </>
        ) : (
          <>
            <DashboardPanelHeader
              className="mb-0"
              title={t('watchlist.todayTitle')}
              titleClassName="text-sm font-medium"
              headingClassName="items-center"
              leading={<CalendarDays className="h-4 w-4 text-primary" aria-hidden="true" />}
              actions={(
                <div className="flex items-center gap-1.5">
                  <span className="text-[11px] text-muted-text">{t('common.itemsCount', { count: todayItems.length })}</span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="xsm"
                    className="h-7 w-7 px-0"
                    disabled={watchlistLoading || isLoadingTodayItems}
                    onClick={() => {
                      setWorkspaceNoticeCode(null);
                      onRefreshToday();
                    }}
                    aria-label={t('watchlist.refreshAria')}
                  >
                    <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                  </Button>
                </div>
              )}
            />
            <div className="flex flex-wrap gap-1.5">
              <Badge variant="default" className="gap-1 shadow-none text-[11px]">
                {t('watchlist.watchlistCoverage')} {watchlistAnalyzedTodayCount}/{watchlistRows.length}
              </Badge>
              <Badge variant="default" className="gap-1 shadow-none text-[11px]">
                {t('watchlist.topScore')} {topTodayItem?.sentimentScore ?? '-'}
              </Badge>
            </div>
          </>
        )}
      </div>

      <ScrollArea viewportClassName="px-3 py-3 sm:px-4" className="min-h-0 flex-1">
        {activeTab === 'watchlist' ? (
          watchlistLoading ? (
            <DashboardStateBlock loading compact title={t('watchlist.loading')} />
          ) : watchlistRows.length === 0 && watchlistLoadFailed ? (
            // 读取失败时 codes 是空的，但「空」不是结论：这里明确说读不到，
            // 而不是替用户断言「暂无自选股」。
            <DashboardStateBlock
              compact
              title={t('watchlist.loadFailedTitle')}
              description={t('watchlist.loadFailedDescription')}
            />
          ) : watchlistRows.length === 0 ? (
            <DashboardStateBlock
              compact
              title={activeListId && activeListId !== DEFAULT_WATCHLIST_ID ? t('watchlist.emptyListTitle') : t('watchlist.emptyTitle')}
              description={t('watchlist.emptyDescription')}
            />
          ) : (
            <div className="space-y-1.5">
              <div className="flex items-center gap-2 text-[11px] text-muted-text">
                <ArrowDownWideNarrow className="h-3.5 w-3.5" aria-hidden="true" />
                {t('watchlist.listHint')}
              </div>
              {watchlistRows.map((row) => (
                <WatchlistRowItem
                  key={row.code}
                  row={row}
                  activeTask={activeTaskByCode.get(stockCodeKey(row.code))}
                  onRemove={handleRemoveFromWatchlist}
                  onOpenDetail={handleWatchlistRowOpen}
                  onAnalyze={onAnalyzeStock}
                  isAnalyzing={analyzingStockCode !== null && stockCodeKey(analyzingStockCode) === stockCodeKey(row.code)}
                  disabled={watchlistActioning}
                  selected={
                    (typeof selectedRecordId === 'number' && selectedRecordId === row.latestItem?.id)
                    || (
                      Boolean(selectedStockCode)
                      && (
                        areStockCodesEquivalent(selectedStockCode ?? '', row.code)
                        || areStockCodesEquivalent(selectedStockCode ?? '', row.latestItem?.stockCode ?? '')
                      )
                    )
                  }
                />
              ))}
            </div>
          )
        ) : isLoadingTodayItems ? (
          <DashboardStateBlock loading compact title={t('watchlist.loading')} />
        ) : todayLoadError ? (
          <DashboardStateBlock
            compact
            title={t('watchlist.todayLoadErrorTitle')}
            description={t('watchlist.todayLoadErrorDescription')}
          />
        ) : todayItems.length === 0 ? (
          <DashboardStateBlock
            compact
            title={t('watchlist.todayEmptyTitle')}
            description={t('watchlist.todayEmptyDescription')}
          />
        ) : (
          <div className="space-y-1.5">
            <div className="flex items-center gap-2 text-[11px] text-muted-text">
              <ArrowDownWideNarrow className="h-3.5 w-3.5" aria-hidden="true" />
              {t('watchlist.todaySortHint')}
            </div>
            {todayItems.map((item) => (
              <TodayItem
                key={`${item.stockCode}-${item.id}`}
                item={item}
                onClick={onHistoryItemClick}
                selected={
                  (typeof selectedRecordId === 'number' && selectedRecordId === item.id)
                  || (
                    Boolean(selectedStockCode)
                    && areStockCodesEquivalent(selectedStockCode ?? '', item.stockCode)
                  )
                }
              />
            ))}
          </div>
            )}
          </ScrollArea>
        </aside>
      )}

      <Dialog
        isOpen={createListOpen}
        onClose={() => setCreateListOpen(false)}
        title={t('watchlist.createList')}
        ariaLabel={t('watchlist.createList')}
        widthClassName="sm:max-w-md"
      >
        <form className="space-y-3" onSubmit={handleCreateListSubmit}>
          <Input
            value={createListDraft}
            onChange={(event) => {
              setCreateListDraft(event.target.value);
              setCreateListError(null);
            }}
            placeholder={t('watchlist.createListPlaceholder')}
            aria-label={t('watchlist.createList')}
            error={createListError ?? undefined}
            disabled={createListSubmitting}
            autoFocus
          />
          <div className="flex justify-end gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setCreateListOpen(false)}
              disabled={createListSubmitting}
            >
              {t('common.cancel')}
            </Button>
            <Button type="submit" size="sm" isLoading={createListSubmitting}>
              {t('common.confirm')}
            </Button>
          </div>
        </form>
      </Dialog>
    </div>
  );
};

export default HomeStockWorkspace;
