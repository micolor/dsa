import type React from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDown, ArrowUp, RefreshCw, Wallet, X } from 'lucide-react';
import { decisionSignalsApi } from '../api/decisionSignals';
import { portfolioApi } from '../api/portfolio';
import { stocksApi } from '../api/stocks';
import type { ParsedApiError } from '../api/error';
import { getParsedApiError } from '../api/error';
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  InlineAlert,
  Loading,
  Select,
  useToastSync,
} from '../components/common';
import { FundNavReviewPanel } from '../components/portfolio/FundNavReviewPanel';
import { PortfolioConcentrationPanel } from '../components/portfolio/PortfolioConcentrationPie';
import { PortfolioEventsTable, PortfolioEventsToolbar } from '../components/portfolio/PortfolioEventsTable';
import { PortfolioCreateAccountCard } from '../components/portfolio/PortfolioCreateAccountCard';
import { PortfolioDeleteDialogs } from '../components/portfolio/PortfolioDeleteDialogs';
import { PortfolioSnapshotSummary } from '../components/portfolio/PortfolioSnapshotSummary';
import { PortfolioPositionDetail } from '../components/portfolio/PortfolioPositionDetail';
import { PortfolioCashForm, PortfolioCorporateForm, PortfolioCsvImportForm, PortfolioTradeForm } from '../components/portfolio/PortfolioEntryForms';
import { PortfolioPositionsTable } from '../components/portfolio/PortfolioPositionsTable';
import { PortfolioRiskPanels } from '../components/portfolio/PortfolioRiskPanels';
import { DashboardPanelHeader } from '../components/dashboard';
import { useUiLanguage } from '../contexts/UiLanguageContext';
import { formatUiText } from '../i18n/uiText';
import { PORTFOLIO_TEXT, type PortfolioText } from '../locales/featureText';
import type { FxRefreshFeedback } from '../utils/portfolioFormat';
import {
  buildFxRefreshFeedback,
  isFundSymbol,
  getFxRefreshFeedbackVariant,
  getTodayIso,
} from '../utils/portfolioFormat';
import type {
  DecisionSignalItem,
  DecisionSignalMarket,
} from '../types/decisionSignals';
import type {
  PortfolioAccountItem,
  PortfolioCashDirection,
  PortfolioCashLedgerListItem,
  PortfolioCorporateActionListItem,
  PortfolioCorporateActionType,
  PortfolioCostMethod,
  PortfolioImportBrokerItem,
  PortfolioImportCommitResponse,
  PortfolioImportParseResponse,
  PortfolioPositionItem,
  PortfolioRiskResponse,
  PortfolioSide,
  PortfolioSnapshotResponse,
  PortfolioTradeListItem,
} from '../types/portfolio';
import { useStockIndex } from '../hooks/useStockIndex';
import { areStockCodesEquivalent, normalizeStockCode } from '../utils/stockCode';
import { parseDecisionSignalDate } from '../utils/decisionSignalTime';
import { buildDecisionActionLabelMap, getDecisionActionLabel } from '../utils/decisionAction';

const DEFAULT_PAGE_SIZE = 20;
// 第二段实时行情的最长等待：超过就保留第一段的收盘价兜底结果，不再弹回 loading。
const PORTFOLIO_REALTIME_REFRESH_TIMEOUT_MS = 3000;

// 内置券商回退列表的展示名走 i18n，避免接口不可用时回退到硬编码中文。
const buildFallbackBrokers = (text: PortfolioText): PortfolioImportBrokerItem[] => [
  { broker: 'huatai', aliases: [], displayName: text.brokerHuatai },
  { broker: 'citic', aliases: ['zhongxin'], displayName: text.brokerCitic },
  { broker: 'cmb', aliases: ['cmbchina', 'zhaoshang'], displayName: text.brokerCmb },
];

type AccountOption = 'all' | number;
type EventType = 'trade' | 'cash' | 'corporate';

type FlatPosition = PortfolioPositionItem & {
  accountId: number;
  accountName: string;
};

type PortfolioSignalLookup = {
  stockCode: string;
  market?: DecisionSignalMarket;
};

type PortfolioSignalLookupResult = {
  items: DecisionSignalItem[];
  error: string | null;
};

type PortfolioPageLanguage = 'zh' | 'en';

const PORTFOLIO_LIMITATION_LABELS: Record<string, Record<PortfolioPageLanguage, string>> = {
  realtime_quote_best_effort: {
    zh: '实时行情为尽力获取',
    en: 'Realtime quotes are best-effort',
  },
  fx_and_cost_basis_partial: {
    zh: '汇率与成本基础为部分口径',
    en: 'FX and cost basis are partial',
  },
  sector_and_risk_metrics_limited: {
    zh: '行业与风险指标覆盖有限',
    en: 'Sector and risk metrics are limited',
  },
};

type PendingDelete =
  | { eventType: 'trade'; id: number; message: string }
  | { eventType: 'cash'; id: number; message: string }
  | { eventType: 'corporate'; id: number; message: string };

type PendingAccountDelete = {
  accountId: number;
  accountName: string;
};

type FxRefreshContext = {
  viewKey: string;
  requestId: number;
};

// 列表类区域统一用「限高 + 内部滚动 + 表头钉住」：持仓行数和事件流水会随记账不断增长，
// 不限高会把下面的回撤 / 止损 / AI 风险信号一直往下顶，也让页面无法一眼扫完。
// bg-card 是不透明 token（与 .glass-card 同色），sticky 表头滚过数据行时不会透出内容。
function getSignalTime(item: DecisionSignalItem): number {
  return parseDecisionSignalDate(item.createdAt)?.getTime()
    ?? parseDecisionSignalDate(item.updatedAt)?.getTime()
    ?? 0;
}

function isNewerSignal(left: DecisionSignalItem | undefined, right: DecisionSignalItem): boolean {
  if (!left) return true;
  return getSignalTime(right) > getSignalTime(left);
}

function formatPortfolioLimitation(limitation: string, language: PortfolioPageLanguage): string {
  return PORTFOLIO_LIMITATION_LABELS[limitation]?.[language] ?? limitation;
}

const DECISION_SIGNAL_MARKETS = new Set<DecisionSignalMarket>(['cn', 'hk', 'us', 'jp', 'kr', 'tw']);
type PortfolioAccountMarket = 'cn' | 'hk' | 'us' | 'jp' | 'kr' | 'tw';

function toDecisionSignalMarket(value: string | null | undefined): DecisionSignalMarket | undefined {
  const normalized = String(value || '').toLowerCase();
  return DECISION_SIGNAL_MARKETS.has(normalized as DecisionSignalMarket)
    ? normalized as DecisionSignalMarket
    : undefined;
}

function toPositionSignalLookupKey(stockCode: string, market?: DecisionSignalMarket): string {
  return `${market || ''}:${normalizeStockCode(stockCode).toUpperCase()}`;
}

async function loadPortfolioSignalsForMarket(
  stockCodes: string[],
  market?: DecisionSignalMarket,
): Promise<PortfolioSignalLookupResult> {
  try {
    // 批量接口：一个市场一次请求，而不是每只持仓一次。
    const response = await decisionSignalsApi.getLatestBatch(stockCodes, {
      market,
      limit: 1,
    });
    return { items: response.items, error: null };
  } catch (err) {
    return { items: [], error: getParsedApiError(err).message };
  }
}

type PortfolioPageProps = {
  /**
   * 首屏渲染后是否再拉一次实时行情覆盖价格（两段式加载的第二段）。
   * 默认开启；测试里关掉可以只断言首屏那一次请求。
   */
  realtimeRefresh?: boolean;
};

const PortfolioPage: React.FC<PortfolioPageProps> = ({ realtimeRefresh = true }) => {
  const { language, t } = useUiLanguage();
  const text = PORTFOLIO_TEXT[language];
  const decisionActionLabels = useMemo(() => buildDecisionActionLabelMap(t), [t]);
  const { index: stockIndex } = useStockIndex();
  const getStockName = useCallback((symbol: string): string | undefined => {
    const item = stockIndex.find((s) =>
      areStockCodesEquivalent(symbol, s.displayCode) || areStockCodesEquivalent(symbol, s.canonicalCode),
    );
    return item?.nameZh;
  }, [stockIndex]);

  // Set page title
  useEffect(() => {
    document.title = text.documentTitle;
  }, [text.documentTitle]);

  const [accounts, setAccounts] = useState<PortfolioAccountItem[]>([]);
  const [selectedAccount, setSelectedAccount] = useState<AccountOption>(() => {
    const saved = window.localStorage.getItem('portfolio.selectedAccount');
    if (saved === 'all') return 'all';
    if (saved !== null) {
      const parsed = Number(saved);
      if (!Number.isNaN(parsed) && parsed >= 0) return parsed;
    }
    return 'all';
  });
  useEffect(() => {
    window.localStorage.setItem('portfolio.selectedAccount', String(selectedAccount));
  }, [selectedAccount]);
  const [showCreateAccount, setShowCreateAccount] = useState(false);
  const [accountCreating, setAccountCreating] = useState(false);
  const [accountCreateError, setAccountCreateError] = useState<string | null>(null);
  const [accountCreateSuccess, setAccountCreateSuccess] = useState<string | null>(null);
  const [accountForm, setAccountForm] = useState({
    name: '',
    broker: '',
    market: 'cn' as PortfolioAccountMarket,
    baseCurrency: 'CNY',
  });
  const [costMethod, setCostMethod] = useState<PortfolioCostMethod>('fifo');
  const [snapshot, setSnapshot] = useState<PortfolioSnapshotResponse | null>(null);
  const [risk, setRisk] = useState<PortfolioRiskResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  // 第二段（实时行情）在跑的标记：列表已经可交互，只多一个轻提示，不阻塞页面。
  const [isRealtimeRefreshing, setIsRealtimeRefreshing] = useState(false);
  const [fxRefreshing, setFxRefreshing] = useState(false);
  const [fxRefreshFeedback, setFxRefreshFeedback] = useState<FxRefreshFeedback | null>(null);
  // 刷新结果用全局 toast 呈现，不占卡片高度；自动消失 + 手动关闭由 AutoDismissToast 负责。
  const dismissFxRefreshFeedback = useCallback(() => {
    setFxRefreshFeedback(null);
  }, []);
  const showFxRefreshFeedback = useCallback((feedback: FxRefreshFeedback) => {
    setFxRefreshFeedback(feedback);
  }, []);
  const [error, setError] = useState<ParsedApiError | null>(null);
  const [riskWarning, setRiskWarning] = useState<string | null>(null);
  const [writeWarning, setWriteWarning] = useState<string | null>(null);
  const [portfolioSignals, setPortfolioSignals] = useState<DecisionSignalItem[]>([]);
  const [portfolioSignalsLoading, setPortfolioSignalsLoading] = useState(false);
  const [portfolioSignalsWarning, setPortfolioSignalsWarning] = useState<string | null>(null);
  const [portfolioSignalsRefreshKey, setPortfolioSignalsRefreshKey] = useState(0);
  const portfolioSignalsRequestRef = useRef(0);
  // 快照/风险与事件列表的并发守卫：账户/成本法或事件筛选快速切换时，
  // 只让最新一次请求生效，避免慢响应覆盖新数据或提前清除加载态。
  const snapshotRequestRef = useRef(0);
  const eventsRequestRef = useRef(0);
  // 按行 key 记录在途的分析提交：单值会在提交第二行时把第一行的「提交中」清掉，
  // 第一行的按钮重新可点，用户会重复提交同一个持仓的分析。
  const [positionAnalysisLoadingKeys, setPositionAnalysisLoadingKeys] = useState<Record<string, true>>({});
  // 三个录入表单各自「正在提交」的状态：手动录入不带 trade_uid，后端没有去重键可用，
  // 双击提交（或在选股输入框里连按回车）会把同一笔记录写两遍，所以必须由前端锁住按钮。
  const [tradeSubmitting, setTradeSubmitting] = useState(false);
  const [cashSubmitting, setCashSubmitting] = useState(false);
  const [corporateSubmitting, setCorporateSubmitting] = useState(false);
  const [positionAnalysisMessage, setPositionAnalysisMessage] = useState<string | null>(null);
  // 持仓表格排序 + 只看亏损筛选。
  const [positionSort, setPositionSort] = useState<{ key: string; dir: 'asc' | 'desc' }>({
    key: 'marketValueBase',
    dir: 'desc',
  });
  const [onlyLoss, setOnlyLoss] = useState(false);
  // 集中度下钻：点击个股集中度的某个标的，过滤持仓表格。
  const [positionSymbolFilter, setPositionSymbolFilter] = useState<string | null>(null);
  const [liveQuotesLoading, setLiveQuotesLoading] = useState(false);
  // 持仓详情抽屉：点击持仓代码打开。
  const [positionDetailRow, setPositionDetailRow] = useState<FlatPosition | null>(null);
  const [priceHistory, setPriceHistory] = useState<{ date: string; close: number }[]>([]);
  const [priceHistoryLoading, setPriceHistoryLoading] = useState(false);

  const [brokers, setBrokers] = useState<PortfolioImportBrokerItem[]>([]);
  const [selectedBroker, setSelectedBroker] = useState('huatai');
  const [csvFile, setCsvFile] = useState<File | null>(null);
  const [csvDryRun, setCsvDryRun] = useState(true);
  const [csvParsing, setCsvParsing] = useState(false);
  const [csvCommitting, setCsvCommitting] = useState(false);
  const [csvParseResult, setCsvParseResult] = useState<PortfolioImportParseResponse | null>(null);
  const [csvCommitResult, setCsvCommitResult] = useState<PortfolioImportCommitResponse | null>(null);
  const [brokerLoadWarning, setBrokerLoadWarning] = useState<string | null>(null);

  const [eventType, setEventType] = useState<EventType>('trade');
  const [eventDateFrom, setEventDateFrom] = useState('');
  const [eventDateTo, setEventDateTo] = useState('');
  const [eventSymbol, setEventSymbol] = useState('');
  const [eventSide, setEventSide] = useState<'' | PortfolioSide>('');
  const [eventDirection, setEventDirection] = useState<'' | PortfolioCashDirection>('');
  const [eventActionType, setEventActionType] = useState<'' | PortfolioCorporateActionType>('');
  const [eventPage, setEventPage] = useState(1);
  const [eventTotal, setEventTotal] = useState(0);
  const [eventLoading, setEventLoading] = useState(false);
  const [tradeEvents, setTradeEvents] = useState<PortfolioTradeListItem[]>([]);
  const [cashEvents, setCashEvents] = useState<PortfolioCashLedgerListItem[]>([]);
  const [corporateEvents, setCorporateEvents] = useState<PortfolioCorporateActionListItem[]>([]);
  const [pendingDelete, setPendingDelete] = useState<PendingDelete | null>(null);
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [pendingAccountDelete, setPendingAccountDelete] = useState<PendingAccountDelete | null>(null);
  const [accountDeleteLoading, setAccountDeleteLoading] = useState(false);
  const [tradeModalOpen, setTradeModalOpen] = useState(false);
  const [cashModalOpen, setCashModalOpen] = useState(false);
  const [corpModalOpen, setCorpModalOpen] = useState(false);
  const [csvModalOpen, setCsvModalOpen] = useState(false);
  const [eventDialogOpen, setEventDialogOpen] = useState(false);
  const tradeFormRef = useRef<HTMLFormElement>(null);

  const [tradeForm, setTradeForm] = useState({
    symbol: '',
    tradeDate: getTodayIso(),
    side: 'buy' as PortfolioSide,
    quantity: '',
    price: '',
    fee: '',
    tax: '',
    tradeUid: '',
    note: '',
  });
  const [cashForm, setCashForm] = useState({
    eventDate: getTodayIso(),
    direction: 'in' as PortfolioCashDirection,
    amount: '',
    currency: '',
    note: '',
  });
  const [corpForm, setCorpForm] = useState({
    symbol: '',
    effectiveDate: getTodayIso(),
    actionType: 'cash_dividend' as PortfolioCorporateActionType,
    cashDividendPerShare: '',
    splitRatio: '',
    note: '',
  });

  const queryAccountId = selectedAccount === 'all' ? undefined : selectedAccount;
  const refreshViewKey = `${selectedAccount === 'all' ? 'all' : `account:${selectedAccount}`}:cost:${costMethod}`;
  const refreshContextRef = useRef<FxRefreshContext>({ viewKey: refreshViewKey, requestId: 0 });
  const hasAccounts = accounts.length > 0;
  const writableAccount = selectedAccount === 'all' ? undefined : accounts.find((item) => item.id === selectedAccount);
  const writableAccountId = writableAccount?.id;
  const writeBlocked = !writableAccountId;
  const canDeleteSelectedAccount = Boolean(writableAccountId) && !isLoading && !fxRefreshing && !accountDeleteLoading;
  const accountNameOf = (accountId: number): string => accounts.find((a) => a.id === accountId)?.name ?? '';
  const totalEventPages = Math.max(1, Math.ceil(eventTotal / DEFAULT_PAGE_SIZE));
  const currentEventCount = eventType === 'trade'
    ? tradeEvents.length
    : eventType === 'cash'
      ? cashEvents.length
      : corporateEvents.length;

  const isActiveRefreshContext = (requestedViewKey: string, requestedRequestId: number) => {
    return (
      refreshContextRef.current.viewKey === requestedViewKey
      && refreshContextRef.current.requestId === requestedRequestId
    );
  };

  const loadAccounts = useCallback(async () => {
    try {
      const response = await portfolioApi.getAccounts(false);
      const items = response.accounts || [];
      setAccounts(items);
      setSelectedAccount((prev) => {
        if (items.length === 0) return 'all';
        if (prev !== 'all' && !items.some((item) => item.id === prev)) return items[0].id;
        return prev;
      });
      if (items.length === 0) setShowCreateAccount(true);
    } catch (err) {
      setError(getParsedApiError(err));
    }
  }, []);

  const loadBrokers = useCallback(async () => {
    try {
      const response = await portfolioApi.listImportBrokers();
      const brokerItems = response.brokers || [];
      if (brokerItems.length === 0) {
        setBrokers(buildFallbackBrokers(text));
        setBrokerLoadWarning(text.brokerFallbackEmpty);
        if (!buildFallbackBrokers(text).some((item) => item.broker === selectedBroker)) {
          setSelectedBroker(buildFallbackBrokers(text)[0].broker);
        }
        return;
      }
      setBrokers(brokerItems);
      setBrokerLoadWarning(null);
      if (!brokerItems.some((item) => item.broker === selectedBroker)) {
        setSelectedBroker(brokerItems[0].broker);
      }
    } catch {
      setBrokers(buildFallbackBrokers(text));
      setBrokerLoadWarning(text.brokerFallbackUnavailable);
      if (!buildFallbackBrokers(text).some((item) => item.broker === selectedBroker)) {
        setSelectedBroker(buildFallbackBrokers(text)[0].broker);
      }
    }
  }, [selectedBroker, text]);

  // 两段式加载：先用本地收盘价兜底把列表和风险卡渲染出来（不碰外部行情源，通常几十毫秒），
  // 再在后台拉实时行情覆盖价格。旧实现等 snapshot + risk 两个带实时行情的请求都返回才结束
  // loading，行情源慢或被限流时首屏会被拖到 3-5s 甚至更久（报价失败时更久）。
  // 代价是价格会从收盘价“跳”到实时价，所以第二段在跑时用一个轻提示（text.realtimeRefreshingHint）说明。
  const loadSnapshotAndRisk = useCallback(async () => {
    const requestId = snapshotRequestRef.current + 1;
    snapshotRequestRef.current = requestId;
    const isCurrentRequest = () => snapshotRequestRef.current === requestId;
    setIsLoading(true);
    setIsRealtimeRefreshing(false);
    setRiskWarning(null);

    const applySnapshot = (snapshotResult: PromiseSettledResult<PortfolioSnapshotResponse>) => {
      if (!isCurrentRequest()) {
        return;
      }
      if (snapshotResult.status === 'fulfilled') {
        setSnapshot(snapshotResult.value);
        setError(null);
      } else {
        setSnapshot(null);
        setRisk(null);
        setError(getParsedApiError(snapshotResult.reason));
      }
      // 列表是首屏的主角：快照一到就结束 loading，风险卡晚到不影响交互。
      setIsLoading(false);
    };

    const applyRisk = (riskResult: PromiseSettledResult<PortfolioRiskResponse>) => {
      if (!isCurrentRequest()) {
        return;
      }
      if (riskResult.status === 'fulfilled') {
        setRisk(riskResult.value);
      } else {
        setRisk(null);
        const parsed = getParsedApiError(riskResult.reason);
        setRiskWarning(parsed.message || text.riskDegradedMessage);
      }
    };

    const fetchPair = (includeRealtime: boolean) => Promise.allSettled([
      portfolioApi.getSnapshot({
        accountId: queryAccountId,
        costMethod,
        includeRealtime,
      }),
      portfolioApi.getRisk({
        accountId: queryAccountId,
        costMethod,
        includeRealtime,
      }),
    ] as const);

    // 第一段：快照与风险各自到达即各自落地（不等另一个人）。此前等两者都返回才应用，
    // 风险接口慢（板块查询 / 风险快照重建）时列表也被一起卡住。
    const settle = <T,>(promise: Promise<T>): Promise<PromiseSettledResult<T>> => promise.then(
      (value) => ({ status: 'fulfilled', value } as const),
      (reason) => ({ status: 'rejected', reason } as const),
    );
    const [snapshotResult] = await Promise.all([
      settle(portfolioApi.getSnapshot({
        accountId: queryAccountId,
        costMethod,
        includeRealtime: false,
      })).then((result) => {
        applySnapshot(result);
        return result;
      }),
      settle(portfolioApi.getRisk({
        accountId: queryAccountId,
        costMethod,
        includeRealtime: false,
      })).then((result) => {
        applyRisk(result);
        return result;
      }),
    ]);
    void snapshotResult;

    // 第二段：后台复用实时行情。失败就保留兜底价（不提示错误），超时也不阻塞任何交互。
    if (!realtimeRefresh || !isCurrentRequest()) {
      return;
    }
    setIsRealtimeRefreshing(true);
    try {
      const raced = await Promise.race([
        fetchPair(true),
        new Promise<null>((resolve) => {
          window.setTimeout(() => resolve(null), PORTFOLIO_REALTIME_REFRESH_TIMEOUT_MS);
        }),
      ]);
      if (!isCurrentRequest() || raced === null) {
        return;
      }
      // 第二段只做「升级」：实时行情失败不能让已经渲染出的收盘价结果回退成错误态。
      if (raced[0].status === 'fulfilled') {
        setSnapshot(raced[0].value);
        setError(null);
      }
      if (raced[1].status === 'fulfilled') {
        setRisk(raced[1].value);
      }
    } finally {
      if (isCurrentRequest()) {
        setIsRealtimeRefreshing(false);
      }
    }
  }, [queryAccountId, costMethod, realtimeRefresh, text.riskDegradedMessage]);

  const loadEventsPage = useCallback(async (page: number) => {
    const requestId = eventsRequestRef.current + 1;
    eventsRequestRef.current = requestId;
    const isCurrentRequest = () => eventsRequestRef.current === requestId;
    setEventLoading(true);
    try {
      if (eventType === 'trade') {
        const response = await portfolioApi.listTrades({
          accountId: queryAccountId,
          dateFrom: eventDateFrom || undefined,
          dateTo: eventDateTo || undefined,
          symbol: eventSymbol || undefined,
          side: eventSide || undefined,
          page,
          pageSize: DEFAULT_PAGE_SIZE,
        });
        if (!isCurrentRequest()) {
          return;
        }
        setTradeEvents(response.items || []);
        setEventTotal(response.total || 0);
      } else if (eventType === 'cash') {
        const response = await portfolioApi.listCashLedger({
          accountId: queryAccountId,
          dateFrom: eventDateFrom || undefined,
          dateTo: eventDateTo || undefined,
          direction: eventDirection || undefined,
          page,
          pageSize: DEFAULT_PAGE_SIZE,
        });
        if (!isCurrentRequest()) {
          return;
        }
        setCashEvents(response.items || []);
        setEventTotal(response.total || 0);
      } else {
        const response = await portfolioApi.listCorporateActions({
          accountId: queryAccountId,
          dateFrom: eventDateFrom || undefined,
          dateTo: eventDateTo || undefined,
          symbol: eventSymbol || undefined,
          actionType: eventActionType || undefined,
          page,
          pageSize: DEFAULT_PAGE_SIZE,
        });
        if (!isCurrentRequest()) {
          return;
        }
        setCorporateEvents(response.items || []);
        setEventTotal(response.total || 0);
      }
    } catch (err) {
      if (!isCurrentRequest()) {
        return;
      }
      setError(getParsedApiError(err));
    } finally {
      if (isCurrentRequest()) {
        setEventLoading(false);
      }
    }
  }, [
    eventActionType,
    eventDateFrom,
    eventDateTo,
    eventDirection,
    eventSide,
    eventSymbol,
    eventType,
    queryAccountId,
  ]);

  const loadEvents = useCallback(async () => {
    await loadEventsPage(eventPage);
  }, [eventPage, loadEventsPage]);

  // 写操作后刷新：快照/风险必刷；事件流水只在弹窗打开时才有意义，关着就不请求。
  const refreshPortfolioData = useCallback(async (page = eventPage) => {
    const tasks: Array<Promise<unknown>> = [loadSnapshotAndRisk()];
    if (eventDialogOpen) {
      tasks.push(loadEventsPage(page));
    }
    await Promise.all(tasks);
  }, [eventDialogOpen, eventPage, loadEventsPage, loadSnapshotAndRisk]);

  useEffect(() => {
    void loadAccounts();
    void loadBrokers();
  }, [loadAccounts, loadBrokers]);

  useEffect(() => {
    void loadSnapshotAndRisk();
  }, [loadSnapshotAndRisk]);

  // 事件流水只在「事件记录」弹窗里可见，挂载时不再预取：首屏少一次请求，
  // 打开弹窗（以及弹窗内的筛选/翻页变化）时才加载。
  useEffect(() => {
    if (!eventDialogOpen) {
      return;
    }
    void loadEvents();
  }, [eventDialogOpen, loadEvents]);

  // 卸载时作废在途的快照/事件请求，与组合信号 loader 的 cleanup 同一守卫思路。
  useEffect(() => {
    return () => {
      snapshotRequestRef.current += 1;
      eventsRequestRef.current += 1;
    };
  }, []);

  useEffect(() => {
    refreshContextRef.current = {
      viewKey: refreshViewKey,
      requestId: refreshContextRef.current.requestId + 1,
    };
    setFxRefreshing(false);
    dismissFxRefreshFeedback();
  }, [refreshViewKey, dismissFxRefreshFeedback]);

  useEffect(() => {
    setEventPage(1);
  }, [eventType, queryAccountId, eventDateFrom, eventDateTo, eventSymbol, eventSide, eventDirection, eventActionType]);

  useEffect(() => {
    if (!writeBlocked) {
      setWriteWarning(null);
    }
  }, [writeBlocked]);

  const positionRows: FlatPosition[] = useMemo(() => {
    if (!snapshot) return [];
    const rows: FlatPosition[] = [];
    for (const account of snapshot.accounts || []) {
      for (const position of account.positions || []) {
        rows.push({
          ...position,
          accountId: account.accountId,
          accountName: account.accountName,
        });
      }
    }
    rows.sort((a, b) => Number(b.marketValueBase || 0) - Number(a.marketValueBase || 0));
    return rows;
  }, [snapshot]);

  // 展示用：先按「只看亏损 / 集中度下钻标的」筛选，再按当前排序列排序（默认市值降序）。
  const displayPositionRows: FlatPosition[] = useMemo(() => {
    let filtered = onlyLoss
      ? positionRows.filter((row) => Number(row.unrealizedPnlBase || 0) < 0)
      : positionRows;
    if (positionSymbolFilter) {
      filtered = filtered.filter((row) => areStockCodesEquivalent(row.symbol, positionSymbolFilter));
    }
    const dir = positionSort.dir === 'asc' ? 1 : -1;
    return [...filtered].sort((a, b) => {
      const av = (a as unknown as Record<string, unknown>)[positionSort.key];
      const bv = (b as unknown as Record<string, unknown>)[positionSort.key];
      const cmp = typeof av === 'string'
        ? String(av).localeCompare(String(bv))
        : Number(av) - Number(bv);
      return Number.isNaN(cmp) ? 0 : cmp * dir;
    });
  }, [onlyLoss, positionRows, positionSort, positionSymbolFilter]);

  const handlePositionSort = useCallback((key: string) => {
    setPositionSort((prev) => (
      prev.key === key
        ? { key, dir: prev.dir === 'asc' ? 'desc' : 'asc' }
        : { key, dir: key === 'symbol' ? 'asc' : 'desc' }
    ));
  }, []);

  // 排序状态挂在 <th> 的 aria-sort 上（读屏靠它判断当前排序方向），按钮只负责触发。
  const sortAriaProps = (key: string) => {
    if (positionSort.key !== key) {
      return {};
    }
    return { 'aria-sort': positionSort.dir === 'asc' ? 'ascending' as const : 'descending' as const };
  };

  const sortHeader = (label: string, key: string) => {
    const active = positionSort.key === key;
    return (
      <button
        type="button"
        onClick={() => handlePositionSort(key)}
        className="group inline-flex items-center gap-1 transition-colors hover:text-foreground focus:outline-none"
        aria-label={formatUiText(text.sortByLabel, { label })}
      >
        {/* 前置箭头：静止时不占布局宽度，保证右对齐数值列的表头与数值右缘对齐；
            hover / 排序激活时才显示，且不会把标题向左推。 */}
        {active ? (
          positionSort.dir === 'asc'
            ? <ArrowUp className="h-3 w-3" aria-hidden="true" />
            : <ArrowDown className="h-3 w-3" aria-hidden="true" />
        ) : (
          <ArrowUp className="hidden h-3 w-3 group-hover:inline" aria-hidden="true" />
        )}
        {label}
      </button>
    );
  };

  const handleExportPositions = () => {
    const header = [text.account, text.code, text.name, text.quantity, text.avgCost, text.lastPrice, text.marketValue, text.unrealizedPnl, text.returnPct];
    const rows = displayPositionRows.map((row) => [
      row.accountName,
      row.symbol,
      getStockName(row.symbol) || '',
      row.quantity,
      row.avgCost,
      row.lastPrice,
      row.marketValueBase,
      row.unrealizedPnlBase,
      row.unrealizedPnlPct ?? '',
    ]);
    const csv = [header, ...rows]
      .map((line) => line.map((v) => `"${String(v ?? '').replace(/"/g, '""')}"`).join(','))
      .join('\n');
    const blob = new Blob([`\uFEFF${csv}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = `positions-${getTodayIso()}.csv`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleConcentrationItemClick = useCallback((symbol: string) => {
    setPositionSymbolFilter(symbol);
  }, []);
  const clearPositionSymbolFilter = useCallback(() => setPositionSymbolFilter(null), []);

  // 手动刷新行情：用实时价重取快照（与默认的历史收盘估值区分）。
  const handleRefreshLiveQuotes = async () => {
    if (liveQuotesLoading) return;
    setLiveQuotesLoading(true);
    setError(null);
    try {
      const snap = await portfolioApi.getSnapshot({
        accountId: queryAccountId,
        costMethod,
        includeRealtime: true,
      });
      setSnapshot(snap);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setLiveQuotesLoading(false);
    }
  };

  // 抽屉打开时拉取该股近 20 天收盘价，画价格趋势；冷启动后端返回 refreshing，
  // 这里后台线程填充缓存后轮询取到数据即可（首次不阻塞请求）。
  useEffect(() => {
    let active = true;
    let attempts = 0;
    const maxAttempts = 12; // 后台拉取慢（~12-20s），给足 30s 轮询窗口
    if (!positionDetailRow || isFundSymbol(positionDetailRow.symbol)) {
      // 场外基金无股票收盘价序列（按净值估值），不拉价格历史
      setPriceHistory([]);
      return () => { active = false; };
    }
    setPriceHistoryLoading(true);
    setPriceHistory([]);
    const poll = async () => {
      if (!active) return;
      try {
        const data = await portfolioApi.getPositionPriceHistory(positionDetailRow.symbol);
        if (!active) return;
        if (data.items.length > 0) {
          setPriceHistory(data.items);
          setPriceHistoryLoading(false);
          return;
        }
        if (data.refreshing && attempts < maxAttempts) {
          attempts += 1;
          window.setTimeout(poll, 2500);
          return;
        }
      } catch {
        // ignore
      }
      if (active) setPriceHistoryLoading(false);
    };
    void poll();
    return () => { active = false; };
  }, [positionDetailRow]);

  const snapshotMatchesAccountScope = useMemo(() => {
    if (!snapshot) return false;
    const snapshotAccountIds = new Set((snapshot.accounts || []).map((account) => account.accountId));
    if (queryAccountId !== undefined) {
      return snapshotAccountIds.size === 1 && snapshotAccountIds.has(queryAccountId);
    }
    return accounts.length === 0 || Number(snapshot.accountCount || 0) === accounts.length;
  }, [accounts.length, queryAccountId, snapshot]);

  const positionSignalLookups = useMemo(() => {
    const lookups = new Map<string, PortfolioSignalLookup>();
    for (const row of positionRows) {
      const stockCode = String(row.symbol || '').trim();
      if (!stockCode) continue;
      const market = toDecisionSignalMarket(row.market);
      const key = toPositionSignalLookupKey(stockCode, market);
      if (!lookups.has(key)) {
        lookups.set(key, { stockCode, market });
      }
    }
    return Array.from(lookups.values());
  }, [positionRows]);

  // 只关心「要查哪些标的」本身：两段式加载会用实时价重写一次快照对象，
  // positionRows/positionSignalLookups 的引用随之变化，直接把它们放进依赖会让
  // 同一批代码被查两遍（多一次批量请求）。用排序后的签名做依赖，内容不变就不重查。
  const positionSignalLookupSignature = useMemo(
    () => positionSignalLookups.map((lookup) => `${lookup.market || ''}:${lookup.stockCode}`).sort().join('|'),
    [positionSignalLookups],
  );
  const positionSignalLookupsRef = useRef(positionSignalLookups);
  positionSignalLookupsRef.current = positionSignalLookups;

  useEffect(() => {
    const requestId = portfolioSignalsRequestRef.current + 1;
    portfolioSignalsRequestRef.current = requestId;

    const lookups = positionSignalLookupsRef.current;
    if (lookups.length === 0 || !snapshotMatchesAccountScope) {
      setPortfolioSignals([]);
      setPortfolioSignalsWarning(null);
      setPortfolioSignalsLoading(false);
      return;
    }

    const isActiveRequest = () => portfolioSignalsRequestRef.current === requestId;

    const loadPortfolioSignals = async () => {
      setPortfolioSignalsLoading(true);
      setPortfolioSignalsWarning(null);
      // 按 market 分组：批量接口只接受单个 market 过滤，混合持仓最多 3 次请求
      // （cn/hk/us），比每只持仓一次（N 次）稳定很多。
      const codesByMarket = new Map<DecisionSignalMarket | undefined, string[]>();
      for (const lookup of lookups) {
        const bucket = codesByMarket.get(lookup.market) ?? [];
        bucket.push(lookup.stockCode);
        codesByMarket.set(lookup.market, bucket);
      }
      const results = await Promise.all(
        Array.from(codesByMarket.entries()).map(([market, codes]) =>
          loadPortfolioSignalsForMarket(codes, market),
        ),
      );
      if (!isActiveRequest()) return;
      const collected = results.flatMap((result) => result.items);
      const failures = results.flatMap((result) => (result.error ? [result.error] : []));
      setPortfolioSignals(collected);
      setPortfolioSignalsWarning(
        failures.length > 0
          ? (
              collected.length > 0
                ? formatUiText(t('decisionSignals.portfolioPartialWarning'), { message: failures[0] })
                : failures[0]
            )
          : null,
      );
      if (isActiveRequest()) {
        setPortfolioSignalsLoading(false);
      }
    };

    void loadPortfolioSignals();

    return () => {
      portfolioSignalsRequestRef.current += 1;
    };
  }, [portfolioSignalsRefreshKey, positionSignalLookupSignature, snapshotMatchesAccountScope, t]);

  const signalByPositionKey = useMemo(() => {
    const mapped = new Map<string, DecisionSignalItem>();
    for (const row of positionRows) {
      const rowMarket = String(row.market || '').toLowerCase();
      for (const signal of portfolioSignals) {
        const signalMarket = String(signal.market || '').toLowerCase();
        if (rowMarket && signalMarket && rowMarket !== signalMarket) {
          continue;
        }
        if (!areStockCodesEquivalent(row.symbol, signal.stockCode)) {
          continue;
        }
        const key = `${row.accountId}-${row.symbol}-${row.market}`;
        const existing = mapped.get(key);
        if (isNewerSignal(existing, signal)) {
          mapped.set(key, signal);
        }
      }
    }
    return mapped;
  }, [portfolioSignals, positionRows]);

  const handleAnalyzePosition = async (row: FlatPosition) => {
    if (isFundSymbol(row.symbol)) return;
    const key = `${row.accountId}-${row.symbol}-${row.market}`;
    setPositionAnalysisLoadingKeys((previous) => ({ ...previous, [key]: true }));
    setPositionAnalysisMessage(null);
    setError(null);
    try {
      const task = await portfolioApi.analyzePosition(row.symbol, {
        accountId: row.accountId,
        analysisPhase: 'auto',
        force: false,
      });
      setPositionAnalysisMessage(formatUiText(text.analysisSubmitted, { symbol: row.symbol, taskId: task.taskId }));
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setPositionAnalysisLoadingKeys((previous) => {
        if (!(key in previous)) {
          return previous;
        }
        const next = { ...previous };
        delete next[key];
        return next;
      });
    }
  };

  const handleFocusPosition = (row: FlatPosition) => {
    // Trade is the primary event type that carries a symbol; cash has no symbol
    // attribution. Keep the current account scope (queryAccountId) intact.
    setEventType('trade');
    setEventSymbol(row.symbol);
    setEventDialogOpen(true);
  };

  const sectorPieData = useMemo(() => {
    const sectors = risk?.sectorConcentration?.topSectors || [];
    return sectors
      .slice(0, 6)
      .map((item) => ({
        name: item.sector,
        value: Number(item.weightPct || 0),
      }))
      .filter((item) => item.value > 0);
  }, [risk]);

  const positionFallbackPieData = useMemo(() => {
    if (!risk?.concentration?.topPositions?.length) {
      return [];
    }
    return risk.concentration.topPositions
      .slice(0, 6)
      .map((item) => ({
        name: item.symbol,
        value: Number(item.weightPct || 0),
      }))
      .filter((item) => item.value > 0);
  }, [risk]);

  const hasSectorData = sectorPieData.length > 0;
  const hasPositionData = positionFallbackPieData.length > 0;
  const concentrationPieData = hasSectorData ? sectorPieData : positionFallbackPieData;
  // 三态：有行业数据 / 无非零行业但有个股集中度（回退）/ 两者皆空。
  const concentrationMode = hasSectorData ? 'sector' : hasPositionData ? 'position' : 'none';

  // 行业覆盖：已分类占比 + 未分类/失败/跳过明细，说明「行业数据暂不可用」的成因。
  // skipped 是后端因板块源冷却或单次请求预算而未真正发起查询的持仓数，已经计入
  // unclassified，单独展示才能区分「查了没结果」和「根本没查」。
  const sectorCoverageInfo = useMemo(() => {
    const coverage = risk?.sectorConcentration?.coverage;
    if (!coverage) return null;
    const classified = coverage.classifiedCount ?? 0;
    const unclassified = coverage.unclassifiedCount ?? 0;
    const failed = coverage.failedCount ?? 0;
    const skipped = coverage.skippedCount ?? 0;
    const total = classified + unclassified + failed;
    const pct = total > 0 ? Math.round((classified / total) * 100) : 0;
    return { pct, classified, unclassified, failed, skipped };
  }, [risk?.sectorConcentration?.coverage]);

  // 行内风险提示：集中度告警标的 / 止损接近或触发 / 价格过期。
  const concentrationAlertSymbols = useMemo(() => new Set(
    (risk?.concentration?.topPositions || []).filter((p) => p.isAlert).map((p) => p.symbol),
  ), [risk?.concentration?.topPositions]);
  const stopLossByPositionKey = useMemo(() => {
    const map = new Map<string, { isTriggered: boolean; lossPct: number }>();
    for (const item of risk?.stopLoss?.items || []) {
      map.set(`${item.accountId}-${item.symbol}`, { isTriggered: item.isTriggered, lossPct: item.lossPct });
    }
    return map;
  }, [risk?.stopLoss?.items]);

  const handleTradeStockSelect = async (code: string) => {
    // Prefill the symbol; then best-effort fetch the current price as a default (user can edit).
    setTradeForm((prev) => ({ ...prev, symbol: code, price: '' }));
    try {
      const quote = await stocksApi.getQuote(code);
      if (quote.currentPrice > 0) {
        setTradeForm((prev) =>
          prev.symbol === code ? { ...prev, price: String(quote.currentPrice) } : prev,
        );
      }
    } catch {
      // Price lookup is best-effort; leave price blank for manual entry.
    }
  };

  const handleTradeSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!writableAccountId) {
      setWriteWarning(text.writeBlockedSelectAccount);
      return;
    }
    if (tradeSubmitting) {
      return;
    }
    setTradeSubmitting(true);
    try {
      setWriteWarning(null);
      await portfolioApi.createTrade({
        accountId: writableAccountId,
        symbol: tradeForm.symbol,
        tradeDate: tradeForm.tradeDate,
        side: tradeForm.side,
        quantity: Number(tradeForm.quantity),
        price: Number(tradeForm.price),
        fee: Number(tradeForm.fee || 0),
        tax: Number(tradeForm.tax || 0),
        tradeUid: tradeForm.tradeUid || undefined,
        note: tradeForm.note || undefined,
      });
      setTradeForm((prev) => ({ ...prev, symbol: '', tradeUid: '', note: '' }));
      setTradeModalOpen(false);
      void refreshPortfolioData();
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setTradeSubmitting(false);
    }
  };

  const handleCashSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!writableAccountId) {
      setWriteWarning(text.writeBlockedSelectAccount);
      return;
    }
    if (cashSubmitting) {
      return;
    }
    setCashSubmitting(true);
    try {
      setWriteWarning(null);
      await portfolioApi.createCashLedger({
        accountId: writableAccountId,
        eventDate: cashForm.eventDate,
        direction: cashForm.direction,
        amount: Number(cashForm.amount),
        currency: cashForm.currency || undefined,
        note: cashForm.note || undefined,
      });
      setCashForm((prev) => ({ ...prev, note: '' }));
      setCashModalOpen(false);
      void refreshPortfolioData();
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setCashSubmitting(false);
    }
  };

  const handleCorporateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!writableAccountId) {
      setWriteWarning(text.writeBlockedSelectAccount);
      return;
    }
    if (corporateSubmitting) {
      return;
    }
    setCorporateSubmitting(true);
    try {
      setWriteWarning(null);
      await portfolioApi.createCorporateAction({
        accountId: writableAccountId,
        symbol: corpForm.symbol,
        effectiveDate: corpForm.effectiveDate,
        actionType: corpForm.actionType,
        cashDividendPerShare: corpForm.cashDividendPerShare ? Number(corpForm.cashDividendPerShare) : undefined,
        splitRatio: corpForm.splitRatio ? Number(corpForm.splitRatio) : undefined,
        note: corpForm.note || undefined,
      });
      setCorpForm((prev) => ({ ...prev, symbol: '', note: '' }));
      setCorpModalOpen(false);
      void refreshPortfolioData();
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setCorporateSubmitting(false);
    }
  };

  const handleParseCsv = async () => {
    if (!csvFile) return;
    try {
      setCsvParsing(true);
      const parsed = await portfolioApi.parseCsvImport(selectedBroker, csvFile);
      setCsvParseResult(parsed);
      setCsvCommitResult(null);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setCsvParsing(false);
    }
  };

  const handleCommitCsv = async () => {
    if (!csvFile) return;
    if (!writableAccountId) {
      setWriteWarning(text.writeBlockedSelectAccount);
      return;
    }
    try {
      setWriteWarning(null);
      setCsvCommitting(true);
      const committed = await portfolioApi.commitCsvImport(writableAccountId, selectedBroker, csvFile, csvDryRun);
      setCsvCommitResult(committed);
      if (!csvDryRun) {
        await refreshPortfolioData();
      }
      setCsvModalOpen(false);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setCsvCommitting(false);
    }
  };

  const openDeleteDialog = (item: PendingDelete) => {
    setPendingDelete(item);
  };

  const openAccountDeleteDialog = () => {
    if (!writableAccount) {
      setWriteWarning(text.deleteAccountNeedAccount);
      return;
    }
    setPendingAccountDelete({
      accountId: writableAccount.id,
      accountName: writableAccount.name,
    });
  };

  const handleConfirmAccountDelete = async () => {
    if (!pendingAccountDelete || accountDeleteLoading) return;

    try {
      setAccountDeleteLoading(true);
      setWriteWarning(null);
      await portfolioApi.deleteAccount(pendingAccountDelete.accountId);
      const nextAccount = accounts.find((item) => item.id !== pendingAccountDelete.accountId);
      setSelectedAccount(nextAccount?.id ?? 'all');
      setPendingAccountDelete(null);
      setShowCreateAccount(!nextAccount);
      await loadAccounts();
      setEventPage(1);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setAccountDeleteLoading(false);
    }
  };

  const handleConfirmDelete = async () => {
    if (!pendingDelete || deleteLoading) return;

    const nextPage = currentEventCount === 1 && eventPage > 1 ? eventPage - 1 : eventPage;
    try {
      setDeleteLoading(true);
      setWriteWarning(null);
      if (pendingDelete.eventType === 'trade') {
        await portfolioApi.deleteTrade(pendingDelete.id);
      } else if (pendingDelete.eventType === 'cash') {
        await portfolioApi.deleteCashLedger(pendingDelete.id);
      } else {
        await portfolioApi.deleteCorporateAction(pendingDelete.id);
      }
      setPendingDelete(null);
      if (nextPage !== eventPage) {
        setEventPage(nextPage);
      }
      await refreshPortfolioData(nextPage);
    } catch (err) {
      setError(getParsedApiError(err));
    } finally {
      setDeleteLoading(false);
    }
  };

  const handleCreateAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    const name = accountForm.name.trim();
    if (!name) {
      setAccountCreateError(text.accountNameRequired);
      setAccountCreateSuccess(null);
      return;
    }
    try {
      setAccountCreating(true);
      setAccountCreateError(null);
      setAccountCreateSuccess(null);
      const created = await portfolioApi.createAccount({
        name,
        broker: accountForm.broker.trim() || undefined,
        market: accountForm.market,
        baseCurrency: accountForm.baseCurrency.trim() || 'CNY',
      });
      await loadAccounts();
      setSelectedAccount(created.id);
      setShowCreateAccount(false);
      setWriteWarning(null);
      setAccountForm({
        name: '',
        broker: '',
        market: accountForm.market,
        baseCurrency: accountForm.baseCurrency,
      });
      setAccountCreateSuccess(text.accountCreated);
    } catch (err) {
      const parsed = getParsedApiError(err);
      setAccountCreateError(parsed.message || text.accountCreateFailedGeneric);
      setAccountCreateSuccess(null);
    } finally {
      setAccountCreating(false);
    }
  };

  const handleRefresh = async () => {
    await Promise.all([loadAccounts(), loadSnapshotAndRisk(), loadBrokers()]);
    setPortfolioSignalsRefreshKey((current) => current + 1);
  };

  const reloadSnapshotAndRiskForScope = useCallback(async (
    requestedViewKey: string,
    requestedRequestId: number,
    requestedAccountId: number | undefined,
    requestedCostMethod: PortfolioCostMethod,
  ): Promise<boolean> => {
    if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
      return false;
    }

    setRiskWarning(null);

    try {
      // 等实时行情到位后再渲染，避免"先见收盘价/再跳到实时价"造成的误读。
      const snapshotData = await portfolioApi.getSnapshot({
        accountId: requestedAccountId,
        costMethod: requestedCostMethod,
        includeRealtime: true,
      });
      if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
        return false;
      }
      setSnapshot(snapshotData);
      setError(null);

      try {
        const riskData = await portfolioApi.getRisk({
          accountId: requestedAccountId,
          costMethod: requestedCostMethod,
          includeRealtime: true,
        });
        if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
          return false;
        }
        setRisk(riskData);
        setRiskWarning(null);
      } catch (riskErr) {
        if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
          return false;
        }
        setRisk(null);
        const parsed = getParsedApiError(riskErr);
        setRiskWarning(parsed.message || text.riskDegradedMessage);
      }
      return true;
    } catch (err) {
      if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
        return false;
      }
      setSnapshot(null);
      setRisk(null);
      setError(getParsedApiError(err));
      return false;
    }
  }, [text.riskDegradedMessage]);

  const handleRefreshFx = async () => {
    if (!hasAccounts || isLoading || fxRefreshing) {
      return;
    }

    const requestedViewKey = refreshViewKey;
    const requestedAccountId = queryAccountId;
    const requestedCostMethod = costMethod;
    const requestedRequestId = refreshContextRef.current.requestId + 1;
    refreshContextRef.current = {
      viewKey: requestedViewKey,
      requestId: requestedRequestId,
    };

    try {
      setFxRefreshing(true);
      dismissFxRefreshFeedback();
      const result = await portfolioApi.refreshFx({
        accountId: requestedAccountId,
      });
      if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
        return;
      }
      const reloaded = await reloadSnapshotAndRiskForScope(
        requestedViewKey,
        requestedRequestId,
        requestedAccountId,
        requestedCostMethod,
      );
      if (!reloaded || !isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
        return;
      }
      showFxRefreshFeedback(buildFxRefreshFeedback(result));
    } catch (err) {
      if (!isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
        return;
      }
      setError(getParsedApiError(err));
    } finally {
      if (isActiveRefreshContext(requestedViewKey, requestedRequestId)) {
        setFxRefreshing(false);
      }
    }
  };

  const decisionSignalRiskPreviewItems = (risk?.decisionSignalRisk?.items ?? []).slice(0, 3);
  const formatDecisionSignalRiskAction = (signal: Partial<DecisionSignalItem>): string => (
    getDecisionActionLabel(
      signal.action,
      signal.actionLabel,
      null,
      text.alert,
      decisionActionLabels,
    ) ?? text.alert
  );
  const snapshotQualityMessage = snapshot?.dataQuality === 'partial' && snapshot.limitations?.length
    ? snapshot.limitations
      .map((limitation) => formatPortfolioLimitation(limitation, language))
      .join(language === 'en' ? '; ' : '；')
    : null;

  // 只有回撤序列真实波动时才画图；当权益序列整体恒定（dataMin === dataMax）时，
  // Recharts 只会画出一条退化的水平直线，视为无趋势，改用空态占位。
  const drawdownSeries = risk?.drawdown?.series ?? [];
  const hasDrawdownTrend = drawdownSeries.length > 1
    && Math.min(...drawdownSeries.map((p) => p.equity)) !== Math.max(...drawdownSeries.map((p) => p.equity));

  // 四张风险卡统一采用「顶部 h-12 视觉块 + 指标文字行」结构。止损与 AI 信号卡用
  // 一条按数量占比堆叠的横向条作为视觉块（语义色：危险=红，预警=琥珀，信号=主色）。
  const stopLossTriggered = risk?.stopLoss?.triggeredCount ?? 0;
  const stopLossNear = risk?.stopLoss?.nearCount ?? 0;
  const stopLossAtRisk = stopLossTriggered + stopLossNear;

  const sigActions = risk?.decisionSignalRisk?.actions;
  const sigSell = sigActions?.sell ?? 0;
  const sigReduce = sigActions?.reduce ?? 0;
  const sigAlert = sigActions?.alert ?? 0;
  const sigBreakdownSum = sigSell + sigReduce + sigAlert;

  // 页面级提示统一走全站浮层；都是持续型，由各自状态控制显隐。
  useToastSync('portfolio-error', error, (parsed) => ({
    error: parsed,
    onDismiss: () => setError(null),
  }));
  useToastSync('portfolio-risk-warning', riskWarning, (message) => ({
    variant: 'warning',
    title: text.riskDegraded,
    message,
    onDismiss: () => setRiskWarning(null),
  }));
  useToastSync('portfolio-write-warning', writeWarning, (message) => ({
    variant: 'warning',
    title: text.operationHint,
    message,
    onDismiss: () => setWriteWarning(null),
  }));
  useToastSync('portfolio-position-analysis', positionAnalysisMessage, (message) => ({
    variant: 'success',
    title: text.analysisTask,
    message,
    onDismiss: () => setPositionAnalysisMessage(null),
  }));
  // 刷新结果几秒后自动消失；鼠标悬停或键盘焦点停留在其上时暂停计时。
  useToastSync('portfolio-fx-refresh', fxRefreshFeedback, (feedback) => ({
    variant: getFxRefreshFeedbackVariant(feedback.tone),
    title: text.fxRefreshResult,
    message: feedback.text,
    autoDismissMs: 5000,
    onDismiss: dismissFxRefreshFeedback,
  }));
  return (
    <div className="portfolio-page flex h-[calc(100vh-4rem)] w-full flex-col overflow-hidden sm:h-[calc(100vh-4.5rem)]">
      <header className="relative z-30 flex flex-shrink-0 items-center overflow-visible px-3 pb-3 md:px-4 md:pb-4">
        {hasAccounts ? (
          <div className="grid w-full grid-cols-1 xl:grid-cols-[minmax(0,1fr)_220px_minmax(0,1fr)] items-end gap-2">
            <div>
              <p className="text-xs text-muted-text mb-1">{text.accountView}</p>
              <Select
                value={String(selectedAccount)}
                onChange={(v) => setSelectedAccount(v === 'all' ? 'all' : Number(v))}
                ariaLabel={text.accountView}
                options={[
                  { value: 'all', label: text.allAccounts },
                  ...accounts.map((account) => ({ value: String(account.id), label: `${account.name} (#${account.id})` })),
                ]}
              />
            </div>
            <div>
              <p className="text-xs text-muted-text mb-1">{text.costMethod}</p>
              <Select
                value={costMethod}
                onChange={(v) => setCostMethod(v as PortfolioCostMethod)}
                ariaLabel={text.costMethod}
                options={[
                  { value: 'fifo', label: text.fifo },
                  { value: 'avg', label: text.avg },
                ]}
              />
            </div>
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant={showCreateAccount ? 'secondary' : 'primary'}
                size="lg"
                className="flex-1 whitespace-nowrap"
                onClick={() => {
                  setShowCreateAccount((prev) => !prev);
                  setAccountCreateError(null);
                  setAccountCreateSuccess(null);
                }}
              >
                {showCreateAccount ? text.collapseCreate : text.createAccount}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="lg"
                className="flex-1 whitespace-nowrap"
                onClick={() => void handleRefresh()}
                disabled={isLoading || fxRefreshing}
              >
                <RefreshCw className={`h-4 w-4 ${isLoading ? 'animate-spin' : ''}`} />
                <span className="sr-only">{isLoading ? text.refreshing : text.refreshData}</span>
              </Button>
              <Button
                type="button"
                variant="danger-subtle"
                size="lg"
                className="flex-1 whitespace-nowrap"
                onClick={openAccountDeleteDialog}
                disabled={!canDeleteSelectedAccount}
              >
                {accountDeleteLoading ? text.deletingAccount : text.deleteAccount}
              </Button>
            </div>
          </div>
        ) : (
          <InlineAlert
            variant="warning"
            className="flex-1 rounded-lg px-3 py-2 text-xs shadow-none"
            message={text.noAccounts}
          />
        )}
      </header>

      <div className="flex-1 min-h-0 space-y-4 overflow-y-auto px-3 pb-4 md:px-4">

      {(showCreateAccount || !hasAccounts) ? (
        <PortfolioCreateAccountCard
          text={text}
          hasAccounts={hasAccounts}
          open={showCreateAccount}
          error={accountCreateError}
          success={accountCreateSuccess}
          form={accountForm}
          setForm={setAccountForm}
          creating={accountCreating}
          onSubmit={handleCreateAccount}
          onToggle={() => setShowCreateAccount((prev) => !prev)}
          onClearMessages={() => {
            setAccountCreateError(null);
            setAccountCreateSuccess(null);
          }}
        />
      ) : null}

      <PortfolioSnapshotSummary
        text={text}
        snapshot={snapshot}
        snapshotQualityMessage={snapshotQualityMessage}
        hasAccounts={hasAccounts}
        isLoading={isLoading}
        fxRefreshing={fxRefreshing}
        onRefreshFx={() => void handleRefreshFx()}
      />

      <section className="grid grid-cols-1 xl:grid-cols-3 gap-3">
        <div className="glass-card !border-transparent p-4 md:p-5 xl:col-span-2">
          <DashboardPanelHeader
            className="mb-3"
            title={text.positionsTitle}
            titleClassName="text-base font-semibold"
            actions={(
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs text-secondary-text">{formatUiText(text.countItems, { count: displayPositionRows.length })}</span>
                <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-secondary-text">
                  <input type="checkbox" checked={onlyLoss} onChange={(e) => setOnlyLoss(e.target.checked)} className="h-3.5 w-3.5 accent-primary" />
                  {text.onlyLoss}
                </label>
                {positionSymbolFilter ? (
                  <Badge variant="info" className="gap-1 pr-1">
                    {text.onlyLossFilterPrefix} {positionSymbolFilter}
                    <button type="button" aria-label={text.clearSymbolFilter} className="ml-1 rounded-full p-0.5 hover:bg-white/10" onClick={clearPositionSymbolFilter}>
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </Badge>
                ) : null}
                <span className="h-5 w-px bg-border/60 self-center" aria-hidden="true" />
                <Button type="button" variant="outline" size="sm" className="whitespace-nowrap" disabled={writeBlocked} onClick={() => setTradeModalOpen(true)}>{text.recordTrade}</Button>
                <Button type="button" variant="outline" size="sm" className="whitespace-nowrap" disabled={writeBlocked} onClick={() => setCashModalOpen(true)}>{text.recordCash}</Button>
                <Button type="button" variant="outline" size="sm" className="whitespace-nowrap" disabled={writeBlocked} onClick={() => setCorpModalOpen(true)}>{text.recordCorporate}</Button>
                <Button type="button" variant="outline" size="sm" className="whitespace-nowrap" disabled={writeBlocked} onClick={() => setCsvModalOpen(true)}>{text.importCsv}</Button>
                <Button type="button" variant="secondary" size="sm" className="whitespace-nowrap" onClick={() => setEventDialogOpen(true)}>{text.eventsTitle}</Button>
                <Button type="button" variant="secondary" size="sm" className="whitespace-nowrap" onClick={handleExportPositions} disabled={displayPositionRows.length === 0}>{text.exportCsv}</Button>
                <Button type="button" variant="secondary" size="sm" className="whitespace-nowrap" onClick={() => void handleRefreshLiveQuotes()} disabled={liveQuotesLoading}>
                  <RefreshCw className={`h-4 w-4 ${liveQuotesLoading ? 'animate-spin' : ''}`} />
                  <span className="sr-only">{liveQuotesLoading ? text.refreshingQuotes : text.refreshQuotes}</span>
                </Button>
              </div>
            )}
          />
          {/* 第二段实时行情在跑时的轻提示：列表已可交互，不阻塞点击。 */}
          {isRealtimeRefreshing ? (
            <p className="mb-2 flex items-center gap-1.5 text-xs text-secondary-text" role="status" aria-live="polite">
              <RefreshCw className="h-3 w-3 animate-spin" aria-hidden="true" />
              {text.realtimeRefreshingHint}
            </p>
          ) : null}
          {portfolioSignalsWarning ? (
            <InlineAlert
              variant="warning"
              title={t('decisionSignals.portfolioWarningTitle')}
              message={portfolioSignalsWarning}
              className="mb-3 rounded-xl px-3 py-2 text-xs shadow-none"
            />
          ) : null}
          {isLoading ? (
            <Loading className="h-64" />
          ) : positionRows.length === 0 ? (
            <EmptyState
              title={text.noPositionsTitle}
              description={text.noPositionsDescription}
              icon={<Wallet className="h-6 w-6" />}
              className="h-64 flex flex-col items-center justify-center border-none bg-transparent px-4 py-0 shadow-none"
            />
          ) : (
            <PortfolioPositionsTable
              text={text}
              rows={positionRows}
              portfolioColumnLabel={t('decisionSignals.portfolioColumn')}
              sortHeader={sortHeader}
              sortAriaProps={sortAriaProps}
              signalByPositionKey={signalByPositionKey}
              stopLossByPositionKey={stopLossByPositionKey}
              concentrationAlertSymbols={concentrationAlertSymbols}
              positionAnalysisLoadingKeys={positionAnalysisLoadingKeys}
              portfolioSignalsLoading={portfolioSignalsLoading}
              stockNameOf={getStockName}
              onOpenDetail={setPositionDetailRow}
              onFocusPosition={handleFocusPosition}
              onAnalyzePosition={handleAnalyzePosition}
            />
          )}
        </div>

        <PortfolioConcentrationPanel
          text={text}
          isLoading={isLoading}
          mode={concentrationMode}
          pieData={concentrationPieData}
          onItemClick={handleConcentrationItemClick}
          risk={risk}
          sectorCoverageInfo={sectorCoverageInfo}
        />
      </section>

      <FundNavReviewPanel />

      <PortfolioRiskPanels
        text={text}
        risk={risk}
        snapshot={snapshot}
        costMethod={costMethod}
        drawdownSeries={drawdownSeries}
        hasDrawdownTrend={hasDrawdownTrend}
        stopLossAtRisk={stopLossAtRisk}
        stopLossTriggered={stopLossTriggered}
        stopLossNear={stopLossNear}
        sigBreakdownSum={sigBreakdownSum}
        sigSell={sigSell}
        sigReduce={sigReduce}
        sigAlert={sigAlert}
        decisionSignalRiskPreviewItems={decisionSignalRiskPreviewItems}
        formatDecisionSignalRiskAction={formatDecisionSignalRiskAction}
      />

      <Dialog
        isOpen={eventDialogOpen}
        onClose={() => setEventDialogOpen(false)}
        title={text.eventsTitle}
        ariaLabel={text.eventsTitle}
        widthClassName="sm:max-w-4xl"
        maxHeightClassName="max-h-[92vh]"
      >
        <div className="space-y-3">
            <PortfolioEventsToolbar
              text={text}
              eventType={eventType}
              setEventType={(value) => setEventType(value as EventType)}
              eventDateFrom={eventDateFrom}
              setEventDateFrom={setEventDateFrom}
              eventDateTo={eventDateTo}
              setEventDateTo={setEventDateTo}
              eventSymbol={eventSymbol}
              setEventSymbol={setEventSymbol}
              eventSide={eventSide}
              setEventSide={(value) => setEventSide(value as '' | PortfolioSide)}
              eventDirection={eventDirection}
              setEventDirection={(value) => setEventDirection(value as '' | PortfolioCashDirection)}
              eventActionType={eventActionType}
              setEventActionType={(value) => setEventActionType(value as '' | PortfolioCorporateActionType)}
              eventLoading={eventLoading}
              onRefresh={() => void loadEvents()}
            />

            <PortfolioEventsTable
              text={text}
              eventType={eventType}
              tradeEvents={tradeEvents}
              cashEvents={cashEvents}
              corporateEvents={corporateEvents}
              eventLoading={eventLoading}
              eventPage={eventPage}
              totalEventPages={totalEventPages}
              accountNameOf={accountNameOf}
              stockNameOf={getStockName}
              onRequestDelete={openDeleteDialog}
              onPrevPage={() => setEventPage((prev) => Math.max(1, prev - 1))}
              onNextPage={() => setEventPage((prev) => Math.min(totalEventPages, prev + 1))}
            />
        </div>
        </Dialog>
      </div>
      <PortfolioDeleteDialogs
        text={text}
        pendingDelete={pendingDelete}
        deleteLoading={deleteLoading}
        onConfirmDelete={handleConfirmDelete}
        onCancelDelete={() => setPendingDelete(null)}
        pendingAccountDelete={pendingAccountDelete}
        accountDeleteLoading={accountDeleteLoading}
        onConfirmAccountDelete={handleConfirmAccountDelete}
        onCancelAccountDelete={() => setPendingAccountDelete(null)}
      />
      {/*
        Dialog 外壳与表单状态留在页面内：录入交易/资金/公司行为/CSV 导入共用同一套
        writableAccount/writeBlocked/submitting 状态，拆出去要往下穿十几个 setter，
        反而比就地渲染更难维护。纯展示部分已抽到 components/portfolio/PortfolioEntryForms。
      */}
      <Dialog
        isOpen={tradeModalOpen}
        onClose={() => setTradeModalOpen(false)}
        title={text.tradeDialogTitle}
        ariaLabel={text.tradeDialogTitle}
        widthClassName="sm:max-w-xl"
      >
        <PortfolioTradeForm
          text={text}
          writeBlocked={writeBlocked}
          tradeFormRef={tradeFormRef}
          tradeForm={tradeForm}
          setTradeForm={setTradeForm}
          tradeSubmitting={tradeSubmitting}
          writableAccountId={writableAccountId}
          handleTradeSubmit={handleTradeSubmit}
          handleTradeStockSelect={handleTradeStockSelect}
          onClose={() => setTradeModalOpen(false)}
        />
      </Dialog>
      <Dialog
        isOpen={cashModalOpen}
        onClose={() => setCashModalOpen(false)}
        title={text.cashDialogTitle}
        ariaLabel={text.cashDialogTitle}
        widthClassName="sm:max-w-xl"
      >
        <PortfolioCashForm
          text={text}
          writeBlocked={writeBlocked}
          cashForm={cashForm}
          setCashForm={setCashForm}
          cashSubmitting={cashSubmitting}
          writableAccountId={writableAccountId}
          writableAccountCurrency={writableAccount?.baseCurrency}
          handleCashSubmit={handleCashSubmit}
          onClose={() => setCashModalOpen(false)}
        />
      </Dialog>
      <Dialog
        isOpen={corpModalOpen}
        onClose={() => setCorpModalOpen(false)}
        title={text.corporateDialogTitle}
        ariaLabel={text.corporateDialogTitle}
        widthClassName="sm:max-w-xl"
      >
        <PortfolioCorporateForm
          text={text}
          writeBlocked={writeBlocked}
          corpForm={corpForm}
          setCorpForm={setCorpForm}
          corporateSubmitting={corporateSubmitting}
          writableAccountId={writableAccountId}
          handleCorporateSubmit={handleCorporateSubmit}
          onClose={() => setCorpModalOpen(false)}
        />
      </Dialog>
      <Dialog
        isOpen={csvModalOpen}
        onClose={() => setCsvModalOpen(false)}
        title={text.csvDialogTitle}
        ariaLabel={text.csvDialogTitle}
        widthClassName="sm:max-w-xl"
      >
          <PortfolioCsvImportForm
            text={text}
            brokerLoadWarning={brokerLoadWarning}
            writeBlocked={writeBlocked}
            brokers={brokers}
            selectedBroker={selectedBroker}
            setSelectedBroker={setSelectedBroker}
            csvFile={csvFile}
            setCsvFile={setCsvFile}
            csvDryRun={csvDryRun}
            setCsvDryRun={setCsvDryRun}
            csvParsing={csvParsing}
            csvCommitting={csvCommitting}
            csvParseResult={csvParseResult}
            csvCommitResult={csvCommitResult}
            writableAccountId={writableAccountId}
            handleParseCsv={handleParseCsv}
            handleCommitCsv={handleCommitCsv}
          />
      </Dialog>
      <Dialog
        isOpen={Boolean(positionDetailRow)}
        onClose={() => setPositionDetailRow(null)}
        title={text.positionDetailTitle}
        ariaLabel={text.positionDetailTitle}
        widthClassName="sm:max-w-lg"
      >
        {positionDetailRow ? (
          <PortfolioPositionDetail
            text={text}
            row={positionDetailRow}
            stockName={getStockName(positionDetailRow.symbol)}
            priceHistory={priceHistory}
            priceHistoryLoading={priceHistoryLoading}
            signal={signalByPositionKey.get(`${positionDetailRow.accountId}-${positionDetailRow.symbol}-${positionDetailRow.market}`)}
            decisionActionLabels={decisionActionLabels}
            analysisLoading={Boolean(positionAnalysisLoadingKeys[`${positionDetailRow.accountId}-${positionDetailRow.symbol}-${positionDetailRow.market}`])}
            onAnalyze={() => void handleAnalyzePosition(positionDetailRow)}
            onClose={() => setPositionDetailRow(null)}
          />
        ) : null}
      </Dialog>
    </div>
  );
};

export default PortfolioPage;
