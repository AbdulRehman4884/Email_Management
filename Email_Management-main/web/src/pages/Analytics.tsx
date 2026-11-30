import React, { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  Send, AlertTriangle, AlertCircle, Mail, MailOpen, MessageCircle, UserMinus, CheckCircle, ArrowRight,
} from 'lucide-react';
import { campaignRecipientCount } from '../lib/apiFields';
import { useCampaignStore } from '../store';
import { dashboardApi } from '../lib/api';
import type { DashboardStats } from '../types';
import { Card, CardContent, StatsCard, PageLoader } from '../components/ui';
import { FollowUpFilters } from '../components/FollowUpFilters';
import { ScopeNotice } from '../components/ScopeNotice';
import { BestSendTimeCard } from '../components/BestSendTimeCard';
import { useReportingScope } from '../lib/reportingScope';

type TimePoint = { day: string; sent: number; delivered: number; opened: number; clicked: number };
type SeriesKey = 'sent' | 'delivered' | 'opened' | 'clicked';

const SERIES_META: Array<{ key: SeriesKey; label: string; color: string }> = [
  { key: 'sent', label: 'Sent', color: '#111827' },
  { key: 'delivered', label: 'Delivered', color: '#22c55e' },
  { key: 'opened', label: 'Opened', color: '#3b82f6' },
  { key: 'clicked', label: 'Replied', color: '#f59e0b' },
];

/** Rate vs list size; caps at 100% if counts ever disagree. */
function ratePctString(numerator: number, listSize: number): string {
  if (listSize <= 0) return '0';
  return Math.min(100, (numerator / listSize) * 100).toFixed(1);
}

/** F-23: smallest "nice" axis maximum (4 whole-number ticks of 1, 2, 2.5 or 5 x 10^n) that fits the data. */
function niceAxisMax(maxValue: number): number {
  if (maxValue <= 4) return 4;
  const raw = maxValue / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((st) => st >= raw && Number.isInteger(st)) ?? 10 * pow;
  return step * 4;
}

/** Smooth cubic-bezier SVG path clamped inside [minY, maxY] so curves stay grounded. */
function buildSmoothPath(pts: Array<{ x: number; y: number }>, minY: number, maxY: number): string {
  if (pts.length === 0) return '';
  if (pts.length === 1) return `M ${pts[0]!.x} ${pts[0]!.y}`;
  const clampY = (y: number) => Math.max(minY, Math.min(maxY, y));
  let d = `M ${pts[0]!.x.toFixed(2)} ${pts[0]!.y.toFixed(2)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] ?? pts[i]!;
    const p1 = pts[i]!;
    const p2 = pts[i + 1]!;
    const p3 = pts[i + 2] ?? p2;
    const cp1x = p1.x + (p2.x - p0.x) / 6;
    const cp1y = clampY(p1.y + (p2.y - p0.y) / 6);
    const cp2x = p2.x - (p3.x - p1.x) / 6;
    const cp2y = clampY(p2.y - (p3.y - p1.y) / 6);
    d += ` C ${cp1x.toFixed(2)} ${cp1y.toFixed(2)}, ${cp2x.toFixed(2)} ${cp2y.toFixed(2)}, ${p2.x.toFixed(2)} ${p2.y.toFixed(2)}`;
  }
  return d;
}

/** F-35: status + colour for a rate against two thresholds; "No data" when nothing was sent. */
function insightLevel(hasData: boolean, value: number, warnAt: number, badAt: number, labels: [string, string, string]) {
  if (!hasData) return { status: 'No data', color: 'bg-gray-100 text-gray-500' };
  if (value < warnAt) return { status: labels[0], color: 'bg-green-100 text-green-700' };
  if (value < badAt) return { status: labels[1], color: 'bg-yellow-100 text-yellow-700' };
  return { status: labels[2], color: 'bg-red-100 text-red-700' };
}

export function Analytics() {
  const { isLoading, fetchCampaigns } = useCampaignStore();
  const { scopeSmtpProfileId, scopedCampaigns, scopedCampaignIds } = useReportingScope();
  const [dashboardStats, setDashboardStats] = useState<DashboardStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [chartView, setChartView] = useState<'monthly' | 'yearly'>('monthly');
  const [selectedAnalyticsCampaignIds, setSelectedAnalyticsCampaignIds] = useState<number[]>([]);
  const [selectedFollowUpJobId, setSelectedFollowUpJobId] = useState<number | null>(null);
  const [visibleSeries, setVisibleSeries] = useState<Record<SeriesKey, boolean>>({
    sent: true,
    delivered: true,
    opened: true,
    clicked: true,
  });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const scopeCampaigns = useMemo(() => {
    if (selectedAnalyticsCampaignIds.length === 0) return scopedCampaigns;
    const allowed = new Set(selectedAnalyticsCampaignIds.map((id) => Number(id)));
    return scopedCampaigns.filter((c) => allowed.has(Number(c.id)));
  }, [scopedCampaigns, selectedAnalyticsCampaignIds]);

  useEffect(() => {
    setSelectedAnalyticsCampaignIds((prev) => {
      if (prev.length === 0) return prev;
      const allowed = new Set(scopedCampaignIds);
      const next = prev.filter((id) => allowed.has(Number(id)));
      return next.length === prev.length ? prev : next;
    });
  }, [scopedCampaignIds]);

  useEffect(() => { fetchCampaigns(); }, [fetchCampaigns]);
  useEffect(() => {
    let alive = true;
    setStatsLoading(true);
    const selected = [...new Set(selectedAnalyticsCampaignIds.map((id) => Number(id)))]
      .filter((n) => Number.isFinite(n) && n > 0)
      .sort((a, b) => a - b);
    // N-26: only an explicit selection is sent as ids; the SMTP scope is applied on the server.
    const params = {
      view: chartView,
      campaignIds: selected.length > 0 ? selected : undefined,
      scopeSmtpId: scopeSmtpProfileId,
      followUpJobId: selectedFollowUpJobId ?? undefined,
    };
    dashboardApi
      .getStats(params)
      .then((data) => {
        if (alive) setDashboardStats(data);
      })
      .catch(() => {
        if (alive) setDashboardStats(null);
      })
      .finally(() => {
        if (alive) setStatsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [chartView, selectedAnalyticsCampaignIds, selectedFollowUpJobId, scopeSmtpProfileId]);

  const totalCampaigns = scopeCampaigns.length;
  const completedCampaigns = scopeCampaigns.filter((c) => c.status === 'completed').length;
  const totalRecipientsFromStore = scopeCampaigns.reduce((sum, c) => sum + (campaignRecipientCount(c) || 0), 0);

  /** Chart/time series from filtered dashboard. Sent/delivered counts + denominator come from API for the same campaign scope (store counts can be stale). */
  const emailsSentCount = dashboardStats?.totalEmailsSent ?? 0;
  const totalEmailsCount =
    dashboardStats?.totalRecipientCountInScope ?? totalRecipientsFromStore;
  const totalDeliveredApi = dashboardStats?.totalDelivered ?? 0;
  const totalComplaints = dashboardStats?.totalComplaints ?? 0;
  const totalFailed = dashboardStats?.totalFailed ?? 0;
  const totalBouncesApi = dashboardStats?.totalBounces ?? 0;
  const totalBounced = totalFailed + totalBouncesApi;
  const totalUnsubscribed = dashboardStats?.totalUnsubscribed ?? 0;
  const openedCount = dashboardStats?.totalOpened ?? 0;
  const repliedCount = dashboardStats?.totalReplied ?? 0;

  const deliveryRate = ratePctString(totalDeliveredApi, emailsSentCount);
  // GEN (bounce rate): failed sends have no sent_at, so they are not in emailsSentCount. The rate is
  // (bounced + failed) out of all attempted sends (sent + failed), so it is never inflated.
  const bounceRate = ratePctString(totalBounced, emailsSentCount + totalFailed);
  const openRate = ratePctString(openedCount, emailsSentCount);
  const replyRate = ratePctString(repliedCount, emailsSentCount);
  const unsubRate = ratePctString(totalUnsubscribed, emailsSentCount);

  const hasEmailMetrics =
    emailsSentCount > 0 || openedCount > 0 || repliedCount > 0 || totalBounced > 0;
  // F-35: with nothing sent there is nothing to judge deliverability on.
  const hasSends = emailsSentCount + totalFailed > 0;
  const complaintRatePct = emailsSentCount > 0 ? (totalComplaints / emailsSentCount) * 100 : 0;
  const bounceRateNum = Number(bounceRate);

  const statusBreakdown = [
    { status: 'Completed', count: completedCampaigns, color: 'bg-green-500', pct: totalCampaigns > 0 ? Math.round((completedCampaigns / totalCampaigns) * 100) : 0 },
    { status: 'In Progress', count: scopeCampaigns.filter((c) => c.status === 'in_progress').length, color: 'bg-yellow-500', pct: totalCampaigns > 0 ? Math.round((scopeCampaigns.filter((c) => c.status === 'in_progress').length / totalCampaigns) * 100) : 0 },
    { status: 'Scheduled', count: scopeCampaigns.filter((c) => c.status === 'scheduled').length, color: 'bg-blue-500', pct: totalCampaigns > 0 ? Math.round((scopeCampaigns.filter((c) => c.status === 'scheduled').length / totalCampaigns) * 100) : 0 },
    { status: 'Draft', count: scopeCampaigns.filter((c) => c.status === 'draft').length, color: 'bg-gray-400', pct: totalCampaigns > 0 ? Math.round((scopeCampaigns.filter((c) => c.status === 'draft').length / totalCampaigns) * 100) : 0 },
    { status: 'Paused', count: scopeCampaigns.filter((c) => c.status === 'paused').length, color: 'bg-orange-500', pct: totalCampaigns > 0 ? Math.round((scopeCampaigns.filter((c) => c.status === 'paused').length / totalCampaigns) * 100) : 0 },
  ];

  const funnelSteps = [
    {
      label: 'Sent',
      value: emailsSentCount,
      rate: emailsSentCount > 0 ? '100%' : '0%',
      sub: totalEmailsCount > 0 ? `of ${totalEmailsCount.toLocaleString()} recipients` : 'emails sent',
      icon: Send,
      iconBg: 'bg-gray-100',
      iconColor: 'text-gray-600',
    },
    {
      label: 'Delivered',
      value: totalDeliveredApi,
      rate: `${deliveryRate}%`,
      sub: 'of sent',
      icon: CheckCircle,
      iconBg: 'bg-green-50',
      iconColor: 'text-green-600',
    },
    {
      label: 'Opened',
      value: openedCount,
      rate: `${openRate}%`,
      sub: totalDeliveredApi > 0 ? `${ratePctString(openedCount, totalDeliveredApi)}% of delivered` : 'of sent',
      icon: MailOpen,
      iconBg: 'bg-blue-50',
      iconColor: 'text-blue-500',
    },
    {
      label: 'Replied',
      value: repliedCount,
      rate: `${replyRate}%`,
      sub: openedCount > 0 ? `${ratePctString(repliedCount, openedCount)}% of opened` : 'of sent',
      icon: MessageCircle,
      iconBg: 'bg-purple-50',
      iconColor: 'text-purple-500',
    },
  ];

  const perfBars = [
    { label: 'Delivery Rate', value: Number(deliveryRate), color: 'bg-green-500' },
    { label: 'Open Rate', value: Number(openRate), color: 'bg-blue-500' },
    { label: 'Reply Rate', value: Number(replyRate), color: 'bg-purple-500' },
    { label: 'Bounce Rate', value: Number(bounceRate), color: 'bg-red-500' },
  ];

  const topCampaigns = dashboardStats?.topCampaigns ?? [];
  const chartData: TimePoint[] = dashboardStats?.timeSeries ?? [];
  const activeSeriesList = SERIES_META.filter((s) => visibleSeries[s.key]);
  const chartMaxRaw = Math.max(
    1,
    ...chartData.flatMap((p) => activeSeriesList.map((s) => p[s.key]))
  );
  const chartMax = niceAxisMax(chartMaxRaw);
  const chartWidth = 1000;
  const chartHeight = 260;
  const marginLeft = 72;
  const marginRight = 16;
  const marginTop = 14;
  const marginBottom = 40;
  const plotWidth = chartWidth - marginLeft - marginRight;
  const plotHeight = chartHeight - marginTop - marginBottom;
  const baselineY = marginTop + plotHeight;

  const xForIndex = (idx: number) => {
    if (chartData.length <= 1) return marginLeft + plotWidth / 2;
    return marginLeft + (idx / (chartData.length - 1)) * plotWidth;
  };
  const yForValue = (value: number) => marginTop + (1 - value / chartMax) * plotHeight;

  const xTickIndices = React.useMemo(() => {
    if (chartData.length === 0) return [];
    if (chartView === 'yearly') return chartData.map((_, i) => i);
    const lastIdx = chartData.length - 1;
    const set = new Set<number>([0, lastIdx]);
    for (let i = 7; i < lastIdx; i += 7) set.add(i);

    // Prevent end-of-month collisions like "Apr 29" and "Apr 30".
    const sorted = Array.from(set).sort((a, b) => a - b);
    // F-23: an end-anchored last label needs room for a whole label on its left.
    const minTickGapPx = 80;
    const result: number[] = [];
    for (const idx of sorted) {
      const prev = result[result.length - 1];
      if (prev == null) {
        result.push(idx);
        continue;
      }
      const gap = Math.abs(xForIndex(idx) - xForIndex(prev));
      if (gap >= minTickGapPx) {
        result.push(idx);
      } else if (idx === lastIdx) {
        // Keep the final label and replace the crowded previous one.
        result[result.length - 1] = idx;
      }
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartData, chartView, plotWidth]);

  const verticalGridIndices = React.useMemo(() => {
    if (chartData.length === 0) return [];
    if (chartView === 'yearly') return chartData.map((_, i) => i);
    // Weekly vertical guides in monthly view to reduce noise
    return xTickIndices;
  }, [chartData, chartView, xTickIndices]);

  const toggleSeries = (key: SeriesKey) => {
    setVisibleSeries((prev) => {
      const enabledCount = Object.values(prev).filter(Boolean).length;
      if (prev[key] && enabledCount <= 1) return prev;
      return { ...prev, [key]: !prev[key] };
    });
  };

  const handleChartMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    if (chartData.length === 0) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * chartWidth;
    if (svgX < marginLeft - 12 || svgX > chartWidth - marginRight + 12) {
      setHoverIdx(null);
      return;
    }
    if (chartData.length === 1) {
      setHoverIdx(0);
      return;
    }
    const rawIdx = Math.round(((svgX - marginLeft) / plotWidth) * (chartData.length - 1));
    setHoverIdx(Math.max(0, Math.min(chartData.length - 1, rawIdx)));
  };

  if (isLoading) return <PageLoader />;

  const hoveredPoint = hoverIdx != null ? chartData[hoverIdx] : undefined;

  return (
    <div className="app-page-shell space-y-6 w-full max-w-full">
      <style>{`
        .analytics-funnel-flow {
          display: grid;
          grid-template-columns: minmax(0, 1fr);
          gap: 0.75rem;
          align-items: center;
        }
        .analytics-funnel-arrow {
          display: none;
        }
        @media (min-width: 768px) {
          .analytics-funnel-flow {
            grid-template-columns: minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr) auto minmax(0, 1fr);
            gap: 0.75rem;
          }
          .analytics-funnel-arrow {
            display: flex;
            align-items: center;
            justify-content: center;
            color: #9ca3af;
          }
        }
      `}</style>

      <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4 w-full max-w-full">
        <div className="min-w-0">
          <h1 className="text-2xl font-bold text-gray-900">Analytics</h1>
          <p className="text-gray-500 mt-0.5 text-sm">Email performance and campaign insights</p>
          <ScopeNotice className="mt-1" />
          {selectedAnalyticsCampaignIds.length > 0 && (
            <p className="text-xs text-gray-600 mt-1">
              Showing data for {selectedAnalyticsCampaignIds.length} selected campaign
              {selectedAnalyticsCampaignIds.length === 1 ? '' : 's'} — charts and totals match this filter.
            </p>
          )}
        </div>
        <FollowUpFilters
          campaigns={scopedCampaigns}
          selectedCampaignIds={selectedAnalyticsCampaignIds}
          onCampaignChange={setSelectedAnalyticsCampaignIds}
          selectedJobId={selectedFollowUpJobId}
          onJobChange={setSelectedFollowUpJobId}
        />
      </div>

      <div
        className={`space-y-6 transition-opacity ${
          statsLoading ? 'pointer-events-none opacity-50' : 'opacity-100'
        }`}
      >
        {totalComplaints > 0 && (
          <div className="flex items-center gap-2 p-3 bg-yellow-50 border border-yellow-200 rounded-lg text-yellow-800 text-sm">
            <AlertTriangle className="w-4 h-4 flex-shrink-0" />
            <span>{totalComplaints} spam complaints detected — review content.</span>
          </div>
        )}

        {/* Top metrics — 3x2 summary cards */}
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          <StatsCard title="Total Sent" value={emailsSentCount.toLocaleString()} icon={Send} iconColor="text-gray-500" iconBgColor="bg-gray-100" />
          {/* U-05: red only when the bounce rate is high. F-34: no made-up trend on Open Rate. */}
          <StatsCard title="Bounced" value={totalBounced.toLocaleString()} change={hasSends ? `${bounceRate}%` : undefined} changeType={bounceRateNum >= 5 ? 'negative' : 'neutral'} icon={AlertCircle} iconColor="text-orange-500" iconBgColor="bg-orange-50" />
          <StatsCard title="Open Rate" value={`${openRate}%`} icon={MailOpen} iconColor="text-blue-500" iconBgColor="bg-blue-50" />
          <StatsCard title="Reply Rate" value={`${replyRate}%`} icon={MessageCircle} iconColor="text-purple-500" iconBgColor="bg-purple-50" />
          <StatsCard title="Bounce Rate" value={`${bounceRate}%`} icon={AlertTriangle} iconColor="text-red-500" iconBgColor="bg-red-50" />
          <StatsCard title="Unsub Rate" value={`${unsubRate}%`} icon={UserMinus} iconColor="text-gray-500" iconBgColor="bg-gray-100" />
        </div>

        {/* Performance Over Time */}
        <Card>
          <CardContent>
            {/* U-12: header, toggle and legend wrap on narrow screens. */}
            <div className="flex flex-wrap items-center justify-between mb-4 gap-3">
              <div className="min-w-0">
                <h2 className="text-base font-semibold text-gray-900">Performance Over Time</h2>
                <p className="text-xs text-gray-500">
                  {/* F-23: subtitle matches the toggle. */}
                  {chartView === 'monthly' ? 'Monthly view - one point per day' : 'Yearly view - one point per month (last 12 months)'}
                  {selectedAnalyticsCampaignIds.length > 0 ? ' · Selected campaigns only' : ''}
                </p>
              </div>
              <div className="flex items-center gap-3 flex-wrap justify-end">
                <div className="inline-flex rounded-md border border-gray-200 overflow-hidden">
                  <button
                    type="button"
                    className={`px-3 py-1.5 text-xs font-medium ${chartView === 'monthly' ? 'bg-gray-900 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                    onClick={() => setChartView('monthly')}
                  >
                    Monthly
                  </button>
                  <button
                    type="button"
                    className={`px-3 py-1.5 text-xs font-medium border-l border-gray-200 ${chartView === 'yearly' ? 'bg-gray-900 text-white' : 'bg-white text-gray-600 hover:bg-gray-50'}`}
                    onClick={() => setChartView('yearly')}
                  >
                    Yearly
                  </button>
                </div>
                {/* F-23: legend matches the four drawn lines (clickable to filter series). */}
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  {SERIES_META.map((s) => {
                    const active = visibleSeries[s.key];
                    return (
                      <button
                        key={s.key}
                        type="button"
                        onClick={() => toggleSeries(s.key)}
                        className="inline-flex items-center gap-1 px-2 py-1 rounded-full border border-gray-200 hover:bg-gray-50 transition-opacity"
                        style={{ opacity: active ? 1 : 0.4 }}
                        title={active ? `Hide ${s.label}` : `Show ${s.label}`}
                      >
                        <span aria-hidden style={{ width: 8, height: 8, borderRadius: 9999, background: s.color, display: 'inline-block' }} />
                        <span className="text-gray-700 font-medium">{s.label}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Phones: the chart keeps a readable size (min 720px wide) and scrolls sideways inside this box; the page itself does not scroll. */}
            <div className="relative rounded-lg border border-gray-100 p-2 bg-white overflow-x-auto">
              {chartData.length > 0 ? (
                <div className="relative" style={{ minWidth: 720 }}>
                  <svg
                    viewBox={`0 0 ${chartWidth} ${chartHeight}`}
                    className="w-full"
                    style={{ height: 270, display: 'block' }}
                    onMouseMove={handleChartMouseMove}
                    onMouseLeave={() => setHoverIdx(null)}
                  >
                    <defs>
                      {SERIES_META.map((s) => (
                        <linearGradient key={s.key} id={`analytics-grad-${s.key}`} x1="0" y1="0" x2="0" y2="1">
                          <stop offset="0%" stopColor={s.color} stopOpacity="0.16" />
                          <stop offset="100%" stopColor={s.color} stopOpacity="0.01" />
                        </linearGradient>
                      ))}
                    </defs>

                    {[0, 0.25, 0.5, 0.75, 1].map((step) => {
                      const y = marginTop + step * plotHeight;
                      const tickValue = Math.round((1 - step) * chartMax);
                      return (
                        <g key={`y-${step}`}>
                          <line x1={marginLeft} y1={y} x2={chartWidth - marginRight} y2={y} stroke="#e5e7eb" strokeWidth="1" strokeDasharray="3 4" />
                          <text x={marginLeft - 10} y={y + 4} textAnchor="end" fontSize="11" fill="#6b7280">
                            {tickValue}
                          </text>
                        </g>
                      );
                    })}

                    {verticalGridIndices.map((idx) => {
                      const x = xForIndex(idx);
                      return (
                        <line
                          key={`x-${idx}`}
                          x1={x}
                          y1={marginTop}
                          x2={x}
                          y2={baselineY}
                          stroke="#eef2f7"
                          strokeWidth="1"
                        />
                      );
                    })}

                    {activeSeriesList.map((s) => {
                      const pts = chartData.map((p, idx) => ({
                        x: xForIndex(idx),
                        y: yForValue(p[s.key]),
                      }));
                      const linePath = buildSmoothPath(pts, marginTop, baselineY);
                      const first = pts[0];
                      const last = pts[pts.length - 1];
                      const areaPath =
                        pts.length > 1 && first && last
                          ? `${linePath} L ${last.x.toFixed(2)} ${baselineY.toFixed(2)} L ${first.x.toFixed(2)} ${baselineY.toFixed(2)} Z`
                          : '';
                      return (
                        <g key={s.key}>
                          {areaPath && <path d={areaPath} fill={`url(#analytics-grad-${s.key})`} />}
                          {pts.length > 1 && (
                            <path
                              d={linePath}
                              fill="none"
                              stroke={s.color}
                              strokeWidth="2.5"
                              strokeLinejoin="round"
                              strokeLinecap="round"
                            />
                          )}
                          {pts.length <= 16 &&
                            pts.map((pt, idx) => (
                              <circle
                                key={`${s.key}-pt-${idx}`}
                                cx={pt.x}
                                cy={pt.y}
                                r={3}
                                fill="#ffffff"
                                stroke={s.color}
                                strokeWidth={2}
                              />
                            ))}
                        </g>
                      );
                    })}

                    {hoverIdx != null && hoveredPoint && (
                      <g>
                        <line
                          x1={xForIndex(hoverIdx)}
                          y1={marginTop}
                          x2={xForIndex(hoverIdx)}
                          y2={baselineY}
                          stroke="#9ca3af"
                          strokeWidth="1"
                          strokeDasharray="3 3"
                        />
                        {activeSeriesList.map((s) => (
                          <circle
                            key={`hover-${s.key}`}
                            cx={xForIndex(hoverIdx)}
                            cy={yForValue(hoveredPoint[s.key])}
                            r={4.5}
                            fill={s.color}
                            stroke="#ffffff"
                            strokeWidth={2}
                          />
                        ))}
                      </g>
                    )}

                    {xTickIndices.map((idx) => (
                      <text
                        key={`lbl-${chartData[idx]?.day}-${idx}`}
                        x={xForIndex(idx)}
                        y={chartHeight - 8}
                        textAnchor={idx === 0 ? 'start' : idx === chartData.length - 1 ? 'end' : 'middle'}
                        fontSize="11"
                        fill="#6b7280"
                      >
                        {chartData[idx]?.day}
                      </text>
                    ))}
                  </svg>

                  {hoverIdx != null && hoveredPoint && (
                    <div
                      className="pointer-events-none absolute bg-white border border-gray-200 rounded-lg shadow-lg p-3 text-xs"
                      style={{
                        top: 10,
                        left: hoverIdx > chartData.length * 0.65 ? undefined : `calc(${(xForIndex(hoverIdx) / chartWidth) * 100}% + 12px)`,
                        right: hoverIdx > chartData.length * 0.65 ? `calc(${((chartWidth - xForIndex(hoverIdx)) / chartWidth) * 100}% + 12px)` : undefined,
                        minWidth: 150,
                        zIndex: 10,
                      }}
                    >
                      <p className="font-semibold text-gray-900 mb-1">{hoveredPoint.day}</p>
                      <div className="space-y-1">
                        {activeSeriesList.map((s) => (
                          <div key={s.key} className="flex items-center justify-between gap-3">
                            <span className="flex items-center gap-1 text-gray-600">
                              <span style={{ width: 7, height: 7, borderRadius: 9999, background: s.color, display: 'inline-block' }} />
                              {s.label}
                            </span>
                            <span className="font-semibold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {hoveredPoint[s.key].toLocaleString()}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ) : (
                <div className="flex items-center justify-center text-sm text-gray-400" style={{ height: 270 }}>
                  No time-series data yet
                </div>
              )}
            </div>
          </CardContent>
        </Card>

        {/* Email Funnel — 4-stage visual conversion flow */}
        <Card>
          <CardContent>
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <div>
                <h2 className="text-base font-semibold text-gray-900">Email Funnel</h2>
                <p className="text-xs text-gray-500">Conversion through email stages</p>
              </div>
              {hasEmailMetrics && (
                <div className="flex flex-wrap items-center gap-3 text-xs text-gray-500">
                  <span>Bounced / Failed: <strong className="text-gray-700">{totalBounced.toLocaleString()}</strong> ({bounceRate}%)</span>
                  <span>Unsubscribed: <strong className="text-gray-700">{totalUnsubscribed.toLocaleString()}</strong> ({unsubRate}%)</span>
                </div>
              )}
            </div>

            {hasEmailMetrics ? (
              <div className="analytics-funnel-flow">
                {funnelSteps.map((step, idx) => {
                  const Icon = step.icon;
                  return (
                    <React.Fragment key={step.label}>
                      <div className="bg-gray-50 border border-gray-200 rounded-xl p-4 flex items-start gap-3">
                        <div className={`w-9 h-9 rounded-lg flex items-center justify-center flex-shrink-0 ${step.iconBg}`}>
                          <Icon className={`w-4 h-4 ${step.iconColor}`} />
                        </div>
                        <div className="min-w-0">
                          <p className="text-xs font-medium text-gray-500">{step.label}</p>
                          <p className="text-xl font-bold text-gray-900 mt-0.5" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {step.value.toLocaleString()}
                          </p>
                          <p className="text-xs text-gray-500 mt-0.5" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            <span className="font-semibold text-gray-700">{step.rate}</span> · {step.sub}
                          </p>
                        </div>
                      </div>
                      {idx < funnelSteps.length - 1 && (
                        <div className="analytics-funnel-arrow" aria-hidden>
                          <ArrowRight className="w-4 h-4" />
                        </div>
                      )}
                    </React.Fragment>
                  );
                })}
              </div>
            ) : (
              <div className="text-center py-8 text-gray-400">
                <Mail className="w-8 h-8 mx-auto mb-2 text-gray-300" />
                <p className="text-sm">No email data yet</p>
                <p className="text-xs mt-1">Send your first campaign to see funnel metrics</p>
              </div>
            )}
          </CardContent>
        </Card>

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
          {/* Performance Overview */}
          <Card>
            <CardContent>
              <h2 className="text-base font-semibold text-gray-900 mb-4">Performance Overview</h2>
              <div className="space-y-3">
                {perfBars.map((item) => (
                  <div key={item.label}>
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-sm text-gray-600">{item.label}</span>
                      <span className="text-sm font-semibold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                        {hasSends ? `${item.value}%` : '–'}
                      </span>
                    </div>
                    <div className="h-2 bg-gray-100 rounded-full overflow-hidden">
                      <div className={`h-full ${item.color} rounded-full transition-all duration-500`} style={{ width: `${item.value}%` }} />
                    </div>
                  </div>
                ))}
              </div>

              <h3 className="text-sm font-semibold text-gray-900 mt-6 mb-3">Campaign Status</h3>
              <div className="space-y-2">
                {statusBreakdown.map((item) => (
                  <div key={item.status} className="flex items-center justify-between text-sm">
                    <div className="flex items-center gap-2">
                      <span className={`w-2.5 h-2.5 rounded-full ${item.color}`}></span>
                      <span className="text-gray-600">{item.status}</span>
                    </div>
                    <span className="text-gray-900 font-medium" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {item.pct}% <span className="text-gray-400 font-normal">({item.count})</span>
                    </span>
                  </div>
                ))}
              </div>
            </CardContent>
          </Card>

          {/* Top Campaigns + Best Send Time + Deliverability */}
          <div className="space-y-6">
            <Card>
              <CardContent>
                <div className="flex items-center justify-between mb-4">
                  <h2 className="text-base font-semibold text-gray-900">Top Campaigns</h2>
                  <span className="text-xs text-gray-500">Sent · Open rate</span>
                </div>
                {topCampaigns.length > 0 ? (
                  <div className="space-y-3">
                    {topCampaigns.map((c, i) => {
                      const cOpenRate = c.sent > 0 ? Math.min(100, Math.round((c.opened / c.sent) * 100)) : 0;
                      return (
                        <Link
                          key={c.id}
                          to={`/campaigns/${c.id}`}
                          className="flex items-center gap-3 rounded-lg p-1.5 -ml-1 hover:bg-gray-50 transition-colors"
                        >
                          <div className="w-7 h-7 bg-gray-100 rounded-lg flex items-center justify-center text-xs font-bold text-gray-500 flex-shrink-0">
                            {i + 1}
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-gray-900 truncate">{c.name}</p>
                            <p className="text-xs text-gray-500 truncate">{c.subject}</p>
                          </div>
                          <div className="text-right flex-shrink-0" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            <p className="text-sm font-semibold text-gray-900">{c.sent.toLocaleString()}</p>
                            <p className="text-xs text-gray-500">{cOpenRate}% open</p>
                          </div>
                        </Link>
                      );
                    })}
                  </div>
                ) : (
                  <p className="text-sm text-gray-400 text-center py-4">No campaigns have sent emails yet</p>
                )}
              </CardContent>
            </Card>

            {selectedFollowUpJobId == null && (
              <BestSendTimeCard campaignIds={selectedAnalyticsCampaignIds} scopeSmtpId={scopeSmtpProfileId} />
            )}

            <Card>
              <CardContent>
                <h2 className="text-base font-semibold text-gray-900 mb-3">Deliverability Insights</h2>
                {/* F-35: judged from real bounce / complaint rates, and only once something was sent. */}
                {!hasSends && <p className="text-xs text-gray-500 mb-2">Not enough data yet. Send a campaign to see deliverability insights.</p>}
                <div className="space-y-2">
                  {[
                    { label: 'Bounce Health', ...insightLevel(hasSends, bounceRateNum, 2, 5, ['Healthy', 'Watch', 'Warning']) },
                    { label: 'Spam Risk', ...insightLevel(hasSends, complaintRatePct, 0.1, 0.3, ['Low', 'Medium', 'High']) },
                    { label: 'List Quality', ...insightLevel(hasSends, bounceRateNum + complaintRatePct, 2, 5, ['Good', 'Fair', 'Poor']) },
                  ].map((item) => (
                    <div key={item.label} className="flex items-center justify-between py-1">
                      <span className="text-sm text-gray-600">{item.label}</span>
                      <span className={`text-xs font-medium px-2 py-0.5 rounded-full ${item.color}`}>{item.status}</span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          </div>
        </div>
      </div>
    </div>
  );
}
