import type React from 'react';
import { cn } from '../../utils/cn';
import { pnlToneClass } from '../../utils/pnlTone';
import type { PaperSnapshot } from '../../types/paper';
import type { UiLanguage } from '../../i18n/uiText';
import { PAPER_TRADING_TEXT } from '../../locales/featureText';

type Props = {
  snapshot: PaperSnapshot | null;
  language: UiLanguage;
};

function fmt(value: number): string {
  if (value == null || Number.isNaN(value)) return '--';
  return value.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
}

function fmtPct(value: number): string {
  if (value == null || Number.isNaN(value)) return '--';
  const sign = value > 0 ? '+' : '';
  return `${sign}${value.toFixed(2)}%`;
}

/**
 * Compact metric strip for the account hero card.
 *
 * The previous version rendered four large glass cards with their own borders
 * and shadows; stacked above the equity card and the records card they made the
 * page read as four unrelated widgets. A single hairline grid inside the account
 * card keeps the same numbers but gives the page one clear anchor.
 */
export const PaperMetricsCards: React.FC<Props> = ({ snapshot, language }) => {
  const text = PAPER_TRADING_TEXT[language];
  const returnPct = snapshot?.returnPct ?? null;
  const items = [
    { key: 'total', label: text.totalAssets, value: snapshot ? fmt(snapshot.netValue) : '--', tone: '', emphasis: true },
    { key: 'cash', label: text.cash, value: snapshot ? fmt(snapshot.cash) : '--', tone: '' },
    { key: 'market', label: text.marketValue, value: snapshot ? fmt(snapshot.marketValue) : '--', tone: '' },
    {
      key: 'return',
      label: text.returnRate,
      value: snapshot ? fmtPct(snapshot.returnPct) : '--',
      tone: returnPct == null || returnPct === 0 ? 'text-foreground' : pnlToneClass(returnPct),
    },
  ];

  return (
    <div className="grid grid-cols-2 gap-px bg-border/50 sm:grid-cols-4">
      {items.map((item) => (
        <div key={item.key} className="bg-card px-4 py-4 sm:px-5">
          <p className="text-[11px] font-medium tracking-[0.08em] text-secondary-text">{item.label}</p>
          <p
            className={cn(
              'mt-1.5 font-semibold tabular-nums text-foreground',
              item.emphasis ? 'text-xl sm:text-2xl' : 'text-lg sm:text-xl',
              item.tone,
            )}
          >
            {item.value}
          </p>
        </div>
      ))}
    </div>
  );
};
