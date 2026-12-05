/** Paper-trading (simulated account) types. */

export interface PaperSnapshot {
  accountId: number;
  cash: number;
  marketValue: number;
  netValue: number;
  returnPct: number;
  initialCapital: number;
  openPositionCount: number;
}

export interface PaperAccount {
  accountId: number;
  name: string;
  initialCapital: number;
  cash: number;
  status: string;
  snapshot: PaperSnapshot;
}

export interface EquityPoint {
  tradeDate: string;
  netValue: number;
  returnPct: number | null;
}

export interface PaperPosition {
  stockCode: string;
  stockName: string | null;
  market: string | null;
  quantity: number;
  avgCost: number | null;
  currentPrice: number | null;
  marketValue: number | null;
  entryDate: string | null;
  stopLoss: number | null;
  targetPrice: number | null;
  status: string;
  /** 后端算好的已实现盈亏（已扣卖出费），只有 status === 'closed' 时才有值。 */
  realizedPnl?: number | null;
  realizedPnlPct?: number | null;
}

export interface PaperTrade {
  stockCode: string;
  stockName: string | null;
  side: string;
  quantity: number;
  price: number | null;
  amount: number | null;
  /** 佣金+印花税+过户费；滑点已含在 price 里。旧记录为 0。 */
  fee: number;
  tradeDate: string;
  /** 成交记录时间（UTC ISO，含时分）；老记录可能为 null。 */
  createdAt: string | null;
  reason: string | null;
}

export interface PaperTradeList {
  items: PaperTrade[];
  total: number;
}

export interface PaperSignalRecord {
  signalId: number;
  action: string;
  disposition: string;
  processedAt: string;
  stockCode?: string | null;
  stockName?: string | null;
}

export interface PaperSignalList {
  items: PaperSignalRecord[];
  total: number;
}

export interface PaperValuation {
  accountId: number;
  tradeDate: string;
  cash: number;
  marketValue: number;
  netValue: number;
  returnPct: number;
  /** `data_unavailable` means a quote was missing, so no snapshot was written. */
  status?: string;
  missingSymbols?: string[];
  snapshotWritten?: boolean;
}

export interface PaperAutoTradeResult {
  status: string;
  accountId: number;
  lookbackDays: number;
  signalsSeen: number;
  processed: number;
  skipped: number;
  unavailable: number;
  unavailableReasons?: Record<string, number>;
  /** 整轮时间预算用完、本轮未消费的信号数，下一轮会自动重试。 */
  deferred: number;
  results: Array<{
    signalId: number;
    stockCode: string;
    action: string;
    status: string;
    disposition?: string | null;
    reason?: string | null;
  }>;
}

export interface BackfillResult {
  accountId: number;
  fromDate: string;
  toDate: string;
  signalsReplayed: number;
  signalsUnavailable: number;
  snapshot: PaperSnapshot;
}
