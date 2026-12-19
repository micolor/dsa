import { Area, AreaChart, ResponsiveContainer } from 'recharts';
import { Button } from '../common';
import type { PortfolioText } from '../../locales/featureText';
import { formatUiText } from '../../i18n/uiText';
import {
  formatPositionMoney,
  formatPositionPrice,
  formatPriceDecimal,
  formatSignedPct,
  isFundSymbol,
} from '../../utils/portfolioFormat';
import { getDecisionActionLabel } from '../../utils/decisionAction';
import type { DecisionSignalItem } from '../../types/decisionSignals';
import type { PortfolioPositionItem } from '../../types/portfolio';


export type PortfolioPositionDetailRow = PortfolioPositionItem & {
  accountId: number;
  accountName: string;
};

export type PortfolioPositionDetailProps = {
  text: PortfolioText;
  row: PortfolioPositionDetailRow;
  stockName?: string;
  priceHistory: Array<{ date: string; close: number }>;
  priceHistoryLoading: boolean;
  signal?: DecisionSignalItem;
  decisionActionLabels: Record<string, string>;
  analysisLoading: boolean;
  onAnalyze: () => void;
  onClose: () => void;
};

export function PortfolioPositionDetail({ text, row: positionDetailRow, stockName, priceHistory, priceHistoryLoading, signal, decisionActionLabels, analysisLoading, onAnalyze, onClose }: PortfolioPositionDetailProps) {
  // 基金没有个股分析链路：后端会直接拒绝，按钮此前却保持可点，点了像没反应。
  // 与持仓表里的动作列一致，禁用并说明「基金按净值估值」。
  const canAnalyze = !isFundSymbol(positionDetailRow.symbol);
  return (
<div className="space-y-4">
            <div className="flex items-baseline gap-2">
              <span className="font-mono text-lg text-foreground">{positionDetailRow.symbol}</span>
              {stockName
                ? <span className="text-sm text-secondary-text">{stockName}</span>
                : null}
            </div>
            <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-sm">
              <div><span className="text-secondary-text">{text.detailAccount}</span>{positionDetailRow.accountName}</div>
              <div><span className="text-secondary-text">{text.detailQuantity}</span>{formatPriceDecimal(positionDetailRow.quantity, 2)}</div>
              <div><span className="text-secondary-text">{text.detailAvgCost}</span>{formatPriceDecimal(positionDetailRow.avgCost, 4)}</div>
              <div><span className="text-secondary-text">{text.detailLastPrice}</span>{formatPositionPrice(positionDetailRow)}</div>
              <div><span className="text-secondary-text">{text.detailMarketValue}</span>{formatPositionMoney(positionDetailRow.marketValueBase, positionDetailRow)}</div>
              <div><span className="text-secondary-text">{text.detailPnl}</span>{formatPositionMoney(positionDetailRow.unrealizedPnlBase, positionDetailRow)}</div>
              <div><span className="text-secondary-text">{text.detailReturnPct}</span>{formatSignedPct(positionDetailRow.unrealizedPnlPct)}</div>
            </div>
            {(() => {
              if (priceHistory.length > 1) return (
                <div className="rounded-xl border border-border/60 bg-elevated/30 p-3">
                  <div className="mb-2 text-sm font-semibold">{text.positionPriceTrend}</div>
                  <div className="h-24">
                    {/* 高度由 h-24 固定，宽度未知传 0（与 recharts 默认的 -1 同样是「测到之前不渲染」），
                        只为消掉 recharts 每次挂载都打一条的 dev-only width(-1) 告警。 */}
                    <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 0, height: 96 }}>
                      <AreaChart data={priceHistory}>
                        <defs>
                          <linearGradient id="priceHistoryFill" x1="0" y1="0" x2="0" y2="1">
                            <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity={0.25} />
                            <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity={0} />
                          </linearGradient>
                        </defs>
                        <Area type="monotone" dataKey="close" stroke="hsl(var(--primary))" strokeWidth={1.5} fill="url(#priceHistoryFill)" isAnimationActive={false} />
                      </AreaChart>
                    </ResponsiveContainer>
                  </div>
                </div>
              );
              if (priceHistoryLoading) return <div className="text-sm text-secondary-text">{text.priceTrendLoading}</div>;
              return null;
            })()}
            {(() => {
              const detailSignal = signal;
              return (
                <div className="rounded-xl border border-border/60 bg-elevated/30 p-3">
                  <div className="mb-2 text-sm font-semibold">{text.positionAiAdvice}</div>
                  {detailSignal ? (
                    <div className="space-y-1 text-sm">
                      <div>{formatUiText(text.aiAction, { action: getDecisionActionLabel(detailSignal.action, detailSignal.actionLabel, null, text.alert, decisionActionLabels) ?? text.alert })}
                        {detailSignal.confidence != null ? formatUiText(text.aiConfidenceSuffix, { pct: Math.round(detailSignal.confidence * 100) }) : ''}</div>
                      {detailSignal.reason ? <div>{formatUiText(text.aiReason, { value: detailSignal.reason })}</div> : null}
                      {detailSignal.riskSummary ? <div>{formatUiText(text.aiRiskSummary, { value: detailSignal.riskSummary })}</div> : null}
                      {detailSignal.targetPrice ? <div>{formatUiText(text.aiTargetPrice, { value: detailSignal.targetPrice })}</div> : null}
                      {detailSignal.stopLoss ? <div>{formatUiText(text.aiStopLoss, { value: detailSignal.stopLoss })}</div> : null}
                      {detailSignal.invalidation ? <div>{formatUiText(text.aiInvalidation, { value: detailSignal.invalidation })}</div> : null}
                    </div>
                  ) : (
                    <div className="text-sm text-secondary-text">{text.noAiAdvice}</div>
                  )}
                </div>
              );
            })()}
            <div className="flex gap-2">
              <Button
                type="button"
                variant="primary"
                size="lg"
                className="flex-1"
                disabled={Boolean(analysisLoading) || !canAnalyze}
                onClick={() => onAnalyze()}
              >
                {canAnalyze ? (analysisLoading ? text.saving : text.submitAnalysis) : text.fundNavValuation}
              </Button>
              <Button type="button" variant="outline" size="lg" onClick={() => onClose}>{text.close}</Button>
            </div>
          </div>
  );
}
