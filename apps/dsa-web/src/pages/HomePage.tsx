import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MotionConfig, motion } from 'motion/react';
import { BarChart3, Check, SlidersHorizontal, X } from 'lucide-react';
import { useLocation, useNavigate } from 'react-router-dom';
import { getParsedApiError, type ParsedApiError } from '../api/error';
import { analysisApi, DuplicateTaskError } from '../api/analysis';
import { historyApi } from '../api/history';
import { agentApi, type SkillInfo } from '../api/agent';
import { systemConfigApi } from '../api/systemConfig';
import { Button, ConfirmDialog, Drawer, InlineAlert, Tooltip, useToastSync } from '../components/common';
import { StockAutocomplete } from '../components/StockAutocomplete';
import { ReportMarkdownDrawer } from '../components/report/ReportMarkdownDrawer';
import {
  HomeReportRegion,
  MARKET_REVIEW_NOTICE_AUTO_DISMISS_MS,
  type MarketReviewNotice,
} from '../components/report/HomeReportRegion';
import { MarketReviewRegionSelector } from '../components/market-review/MarketReviewRegionSelector';
import { RunFlowPanel } from '../components/run-flow';
import {
  HomeStockWorkspace,
  type HomeWatchlistRow,
  type HomeWorkspaceTab,
  type WatchlistAnalyzeMode,
} from '../components/watchlist/HomeStockWorkspace';
import { useDashboardLifecycle, useHomeDashboardState } from '../hooks';
import { useEscTopLayer } from '../hooks/useEscTopLayer';
import { useShanghaiToday } from '../hooks/useShanghaiToday';
import { useWatchlist } from '../hooks/useWatchlist';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import type { SetupStatusResponse } from '../types/systemConfig';
import { normalizeReportLanguage } from '../utils/reportLanguage';
import type {
  AnalyzeAsyncResponse,
  HistoryItem,
  MarketReviewPayload,
  MarketReviewRegion,
  StockBarItem,
  TaskInfo,
} from '../types/analysis';
import type { RunFlowSnapshotSource } from '../types/runFlow';
import { isFundStockCode, normalizeReportStockCode, stockCodeKey } from '../utils/stockCode';
import { isMarketReviewTask } from '../utils/taskKind';
import { isStockCodeRedundantWithName } from '../utils/stockName';

type RunFlowDrawerState =
  | { open: false }
  | { open: true; source: RunFlowSnapshotSource; title: string };

type StockAnalysisNavigationState = {
  stockCode?: string;
  stockName?: string;
  autoAnalyze?: boolean;
  selectionSource?: string;
  skills?: string[];
};

const DUPLICATE_BANNER_AUTO_DISMISS_MS = 5000;
const BATCH_ANALYSIS_CHUNK_SIZE = 50;
const TODAY_ANALYSIS_PAGE_SIZE = 100;
// 「今日分析」是整天维度的服务端分页查询（一次可能翻好几页）。在标签页之间来回切换
// 不该每次都重新翻页，同一日期在该 TTL 内直接复用上次结果。
const TODAY_ANALYSIS_CACHE_TTL_MS = 60_000;
const WATCHLIST_HISTORY_LOOKUP_CONCURRENCY = 4;
const SERVER_LOCAL_DATE_TIME_PATTERN = /^\d{4}-\d{2}-\d{2}[T\s]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?$/;
// 大盘复盘可能包含多市场（每个市场各有取数预算 + LLM 生成预算），正常也要 1-3 分钟，
// 慢轮次会到十几分钟。轮询上限按 30 分钟设置：宁可多等，也不要提前报“超时”把用户赶去历史记录。
const MARKET_REVIEW_POLL_MAX_ATTEMPTS = 900;
const MARKET_REVIEW_POLL_INTERVAL_MS = 2000;

type BatchAnalyzeStatus = {
  variant: 'success' | 'warning' | 'danger';
  message: string;
} | null;

type WatchlistHistoryLookupState = {
  signature: string;
  settledKeys: Set<string>;
  failedKeys: Set<string>;
};

type WatchlistHistoryLookupResult = {
  code: string;
  item: HistoryItem | null;
  failed: boolean;
};

/**
 * 一次拿到每只股票的最新一条分析（不限时间窗口），给自选股的“今日状态”用。
 *
 * 逐只查询 `/history?stockCode=` 时，50 只自选就是 50 个请求；这里先试一次批量，
 * 失败再由调用方退回逐只，保证单个接口异常不会把整列状态打没。
 */
type WatchlistLatestLookupResult = {
  items: Map<string, StockBarItem>;
  failedKeys: Set<string>;
};

async function lookupLatestWatchlistItems(
  codes: string[],
  isCanceled: () => boolean,
  signal: AbortSignal,
): Promise<WatchlistLatestLookupResult> {
  const response = await historyApi.getLatestPerStock(500);
  const latestByKey = new Map<string, StockBarItem>();
  const result = new Map<string, StockBarItem>();
  const failedKeys = new Set<string>();
  if (isCanceled()) {
    return { items: result, failedKeys };
  }
  for (const item of response.items) {
    if (item.stockCode === 'MARKET') continue;
    const key = stockCodeKey(item.stockCode);
    if (key && !latestByKey.has(key)) {
      latestByKey.set(key, item);
    }
  }
  const unresolvedFundCodes: string[] = [];
  for (const code of codes) {
    const key = stockCodeKey(code);
    const item = key ? latestByKey.get(key) : undefined;
    if (key && item) {
      result.set(key, item);
    } else if (isFundStockCode(code)) {
      unresolvedFundCodes.push(code);
    }
  }
  if (unresolvedFundCodes.length > 0 && !isCanceled()) {
    // 场外基金净值体检报告不进个股栏批量接口，按基金代码逐只补查最近一条。
    const fundResults = await lookupWatchlistHistory(unresolvedFundCodes, isCanceled, signal);
    for (const entry of fundResults) {
      const key = stockCodeKey(entry.code);
      if (!key) {
        continue;
      }
      if (entry.failed) {
        failedKeys.add(key);
        continue;
      }
      if (entry.item) {
        result.set(key, toStockBarItemFromHistoryItem(entry.item));
      }
    }
  }
  return { items: result, failedKeys };
}

async function lookupWatchlistHistory(
  codes: string[],
  isCanceled: () => boolean,
  signal: AbortSignal,
): Promise<WatchlistHistoryLookupResult[]> {
  const results: Array<WatchlistHistoryLookupResult | undefined> = new Array(codes.length);
  let nextIndex = 0;

  const runWorker = async () => {
    while (!isCanceled()) {
      const index = nextIndex;
      if (index >= codes.length) {
        return;
      }
      nextIndex += 1;
      const code = codes[index];
      try {
        const response = await historyApi.getList(
          isFundStockCode(code)
            ? { stockCode: code, reportType: 'fund', limit: 1 }
            : { stockCode: code, limit: 1 },
          { signal },
        );
        results[index] = { code, item: response.items[0] ?? null, failed: false };
      } catch {
        results[index] = { code, item: null, failed: true };
      }
    }
  };

  const workerCount = Math.min(WATCHLIST_HISTORY_LOOKUP_CONCURRENCY, codes.length);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results.filter((entry): entry is WatchlistHistoryLookupResult => entry !== undefined);
}

// 上海时区日期格式化在热路径（自选行 / 今日列表 memo 的逐条循环）中高频调用，
// 复用在模块级缓存，避免每次调用都新建 Intl.DateTimeFormat（较重的一次性构造）。
const SHANGHAI_DATE_FORMATTER = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai' });

function getShanghaiDateKey(value?: string | null): string {
  if (!value) return '';
  const trimmed = value.trim();
  const normalized = SERVER_LOCAL_DATE_TIME_PATTERN.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}+08:00`
    : trimmed;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return '';
  return SHANGHAI_DATE_FORMATTER.format(date);
}

function getShanghaiTimeValue(value?: string | null): number {
  if (!value) return 0;
  const trimmed = value.trim();
  const normalized = SERVER_LOCAL_DATE_TIME_PATTERN.test(trimmed)
    ? `${trimmed.replace(' ', 'T')}+08:00`
    : trimmed;
  const date = new Date(normalized);
  return Number.isNaN(date.getTime()) ? 0 : date.getTime();
}

function shiftDateKey(dateKey: string, days: number): string {
  const date = new Date(`${dateKey}T12:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function chunkStockCodes(codes: string[]): string[][] {
  const chunks: string[][] = [];
  for (let index = 0; index < codes.length; index += BATCH_ANALYSIS_CHUNK_SIZE) {
    chunks.push(codes.slice(index, index + BATCH_ANALYSIS_CHUNK_SIZE));
  }
  return chunks;
}

function countBatchAccepted(result: AnalyzeAsyncResponse): { accepted: number; duplicates: number } {
  if ('accepted' in result) {
    return {
      accepted: result.accepted.length,
      duplicates: result.duplicates.length,
    };
  }
  return { accepted: 1, duplicates: 0 };
}

function toStockBarItemFromHistoryItem(item: HistoryItem): StockBarItem {
  return {
    id: item.id,
    stockCode: normalizeReportStockCode(item.stockCode, item.reportType),
    stockName: item.stockName,
    reportType: item.reportType,
    sentimentScore: item.sentimentScore,
    operationAdvice: item.operationAdvice,
    action: item.action ?? null,
    actionLabel: item.actionLabel ?? null,
    analysisCount: 0,
    lastAnalysisTime: item.createdAt,
    modelUsed: item.modelUsed,
    marketPhaseSummary: item.marketPhaseSummary ?? null,
  };
}

async function getTodayAnalysisItems(dateKey: string, signal?: AbortSignal): Promise<StockBarItem[]> {
  const items: StockBarItem[] = [];
  let loadedRecordCount = 0;
  let page = 1;

  while (true) {
    // 分页循环要能被中断：切走标签页或整页卸载时，之前的实现只会丢掉结果，
    // 在途请求仍会一页页翻到底（最长到当日全量记录）。
    if (signal?.aborted) {
      break;
    }
    const response = await historyApi.getList({
      // History dates are filtered in the server's local timezone. Query the
      // adjacent dates too, then apply the exact Shanghai-day filter below.
      startDate: shiftDateKey(dateKey, -1),
      endDate: shiftDateKey(dateKey, 1),
      page,
      limit: TODAY_ANALYSIS_PAGE_SIZE,
    }, { signal });

    loadedRecordCount += response.items.length;
    for (const item of response.items) {
      if (item.stockCode === 'MARKET' || item.reportType === 'market_review') {
        continue;
      }
      items.push(toStockBarItemFromHistoryItem(item));
    }

    if (
      response.items.length === 0
      || response.items.length < TODAY_ANALYSIS_PAGE_SIZE
      || loadedRecordCount >= response.total
    ) {
      break;
    }

    page += 1;
  }

  return items;
}

const HomePage: React.FC = () => {
  const navigate = useNavigate();
  const location = useLocation();
  const { language: uiLanguage, t } = useUiLanguage();
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const listDrawerRef = useRef<HTMLElement | null>(null);
  const [isSubmittingMarketReview, setIsSubmittingMarketReview] = useState(false);
  const [marketReviewNotice, setMarketReviewNotice] = useState<MarketReviewNotice>(null);
  const marketReviewNoticeRef = useRef<MarketReviewNotice>(null);
  // 统一入口：所有对 notice 的写入都要同步 ref，避免 ref 与 state 脱节，
  // 导致轮询时的 unchanged 短路基于陈旧 ref 误判、漏掉一次合法更新。
  const updateMarketReviewNotice = useCallback((notice: MarketReviewNotice) => {
    marketReviewNoticeRef.current = notice;
    setMarketReviewNotice(notice);
  }, []);
  const [marketReviewError, setMarketReviewError] = useState<ParsedApiError | null>(null);
  const [marketReviewReport, setMarketReviewReport] = useState<string | null>(null);
  const [marketReviewPayload, setMarketReviewPayload] = useState<MarketReviewPayload | null>(null);
  // 实时大盘复盘卡片对应的落库记录 ID（用于分享图片 / 运行流入口）。
  const [marketReviewRecordId, setMarketReviewRecordId] = useState<number | undefined>();
  const [marketReviewRegionOverride, setMarketReviewRegionOverride] = useState<MarketReviewRegion[] | undefined>();
  const [analysisSkills, setAnalysisSkills] = useState<SkillInfo[]>([]);
  const [selectedStrategyId, setSelectedStrategyId] = useState('');
  const [strategyMenuOpen, setStrategyMenuOpen] = useState(false);
  const [runFlowDrawer, setRunFlowDrawer] = useState<RunFlowDrawerState>({ open: false });
  const [duplicateBannerVisible, setDuplicateBannerVisible] = useState(false);
  const [sidebarWorkspaceTab, setSidebarWorkspaceTab] = useState<HomeWorkspaceTab>('history');
  const [isBatchAnalyzingWatchlist, setIsBatchAnalyzingWatchlist] = useState(false);
  const [analyzingWatchlistCode, setAnalyzingWatchlistCode] = useState<string | null>(null);
  const [batchAnalyzeStatus, setBatchAnalyzeStatus] = useState<BatchAnalyzeStatus>(null);
  const [watchlistHistoryItemsByCode, setWatchlistHistoryItemsByCode] = useState<Map<string, StockBarItem>>(new Map());
  const [watchlistHistoryLookupState, setWatchlistHistoryLookupState] = useState<WatchlistHistoryLookupState>({
    signature: '',
    settledKeys: new Set(),
    failedKeys: new Set(),
  });
  const [watchlistHistoryRetryVersion, setWatchlistHistoryRetryVersion] = useState(0);
  // 「今日分析」列表的上次结果缓存（含取数时间），仅在 TTL 内、同一日期同一刷新版本时复用。
  const todayAnalysisCacheRef = useRef<{ key: string; fetchedAt: number; items: StockBarItem[] } | null>(null);
  // 自选历史回填已完成（或已发起）的请求键：`重试版本:待补齐签名`。
  // 只记录**已完成**的那一轮：在途请求被取消时不留标记，下一轮会正常重来。
  const watchlistHistoryFetchedKeyRef = useRef('');
  const [todayHistoryItems, setTodayHistoryItems] = useState<StockBarItem[]>([]);
  const [isLoadingTodayAnalysisItems, setIsLoadingTodayAnalysisItems] = useState(false);
  const [todayAnalysisLoadFailed, setTodayAnalysisLoadFailed] = useState(false);
  const [todayAnalysisRefreshVersion, setTodayAnalysisRefreshVersion] = useState(0);
  const [isStockBarInitialLoadSettled, setIsStockBarInitialLoadSettled] = useState(false);
  const [completedTaskRefreshPendingCounts, setCompletedTaskRefreshPendingCounts] = useState<Map<string, number>>(
    new Map(),
  );
  const duplicateBannerTimer = useRef<number | null>(null);
  const marketReviewPollTimer = useRef<number | null>(null);
  // 每次启动轮询领一个序号。停止轮询（切页、重新触发、终态）会作废当前序号，
  // 作废之后才落地的响应一律不再写状态：迟到的旧响应会把新终态覆盖回去。
  const marketReviewPollGeneration = useRef(0);
  const mountedRef = useRef(true);
  const stockBarLoadStartedRef = useRef(false);
  const dashboardScrollRef = useRef<HTMLElement | null>(null);
  const sidebarTriggerRef = useRef<HTMLButtonElement | null>(null);
  const strategyMenuRef = useRef<HTMLDivElement | null>(null);
  const strategyButtonRef = useRef<HTMLButtonElement | null>(null);
  const strategyItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const strategyInitialFocusIndexRef = useRef<number | null>(null);
  const { modalRef, isCovered } = useEscTopLayer();
  // 同一个节点既要交给 `useEscTopLayer` 认领，又要自己用：合并成一个 callback ref。
  const setListDrawerNode = useCallback((node: HTMLElement | null) => {
    listDrawerRef.current = node;
    modalRef(node);
  }, [modalRef]);

  const stopMarketReviewPolling = useCallback(() => {
    // 先作废序号再清定时器：已发出去、还没回来的那次请求不能再改写状态。
    marketReviewPollGeneration.current += 1;
    if (marketReviewPollTimer.current !== null) {
      window.clearTimeout(marketReviewPollTimer.current);
      marketReviewPollTimer.current = null;
    }
  }, []);

  const scrollMarketReviewFeedbackIntoView = useCallback(() => {
    const scrollContainer = dashboardScrollRef.current;
    if (!scrollContainer) {
      return;
    }

    if (typeof scrollContainer.scrollTo === 'function') {
      scrollContainer.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }

    scrollContainer.scrollTop = 0;
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  useEffect(() => stopMarketReviewPolling, [stopMarketReviewPolling]);

  // 窄屏抽屉整层压在页头上，键盘只能从 document 收 Esc。与 `Shell` 的导航菜单同一套做法：
  // Esc 关掉，并把焦点还给打开它的按钮。
  useEffect(() => {
    if (!sidebarOpen) {
      return undefined;
    }

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') {
        return;
      }
      // 抽屉里点「删除…历史记录」会叠一个 `ConfirmDialog` 上来，两者都监听 document：
      // 抽屉这份注册得更早、会先跑，不让位就会一按 Esc 把确认框和抽屉一起收走。
      // 规则集中在 `useEscTopLayer` 一处，和 `Drawer` / `Dialog` / `ConfirmDialog` 共用同一套判断。
      if (isCovered()) {
        return;
      }
      event.preventDefault();
      setSidebarOpen(false);
      window.setTimeout(() => sidebarTriggerRef.current?.focus(), 0);
    };

    document.addEventListener('keydown', handleKeyDown);
    return () => document.removeEventListener('keydown', handleKeyDown);
  }, [sidebarOpen, isCovered]);

  // 打开时把焦点移进抽屉：否则键盘用户按 Tab 仍然在背后被盖住的页面里走。
  useEffect(() => {
    if (!sidebarOpen) {
      return undefined;
    }
    const timer = window.setTimeout(() => listDrawerRef.current?.focus(), 0);
    return () => window.clearTimeout(timer);
  }, [sidebarOpen]);
  const [setupStatus, setSetupStatus] = useState<SetupStatusResponse | null>(null);

  const {
    query,
    inputError,
    duplicateError,
    error,
    isAnalyzing,
    selectedReport,
    isLoadingReport,
    isHistoryTrendOpen,
    marketReviewHistoryItems,
    stockHistoryItems,
    stockHistoryTotal,
    stockHistoryHasMore,
    isLoadingStockHistory,
    isLoadingMoreStockHistory,
    stockHistoryError,
    stockHistoryFilters,
    markdownDrawerOpen,
    setQuery,
    clearError,
    loadInitialHistory,
    refreshHistory,
    refreshHistoryForCompletedTask,
    loadMarketReviewHistory,
    refreshMarketReviewHistory,
    selectHistoryItem,
    submitAnalysis,
    notify,
    setNotify,
    syncTaskCreated,
    syncTaskUpdated,
    syncTaskFailed,
    refreshActiveTasks,
    activeMarketReviewTaskId,
    removeTask,
    openMarkdownDrawer,
    closeMarkdownDrawer,
    openHistoryTrend,
    closeHistoryTrend,
    setStockHistoryRange,
    loadMoreStockHistory,
    stockBarItems,
    isLoadingStockBar,
    stockBarRefreshFailed,
    loadStockBar,
    refreshStockBar,
  } = useHomeDashboardState();

  const clearDuplicateBannerTimer = useCallback(() => {
    if (duplicateBannerTimer.current !== null) {
      window.clearTimeout(duplicateBannerTimer.current);
      duplicateBannerTimer.current = null;
    }
  }, []);

  const dismissDuplicateBanner = useCallback(() => {
    clearDuplicateBannerTimer();
    setDuplicateBannerVisible(false);
  }, [clearDuplicateBannerTimer]);

  useEffect(() => {
    if (!duplicateError) {
      clearDuplicateBannerTimer();
      setDuplicateBannerVisible(false);
      return undefined;
    }

    setDuplicateBannerVisible(true);
    clearDuplicateBannerTimer();
    duplicateBannerTimer.current = window.setTimeout(() => {
      duplicateBannerTimer.current = null;
      setDuplicateBannerVisible(false);
    }, DUPLICATE_BANNER_AUTO_DISMISS_MS);

    return clearDuplicateBannerTimer;
  }, [clearDuplicateBannerTimer, duplicateError]);

  useEffect(() => {
    document.title = t('home.pageTitle');
  }, [t]);

  useEffect(() => {
    let active = true;
    systemConfigApi.getSetupStatus()
      .then((status) => {
        if (active) {
          setSetupStatus(status);
        }
      })
      .catch(() => {
        if (active) {
          setSetupStatus(null);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    agentApi.getSkills()
      .then((response) => {
        if (active) {
          setAnalysisSkills(response.skills);
        }
      })
      .catch(() => {
        if (active) {
          setAnalysisSkills([]);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    if (!strategyMenuOpen) {
      return;
    }

    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target;
      if (target instanceof Node && strategyMenuRef.current?.contains(target)) {
        return;
      }
      setStrategyMenuOpen(false);
    };

    document.addEventListener('mousedown', handlePointerDown);
    return () => document.removeEventListener('mousedown', handlePointerDown);
  }, [strategyMenuOpen]);

  useEffect(() => {
    if (selectedStrategyId && !analysisSkills.some((skill) => skill.id === selectedStrategyId)) {
      setSelectedStrategyId('');
    }
  }, [analysisSkills, selectedStrategyId]);

  const reportLanguage = normalizeReportLanguage(selectedReport?.meta.reportLanguage);
  const isHistoryTrendUnavailable = !selectedReport || !selectedReport.meta.stockCode;

  useEffect(() => {
    if (!isHistoryTrendUnavailable || !isHistoryTrendOpen) {
      return;
    }
    closeHistoryTrend();
  }, [closeHistoryTrend, isHistoryTrendOpen, isHistoryTrendUnavailable]);

  const selectedStrategy = useMemo(
    () => analysisSkills.find((skill) => skill.id === selectedStrategyId),
    [analysisSkills, selectedStrategyId],
  );
  const selectedAnalysisSkills = useMemo(
    () => (selectedStrategyId ? [selectedStrategyId] : undefined),
    [selectedStrategyId],
  );
  const strategyOptions = useMemo(
    () => [
      { id: '', name: t('home.defaultStrategyName'), description: t('home.defaultStrategyDescription') },
      ...analysisSkills.map((skill) => ({
        id: skill.id,
        name: skill.name,
        description: skill.description,
      })),
    ],
    [analysisSkills, t],
  );
  const closeStrategyMenu = useCallback((restoreFocus = false) => {
    setStrategyMenuOpen(false);
    if (restoreFocus) {
      strategyButtonRef.current?.focus();
    }
  }, []);
  const selectStrategy = useCallback((strategyId: string) => {
    setSelectedStrategyId(strategyId);
    // 菜单项被激活后菜单会卸载，键盘用户（Enter/Space 触发 click）必须把焦点交回
    // 触发按钮，否则焦点会掉到 body，与 Escape 分支的行为也不一致。
    closeStrategyMenu(true);
  }, [closeStrategyMenu]);
  const focusStrategyItem = useCallback((index: number) => {
    const itemCount = strategyOptions.length;
    if (itemCount === 0) {
      return;
    }
    const nextIndex = (index + itemCount) % itemCount;
    strategyItemRefs.current[nextIndex]?.focus();
  }, [strategyOptions.length]);
  const getSelectedStrategyIndex = useCallback(() => {
    const selectedIndex = strategyOptions.findIndex((option) => option.id === selectedStrategyId);
    return selectedIndex >= 0 ? selectedIndex : 0;
  }, [selectedStrategyId, strategyOptions]);
  useEffect(() => {
    strategyItemRefs.current = strategyItemRefs.current.slice(0, strategyOptions.length);
  }, [strategyOptions.length]);
  useEffect(() => {
    if (!strategyMenuOpen) {
      return undefined;
    }

    const targetIndex = strategyInitialFocusIndexRef.current ?? getSelectedStrategyIndex();
    strategyInitialFocusIndexRef.current = null;
    const timeout = window.setTimeout(() => focusStrategyItem(targetIndex), 0);
    return () => window.clearTimeout(timeout);
  }, [focusStrategyItem, getSelectedStrategyIndex, strategyMenuOpen]);
  const handleStrategyButtonKeyDown = useCallback((event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') {
      return;
    }

    event.preventDefault();
    const targetIndex = event.key === 'ArrowUp' ? strategyOptions.length - 1 : 0;
    if (strategyMenuOpen) {
      focusStrategyItem(targetIndex);
      return;
    }
    strategyInitialFocusIndexRef.current = targetIndex;
    setStrategyMenuOpen(true);
  }, [focusStrategyItem, strategyMenuOpen, strategyOptions.length]);
  const handleStrategyMenuKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const itemCount = strategyOptions.length;
    if (itemCount === 0) {
      return;
    }

    const currentIndex = strategyItemRefs.current.findIndex((item) => item === document.activeElement);
    switch (event.key) {
      case 'Escape':
        event.preventDefault();
        closeStrategyMenu(true);
        break;
      case 'ArrowDown':
        event.preventDefault();
        focusStrategyItem(currentIndex >= 0 ? currentIndex + 1 : 0);
        break;
      case 'ArrowUp':
        event.preventDefault();
        focusStrategyItem(currentIndex >= 0 ? currentIndex - 1 : itemCount - 1);
        break;
      case 'Home':
        event.preventDefault();
        focusStrategyItem(0);
        break;
      case 'End':
        event.preventDefault();
        focusStrategyItem(itemCount - 1);
        break;
      case 'Tab':
        setStrategyMenuOpen(false);
        break;
      default:
        break;
    }
  }, [closeStrategyMenu, focusStrategyItem, strategyOptions.length]);
  const setupNeedsAction = setupStatus ? !setupStatus.isComplete : false;
  const setupMissingLabels = useMemo(() => {
    if (!setupStatus) {
      return '';
    }
    const requiredNeedsAction = setupStatus.checks
      .filter((check) => check.required && check.status === 'needs_action')
      .map((check) => check.title);
    return requiredNeedsAction.slice(0, 3).join(uiLanguage === 'en' ? ', ' : '、');
  }, [setupStatus, uiLanguage]);

  const handleCompletedTaskDataRefreshStarted = useCallback((task: TaskInfo) => {
    if (isMarketReviewTask(task)) {
      return;
    }
    const key = stockCodeKey(task.stockCode);
    if (!key) {
      return;
    }
    setCompletedTaskRefreshPendingCounts((current) => {
      const next = new Map(current);
      next.set(key, (next.get(key) ?? 0) + 1);
      return next;
    });
  }, []);

  const handleCompletedTaskDataRefreshed = useCallback((task: TaskInfo) => {
    if (isMarketReviewTask(task)) {
      return;
    }
    const key = stockCodeKey(task.stockCode);
    if (key) {
      setCompletedTaskRefreshPendingCounts((current) => {
        const pendingCount = current.get(key) ?? 0;
        if (pendingCount === 0) {
          return current;
        }
        const next = new Map(current);
        if (pendingCount === 1) {
          next.delete(key);
        } else {
          next.set(key, pendingCount - 1);
        }
        return next;
      });
    }
    setTodayAnalysisRefreshVersion((version) => version + 1);
  }, []);

  const handleDashboardDataRefresh = useCallback(() => {
    setTodayAnalysisRefreshVersion((version) => version + 1);
  }, []);

  useDashboardLifecycle({
    loadInitialHistory,
    refreshHistory,
    refreshHistoryForCompletedTask,
    loadMarketReviewHistory,
    refreshMarketReviewHistory,
    loadStockBar,
    refreshStockBar,
    syncTaskCreated,
    syncTaskUpdated,
    syncTaskFailed,
    removeTask,
    onDashboardDataRefresh: handleDashboardDataRefresh,
    onCompletedTaskDataRefreshStarted: handleCompletedTaskDataRefreshStarted,
    onCompletedTaskDataRefreshed: handleCompletedTaskDataRefreshed,
  });

  useEffect(() => {
    if (isLoadingStockBar) {
      stockBarLoadStartedRef.current = true;
      return;
    }
    if (stockBarLoadStartedRef.current || stockBarItems.length > 0) {
      setIsStockBarInitialLoadSettled(true);
    }
  }, [isLoadingStockBar, stockBarItems.length]);

  const watchlistState = useWatchlist();
  const refreshWatchlist = watchlistState.refresh;
  const watchlistCodesByNormalized = useMemo(() => {
    const codesByNormalized = new Map<string, string>();
    for (const code of watchlistState.watchlistCodes) {
      const key = stockCodeKey(code);
      if (!key || key === 'MARKET' || codesByNormalized.has(key)) {
        continue;
      }
      codesByNormalized.set(key, code);
    }
    return Array.from(codesByNormalized.entries());
  }, [watchlistState.watchlistCodes]);

  const stockBarItemByCode = useMemo(() => {
    const itemsByCode = new Map<string, StockBarItem>();
    for (const item of stockBarItems) {
      if (item.stockCode === 'MARKET') {
        continue;
      }
      const key = stockCodeKey(item.stockCode);
      if (key) {
        itemsByCode.set(key, item);
      }
    }
    return itemsByCode;
  }, [stockBarItems]);

  const canLookupWatchlistHistory = !isLoadingStockBar && isStockBarInitialLoadSettled;

  const watchlistMissingHistoryEntries = useMemo(
    () => (
      canLookupWatchlistHistory
        ? watchlistCodesByNormalized.filter(([key]) => !stockBarItemByCode.has(key))
        : []
    ),
    [canLookupWatchlistHistory, stockBarItemByCode, watchlistCodesByNormalized],
  );

  const watchlistMissingHistorySignature = useMemo(
    () => watchlistMissingHistoryEntries.map(([key]) => key).join('\n'),
    [watchlistMissingHistoryEntries],
  );

  useEffect(() => {
    if (!canLookupWatchlistHistory) {
      // 不再清空已补齐的结果：canLookupWatchlistHistory 是瞬时值，可见刷新期间会短暂
      // 变 false，此前那一次清空会让自选行丢掉已查到的名称/评分、闪一次 loading。
      // 刷新期间的待定态由 watchlistRows 依据同一个瞬时值单独表达。
      return undefined;
    }

    const missingCodes = watchlistMissingHistoryEntries.map(([, code]) => code);
    const missingKeys = watchlistMissingHistoryEntries.map(([key]) => key);
    const currentSignature = watchlistMissingHistorySignature;

    if (missingCodes.length === 0) {
      // 同时清掉去重键：集合清空又变回同一个签名（例如删除自选后重新加回）时，
      // 残留的键会让本轮被误判成「已经查过」，而对应的 settled 状态已经被清空，
      // 自选行会永久停在 pending。
      watchlistHistoryFetchedKeyRef.current = '';
      setWatchlistHistoryItemsByCode(new Map());
      setWatchlistHistoryLookupState({ signature: '', settledKeys: new Set(), failedKeys: new Set() });
      return;
    }

    // 待补齐集合没变就不重发。stockBarItemByCode 每次刷新都会重建身份，
    // watchlistMissingHistoryEntries 随之变成新数组，本 effect 会被反复触发；
    // 此前每次都会把同一批代码重新查一遍。
    const fetchKey = `${watchlistHistoryRetryVersion}:${currentSignature}`;
    if (watchlistHistoryFetchedKeyRef.current === fetchKey) {
      return undefined;
    }

    let isCanceled = false;
    const abortController = new AbortController();
    setWatchlistHistoryLookupState({ signature: currentSignature, settledKeys: new Set(), failedKeys: new Set() });
    void (async () => {
      try {
        const failedKeys = new Set<string>();
        let next: Map<string, StockBarItem> | null = null;
        try {
          // 先试一次批量：N 只自选从 N 个请求降到 1 个（场外基金另行补查）。
          const latest = await lookupLatestWatchlistItems(
            missingCodes,
            () => isCanceled,
            abortController.signal,
          );
          next = latest.items;
          for (const key of latest.failedKeys) {
            failedKeys.add(key);
          }
        } catch {
          next = null;
        }

        if (isCanceled) {
          return;
        }

        if (!next) {
          // 批量不可用时退回逐只查询，保留原来的单点容错与并发限制。
          const results = await lookupWatchlistHistory(
            missingCodes,
            () => isCanceled,
            abortController.signal,
          );

          if (isCanceled) {
            return;
          }

          next = new Map<string, StockBarItem>();
          for (const entry of results) {
            const key = stockCodeKey(entry.code);
            if (!key) {
              continue;
            }
            if (entry.failed) {
              failedKeys.add(key);
              continue;
            }
            if (entry.item) {
              next.set(key, toStockBarItemFromHistoryItem(entry.item));
            }
          }
        }
        watchlistHistoryFetchedKeyRef.current = fetchKey;
        setWatchlistHistoryItemsByCode(next);
        setWatchlistHistoryLookupState({
          signature: currentSignature,
          settledKeys: new Set(missingKeys),
          failedKeys,
        });
      } catch {
        if (!isCanceled) {
          // 整批失败标记为已完成：否则下一次身份抖动会立刻原样重试，形成请求风暴。
          // 单个代码失败走 failedKeys，用户可显式重试（watchlistHistoryRetryVersion）。
          watchlistHistoryFetchedKeyRef.current = fetchKey;
          setWatchlistHistoryItemsByCode(new Map());
          setWatchlistHistoryLookupState({
            signature: currentSignature,
            settledKeys: new Set(missingKeys),
            failedKeys: new Set(missingKeys),
          });
        }
      }
    })();

    return () => {
      isCanceled = true;
      abortController.abort();
    };
  }, [canLookupWatchlistHistory, watchlistHistoryRetryVersion, watchlistMissingHistoryEntries, watchlistMissingHistorySignature]);

  // 实时大盘复盘卡片由正文 + 结构化载荷 + 落库记录 ID 三者共同构成，必须同进同退：
  // 少了 recordId，卡片上的分享图片与运行流入口会静默消失。
  const clearLiveMarketReviewReport = useCallback(() => {
    setMarketReviewReport(null);
    setMarketReviewPayload(null);
    setMarketReviewRecordId(undefined);
  }, []);

  const clearMarketReviewState = useCallback(() => {
    stopMarketReviewPolling();
    clearLiveMarketReviewReport();
    updateMarketReviewNotice(null);
    setMarketReviewError(null);
  }, [clearLiveMarketReviewReport, stopMarketReviewPolling, updateMarketReviewNotice]);

  const dismissMarketReviewError = useCallback(() => {
    setMarketReviewError(null);
  }, []);

  const dismissMarketReviewNotice = useCallback(() => {
    updateMarketReviewNotice(null);
  }, [updateMarketReviewNotice]);

  const toggleHistoryTrend = useCallback(() => {
    if (isHistoryTrendOpen) {
      closeHistoryTrend();
      return;
    }
    void openHistoryTrend();
  }, [closeHistoryTrend, isHistoryTrendOpen, openHistoryTrend]);

  const handleHistoryItemClick = useCallback((recordId: number) => {
    clearMarketReviewState();
    void selectHistoryItem(recordId);
    setSidebarOpen(false);
  }, [clearMarketReviewState, selectHistoryItem]);

  const handleRefreshWatchlist = useCallback(async () => {
    await Promise.all([
      refreshWatchlist(),
      refreshStockBar(),
    ]);
    setWatchlistHistoryRetryVersion((version) => version + 1);
  }, [refreshStockBar, refreshWatchlist]);

  const [isDeletingStock, setIsDeletingStock] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  // 删除会清空该代码的**全部**分析历史记录且不可恢复，因此先确认再执行。
  const [pendingDeleteStock, setPendingDeleteStock] = useState<{ code: string; name: string } | null>(null);

  const requestDeleteStock = useCallback((stockCode: string) => {
    const entry = stockBarItems.find((item) => item.stockCode === stockCode);
    setPendingDeleteStock({ code: stockCode, name: entry?.stockName || stockCode });
  }, [stockBarItems]);

  const handleDeleteStock = useCallback(async (stockCode: string) => {
    if (isDeletingStock) return;
    setIsDeletingStock(true);
    setDeleteError(null);
    try {
      await historyApi.deleteByCode(stockCode);
      await refreshStockBar();
      await refreshHistory(true);
      if (stockCode === 'MARKET') {
        await refreshMarketReviewHistory(false);
      }
    } catch (err) {
      setDeleteError(getParsedApiError(err).message);
    } finally {
      setIsDeletingStock(false);
    }
  }, [isDeletingStock, refreshMarketReviewHistory, refreshStockBar, refreshHistory]);

  const confirmDeleteStock = useCallback(() => {
    const target = pendingDeleteStock;
    setPendingDeleteStock(null);
    if (target) {
      void handleDeleteStock(target.code);
    }
  }, [handleDeleteStock, pendingDeleteStock]);

  const handleSubmitAnalysis = useCallback(
    (
      stockCode?: string,
      stockName?: string,
      selectionSource?: 'manual' | 'autocomplete' | 'import' | 'image',
      analysisSkills?: string[],
      originalQueryOverride?: string,
    ) => {
      void submitAnalysis({
        stockCode,
        stockName,
        // 默认用当前 query 作为原始输入；导入/自动分析等场景 query 尚未更新（setQuery 异步），
        // 需显式传入真实来源，避免提交空字符串作为 originalQuery。
        originalQuery: originalQueryOverride ?? query,
        selectionSource: selectionSource ?? 'manual',
        skills: analysisSkills ?? selectedAnalysisSkills,
      });
    },
    [query, selectedAnalysisSkills, submitAnalysis],
  );

  // 稳定引用，配合 StockAutocomplete 的 memo 让组件在父重渲染时跳过。
  const handleAutocompleteSubmit = useCallback(
    (stockCode: string, stockName?: string, selectionSource?: 'manual' | 'autocomplete' | 'import' | 'image') => {
      handleSubmitAnalysis(stockCode, stockName, selectionSource);
    },
    [handleSubmitAnalysis],
  );

  useEffect(() => {
    const state = location.state as StockAnalysisNavigationState | null;
    const stockCode = typeof state?.stockCode === 'string' ? state.stockCode.trim() : '';
    if (!stockCode) {
      return;
    }
    const stockName = typeof state?.stockName === 'string' ? state.stockName.trim() : '';
    setQuery(stockCode);
    navigate(location.pathname, { replace: true, state: null });
    if (state?.autoAnalyze) {
      handleSubmitAnalysis(stockCode, stockName || undefined, 'import', state.skills, stockCode);
    }
  }, [handleSubmitAnalysis, location.pathname, location.state, navigate, setQuery]);

  const handleAskFollowUp = useCallback(() => {
    if (selectedReport?.meta.id === undefined || selectedReport.meta.reportType === 'market_review') {
      return;
    }

    const code = normalizeReportStockCode(selectedReport.meta.stockCode, selectedReport.meta.reportType);
    const name = selectedReport.meta.stockName;
    const rid = selectedReport.meta.id;
    navigate(`/chat?stock=${encodeURIComponent(code)}&name=${encodeURIComponent(name)}&recordId=${rid}`);
  }, [navigate, selectedReport]);

  const handleReanalyze = useCallback(() => {
    if (!selectedReport || selectedReport.meta.reportType === 'market_review') {
      return;
    }

    const stockCode = normalizeReportStockCode(selectedReport.meta.stockCode, selectedReport.meta.reportType);
    void submitAnalysis({
      stockCode,
      stockName: selectedReport.meta.stockName,
      originalQuery: stockCode,
      selectionSource: 'manual',
      forceRefresh: true,
      skills: selectedAnalysisSkills,
    });
  }, [selectedAnalysisSkills, selectedReport, submitAnalysis]);

  const openHistoryRunFlow = useCallback((recordId: number) => {
    const meta = selectedReport?.meta.id === recordId ? selectedReport.meta : null;
    const stock = meta?.stockName || meta?.stockCode || String(recordId);
    setRunFlowDrawer({
      open: true,
      source: { type: 'history', recordId },
      title: t('runFlow.historyDrawerTitle', { stock }),
    });
  }, [selectedReport, t]);

  const closeRunFlowDrawer = useCallback(() => {
    setRunFlowDrawer({ open: false });
  }, []);

  // 任务浮窗跳转：打开对应任务的运行流抽屉。
  // 依赖 location.search，这样从任意页面（包括首页自身）跳转都会重新触发，
  // 而不仅是首页首次挂载时。
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    const taskId = params.get('runFlowTaskId');
    if (!taskId) {
      return;
    }
    const source: RunFlowSnapshotSource = { type: 'task', taskId };
    setRunFlowDrawer({
      open: true,
      source,
      title: t('runFlow.taskDrawerTitle', { stock: taskId }),
    });
    // 清除 query，避免刷新后重复打开；用 navigate 而非裸 replaceState，
    // 让 router 状态同步，关闭抽屉后再点同一任务仍能再次触发。
    navigate(location.pathname, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search, navigate]);

  const pollMarketReviewStatus = useCallback(
    async (taskId: string) => {
      stopMarketReviewPolling();

      const maxAttempts = MARKET_REVIEW_POLL_MAX_ATTEMPTS;
      const intervalMs = MARKET_REVIEW_POLL_INTERVAL_MS;
      let attempts = 0;
      const generation = marketReviewPollGeneration.current;
      const isCurrentPoll = () =>
        mountedRef.current && marketReviewPollGeneration.current === generation;

      // 内容未变化时跳过 setState：终态提示只写一次，但失败重试等路径可能再写一遍同样的内容。
      const applyMarketReviewNotice = (notice: MarketReviewNotice) => {
        const prev = marketReviewNoticeRef.current;
        const unchanged = prev != null && notice != null
          && prev.variant === notice.variant && prev.title === notice.title && prev.message === notice.message;
        if (unchanged) {
          return;
        }
        marketReviewNoticeRef.current = notice;
        setMarketReviewNotice(notice);
      };

      const poll = async (): Promise<boolean> => {
        if (attempts >= maxAttempts) {
          stopMarketReviewPolling();
          // 服务端可能仍在生成，只是还没到终态：保留现场，提示用户稍后在历史记录里查。
          applyMarketReviewNotice({
            variant: 'warning',
            title: t('home.marketReviewTimeout'),
            message: t('home.marketReviewTimeoutMessage'),
          });
          scrollMarketReviewFeedbackIntoView();
          return false;
        }

        attempts += 1;

        try {
          const status = await analysisApi.getStatus(taskId);
          if (!isCurrentPoll()) {
            // 组件已卸载，或这次轮询已被停止/被新一次轮询取代：响应不再代表当前状态，
            // 落地会把更新的终态覆盖成过期状态（复盘正文被清掉、卡片退回「进行中」）。
            return false;
          }
          if (status.status === 'pending' || status.status === 'processing') {
            // 进行中不再往 notice 里写：进度由左下角全局任务栏承担（同一条任务，
            // 带进度与脉冲点）。这里只清掉上一轮留下的正文，等终态再出提示。
            clearLiveMarketReviewReport();
            return true;
          }

          if (status.status === 'completed') {
            stopMarketReviewPolling();
            const marketReviewText = typeof status.marketReviewReport === 'string'
              ? status.marketReviewReport
              : '';
            setMarketReviewReport(marketReviewText ? marketReviewText.trim() : null);
            setMarketReviewPayload(status.marketReviewPayload ?? null);
            applyMarketReviewNotice({
              variant: 'success',
              title: t('home.marketReviewCompleted'),
              message: marketReviewText ? t('home.marketReviewCompletedWithReport') : t('home.marketReviewCompletedWithoutReport'),
            });
            setMarketReviewError(null);
            // 刚落库的大盘复盘记录 ID：首页这张实时卡片本身不带 recordId，
            // 缺少它时分享图片与运行流入口会静默消失，需要从最新历史里取回。
            const latestMarketReviewPage = await refreshMarketReviewHistory(true);
            setMarketReviewRecordId(latestMarketReviewPage?.items[0]?.id);
            scrollMarketReviewFeedbackIntoView();
            return false;
          }

          if (status.status === 'failed') {
            stopMarketReviewPolling();
            clearLiveMarketReviewReport();
            setMarketReviewError(
              getParsedApiError({
                response: {
                  status: 500,
                  data: {
                    error: 'market_review_failed',
                    message: status.error || t('home.marketReviewFailed'),
                  },
                },
              }),
            );
            applyMarketReviewNotice(null);
            scrollMarketReviewFeedbackIntoView();
            return false;
          }

          stopMarketReviewPolling();
          clearLiveMarketReviewReport();
          applyMarketReviewNotice({
            variant: 'danger',
            title: t('home.marketReviewUnknownStatus'),
            message: t('home.unknownTaskStatus', { status: status.status }),
          });
          scrollMarketReviewFeedbackIntoView();
          return false;
        } catch (err: unknown) {
          const parsed = getParsedApiError(err);
          if (!isCurrentPoll()) {
            return false;
          }
          if (attempts >= maxAttempts) {
            stopMarketReviewPolling();
            clearLiveMarketReviewReport();
            setMarketReviewError(parsed);
            updateMarketReviewNotice(null);
            scrollMarketReviewFeedbackIntoView();
            return false;
          }
          return true;
        }
      };

      // 链式 setTimeout 而不是 setInterval：下一次轮询要等上一次返回之后才发出，
      // 后端比轮询间隔慢时不会出现两次请求同时在途（再配合上面的序号守卫兜底）。
      const scheduleNextPoll = () => {
        marketReviewPollTimer.current = window.setTimeout(() => {
          void poll().then((shouldContinue) => {
            if (shouldContinue) {
              scheduleNextPoll();
            }
          });
        }, intervalMs);
      };

      if (await poll()) {
        scheduleNextPoll();
      }
    },
    [clearLiveMarketReviewReport, refreshMarketReviewHistory, scrollMarketReviewFeedbackIntoView, stopMarketReviewPolling, t, updateMarketReviewNotice],
  );

  // 大盘复盘触发后的实时状态（notice / 正文 / recordId）都只存在本组件里，轮询也由触发它的
  // 那次交互持有：切走页面或刷新浏览器后，任务还在跑，首页却已经什么都不显示，而且不会再恢复
  // （重新回到首页只会看到一个空的复盘卡片）。挂载时若 store 里仍有在途的大盘复盘任务，就接回轮询。
  const resumedMarketReviewTaskRef = useRef('');
  useEffect(() => {
    if (!activeMarketReviewTaskId || marketReviewPollTimer.current !== null) {
      return;
    }
    if (resumedMarketReviewTaskRef.current === activeMarketReviewTaskId) {
      return;
    }
    resumedMarketReviewTaskRef.current = activeMarketReviewTaskId;
    void pollMarketReviewStatus(activeMarketReviewTaskId);
  }, [activeMarketReviewTaskId, pollMarketReviewStatus]);

  const handleTriggerMarketReview = useCallback(async () => {
    setIsSubmittingMarketReview(true);
    updateMarketReviewNotice(null);
    setMarketReviewError(null);
    clearLiveMarketReviewReport();
    scrollMarketReviewFeedbackIntoView();
    try {
      const result = await analysisApi.triggerMarketReview({
        sendNotification: notify,
        regions: marketReviewRegionOverride,
      });
      updateMarketReviewNotice({
        variant: 'success',
        title: t('home.marketReviewSubmitted'),
        message: t('home.marketReviewSubmittedWithRegion', {
          message: result.message,
          region: result.region,
        }),
      });
      scrollMarketReviewFeedbackIntoView();

      if (result.taskId) {
        await pollMarketReviewStatus(result.taskId);
      }
    } catch (err: unknown) {
      setMarketReviewError(getParsedApiError(err));
      updateMarketReviewNotice(null);
      scrollMarketReviewFeedbackIntoView();
    } finally {
      setIsSubmittingMarketReview(false);
    }
  }, [clearLiveMarketReviewReport, marketReviewRegionOverride, notify, pollMarketReviewStatus, scrollMarketReviewFeedbackIntoView, t, updateMarketReviewNotice]);

  // 上海「今日」会跨零点，必须用会自己更新的值：挂载时算一次的常量会让常驻的
  // 桌面端 / 隔夜标签页一直按昨天过滤（今日列表空、覆盖数恒 0、已分析的重跑）。
  const todayDateKey = useShanghaiToday();
  useEffect(() => {
    if (sidebarWorkspaceTab !== 'today') {
      return undefined;
    }

    // 缓存键带上刷新版本：todayAnalysisRefreshVersion 变化代表用户在显式刷新，
    // 必须绕过缓存，而正常的标签页来回切换命中缓存。
    const cacheKey = `${todayDateKey}#${todayAnalysisRefreshVersion}`;
    const cached = todayAnalysisCacheRef.current;
    if (cached && cached.key === cacheKey && Date.now() - cached.fetchedAt < TODAY_ANALYSIS_CACHE_TTL_MS) {
      setTodayHistoryItems(cached.items);
      setTodayAnalysisLoadFailed(false);
      setIsLoadingTodayAnalysisItems(false);
      return undefined;
    }

    const abortController = new AbortController();
    setIsLoadingTodayAnalysisItems(true);
    setTodayAnalysisLoadFailed(false);
    void getTodayAnalysisItems(todayDateKey, abortController.signal)
      .then((items) => {
        if (abortController.signal.aborted) {
          return;
        }
        todayAnalysisCacheRef.current = { key: cacheKey, fetchedAt: Date.now(), items };
        setTodayHistoryItems(items);
        setTodayAnalysisLoadFailed(false);
      })
      .catch(() => {
        if (!abortController.signal.aborted) {
          setTodayHistoryItems([]);
          setTodayAnalysisLoadFailed(true);
        }
      })
      .finally(() => {
        if (!abortController.signal.aborted) {
          setIsLoadingTodayAnalysisItems(false);
        }
      });

    return () => {
      abortController.abort();
    };
  }, [sidebarWorkspaceTab, todayAnalysisRefreshVersion, todayDateKey]);

  const watchlistRows = useMemo<HomeWatchlistRow[]>(() => (
    watchlistState.watchlistCodes.map((code) => {
      const key = stockCodeKey(code);
      const latestItemCandidate = key
        ? stockBarItemByCode.get(key) ?? watchlistHistoryItemsByCode.get(key)
        : undefined;
      const isMissingFromStockBar = Boolean(key && !stockBarItemByCode.has(key));
      const hasPendingHistoryLookup = Boolean(
        isMissingFromStockBar
        && (
          !canLookupWatchlistHistory
          ||
          watchlistHistoryLookupState.signature !== watchlistMissingHistorySignature
          || !watchlistHistoryLookupState.settledKeys.has(key)
        ),
      );
      const hasFailedHistoryLookup = Boolean(
        isMissingFromStockBar
        && canLookupWatchlistHistory
        && watchlistHistoryLookupState.signature === watchlistMissingHistorySignature
        && watchlistHistoryLookupState.failedKeys.has(key)
      );
      const isTodayStatusLoading = Boolean(
        isLoadingStockBar
        || hasPendingHistoryLookup
        || (key && completedTaskRefreshPendingCounts.has(key))
      );
      const isTodayStatusUnknown = Boolean(
        hasFailedHistoryLookup
        || (stockBarRefreshFailed && !hasPendingHistoryLookup)
      );
      // Keep the last-known item while a refresh/status check is in flight so the
      // row keeps showing its score/name/color instead of blanking out (visible
      // jitter on every stock-bar refresh). Stale-detail clicks are still blocked
      // separately via `isTodayStatusLoading` in the open handler.
      const latestItem = latestItemCandidate || undefined;
      return {
        code,
        latestItem,
        analyzedToday: !isTodayStatusLoading && !isTodayStatusUnknown && getShanghaiDateKey(latestItem?.lastAnalysisTime) === todayDateKey,
        isTodayStatusLoading,
        isTodayStatusUnknown,
      };
    })
  ), [
    canLookupWatchlistHistory,
    completedTaskRefreshPendingCounts,
    isLoadingStockBar,
    stockBarRefreshFailed,
    stockBarItemByCode,
    todayDateKey,
    watchlistHistoryItemsByCode,
    watchlistHistoryLookupState,
    watchlistMissingHistorySignature,
    watchlistState.watchlistCodes,
  ]);

  const watchlistAnalyzedTodayCount = useMemo(
    () => watchlistRows.filter((row) => row.analyzedToday).length,
    [watchlistRows],
  );

  const handleWorkspaceTabChange = useCallback((tab: HomeWorkspaceTab) => {
    setSidebarWorkspaceTab(tab);
  }, []);

  // 用户点进「自选」时直接打开第一只有记录的个股详情：右侧再摆一份和左侧列表重复的概览没有价值。
  const handleWorkspaceTabClick = useCallback((tab: HomeWorkspaceTab) => {
    handleWorkspaceTabChange(tab);
    if (tab !== 'watchlist') {
      return;
    }
    const firstRecordId = watchlistRows.find((row) => typeof row.latestItem?.id === 'number')?.latestItem?.id;
    if (typeof firstRecordId === 'number') {
      handleHistoryItemClick(firstRecordId);
    }
  }, [handleHistoryItemClick, handleWorkspaceTabChange, watchlistRows]);

  const pendingWatchlistCodes = useMemo(
    () => watchlistRows
      .filter((row) => !row.analyzedToday && !row.isTodayStatusLoading && !row.isTodayStatusUnknown)
      .map((row) => row.code),
    [watchlistRows],
  );

  const watchlistTodayStatusBlocked = useMemo(
    () => watchlistRows.some((row) => row.isTodayStatusLoading || row.isTodayStatusUnknown),
    [watchlistRows],
  );

  const todayAnalysisItems = useMemo(() => {
    const itemsById = new Map<number, StockBarItem>();
    const addItem = (item: StockBarItem) => {
      if (item.stockCode === 'MARKET' || item.reportType === 'market_review') {
        return;
      }
      if (getShanghaiDateKey(item.lastAnalysisTime) !== todayDateKey) {
        return;
      }
      itemsById.set(item.id, item);
    };

    for (const item of todayHistoryItems) {
      addItem(item);
    }

    return Array.from(itemsById.values())
      .sort((left, right) => {
        const leftScore = typeof left.sentimentScore === 'number' ? left.sentimentScore : -1;
        const rightScore = typeof right.sentimentScore === 'number' ? right.sentimentScore : -1;
        if (rightScore !== leftScore) {
          return rightScore - leftScore;
        }
        const leftTime = getShanghaiTimeValue(left.lastAnalysisTime);
        const rightTime = getShanghaiTimeValue(right.lastAnalysisTime);
        return rightTime - leftTime;
      });
  }, [todayDateKey, todayHistoryItems]);

  const handleAnalyzeWatchlist = useCallback(async (mode: WatchlistAnalyzeMode) => {
    if (mode === 'pending' && watchlistTodayStatusBlocked) {
      setBatchAnalyzeStatus({
        variant: 'warning',
        message: t('watchlist.pendingStatusUnavailable'),
      });
      return;
    }

    const sourceCodes = mode === 'pending' ? pendingWatchlistCodes : watchlistState.watchlistCodes;
    const seen = new Set<string>();
    const targetCodes = sourceCodes.filter((code) => {
      const key = stockCodeKey(code);
      if (!key || seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });

    if (targetCodes.length === 0) {
      setBatchAnalyzeStatus({
        variant: 'warning',
        message: mode === 'pending' ? t('watchlist.noPendingAnalyze') : t('watchlist.noStocksAnalyze'),
      });
      return;
    }

    setIsBatchAnalyzingWatchlist(true);
    setBatchAnalyzeStatus(null);
    let acceptedCount = 0;
    let duplicateCount = 0;
    let confirmedCodeCount = 0;
    let submissionError: ParsedApiError | null = null;
    try {
      for (const chunk of chunkStockCodes(targetCodes)) {
        try {
          const result = await analysisApi.analyzeAsync({
            stockCodes: chunk,
            reportType: 'detailed',
            notify,
            skills: selectedAnalysisSkills,
          });
          const counts = countBatchAccepted(result);
          acceptedCount += counts.accepted;
          duplicateCount += counts.duplicates;
          const confirmedInChunk = counts.accepted + counts.duplicates;
          confirmedCodeCount += Math.min(confirmedInChunk, chunk.length);
          if (confirmedInChunk !== chunk.length) {
            submissionError = getParsedApiError(new Error(t('watchlist.batchIncompleteResponse', {
              confirmed: confirmedInChunk,
              requested: chunk.length,
            })));
            break;
          }
        } catch (error: unknown) {
          if (error instanceof DuplicateTaskError && chunk.length === 1) {
            duplicateCount += 1;
            confirmedCodeCount += 1;
            continue;
          }
          submissionError = getParsedApiError(error);
          break;
        }
      }

      // Reconcile even after a failed request: a timeout or disconnect may occur
      // after the server has accepted tasks, and earlier chunks may be running.
      await refreshActiveTasks();
      handleWorkspaceTabChange('watchlist');

      if (submissionError) {
        if (acceptedCount > 0 || duplicateCount > 0) {
          setBatchAnalyzeStatus({
            variant: 'warning',
            message: t('watchlist.batchPartiallySubmitted', {
              accepted: acceptedCount,
              duplicates: duplicateCount,
              unconfirmed: targetCodes.length - confirmedCodeCount,
              error: submissionError.message || t('watchlist.batchFailed'),
            }),
          });
        } else {
          setBatchAnalyzeStatus({
            variant: 'danger',
            message: submissionError.message || t('watchlist.batchFailed'),
          });
        }
        return;
      }

      setBatchAnalyzeStatus({
        variant: acceptedCount > 0 ? 'success' : 'warning',
        message: t('watchlist.batchSubmitted', {
          accepted: acceptedCount,
          duplicates: duplicateCount,
        }),
      });
    } catch (error: unknown) {
      const parsed = getParsedApiError(error);
      setBatchAnalyzeStatus({
        variant: 'danger',
        message: parsed.message || t('watchlist.batchFailed'),
      });
    } finally {
      setIsBatchAnalyzingWatchlist(false);
    }
  }, [
    handleWorkspaceTabChange,
    notify,
    pendingWatchlistCodes,
    refreshActiveTasks,
    selectedAnalysisSkills,
    t,
    watchlistTodayStatusBlocked,
    watchlistState.watchlistCodes,
  ]);

  /** 单只自选股的快捷分析：当前只能去历史/搜索重新跑，多一步且容易跑错标的。 */
  const handleAnalyzeWatchlistStock = useCallback(async (code: string) => {
    const key = stockCodeKey(code);
    if (!key || analyzingWatchlistCode || isBatchAnalyzingWatchlist) {
      return;
    }
    setAnalyzingWatchlistCode(code);
    setBatchAnalyzeStatus(null);
    try {
      const result = await analysisApi.analyzeAsync({
        stockCodes: [code],
        reportType: 'detailed',
        notify,
        skills: selectedAnalysisSkills,
      });
      const counts = countBatchAccepted(result);
      await refreshActiveTasks();
      handleWorkspaceTabChange('watchlist');
      setBatchAnalyzeStatus({
        variant: counts.accepted > 0 ? 'success' : 'warning',
        message: counts.accepted > 0
          ? t('watchlist.analyzeSubmitted', { code })
          : t('watchlist.analyzeAlreadyRunning', { code }),
      });
    } catch (error: unknown) {
      if (error instanceof DuplicateTaskError) {
        await refreshActiveTasks();
        setBatchAnalyzeStatus({
          variant: 'warning',
          message: t('watchlist.analyzeAlreadyRunning', { code }),
        });
      } else {
        const parsed = getParsedApiError(error);
        setBatchAnalyzeStatus({
          variant: 'danger',
          message: parsed.message || t('watchlist.analyzeFailed', { code }),
        });
      }
    } finally {
      setAnalyzingWatchlistCode(null);
    }
  }, [
    analyzingWatchlistCode,
    handleWorkspaceTabChange,
    isBatchAnalyzingWatchlist,
    notify,
    refreshActiveTasks,
    selectedAnalysisSkills,
    t,
  ]);

  const mergedStockBarItems = useMemo<StockBarItem[]>(() => {
    const latestMarketReview = marketReviewHistoryItems[0];
    const stockItems = stockBarItems.filter((item) => item.stockCode !== 'MARKET');
    if (!latestMarketReview) {
      return stockItems;
    }

    const marketReviewItem: StockBarItem = {
      id: latestMarketReview.id,
      stockCode: 'MARKET',
      stockName: latestMarketReview.stockName || t('home.marketReview'),
      reportType: 'market_review',
      sentimentScore: latestMarketReview.sentimentScore,
      operationAdvice: latestMarketReview.operationAdvice,
      analysisCount: Math.max(marketReviewHistoryItems.length, 1),
      lastAnalysisTime: latestMarketReview.createdAt,
      modelUsed: latestMarketReview.modelUsed,
      marketPhaseSummary: latestMarketReview.marketPhaseSummary,
    };

    return [marketReviewItem, ...stockItems].sort((left, right) => {
      const leftTime = left.lastAnalysisTime ? Date.parse(left.lastAnalysisTime) : 0;
      const rightTime = right.lastAnalysisTime ? Date.parse(right.lastAnalysisTime) : 0;
      return rightTime - leftTime;
    });
  }, [marketReviewHistoryItems, stockBarItems, t]);

  const sidebarContent = useMemo(
    () => (
      <div className="flex h-full min-h-0 flex-col gap-2 overflow-hidden">
        <HomeStockWorkspace
          activeTab={sidebarWorkspaceTab}
          onTabChange={handleWorkspaceTabClick}
          watchlistRows={watchlistRows}
          watchlistLoading={watchlistState.isLoading}
          watchlistLoadFailed={watchlistState.loadFailed}
          watchlistActioning={watchlistState.isActioning}
          watchlistMessage={watchlistState.actionMessage}
          onAddToWatchlist={watchlistState.addToWatchlist}
          onRemoveFromWatchlist={watchlistState.removeFromWatchlist}
          onRefreshWatchlist={handleRefreshWatchlist}
          onRefreshToday={handleDashboardDataRefresh}
          onAnalyzeWatchlist={handleAnalyzeWatchlist}
          onAnalyzeStock={handleAnalyzeWatchlistStock}
          analyzingStockCode={analyzingWatchlistCode}
          isBatchAnalyzing={isBatchAnalyzingWatchlist}
          batchStatus={batchAnalyzeStatus}
          todayItems={todayAnalysisItems}
          isLoadingTodayItems={isLoadingTodayAnalysisItems}
          todayLoadError={todayAnalysisLoadFailed}
          watchlistAnalyzedTodayCount={watchlistAnalyzedTodayCount}
          historyItems={mergedStockBarItems}
          isLoadingHistory={isLoadingStockBar}
          selectedStockCode={selectedReport?.meta.stockCode}
          selectedRecordId={selectedReport?.meta.id}
          onHistoryItemClick={handleHistoryItemClick}
          onDeleteStock={requestDeleteStock}
          isDeleting={isDeletingStock}
          watchlistOptions={watchlistState.watchlistOptions}
          activeListId={watchlistState.activeListId}
          onSwitchList={watchlistState.onSwitchList}
          onCreateList={watchlistState.onCreateList}
          className="flex-1 overflow-hidden"
        />
      </div>
    ),
    [
      batchAnalyzeStatus,
      analyzingWatchlistCode,
      handleAnalyzeWatchlist,
      handleAnalyzeWatchlistStock,
      handleDashboardDataRefresh,
      handleHistoryItemClick,
      handleRefreshWatchlist,
      handleWorkspaceTabClick,
      isBatchAnalyzingWatchlist,
      isDeletingStock,
      isLoadingStockBar,
      isLoadingTodayAnalysisItems,
      todayAnalysisLoadFailed,
      mergedStockBarItems,
      requestDeleteStock,
      selectedReport?.meta.id,
      selectedReport?.meta.stockCode,
      sidebarWorkspaceTab,
      todayAnalysisItems,
      watchlistAnalyzedTodayCount,
      watchlistRows,
      watchlistState.actionMessage,
      watchlistState.addToWatchlist,
      watchlistState.isActioning,
      watchlistState.isLoading,
      watchlistState.loadFailed,
      watchlistState.removeFromWatchlist,
      watchlistState.activeListId,
      watchlistState.onCreateList,
      watchlistState.onSwitchList,
      watchlistState.watchlistOptions,
    ],
  );

  // The homepage is a fixed-height box whose content scrolls in an inner
  // container, so the mouse wheel only works while hovering that container.
  // Forward wheel events over the header / any non-scrollable region to the
  // scroll container so scrolling works from anywhere on the page.
  const handleDashboardWheel = useCallback((e: React.WheelEvent<HTMLDivElement>) => {
    const section = dashboardScrollRef.current;
    if (!section) return;

    const target = e.target as Node;
    let el: Element | null = target instanceof Element ? target : null;
    while (el && el !== document.body) {
      if (el === section) return; // already inside the scroll container -> native
      const style = window.getComputedStyle(el);
      const oy = style.overflowY;
      if (
        (oy === 'auto' || oy === 'scroll' || oy === 'overlay') &&
        el.scrollHeight > el.clientHeight
      ) {
        return; // inside another scrollable (dropdown / menu) -> native
      }
      el = el.parentElement;
    }

    // Wheel over a non-scrollable region (search header, gaps) -> forward it.
    e.preventDefault();
    section.scrollTop += e.deltaY;
  }, []);

  // 删除、重复任务、大盘复盘终态这三类提示都走全站浮层：状态清了提示跟着撤下，
  // 不用每个调用方再手写一遍显隐。
  useToastSync('home-delete-error', deleteError, (message) => ({
    variant: 'danger',
    title: t('common.deleteFailed'),
    message,
    onDismiss: () => setDeleteError(null),
  }));

  // 重复任务提示与输入框内的校验互斥：输入框已经报错时不重复提示同一件事。
  useToastSync(
    'home-duplicate-task',
    !inputError && duplicateError && duplicateBannerVisible ? duplicateError : null,
    (message) => ({
      variant: 'warning',
      title: t('home.duplicateTask'),
      message,
      onDismiss: dismissDuplicateBanner,
    }),
  );

  // 大盘复盘的提示只出终态（提交 / 完成 / 超时 / 状态异常 + 失败详情）：「进行中」交给
  // 左下角全局任务栏，它本来就是同一条任务的实时出口。notice 与 error 是同一件事的两面
  // （任务返回了终态、或请求本身失败），放在同一列里。这里是这类提示的唯一出口：
  // `HomeReportRegion` 里曾经也内联渲染一遍 error，同一次失败页内页外各出一条，
  // 看起来像两次失败，已移除。
  useToastSync('home-market-review-notice', marketReviewNotice, (notice) => ({
    variant: notice.variant,
    title: notice.title,
    message: notice.message,
    onDismiss: dismissMarketReviewNotice,
    // 完成态自动消失；超时 / 状态异常是需要处理的异常，留在屏幕上等用户关掉。
    autoDismissMs: notice.variant === 'success' ? MARKET_REVIEW_NOTICE_AUTO_DISMISS_MS : undefined,
  }));

  useToastSync('home-market-review-error', marketReviewError, (parsed) => ({
    error: parsed,
    onDismiss: dismissMarketReviewError,
  }));
  return (
    <MotionConfig reducedMotion="user">
    <h1 className="sr-only">{t('home.pageTitle')}</h1>
    <div
      data-testid="home-dashboard"
      onWheel={handleDashboardWheel}
      className="flex h-[calc(100vh-4rem)] w-full flex-col overflow-hidden md:flex-row sm:h-[calc(100vh-4.5rem)]"
    >
      <div className="flex-1 flex flex-col min-h-0 min-w-0 w-full">
        <header className="relative z-30 flex min-w-0 flex-shrink-0 items-center overflow-visible pt-5 px-3 pb-3 md:px-4 md:pb-4">
          <div className="flex min-w-0 flex-1 flex-col gap-2.5 lg:flex-row lg:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <button
                ref={sidebarTriggerRef}
                // 窄屏抽屉打开时整层盖住了页头，实际关闭入口是抽屉里的关闭按钮
                // 与遮罩层；这里保留 toggle 语义，供键盘/读屏切换到「关闭」状态。
                onClick={() => setSidebarOpen((open) => !open)}
                className="md:hidden -ml-1 flex-shrink-0 rounded-lg p-1.5 text-secondary-text transition-colors hover:bg-hover hover:text-foreground"
                aria-expanded={sidebarOpen}
                aria-label={sidebarOpen ? t('home.closeHistory') : t('home.historyButton')}
              >
                <svg className="h-5 w-5" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                  <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
                </svg>
              </button>
              <div className="relative min-w-0 flex-1">
                <StockAutocomplete
                  value={query}
                  onChange={setQuery}
                  onSubmit={handleAutocompleteSubmit}
                  placeholder={t('home.placeholder')}
                  disabled={isAnalyzing}
                  className={inputError ? 'border-danger/50' : undefined}
                />
              </div>
              {analysisSkills.length > 0 ? (
                <div ref={strategyMenuRef} className="relative flex-shrink-0">
                  <button
                    ref={strategyButtonRef}
                    id="strategy-menu-button"
                    type="button"
                    aria-haspopup="menu"
                    aria-expanded={strategyMenuOpen}
                    aria-controls={strategyMenuOpen ? 'strategy-menu' : undefined}
                    onClick={() => setStrategyMenuOpen((open) => !open)}
                    onKeyDown={handleStrategyButtonKeyDown}
                    disabled={isAnalyzing}
                    className="inline-flex h-10 cursor-pointer items-center justify-center gap-1.5 rounded-xl border border-border/60 bg-card/55 px-4 text-sm text-foreground shadow-soft-card backdrop-blur-md transition-colors duration-200 hover:bg-card/70 disabled:pointer-events-none disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <SlidersHorizontal className="h-4 w-4 flex-shrink-0" aria-hidden="true" />
                    <span className="truncate">{selectedStrategy?.name || t('home.strategy')}</span>
                  </button>
                  <AnimatePresence>
                    {strategyMenuOpen ? (
                      <motion.div
                        id="strategy-menu"
                        role="menu"
                        aria-labelledby="strategy-menu-button"
                        // 参与 `useEscTopLayer` 的叠层排序：本层自己收 Esc（见 `handleStrategyMenuKeyDown`，
                        // 焦点在层内才会触发），标记是为了让压在它下面的层让位。与地区菜单同一处理。
                        data-esc-layer="true"
                        onKeyDown={handleStrategyMenuKeyDown}
                        initial={{ opacity: 0, scale: 0.97, transformOrigin: 'top right' }}
                        animate={{ opacity: 1, scale: 1, transformOrigin: 'top right' }}
                        exit={{ opacity: 0, scale: 0.97, transition: { duration: 0.12 } }}
                        transition={{ type: 'spring', duration: 0.28, bounce: 0 }}
                        className="absolute right-0 top-11 z-[120] max-h-80 w-[min(18rem,calc(100vw-1.5rem))] overflow-y-auto rounded-xl border border-subtle bg-elevated p-1.5 text-sm text-foreground shadow-2xl"
                      >
                        {strategyOptions.map((option, index) => {
                          const selected = selectedStrategyId === option.id;
                          return (
                            <button
                              key={option.id || 'default'}
                              ref={(node) => {
                                strategyItemRefs.current[index] = node;
                              }}
                              type="button"
                              role="menuitemradio"
                              aria-checked={selected}
                              tabIndex={-1}
                              onClick={() => selectStrategy(option.id)}
                              className="flex w-full items-start gap-2 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-hover"
                            >
                              <Check className={`mt-0.5 h-4 w-4 flex-shrink-0 ${selected ? 'opacity-100' : 'opacity-0'}`} aria-hidden="true" />
                              <span className="min-w-0">
                                <span className="block font-medium">{option.name}</span>
                                <span className="mt-0.5 line-clamp-2 block text-xs leading-5 text-muted-text">{option.description}</span>
                              </span>
                            </button>
                          );
                        })}
                      </motion.div>
                    ) : null}
                  </AnimatePresence>
                </div>
              ) : null}
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2.5">
              <MarketReviewRegionSelector
                value={marketReviewRegionOverride}
                disabled={isSubmittingMarketReview}
                onChange={setMarketReviewRegionOverride}
              />
              <label className="flex h-10 flex-shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-subtle bg-surface/60 px-3 text-xs text-secondary-text select-none transition-colors hover:border-subtle-hover hover:text-foreground has-disabled:cursor-not-allowed has-disabled:opacity-50">
                <input
                  type="checkbox"
                  name="notifyPush"
                  checked={notify}
                  disabled={isSubmittingMarketReview}
                  onChange={(e) => setNotify(e.target.checked)}
                  className="h-3.5 w-3.5 rounded border-border accent-primary"
                />
                {t('home.notify')}
              </label>
              <Tooltip content={t('home.marketReviewHint')} className="flex-1 md:flex-none">
                <Button
                  type="button"
                  variant="secondary"
                  size="md"
                  isLoading={isSubmittingMarketReview}
                  loadingText={t('home.submitMarketReview')}
                  onClick={() => void handleTriggerMarketReview()}
                  className="h-10 w-full whitespace-nowrap md:w-auto"
                >
                  <BarChart3 className="h-4 w-4" aria-hidden="true" />
                  {t('home.marketReview')}
                </Button>
              </Tooltip>
              <Tooltip content={t('home.analyzeHint')} className="flex-1 md:flex-none">
                <Button
                  type="button"
                  variant="primary"
                  size="md"
                  isLoading={isAnalyzing}
                  loadingText={t('home.analyzing')}
                  onClick={() => handleSubmitAnalysis()}
                  disabled={!query}
                  className="h-10 w-full whitespace-nowrap md:w-auto"
                >
                  {t('home.analyze')}
                </Button>
              </Tooltip>
            </div>
          </div>
        </header>

        {/* 输入校验提示是输入区的一部分，留在原地；其余页面级提示送全局右上角容器。 */}
        {inputError ? (
          <div className="px-3 pb-2 md:px-4">
            <InlineAlert
              variant="danger"
              title={t('home.inputInvalid')}
              message={inputError}
              className="rounded-xl px-3 py-2 text-xs shadow-none"
            />
          </div>
        ) : null}

        {/* 配置不完整提示常驻在首页，而首页右上角正是「大盘复盘 / 分析」按钮所在：
            浮动到右上角会长期盖住主操作入口，所以这条留在原地。 */}
        {setupNeedsAction ? (
          <div className="px-3 pb-2 md:px-4">
            <InlineAlert
              variant="warning"
              title={t('home.setupIncomplete')}
              message={
                setupMissingLabels
                  ? t('home.setupMissingWithLabels', { labels: setupMissingLabels })
                  : t('home.setupMissingGeneric')
              }
              action={(
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => navigate('/settings')}
                >
                  {t('home.goSettings')}
                </Button>
              )}
              className="rounded-xl px-3 py-2 text-xs shadow-none"
            />
          </div>
        ) : null}

        <div className="flex-1 flex min-h-0 overflow-hidden">
          <div className="hidden min-h-0 w-72 shrink-0 flex-col overflow-hidden pl-4 pb-4 md:flex xl:w-80">
            {sidebarContent}
          </div>

          <AnimatePresence>
            {sidebarOpen ? (
              <div className="fixed inset-0 z-40 flex md:hidden" onClick={() => setSidebarOpen(false)}>
                <motion.div
                  className="page-drawer-overlay absolute inset-0"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: 0.18, ease: 'easeOut' }}
                />
                <motion.div
                  // 与 `Drawer` 组件同一套语义：整层压住页面的浮层要作为模态对话框暴露出去，
                  // 否则读屏用户打开后只听到内容突然多了一堆，既不知道这是个能关掉的浮层，
                  // 也不知道底下还有一页。`modalRef` 把「这一层」交给上面的 Esc 让位判断认领。
                  ref={setListDrawerNode}
                  role="dialog"
                  aria-modal="true"
                  aria-label={t('home.listPanelTitle')}
                  tabIndex={-1}
                  className="dashboard-card relative flex h-full w-[86vw] max-w-80 shrink-0 flex-col overflow-hidden !rounded-none !rounded-r-xl p-3 shadow-2xl outline-none"
                  onClick={(event) => event.stopPropagation()}
                  initial={{ x: '-100%' }}
                  animate={{ x: 0 }}
                  exit={{ x: '-100%', transition: { duration: 0.18 } }}
                  transition={{ type: 'spring', duration: 0.32, bounce: 0 }}
                >
                  <div className="flex items-center justify-between gap-2 pb-2">
                    <p className="text-[11px] font-medium tracking-wide text-muted-text">
                      {t('home.listPanelTitle')}
                    </p>
                    <Button
                      type="button"
                      variant="ghost"
                      size="xsm"
                      className="h-7 w-7 px-0"
                      aria-label={t('home.closeList')}
                      onClick={() => {
                        setSidebarOpen(false);
                        // 等抽屉卸载/退场后再还焦点，否则刚聚焦的元素会跟着节点一起被移除。
                        window.setTimeout(() => sidebarTriggerRef.current?.focus(), 0);
                      }}
                    >
                      <X className="h-4 w-4" aria-hidden="true" />
                    </Button>
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{sidebarContent}</div>
                </motion.div>
              </div>
            ) : null}
          </AnimatePresence>

          <section
            ref={dashboardScrollRef}
            data-testid="home-dashboard-scroll"
            className="flex-1 min-w-0 min-h-0 overflow-x-auto overflow-y-auto px-3 pb-4 md:px-4 touch-pan-y"
          >
            <HomeReportRegion
              marketReviewReport={marketReviewReport}
              marketReviewPayload={marketReviewPayload}
              marketReviewRecordId={marketReviewRecordId}
              error={error}
              onDismissError={clearError}
              isLoadingReport={isLoadingReport}
              selectedReport={selectedReport}
              isAnalyzing={isAnalyzing}
              isSubmittingMarketReview={isSubmittingMarketReview}
              onReanalyze={handleReanalyze}
              onAskFollowUp={handleAskFollowUp}
              onTriggerMarketReview={handleTriggerMarketReview}
              isHistoryTrendOpen={isHistoryTrendOpen}
              onToggleHistoryTrend={toggleHistoryTrend}
              onOpenMarkdownDrawer={openMarkdownDrawer}
              stockHistoryItems={stockHistoryItems}
              stockHistoryTotal={stockHistoryTotal}
              stockHistoryHasMore={stockHistoryHasMore}
              isLoadingStockHistory={isLoadingStockHistory}
              isLoadingMoreStockHistory={isLoadingMoreStockHistory}
              stockHistoryError={stockHistoryError}
              stockHistoryFilters={stockHistoryFilters}
              onCloseHistoryTrend={closeHistoryTrend}
              onSetStockHistoryRange={setStockHistoryRange}
              onLoadMoreStockHistory={loadMoreStockHistory}
              onSelectStockHistoryRecord={selectHistoryItem}
              onOpenHistoryTrend={openHistoryTrend}
              isInWatchlist={watchlistState.isInWatchlist}
              onToggleWatchlist={watchlistState.toggleWatchlist}
              isActioning={watchlistState.isActioning}
              actionMessage={watchlistState.actionMessage}
              onOpenRunFlow={openHistoryRunFlow}
            />
          </section>
        </div>
      </div>

      {markdownDrawerOpen && selectedReport?.meta.id ? (
        <ReportMarkdownDrawer
          key={selectedReport.meta.id}
          recordId={selectedReport.meta.id}
          stockName={selectedReport.meta.stockName || ''}
          stockCode={selectedReport.meta.stockCode}
          reportLanguage={reportLanguage}
          onClose={closeMarkdownDrawer}
        />
      ) : null}

      {runFlowDrawer.open ? (
        <Drawer
          isOpen={runFlowDrawer.open}
          onClose={closeRunFlowDrawer}
          title={t('runFlow.drawerTitle')}
          width="max-w-[96vw]"
          zIndex={80}
        >
          <RunFlowPanel
            key={`${runFlowDrawer.source.type}-${runFlowDrawer.source.type === 'task' ? runFlowDrawer.source.taskId : runFlowDrawer.source.recordId}`}
            source={runFlowDrawer.source}
            title={runFlowDrawer.title}
          />
        </Drawer>
      ) : null}

      <ConfirmDialog
        isOpen={pendingDeleteStock !== null}
        title={t('home.deleteStockTitle')}
        message={pendingDeleteStock
          ? isStockCodeRedundantWithName(pendingDeleteStock.name, pendingDeleteStock.code)
            // 大盘复盘这类伪标的名称与代码相同，避免拼出「MARKET（MARKET）」。
            ? t('home.deleteStockMessageSameName', { code: pendingDeleteStock.code })
            : t('home.deleteStockMessage', { name: pendingDeleteStock.name, code: pendingDeleteStock.code })
          : ''}
        confirmText={t('common.delete')}
        cancelText={t('common.cancel')}
        confirmDisabled={isDeletingStock}
        cancelDisabled={isDeletingStock}
        isDanger
        onConfirm={confirmDeleteStock}
        onCancel={() => setPendingDeleteStock(null)}
      />

    </div>
    </MotionConfig>
  );
};

export default HomePage;
