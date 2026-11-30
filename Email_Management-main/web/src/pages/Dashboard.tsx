import React, { useEffect, useMemo, useState } from 'react';
import type { LucideIcon } from 'lucide-react';
import { Link } from 'react-router-dom';
import {
  Activity,
  ArrowRight,
  BarChart3,
  BookOpen,
  CalendarCheck,
  CheckCircle,
  Flame,
  Inbox,
  Mail,
  MailOpen,
  MessageCircle,
  Pencil,
  Send,
  Trophy,
  Users,
} from 'lucide-react';
import { campaignRecipientCount } from '../lib/apiFields';
import { useCampaignStore } from '../store';
import { buttonClassName, Card, CardContent, StatusBadge, PageLoader } from '../components/ui';
import { useReportingScope } from '../lib/reportingScope';
import { ScopeNotice } from '../components/ScopeNotice';
import { campaignApi, crmApi, dashboardApi, type CrmSummary } from '../lib/api';
import { useCrmEnabled } from '../lib/crmAccess';
import type { CampaignStats, DashboardStats } from '../types';

type TimePoint = { day: string; sent: number; delivered: number; opened: number; clicked: number };
type SeriesKey = 'sent' | 'delivered' | 'opened' | 'clicked';

const SERIES_META: Array<{ key: SeriesKey; label: string; color: string }> = [
  { key: 'sent', label: 'Sent', color: '#111827' },
  { key: 'delivered', label: 'Delivered', color: '#22c55e' },
  { key: 'opened', label: 'Opened', color: '#3b82f6' },
  { key: 'clicked', label: 'Replied', color: '#f59e0b' },
];

/** Smallest "nice" axis maximum (4 whole-number steps of 1, 2, 2.5 or 5 x 10^n). */
function niceAxisMax(maxValue: number): number {
  if (maxValue <= 4) return 4;
  const raw = maxValue / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((st) => st >= raw && Number.isInteger(st)) ?? 10 * pow;
  return step * 4;
}

/** Smooth cubic-bezier SVG path clamped inside [minY, maxY] so curves never dip below zero. */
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

function ratePctString(numerator: number, denominator: number): string {
  if (denominator <= 0) return '0.0';
  return Math.min(100, (numerator / denominator) * 100).toFixed(1);
}

/** Compact KPI tile matching the clean executive dashboard aesthetic. */
function StatTile({
  title,
  value,
  sub,
  icon: Icon,
  accentBg,
  accentFg,
  to,
}: {
  title: string;
  value: string | number;
  sub?: string;
  icon: LucideIcon;
  accentBg: string;
  accentFg: string;
  to?: string;
}) {
  const inner = (
    <div className="bg-white border border-gray-200 rounded-2xl p-4 hover:shadow-sm hover:border-gray-300 transition-all h-full">
      <div className="flex items-start justify-between gap-2">
        <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">{title}</p>
        <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${accentBg}`}>
          <Icon className={`w-4 h-4 ${accentFg}`} />
        </div>
      </div>
      <p className="mt-2 text-2xl font-bold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
        {value}
      </p>
      {sub && <p className="mt-1 text-xs text-gray-400 truncate">{sub}</p>}
    </div>
  );
  return to ? <Link to={to} className="block h-full">{inner}</Link> : inner;
}

function fmtDate(d: string | Date | null | undefined): string {
  if (!d) return '—';
  try {
    return new Date(d).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '—';
  }
}

export function Dashboard() {
  const { isLoading, fetchCampaigns } = useCampaignStore();
  const { scopeSmtpProfileId, scopedCampaigns } = useReportingScope();
  const crmEnabled = useCrmEnabled();

  const [chartView, setChartView] = useState<'monthly' | 'yearly'>('monthly');
  const [stats, setStats] = useState<DashboardStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);
  const [crmSummary, setCrmSummary] = useState<CrmSummary | null>(null);
  const [needsReplyCounts, setNeedsReplyCounts] = useState<{ waiting: number; overdue: number } | null>(null);
  const [recentStatsById, setRecentStatsById] = useState<Record<number, CampaignStats>>({});
  const [visibleSeries, setVisibleSeries] = useState<Record<SeriesKey, boolean>>({
    sent: true,
    delivered: true,
    opened: true,
    clicked: true,
  });
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  useEffect(() => {
    fetchCampaigns();
  }, [fetchCampaigns]);

  useEffect(() => {
    let alive = true;
    setStatsLoading(true);
    dashboardApi
      .getStats({ view: chartView, scopeSmtpId: scopeSmtpProfileId })
      .then((data) => {
        if (alive) setStats(data);
      })
      .catch(() => {
        if (alive) setStats(null);
      })
      .finally(() => {
        if (alive) setStatsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [chartView, scopeSmtpProfileId]);

  useEffect(() => {
    if (!crmEnabled) {
      setCrmSummary(null);
      setNeedsReplyCounts(null);
      return;
    }
    let alive = true;
    crmApi
      .getSummary({})
      .then((s) => {
        if (alive) setCrmSummary(s);
      })
      .catch(() => {
        if (alive) setCrmSummary(null);
      });
    crmApi
      .getNeedsReply(false)
      .then((r) => {
        if (alive) setNeedsReplyCounts({ waiting: r.counts.waiting, overdue: r.counts.overdue });
      })
      .catch(() => {
        if (alive) setNeedsReplyCounts(null);
      });
    return () => {
      alive = false;
    };
  }, [crmEnabled]);

  const totalCampaigns = scopedCampaigns.length;
  const activeCampaigns = scopedCampaigns.filter(
    (c) => c.status === 'in_progress' || c.status === 'scheduled'
  ).length;
  const completedCampaigns = scopedCampaigns.filter((c) => c.status === 'completed').length;
  const draftCampaigns = scopedCampaigns.filter((c) => c.status === 'draft').length;
  const pausedCampaigns = scopedCampaigns.filter((c) => c.status === 'paused').length;

  const recentCampaigns = useMemo(
    () =>
      [...scopedCampaigns]
        .sort((a, b) => {
          const tb = new Date(b.updatedAt || b.createdAt).getTime();
          const ta = new Date(a.updatedAt || a.createdAt).getTime();
          return tb - ta;
        })
        .slice(0, 5),
    [scopedCampaigns]
  );

  const recentIdsKey = recentCampaigns.map((c) => c.id).join(',');
  useEffect(() => {
    if (recentCampaigns.length === 0) {
      setRecentStatsById({});
      return;
    }
    let alive = true;
    Promise.allSettled(recentCampaigns.map((c) => campaignApi.getStats(c.id))).then((results) => {
      if (!alive) return;
      const next: Record<number, CampaignStats> = {};
      results.forEach((res, idx) => {
        if (res.status === 'fulfilled') {
          const c = recentCampaigns[idx];
          if (c) next[c.id] = res.value;
        }
      });
      setRecentStatsById(next);
    });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [recentIdsKey]);

  const emailsSent = stats?.totalEmailsSent ?? 0;
  const delivered = stats?.totalDelivered ?? 0;
  const opened = stats?.totalOpened ?? 0;
  const replied = stats?.totalReplied ?? 0;
  const totalFailed = stats?.totalFailed ?? 0;
  const totalBounced = (stats?.totalBounces ?? 0) + totalFailed;
  const totalRecipientsInScope =
    stats?.totalRecipientCountInScope ??
    scopedCampaigns.reduce((sum, c) => sum + (campaignRecipientCount(c) || 0), 0);

  const emailsSentDisplay = statsLoading && stats == null ? '…' : emailsSent.toLocaleString();
  const deliveryRate = ratePctString(delivered, emailsSent);
  const openRate = ratePctString(opened, emailsSent);
  const replyRate = ratePctString(replied, emailsSent);
  const bounceRate = ratePctString(totalBounced, emailsSent + totalFailed);

  const breakdown = [
    { label: 'Active', count: activeCampaigns, bar: 'bg-green-500' },
    { label: 'Completed', count: completedCampaigns, bar: 'bg-emerald-500' },
    { label: 'Draft', count: draftCampaigns, bar: 'bg-gray-400' },
    { label: 'Paused', count: pausedCampaigns, bar: 'bg-purple-500' },
  ];

  // ── Chart geometry ──
  const chartData: TimePoint[] = stats?.timeSeries ?? [];
  const activeSeriesList = SERIES_META.filter((s) => visibleSeries[s.key]);
  const chartMaxRaw = Math.max(
    1,
    ...chartData.flatMap((p) => activeSeriesList.map((s) => p[s.key]))
  );
  const chartMax = niceAxisMax(chartMaxRaw);
  const chartWidth = 960;
  const chartHeight = 250;
  const marginLeft = 56;
  const marginRight = 16;
  const marginTop = 14;
  const marginBottom = 36;
  const plotWidth = chartWidth - marginLeft - marginRight;
  const plotHeight = chartHeight - marginTop - marginBottom;
  const baselineY = marginTop + plotHeight;

  const xForIndex = (idx: number) => {
    if (chartData.length <= 1) return marginLeft + plotWidth / 2;
    return marginLeft + (idx / (chartData.length - 1)) * plotWidth;
  };
  const yForValue = (value: number) => marginTop + (1 - value / chartMax) * plotHeight;

  const xTickIndices = useMemo(() => {
    if (chartData.length === 0) return [];
    if (chartView === 'yearly') return chartData.map((_, i) => i);
    const lastIdx = chartData.length - 1;
    const set = new Set<number>([0, lastIdx]);
    for (let i = 7; i < lastIdx; i += 7) set.add(i);
    const sorted = Array.from(set).sort((a, b) => a - b);
    const minTickGapPx = 78;
    const result: number[] = [];
    for (const idx of sorted) {
      const prev = result[result.length - 1];
      if (prev == null) {
        result.push(idx);
        continue;
      }
      const gap = Math.abs(xForIndex(idx) - xForIndex(prev));
      if (gap >= minTickGapPx) result.push(idx);
      else if (idx === lastIdx) result[result.length - 1] = idx;
    }
    return result;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chartData, chartView]);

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

  const kpis = crmSummary?.kpis;
  const hasCrmKpis = Boolean(crmEnabled && kpis);

  // Real, actionable next steps derived from user's live workspace state.
  const nextSteps = useMemo(() => {
    const items: Array<{ label: string; meta: string; to: string }> = [];
    if ((needsReplyCounts?.waiting ?? 0) > 0) {
      items.push({
        label: `Reply to ${needsReplyCounts!.waiting} waiting lead${needsReplyCounts!.waiting === 1 ? '' : 's'}`,
        meta: needsReplyCounts!.overdue > 0 ? `${needsReplyCounts!.overdue} overdue` : 'Inbox',
        to: '/inbox',
      });
    }
    if (draftCampaigns > 0) {
      items.push({
        label: `Launch ${draftCampaigns} draft campaign${draftCampaigns === 1 ? '' : 's'}`,
        meta: 'Campaigns',
        to: '/campaigns',
      });
    }
    if (pausedCampaigns > 0) {
      items.push({
        label: `Review ${pausedCampaigns} paused campaign${pausedCampaigns === 1 ? '' : 's'}`,
        meta: 'Paused',
        to: '/campaigns',
      });
    }
    if (activeCampaigns > 0) {
      items.push({
        label: `Monitor ${activeCampaigns} active campaign${activeCampaigns === 1 ? '' : 's'}`,
        meta: 'Analytics',
        to: '/analytics',
      });
    }
    if (totalCampaigns === 0) {
      items.push({
        label: 'Create your first email campaign',
        meta: 'Get started',
        to: '/campaigns/create',
      });
    }
    if (hasCrmKpis && (kpis?.hot ?? 0) > 0) {
      items.push({
        label: `Follow up with ${kpis!.hot} hot lead${kpis!.hot === 1 ? '' : 's'}`,
        meta: 'CRM',
        to: '/crm',
      });
    }
    return items.slice(0, 4);
  }, [needsReplyCounts, draftCampaigns, pausedCampaigns, activeCampaigns, totalCampaigns, hasCrmKpis, kpis]);

  if (isLoading) {
    return <PageLoader />;
  }

  const hoveredPoint = hoverIdx != null ? chartData[hoverIdx] : undefined;

  return (
    <div className="app-page-shell space-y-6">
      <style>{`
        .dash-kpi-row-5 {
          display: grid;
          grid-template-columns: repeat(1, minmax(0, 1fr));
          gap: 1rem;
        }
        .dash-main-layout {
          display: grid;
          grid-template-columns: minmax(0, 1fr);
          gap: 1.5rem;
          align-items: start;
        }
        @media (min-width: 640px) {
          .dash-kpi-row-5 { grid-template-columns: repeat(2, minmax(0, 1fr)); }
        }
        @media (min-width: 1024px) {
          .dash-kpi-row-5 { grid-template-columns: repeat(5, minmax(0, 1fr)); }
          .dash-main-layout { grid-template-columns: minmax(0, 2.2fr) minmax(280px, 1fr); }
        }
      `}</style>

      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div>
          <h1 className="text-2xl font-bold text-gray-900">Dashboard</h1>
          <p className="text-sm text-gray-500 mt-0.5">
            {crmSummary?.pipeline ? `${crmSummary.pipeline.name} · ` : ''}Campaign outreach and conversion overview
          </p>
          <ScopeNotice className="mt-1" />
        </div>
        <div className="flex items-center gap-2">
          <Link to="/analytics" className={buttonClassName('secondary', 'sm')}>
            <BarChart3 className="w-4 h-4 mr-1.5" />
            Analytics
          </Link>
          <Link to="/campaigns/create" className={buttonClassName('primary', 'sm')}>
            <Mail className="w-4 h-4 mr-1.5" />
            Create campaign
          </Link>
        </div>
      </div>

      {/* Top Row: Pipeline / Engagement KPIs (5 cards when CRM enabled, 4 cards otherwise) */}
      {hasCrmKpis ? (
        <div className="dash-kpi-row-5">
          <StatTile
            title="CRM Leads"
            value={kpis!.total.toLocaleString()}
            sub={`${totalRecipientsInScope.toLocaleString()} campaign recipients`}
            icon={Users}
            accentBg="bg-indigo-50"
            accentFg="text-indigo-500"
            to="/crm"
          />
          <StatTile
            title="Responses"
            value={replied.toLocaleString()}
            sub={`${replyRate}% reply rate`}
            icon={MessageCircle}
            accentBg="bg-purple-50"
            accentFg="text-purple-500"
            to="/inbox"
          />
          <StatTile
            title="Hot Leads"
            value={kpis!.hot.toLocaleString()}
            sub={`${kpis!.interested.toLocaleString()} interested`}
            icon={Flame}
            accentBg="bg-orange-50"
            accentFg="text-orange-500"
            to="/crm"
          />
          <StatTile
            title="Meetings"
            value={kpis!.meetings.toLocaleString()}
            sub="booked calls"
            icon={CalendarCheck}
            accentBg="bg-blue-50"
            accentFg="text-blue-500"
            to="/crm"
          />
          <StatTile
            title="Closed Won"
            value={kpis!.won.toLocaleString()}
            sub={kpis!.winRate != null ? `${kpis!.winRate}% win rate` : 'won deals'}
            icon={Trophy}
            accentBg="bg-green-50"
            accentFg="text-green-600"
            to="/crm"
          />
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
          <StatTile
            title="Recipients"
            value={totalRecipientsInScope.toLocaleString()}
            sub="in scoped campaigns"
            icon={Users}
            accentBg="bg-indigo-50"
            accentFg="text-indigo-500"
          />
          <StatTile
            title="Delivered"
            value={statsLoading && stats == null ? '…' : delivered.toLocaleString()}
            sub={`${deliveryRate}% delivery rate`}
            icon={CheckCircle}
            accentBg="bg-green-50"
            accentFg="text-green-600"
          />
          <StatTile
            title="Opened"
            value={statsLoading && stats == null ? '…' : opened.toLocaleString()}
            sub={`${openRate}% open rate`}
            icon={MailOpen}
            accentBg="bg-blue-50"
            accentFg="text-blue-500"
          />
          <StatTile
            title="Responses"
            value={statsLoading && stats == null ? '…' : replied.toLocaleString()}
            sub={`${replyRate}% reply rate`}
            icon={MessageCircle}
            accentBg="bg-purple-50"
            accentFg="text-purple-500"
            to="/inbox"
          />
        </div>
      )}

      {/* Second Row: Campaign Volume KPIs */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <StatTile
          title="Total Campaigns"
          value={totalCampaigns}
          sub={`${draftCampaigns} draft · ${pausedCampaigns} paused`}
          icon={Send}
          accentBg="bg-gray-100"
          accentFg="text-gray-600"
          to="/campaigns"
        />
        <StatTile
          title="Active Campaigns"
          value={activeCampaigns}
          sub="running & scheduled"
          icon={Activity}
          accentBg="bg-green-50"
          accentFg="text-green-500"
          to="/campaigns"
        />
        <StatTile
          title="Sent Emails"
          value={emailsSentDisplay}
          sub={stats != null ? `${delivered.toLocaleString()} delivered` : 'loading…'}
          icon={Mail}
          accentBg="bg-blue-50"
          accentFg="text-blue-500"
          to="/analytics"
        />
        <StatTile
          title="Completed Campaigns"
          value={completedCampaigns}
          sub="finished"
          icon={CheckCircle}
          accentBg="bg-emerald-50"
          accentFg="text-emerald-500"
          to="/campaigns"
        />
      </div>

      {/* Main Content Grid: Left (Chart + Recent Campaigns) | Right (Summary + Key Results + Next Steps) */}
      <div className="dash-main-layout">
        <div className="space-y-6 min-w-0">
          {/* Performance Chart */}
          <Card>
            <CardContent>
              <div className="flex flex-wrap items-center justify-between gap-3 mb-4">
                <div className="min-w-0">
                  <h2 className="text-base font-semibold text-gray-900">Outreach Performance</h2>
                  <p className="text-xs text-gray-500">
                    {chartView === 'monthly' ? 'Daily activity for latest active month' : 'Monthly totals (last 12 months)'}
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
                          <span
                            aria-hidden
                            style={{ width: 8, height: 8, borderRadius: 9999, background: s.color, display: 'inline-block' }}
                          />
                          <span className="text-gray-700 font-medium">{s.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              </div>

              <div
                className="relative rounded-lg border border-gray-100 p-2 bg-white overflow-x-auto"
                style={{ opacity: statsLoading ? 0.55 : 1, transition: 'opacity 150ms ease' }}
              >
                {chartData.length > 0 ? (
                  <div className="relative" style={{ minWidth: 640 }}>
                    <svg
                      viewBox={`0 0 ${chartWidth} ${chartHeight}`}
                      className="w-full"
                      style={{ height: 250, display: 'block' }}
                      onMouseMove={handleChartMouseMove}
                      onMouseLeave={() => setHoverIdx(null)}
                    >
                      <defs>
                        {SERIES_META.map((s) => (
                          <linearGradient key={s.key} id={`dash-grad-${s.key}`} x1="0" y1="0" x2="0" y2="1">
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
                            <line
                              x1={marginLeft}
                              y1={y}
                              x2={chartWidth - marginRight}
                              y2={y}
                              stroke="#e5e7eb"
                              strokeWidth="1"
                              strokeDasharray="3 4"
                            />
                            <text x={marginLeft - 10} y={y + 4} textAnchor="end" fontSize="11" fill="#6b7280">
                              {tickValue}
                            </text>
                          </g>
                        );
                      })}

                      {xTickIndices.map((idx) => {
                        const x = xForIndex(idx);
                        return (
                          <line
                            key={`x-${idx}`}
                            x1={x}
                            y1={marginTop}
                            x2={x}
                            y2={baselineY}
                            stroke="#f1f5f9"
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
                            {areaPath && <path d={areaPath} fill={`url(#dash-grad-${s.key})`} />}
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
                          y={chartHeight - 10}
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
                          minWidth: 145,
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
                  <div className="flex flex-col items-center justify-center text-sm text-gray-400" style={{ height: 250 }}>
                    <BarChart3 className="w-8 h-8 text-gray-300 mb-2" />
                    <p>No outreach time-series data yet</p>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Recent Campaigns Table */}
          <Card>
            <CardContent>
              <div className="flex items-center justify-between mb-4">
                <h2 className="text-base font-semibold text-gray-900">Recent campaigns</h2>
                <Link
                  to="/campaigns"
                  className="text-sm text-blue-600 hover:text-gray-900 flex items-center font-medium"
                >
                  View all
                  <ArrowRight className="w-3.5 h-3.5 ml-1" />
                </Link>
              </div>

              {recentCampaigns.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full">
                    <thead>
                      <tr className="border-b border-gray-200 text-left">
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Campaign</th>
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Recipients</th>
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Status</th>
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Sent</th>
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Opened</th>
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Replies</th>
                        <th className="py-2.5 px-3 text-xs font-medium text-gray-500">Updated</th>
                        <th className="py-2.5 px-2 text-xs font-medium text-gray-500 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody>
                      {recentCampaigns.map((campaign) => {
                        const cs = recentStatsById[campaign.id];
                        const canEdit = ['draft', 'paused', 'scheduled'].includes(campaign.status);
                        return (
                          <tr
                            key={campaign.id}
                            className="border-b border-gray-100 last:border-0 hover:bg-gray-50 transition-colors"
                          >
                            <td className="py-3 px-3">
                              <Link
                                to={`/campaigns/${campaign.id}`}
                                className="font-medium text-gray-900 text-sm hover:text-black block truncate"
                                style={{ maxWidth: 220 }}
                                title={campaign.name}
                              >
                                {campaign.name}
                              </Link>
                            </td>
                            <td className="py-3 px-3 text-sm text-gray-700" style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {(campaignRecipientCount(campaign) || 0).toLocaleString()}
                            </td>
                            <td className="py-3 px-3">
                              <StatusBadge status={campaign.status} />
                            </td>
                            <td className="py-3 px-3 text-sm text-gray-700" style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {cs ? cs.sentCount.toLocaleString() : '—'}
                            </td>
                            <td className="py-3 px-3 text-sm text-gray-700" style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {cs ? (cs.openedCount ?? 0).toLocaleString() : '—'}
                            </td>
                            <td className="py-3 px-3 text-sm text-gray-700" style={{ fontVariantNumeric: 'tabular-nums' }}>
                              {cs ? (cs.repliedCount ?? 0).toLocaleString() : '—'}
                            </td>
                            <td className="py-3 px-3 text-xs text-gray-500 whitespace-nowrap">
                              {fmtDate(campaign.updatedAt || campaign.createdAt)}
                            </td>
                            <td className="py-3 px-2 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1">
                                {canEdit && (
                                  <Link
                                    to={`/campaigns/${campaign.id}/edit`}
                                    className="p-1.5 text-gray-500 hover:text-gray-900 hover:bg-gray-100 rounded-md inline-flex"
                                    title="Edit campaign"
                                    aria-label={`Edit ${campaign.name}`}
                                  >
                                    <Pencil className="w-3.5 h-3.5" />
                                  </Link>
                                )}
                                <Link
                                  to={`/campaigns/${campaign.id}`}
                                  className="p-1.5 text-gray-500 hover:text-gray-900 hover:bg-gray-100 rounded-md inline-flex"
                                  title="View campaign"
                                  aria-label={`View ${campaign.name}`}
                                >
                                  <ArrowRight className="w-3.5 h-3.5" />
                                </Link>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <div className="text-center py-8">
                  <Mail className="w-10 h-10 text-gray-300 mx-auto mb-3" />
                  <p className="text-gray-500 text-sm mb-3">No campaigns yet</p>
                  <Link to="/campaigns/create" className={buttonClassName('primary', 'sm')}>
                    Create your first campaign
                  </Link>
                </div>
              )}
            </CardContent>
          </Card>
        </div>

        {/* Right Sidebar */}
        <div className="space-y-6">
          {/* At a Glance / Workspace Summary */}
          <Card>
            <CardContent>
              <div className="flex items-center justify-between gap-2 mb-3">
                <h2 className="text-base font-semibold text-gray-900">At a glance</h2>
                <span
                  className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-medium ${
                    activeCampaigns > 0 ? 'bg-green-100 text-green-700' : 'bg-gray-100 text-gray-600'
                  }`}
                >
                  {activeCampaigns > 0 ? 'Active' : 'Ready'}
                </span>
              </div>

              <div className="space-y-2 text-xs pb-3 mb-3 border-b border-gray-100">
                <div className="flex items-center justify-between">
                  <span className="text-gray-500">List Size</span>
                  <span className="font-medium text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {totalRecipientsInScope.toLocaleString()} recipients
                  </span>
                </div>
                {crmSummary?.pipeline && (
                  <div className="flex items-center justify-between">
                    <span className="text-gray-500">CRM Pipeline</span>
                    <span className="font-medium text-gray-900 truncate" style={{ maxWidth: 150 }}>
                      {crmSummary.pipeline.name}
                    </span>
                  </div>
                )}
                <div className="flex items-center justify-between">
                  <span className="text-gray-500">Needs Reply</span>
                  <span className="font-medium text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {needsReplyCounts ? needsReplyCounts.waiting.toLocaleString() : '—'}
                  </span>
                </div>
              </div>

              {totalCampaigns > 0 ? (
                <div className="space-y-2">
                  {breakdown.map((row) => {
                    const pct = totalCampaigns > 0 ? Math.round((row.count / totalCampaigns) * 100) : 0;
                    return (
                      <div key={row.label}>
                        <div className="flex items-center justify-between text-xs mb-1">
                          <span className="text-gray-600">{row.label}</span>
                          <span className="font-semibold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                            {row.count}
                          </span>
                        </div>
                        <div className="h-1.5 w-full bg-gray-100 rounded-full overflow-hidden">
                          <div className={`h-full rounded-full ${row.bar}`} style={{ width: `${pct}%` }} />
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : (
                <p className="text-sm text-gray-500">No campaigns to summarize yet.</p>
              )}
            </CardContent>
          </Card>

          {/* Key Results */}
          <Card>
            <CardContent>
              <div className="flex items-center gap-2 mb-3">
                <BarChart3 className="w-4 h-4 text-gray-500" />
                <h2 className="text-base font-semibold text-gray-900">Key Results</h2>
              </div>
              <div className="space-y-2 text-sm">
                <div className="flex items-center justify-between">
                  <span className="text-gray-600">Delivery Rate</span>
                  <span className="font-semibold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {statsLoading && stats == null ? '…' : `${deliveryRate}%`}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-600">Open Rate</span>
                  <span className="font-semibold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {statsLoading && stats == null ? '…' : `${openRate}%`}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-600">Reply Rate</span>
                  <span className="font-semibold text-gray-900" style={{ fontVariantNumeric: 'tabular-nums' }}>
                    {statsLoading && stats == null ? '…' : `${replyRate}%`}
                  </span>
                </div>
                <div className="flex items-center justify-between">
                  <span className="text-gray-600">Bounce Rate</span>
                  <span
                    className={`font-semibold ${Number(bounceRate) >= 5 ? 'text-red-600' : 'text-gray-900'}`}
                    style={{ fontVariantNumeric: 'tabular-nums' }}
                  >
                    {statsLoading && stats == null ? '…' : `${bounceRate}%`}
                  </span>
                </div>
                {hasCrmKpis && kpis!.winRate != null && (
                  <div className="flex items-center justify-between pt-2 border-t border-gray-100">
                    <span className="text-gray-600">Pipeline Win Rate</span>
                    <span className="font-semibold text-green-600" style={{ fontVariantNumeric: 'tabular-nums' }}>
                      {kpis!.winRate}%
                    </span>
                  </div>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Next Steps & Quick Actions */}
          <Card>
            <CardContent>
              <h2 className="text-base font-semibold text-gray-900 mb-3">Next Steps</h2>
              <div className="space-y-2 mb-4">
                {nextSteps.map((step) => (
                  <Link
                    key={step.label}
                    to={step.to}
                    className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg border border-gray-100 hover:bg-gray-50 hover:border-gray-300 transition-colors"
                  >
                    <span className="text-xs font-medium text-gray-700 truncate">{step.label}</span>
                    <span className="text-xs text-gray-400 flex-shrink-0">{step.meta}</span>
                  </Link>
                ))}
              </div>

              <div className="pt-3 border-t border-gray-100 space-y-2">
                <Link to="/campaigns/create" className={buttonClassName('primary', 'md', 'w-full justify-start')}>
                  <Mail className="w-4 h-4 mr-2" />
                  Create campaign
                </Link>
                <Link
                  to="/inbox"
                  className="flex items-center px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg transition-colors"
                >
                  <Inbox className="w-4 h-4 mr-2 text-gray-400" />
                  Open Inbox
                </Link>
                <Link
                  to="/analytics"
                  className="flex items-center px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg transition-colors"
                >
                  <BarChart3 className="w-4 h-4 mr-2 text-gray-400" />
                  Detailed Analytics
                </Link>
                <Link
                  to="/help"
                  className="flex items-center px-3 py-2 text-sm text-gray-700 hover:bg-gray-50 rounded-lg transition-colors"
                >
                  <BookOpen className="w-4 h-4 mr-2 text-gray-400" />
                  Help &amp; Docs
                </Link>
              </div>
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
