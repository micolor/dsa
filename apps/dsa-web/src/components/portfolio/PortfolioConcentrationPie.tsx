import { useEffect, useRef, useState } from 'react';
import { Cell, Legend, Pie, PieChart, Tooltip } from 'recharts';
import { ChartPie } from 'lucide-react';
import { DashboardPanelHeader } from '../dashboard';
import { EmptyState, Loading } from '../common';
import type { PortfolioText } from '../../locales/featureText';
import { formatUiText } from '../../i18n/uiText';
import { formatPct } from '../../utils/portfolioFormat';
import type { PortfolioRiskResponse } from '../../types/portfolio';
import { MetricMetaRow } from './PortfolioRiskPanels';


export type ConcentrationPieEntry = { name: string; value: number };

export type PortfolioConcentrationMode = 'sector' | 'position' | 'none';

export type SectorCoverageInfo = {
  pct: number;
  classified: number;
  unclassified: number;
  failed: number;
  skipped: number;
};

const PIE_COLORS = ['#00d4ff', '#00ff88', '#ffaa00', '#ff7a45', '#7f8cff', '#ff4466'];

// 集中度饼图不使用 recharts 的 ResponsiveContainer（其在首帧返回 null，等 ResizeObserver
// 测量后在空白区“弹开”出图表）。改为用容器 ref + ResizeObserver 测量尺寸，测量完成前
// 保留 Loading 占位，让图表首次渲染即已是完整尺寸，避免加载时出现“撑开”/弹出动画。
export function SizedConcentrationPie({ data, onItemClick }: {
  data: ConcentrationPieEntry[];
  onItemClick?: (name: string) => void;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState({ width: 0, height: 0 });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      setSize((prev) => (
        prev.width === width && prev.height === height ? prev : { width, height }
      ));
    };
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(el);
      measure();
      return () => observer.disconnect();
    }
    measure();
  }, []);

  const hasSize = size.width > 0 && size.height > 0;

  return (
    <div ref={containerRef} className="h-64">
      {hasSize ? (
        <PieChart width={size.width} height={size.height}>
          <Pie data={data} dataKey="value" nameKey="name" cx="50%" cy="50%" outerRadius={90} isAnimationActive={false}
            style={onItemClick ? { cursor: 'pointer' } : undefined}
            onClick={onItemClick ? (entry: unknown) => {
              const name = (entry as { name?: string } | null)?.name ?? (entry as { payload?: { name?: string } } | null)?.payload?.name;
              if (name) onItemClick(String(name));
            } : undefined}>
            {data.map((entry, index) => (
              <Cell key={`cell-${entry.name}`} fill={PIE_COLORS[index % PIE_COLORS.length]} />
            ))}
          </Pie>
          <Tooltip formatter={(value) => `${Number(value).toFixed(2)}%`} />
          <Legend />
        </PieChart>
      ) : (
        <Loading className="h-64" />
      )}
    </div>
  );
}
export type PortfolioConcentrationPanelProps = {
  text: PortfolioText;
  isLoading: boolean;
  mode: PortfolioConcentrationMode;
  pieData: ConcentrationPieEntry[];
  onItemClick?: (name: string) => void;
  risk: PortfolioRiskResponse | null;
  sectorCoverageInfo: SectorCoverageInfo | null;
};

export function PortfolioConcentrationPanel({ text, isLoading, mode, pieData, onItemClick, risk, sectorCoverageInfo }: PortfolioConcentrationPanelProps) {
  return (
        <div className="glass-card !border-transparent p-4 md:p-5">
          <DashboardPanelHeader
            className="mb-3"
            title={mode === 'sector'
              ? text.sectorConcentration
              : mode === 'position'
                ? text.positionConcentrationFallback
                : text.noConcentrationTitle}
            titleClassName="text-base font-semibold"
          />
          {isLoading ? (
            <Loading className="h-64" />
          ) : pieData.length > 0 ? (
            <SizedConcentrationPie
              data={pieData}
              onItemClick={mode === 'position' ? onItemClick : undefined}
            />
          ) : (
            <EmptyState
              title={text.noConcentrationTitle}
              description={text.noConcentrationDescription}
              icon={<ChartPie className="h-6 w-6" />}
              className="h-64 flex flex-col items-center justify-center border-none bg-transparent px-4 py-0 shadow-none"
            />
          )}
          <div className="mt-3 space-y-1">
            <MetricMetaRow
              label={text.displayScope}
              value={mode === 'sector'
                ? text.sectorDimension
                : mode === 'position'
                  ? text.positionDimensionFallback
                  : text.noConcentrationTitle}
            />
            <MetricMetaRow
              label={text.sectorAlert}
              value={<>{risk?.sectorConcentration?.alert ? text.yes : text.no}{risk?.thresholds?.concentrationAlertPct != null ? formatUiText(text.thresholdSuffix, { value: formatPct(risk.thresholds.concentrationAlertPct) }) : ''}</>}
            />
            <MetricMetaRow
              label={text.topWeight}
              value={formatPct(mode === 'sector'
                ? risk?.sectorConcentration?.topWeightPct
                : risk?.concentration?.topWeightPct)}
            />
            <MetricMetaRow
              label={text.sectorCoverage}
              value={sectorCoverageInfo
                ? formatUiText(text.sectorCoverageValue, {
                    pct: sectorCoverageInfo.pct,
                    classified: sectorCoverageInfo.classified,
                    unclassified: sectorCoverageInfo.unclassified,
                    failed: sectorCoverageInfo.failed > 0 ? formatUiText(text.sectorCoverageFailed, { count: sectorCoverageInfo.failed }) : '',
                    skipped: sectorCoverageInfo.skipped > 0 ? formatUiText(text.sectorCoverageSkipped, { count: sectorCoverageInfo.skipped }) : '',
                  })
                : '--'}
            />
          </div>
        </div>
  );
}
