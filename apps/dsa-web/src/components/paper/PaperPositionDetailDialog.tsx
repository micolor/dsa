import type React from 'react';
import { MessageSquareText, Sparkles } from 'lucide-react';
import { Badge, Button, Dialog } from '../common';
import type { PaperPosition } from '../../types/paper';
import type { UiLanguage } from '../../i18n/uiText';
import { PAPER_TRADING_TEXT } from '../../locales/featureText';
import { pnlToneClass } from '../../utils/pnlTone';
import { signedNumber, signedPct } from '../../utils/paperFormat';
import { isFundSymbol } from '../../utils/portfolioFormat';
import { isStockCodeRedundantWithName } from '../../utils/stockName';
import { PaperRiskTrack } from './PaperRiskTrack';

type Props = {
  position: PaperPosition | null;
  /** 账户总资产，用于已持仓的净值占比。 */
  netValue?: number | null;
  language: UiLanguage;
  analyzing: boolean;
  onClose: () => void;
  onAnalyze: (position: PaperPosition) => void;
  onAskAi: (position: PaperPosition) => void;
};

type DetailItem = {
  label: string;
  value: React.ReactNode;
  toneClass?: string;
};

function detailValue(value: number | null | undefined, formatter: (input: number) => string): string {
  return value == null ? '-' : formatter(value);
}

/**
 * 持仓详情弹窗：把一行持仓的全部数字集中起来，并提供两个真正的下一步动作。
 *
 * 之前持仓行只有 hover 高亮、点击没有任何响应；这里统一成和「持仓分析」页一致的
 * 交互：点行打开详情，可提交一次个股分析，或带着标的上下文去问股。
 */
export const PaperPositionDetailDialog: React.FC<Props> = ({
  position,
  netValue,
  language,
  analyzing,
  onClose,
  onAnalyze,
  onAskAi,
}) => {
  const text = PAPER_TRADING_TEXT[language];

  let content: React.ReactNode = null;
  if (position) {
    const isOpenPosition = position.status === 'open';
    const { avgCost, currentPrice, quantity, marketValue } = position;
    const pnl = isOpenPosition
      ? (avgCost != null && currentPrice != null ? (currentPrice - avgCost) * quantity : null)
      : (
        position.realizedPnl
        ?? (avgCost != null && currentPrice != null ? (currentPrice - avgCost) * quantity : null)
      );
    const pnlPct = isOpenPosition
      ? (avgCost != null && currentPrice != null && avgCost !== 0 ? ((currentPrice - avgCost) / avgCost) * 100 : null)
      : (
        position.realizedPnlPct
        ?? (avgCost != null && currentPrice != null && avgCost !== 0 ? ((currentPrice - avgCost) / avgCost) * 100 : null)
      );
    const weightPct = isOpenPosition && netValue != null && netValue > 0 && marketValue != null
      ? (marketValue / netValue) * 100
      : null;
    const tone = pnl == null || pnl === 0 ? 'text-secondary-text' : pnlToneClass(pnl);
    const isFund = isFundSymbol(position.stockCode);

    const items: DetailItem[] = [
      { label: text.quantity, value: `${quantity}` },
      { label: text.avgCost, value: detailValue(avgCost, (input) => input.toFixed(2)) },
      {
        label: isOpenPosition ? text.currentPrice : text.closePrice,
        value: detailValue(currentPrice, (input) => input.toFixed(2)),
      },
      ...(isOpenPosition
        ? [
          { label: text.marketValue, value: detailValue(marketValue, (input) => input.toLocaleString('zh-CN')) },
          { label: text.positionWeight, value: weightPct == null ? '-' : `${weightPct.toFixed(1)}%` },
        ]
        : []),
      { label: text.entryDate, value: position.entryDate || '-' },
    ];

    content = (
      <div className="space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-base font-semibold text-foreground">
              {position.stockName || position.stockCode}
            </div>
            {!isStockCodeRedundantWithName(position.stockName, position.stockCode) ? (
              <div className="mt-0.5 font-mono text-[11px] text-secondary-text">{position.stockCode}</div>
            ) : null}
          </div>
          <Badge variant={isOpenPosition ? 'success' : 'default'}>
            {isOpenPosition ? text.open : text.closed}
          </Badge>
        </div>

        <div className="flex items-end justify-between gap-3 rounded-xl border border-border/60 bg-base/30 px-4 py-3">
          <div>
            <div className="text-[11px] text-secondary-text">
              {isOpenPosition ? text.unrealizedPnl : text.realizedPnl}
            </div>
            <div className={`mt-0.5 text-2xl font-semibold tabular-nums ${tone}`}>{signedNumber(pnl)}</div>
          </div>
          <div className={`pb-0.5 text-sm tabular-nums ${tone}`}>{signedPct(pnlPct)}</div>
        </div>

        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {items.map((item) => (
            <div key={item.label} className="rounded-xl border border-border/60 bg-base/20 px-3 py-2">
              <div className="text-[11px] text-secondary-text">{item.label}</div>
              <div className={`mt-0.5 text-sm tabular-nums ${item.toneClass ?? 'text-foreground'}`}>
                {item.value}
              </div>
            </div>
          ))}
        </div>

        {isOpenPosition ? (
          <div className="rounded-xl border border-border/60 bg-base/30 px-3 py-3">
            <PaperRiskTrack
              stopLoss={position.stopLoss}
              targetPrice={position.targetPrice}
              currentPrice={position.currentPrice}
              text={text}
            />
          </div>
        ) : null}

        <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
          {isFund ? (
            <span className="mr-auto text-[11px] text-secondary-text">{text.fundAnalysisHint}</span>
          ) : null}
          <Button
            type="button"
            variant="secondary"
            onClick={() => onAskAi(position)}
            className="gap-1.5"
          >
            <MessageSquareText className="h-4 w-4" aria-hidden="true" />
            <span>{text.askAi}</span>
          </Button>
          {isFund ? null : (
            <Button
              type="button"
              variant="primary"
              onClick={() => onAnalyze(position)}
              disabled={analyzing}
              className="gap-1.5"
            >
              <Sparkles className="h-4 w-4" aria-hidden="true" />
              <span>{analyzing ? text.analyzing : text.analyze}</span>
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={onClose}>
            {text.close}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <Dialog
      isOpen={Boolean(position)}
      onClose={onClose}
      title={text.positionDetailTitle}
      ariaLabel={text.positionDetailTitle}
      widthClassName="sm:max-w-lg"
    >
      {content}
    </Dialog>
  );
};
