import type React from 'react';
import { Area, AreaChart, ResponsiveContainer, XAxis, YAxis } from 'recharts';
import { ChartLine, ShieldAlert, Sparkles, Wallet } from 'lucide-react';
import { DashboardPanelHeader } from '../dashboard';
import type { PortfolioText } from '../../locales/featureText';
import { formatUiText } from '../../i18n/uiText';
import { formatPct } from '../../utils/portfolioFormat';
import type {
  PortfolioCostMethod,
  PortfolioDecisionSignalRiskItem,
  PortfolioDrawdownBlock,
  PortfolioRiskResponse,
  PortfolioSnapshotResponse,
} from '../../types/portfolio';
import type { DecisionSignalItem } from '../../types/decisionSignals';

type PortfolioDrawdownPoint = NonNullable<PortfolioDrawdownBlock['series']>[number];

export type PortfolioRiskPanelsProps = {
  text: PortfolioText;
  risk: PortfolioRiskResponse | null;
  snapshot: PortfolioSnapshotResponse | null;
  costMethod: PortfolioCostMethod;
  drawdownSeries: PortfolioDrawdownPoint[];
  hasDrawdownTrend: boolean;
  stopLossAtRisk: number;
  stopLossTriggered: number;
  stopLossNear: number;
  sigBreakdownSum: number;
  sigSell: number;
  sigReduce: number;
  sigAlert: number;
  decisionSignalRiskPreviewItems: PortfolioDecisionSignalRiskItem[];
  formatDecisionSignalRiskAction: (signal: Partial<DecisionSignalItem>) => string;
};

export function RiskMetricEmptyState({ icon, hint }: { icon: React.ReactNode; hint: string }) {
  return (
    <div className="flex h-full items-center justify-center gap-1.5 rounded-md border border-dashed border-border/60 bg-card/50 px-2 text-[11px] text-secondary-text/70">
      {icon}
      {hint}
    </div>
  );
}

/** 指标明细行：键左、值右对齐，用于饼图下方与四卡明细，保证全站节奏一致。 */
export function MetricMetaRow({ label, value }: { label: React.ReactNode; value: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-2 text-xs">
      <span className="shrink-0 text-secondary-text">{label}</span>
      <span className="truncate text-foreground tabular-nums">{value}</span>
    </div>
  );
}
export function PortfolioRiskPanels({ text, risk, snapshot, costMethod, drawdownSeries, hasDrawdownTrend, stopLossAtRisk, stopLossTriggered, stopLossNear, sigBreakdownSum, sigSell, sigReduce, sigAlert, decisionSignalRiskPreviewItems, formatDecisionSignalRiskAction }: PortfolioRiskPanelsProps) {
  return (
    <>
      <section className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
        <div className="glass-card !border-transparent p-4 md:p-5">
          <DashboardPanelHeader className="mb-2" title={text.drawdownMonitor} titleClassName="text-sm font-semibold" />
          {/* 固定预留图表高度，避免数据加载后图表出现时卡片被撑高。 */}
          <div className="mb-2 h-12">
            {hasDrawdownTrend ? (
              /* 高度由 h-12 固定，宽度未知传 0（与 recharts 默认的 -1 同样是「测到之前不渲染」），
                 只为消掉 recharts 每次挂载都打一条的 dev-only width(-1) 告警。 */
              <ResponsiveContainer width="100%" height="100%" initialDimension={{ width: 0, height: 48 }}>
                <AreaChart data={drawdownSeries}>
                  <defs>
                    <linearGradient id="drawdownFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="hsl(var(--primary))" stopOpacity={0.25} />
                      <stop offset="100%" stopColor="hsl(var(--primary))" stopOpacity={0} />
                    </linearGradient>
                  </defs>
                  <XAxis hide />
                  <YAxis hide domain={['dataMin', 'dataMax']} />
                  <Area type="monotone" dataKey="equity" stroke="hsl(var(--primary))" strokeWidth={1.5} fill="url(#drawdownFill)" isAnimationActive={false} />
                </AreaChart>
              </ResponsiveContainer>
            ) : (
              <RiskMetricEmptyState icon={<ChartLine className="h-3.5 w-3.5 text-cyan" />} hint={text.drawdownEmptyHint} />
            )}
          </div>
          <div className="mt-2 space-y-1">
            <MetricMetaRow label={text.maxDrawdown} value={formatPct(risk?.drawdown?.maxDrawdownPct)} />
            <MetricMetaRow label={text.currentDrawdown} value={formatPct(risk?.drawdown?.currentDrawdownPct)} />
            <MetricMetaRow label={text.alert} value={<>{risk?.drawdown?.alert ? text.yes : text.no}{risk?.thresholds?.drawdownAlertPct != null ? formatUiText(text.thresholdSuffix, { value: formatPct(risk.thresholds.drawdownAlertPct) }) : ''}</>} />
          </div>
        </div>
        <div className="glass-card !border-transparent p-4 md:p-5">
          <DashboardPanelHeader className="mb-2" title={text.stopLossWarning} titleClassName="text-sm font-semibold" />
          <div className="mb-2 h-12">
            {stopLossAtRisk > 0 ? (
              <div className="flex h-full items-center">
                <div className="flex h-2 w-full overflow-hidden rounded-full bg-card/60">
                  <div className="h-full bg-danger" style={{ width: `${(stopLossTriggered / stopLossAtRisk) * 100}%` }} />
                  <div className="h-full bg-warning" style={{ width: `${(stopLossNear / stopLossAtRisk) * 100}%` }} />
                </div>
              </div>
            ) : (
              <RiskMetricEmptyState icon={<ShieldAlert className="h-3.5 w-3.5 text-cyan" />} hint={text.stopLossEmptyHint} />
            )}
          </div>
          <div className="mt-2 space-y-1">
            <MetricMetaRow label={text.triggeredCount} value={String(risk?.stopLoss?.triggeredCount ?? 0)} />
            <MetricMetaRow label={text.nearCount} value={String(risk?.stopLoss?.nearCount ?? 0)} />
            <MetricMetaRow label={text.alert} value={<>{risk?.stopLoss?.nearAlert ? text.yes : text.no}{risk?.thresholds?.stopLossAlertPct != null ? formatUiText(text.thresholdSuffix, { value: formatPct(risk.thresholds.stopLossAlertPct) }) : ''}</>} />
            {risk?.stopLoss?.items && risk.stopLoss.items.length > 0 ? (
              <div className="mt-2 max-h-36 space-y-1 overflow-y-auto pt-2">
                {risk.stopLoss.items.map((item) => (
                  <div key={`${item.accountId}-${item.symbol}`} className="flex items-center justify-between gap-2">
                    <span className="flex min-w-0 items-center gap-1.5">
                      <span
                        className={`h-1.5 w-1.5 shrink-0 rounded-full ${item.isTriggered ? 'bg-danger' : 'bg-warning'}`}
                        aria-hidden="true"
                      />
                      <span className="min-w-0 truncate font-medium text-foreground">{item.symbol}</span>
                    </span>
                    <span className="shrink-0 tabular-nums text-secondary-text">{formatPct(item.lossPct)}</span>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        </div>
        <div className="glass-card !border-transparent p-4 md:p-5">
          <DashboardPanelHeader className="mb-2" title={text.scope} titleClassName="text-sm font-semibold" />
          <div className="mb-2 h-12">
            {(snapshot?.accountCount ?? 0) > 0 ? (
              <div className="flex h-full items-center justify-center gap-2 text-secondary-text">
                <Wallet className="h-4 w-4 text-cyan" />
                <span className="text-lg font-semibold tabular-nums text-foreground">{snapshot?.accountCount ?? 0}</span>
                <span className="text-xs">{text.accountCount}</span>
              </div>
            ) : (
              <RiskMetricEmptyState icon={<Wallet className="h-3.5 w-3.5 text-cyan" />} hint={text.accountCountEmptyHint} />
            )}
          </div>
          <div className="mt-2 space-y-1">
            <MetricMetaRow label={text.currency} value={snapshot?.currency || 'CNY'} />
            <MetricMetaRow label={text.costMethodShort} value={(snapshot?.costMethod || costMethod).toUpperCase()} />
          </div>
        </div>
        <div className="glass-card !border-transparent p-4 md:p-5">
          <DashboardPanelHeader className="mb-2" title={text.aiRiskSignals} titleClassName="text-sm font-semibold" />
          <div className="mb-2 h-12">
            {sigBreakdownSum > 0 ? (
              <div className="flex h-full items-center">
                <div className="flex h-2 w-full overflow-hidden rounded-full bg-card/60">
                  <div className="h-full bg-danger" style={{ width: `${(sigSell / sigBreakdownSum) * 100}%` }} />
                  <div className="h-full bg-warning" style={{ width: `${(sigReduce / sigBreakdownSum) * 100}%` }} />
                  <div className="h-full bg-cyan" style={{ width: `${(sigAlert / sigBreakdownSum) * 100}%` }} />
                </div>
              </div>
            ) : (
              <RiskMetricEmptyState icon={<Sparkles className="h-3.5 w-3.5 text-cyan" />} hint={text.aiRiskEmptyHint} />
            )}
          </div>
          <div className="mt-2 space-y-1">
            {risk?.decisionSignalRisk?.available === false ? (
              <div className="text-xs text-warning">{text.aiRiskUnavailable}</div>
            ) : (
              <>
                <MetricMetaRow label={text.aiRiskTotal} value={String(risk?.decisionSignalRisk?.total ?? 0)} />
                <div className="flex items-baseline justify-between gap-2 text-xs">
                  <span className="shrink-0 text-secondary-text">{text.sellSignals} · {text.reduceSignals} · {text.alertSignals}</span>
                  <span className="truncate tabular-nums text-foreground">
                    {risk?.decisionSignalRisk?.actions?.sell ?? 0} · {risk?.decisionSignalRisk?.actions?.reduce ?? 0} · {risk?.decisionSignalRisk?.actions?.alert ?? 0}
                  </span>
                </div>
                {decisionSignalRiskPreviewItems.length > 0 ? (
                  <div className="space-y-1 pt-1">
                    {decisionSignalRiskPreviewItems.map((item) => (
                      <div key={`${item.accountId ?? 'all'}-${item.market}-${item.symbol}-${item.signal.id ?? item.signal.action}`} className="truncate text-foreground">
                        {item.symbol} · {formatDecisionSignalRiskAction(item.signal)}
                      </div>
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-secondary-text">{text.noAiRiskSignals}</div>
                )}
              </>
            )}
          </div>
        </div>
      </section>
    </>
  );
}
