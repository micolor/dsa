import { RefreshCw } from 'lucide-react';
import { Badge, Button, InlineAlert, StatCard } from '../common';
import type { PortfolioText } from '../../locales/featureText';
import { formatMoney } from '../../utils/portfolioFormat';
import type { PortfolioSnapshotResponse } from '../../types/portfolio';


export type PortfolioSnapshotSummaryProps = {
  text: PortfolioText;
  snapshot: PortfolioSnapshotResponse | null;
  snapshotQualityMessage: string | null;
  hasAccounts: boolean;
  isLoading: boolean;
  fxRefreshing: boolean;
  onRefreshFx: () => void;
};

export function PortfolioSnapshotSummary({ text, snapshot, snapshotQualityMessage, hasAccounts, isLoading, fxRefreshing, onRefreshFx }: PortfolioSnapshotSummaryProps) {
  return (
    <>
      {snapshotQualityMessage ? (
        <InlineAlert
          variant="warning"
          title={text.snapshotPartialTitle}
          message={snapshotQualityMessage}
          className="rounded-xl px-3 py-2 text-xs shadow-none"
        />
      ) : null}

      <section className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-3">
        <StatCard label={text.totalEquity} value={formatMoney(snapshot?.totalEquity, snapshot?.currency || 'CNY')} />
        <StatCard label={text.totalMarketValue} value={formatMoney(snapshot?.totalMarketValue, snapshot?.currency || 'CNY')} />
        <StatCard label={text.totalCash} value={formatMoney(snapshot?.totalCash, snapshot?.currency || 'CNY')} />
        <div className="glass-card !border-transparent p-4">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs uppercase tracking-[0.22em] text-secondary-text">{text.fxStatus}</p>
              <div className="mt-2 text-2xl font-semibold tabular-nums text-foreground">
                {snapshot?.currency || 'CNY'}
              </div>
              <div className="mt-2 text-sm text-secondary-text">
                {snapshot?.fxStale ? <Badge variant="warning">{text.stale}</Badge> : <Badge variant="success">{text.latest}</Badge>}
              </div>
            </div>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="shrink-0"
              onClick={() => onRefreshFx()}
              disabled={!hasAccounts || isLoading || fxRefreshing}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${fxRefreshing ? 'animate-spin' : ''}`} />
              <span className="sr-only">{fxRefreshing ? text.refreshing : text.refreshFx}</span>
            </Button>
          </div>
        </div>
      </section>
    </>
  );
}
