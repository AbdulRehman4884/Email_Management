import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Inbox as InboxIcon, Loader2, Send, ArrowLeft, Mail, MailOpen, MessageCircle, CheckCircle, AlertTriangle,
  Search, ChevronDown,
} from 'lucide-react';
import { repliesApi, campaignApi, type ReplyListItem, type ReplyThread, type SentEmailItem } from '../lib/api';
import type { Campaign } from '../types';
import { replacePlaceholders } from '../lib/replacePlaceholders';
import { useCampaignStore } from '../store';
import { sanitizeInboundEmailHtmlForDisplay } from '../lib/sanitizeEmailHtml';
import { Button, EmptyState, Modal, useToast } from '../components/ui';
import { inboxApiCampaignFilter, useReportingScope } from '../lib/reportingScope';
import { useAuthStore } from '../store/authStore';
import { UpgradePrompt } from '../components/UpgradePrompt';
import { ReplyLabelChip } from '../components/crm/ReplyLabelChip';
import { LabelFilterBar, type ReplySortMode } from '../components/crm/LabelFilterBar';
import { isReplyLabel, type ReplyLabel } from '../lib/replyLabels';
import { useSearchParams } from 'react-router-dom';
import { crmApi, apiErrorMessage, type CrmWaitingLead } from '../lib/api';
import { NeedsReplyList } from '../components/crm/NeedsReplyList';
import { useCrmEnabled } from '../lib/crmAccess';
import { ScopeNotice } from '../components/ScopeNotice';
import { formatDisplayDate } from '../lib/dateFormat';
import { PLACEHOLDER_HINT } from '../lib/campaignValidation';
import { SavedRepliesMenu } from '../components/SavedRepliesMenu';
import { MeetingLinkButton } from '../components/MeetingLinkButton';
import { AiDraftPanel } from '../components/AiDraftPanel';
import { loadSignature, withTextSignature } from '../lib/composerStorage';

type SentFilter = 'all' | 'delivered' | 'opened' | 'replied' | 'failed';
const FAILED_STATUSES = new Set(['failed', 'bounced', 'complained']);

const AVATAR_COLORS = ['bg-red-500', 'bg-blue-500', 'bg-green-500', 'bg-purple-500', 'bg-orange-500', 'bg-cyan-500', 'bg-pink-500'];

function getAvatarColor(email: string) {
  let hash = 0;
  for (let i = 0; i < email.length; i++) hash = email.charCodeAt(i) + ((hash << 5) - hash);
  return AVATAR_COLORS[Math.abs(hash) % AVATAR_COLORS.length];
}

function getInitials(email: string) {
  const name = email.split('@')[0];
  const parts = name.split(/[._-]/);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

// U-04: same date format as the rest of the app.
function formatShortDate(s: string) {
  return formatDisplayDate(s);
}

function formatFullDate(s: string) {
  return formatDisplayDate(s, true);
}

function displayNameFromEmail(email: string) {
  return email
    .split('@')[0]
    .replace(/[._-]/g, ' ')
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

function htmlToPlainText(html: string | null): string {
  if (!html) return '';
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

type InboxTab = 'replies' | 'system' | 'sent' | 'needs_reply';
const INBOX_ACTIVE_THREAD_STORAGE_KEY = 'inbox-active-thread-root-id';
const INBOX_ACTIVE_TAB_STORAGE_KEY = 'inbox-active-tab';
const INBOX_ACTIVE_SENT_EMAIL_KEY = 'inbox-active-sent-email-id';

function parseTimestamp(value: string): number {
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? 0 : parsed;
}

function sortRepliesByNewest(list: ReplyListItem[]): ReplyListItem[] {
  return [...list].sort((a, b) => parseTimestamp(b.receivedAt) - parseTimestamp(a.receivedAt));
}

/** Same order as the server: Interested threads first (default), then newest. */
function sortRepliesForView(list: ReplyListItem[], mode: ReplySortMode): ReplyListItem[] {
  const byNewest = sortRepliesByNewest(list);
  if (mode === 'newest') return byNewest;
  return byNewest.sort((a, b) => Number(b.label === 'interested') - Number(a.label === 'interested'));
}

/** Thread label = label of the newest labeled inbound message (same rule as the server list). */
function threadLabelFromMessages(messages: ReplyThread['messages']): ReplyLabel | null {
  let best: { at: number; id: number; label: ReplyLabel } | null = null;
  for (const m of messages) {
    if (m.direction === 'outbound' || !m.label) continue;
    const at = parseTimestamp(m.receivedAt);
    if (!best || at > best.at || (at === best.at && m.id > best.id)) best = { at, id: m.id, label: m.label };
  }
  return best?.label ?? null;
}

const INBOX_SORT_STORAGE_KEY = 'inbox-reply-sort';

/** Sizes picked with the drag handles (list width, chat area height); remembered in this browser only. */
const INBOX_LAYOUT_STORAGE_KEY = 'inbox-layout';
const LIST_WIDTH_MIN = 240;
const LIST_WIDTH_MAX = 560;
const LIST_WIDTH_DEFAULT = 320;
const PAGE_HEIGHT_MIN = 520;
const PAGE_HEIGHT_MAX = 3000;

const clampNumber = (n: number, min: number, max: number) => Math.round(Math.min(max, Math.max(min, n)));

function readInboxLayout(): { listWidth: number; height: number | null } {
  try {
    const raw = JSON.parse(window.localStorage.getItem(INBOX_LAYOUT_STORAGE_KEY) || '{}') as { listWidth?: unknown; height?: unknown };
    const w = Number(raw.listWidth);
    const h = Number(raw.height);
    return {
      listWidth: Number.isFinite(w) ? clampNumber(w, LIST_WIDTH_MIN, LIST_WIDTH_MAX) : LIST_WIDTH_DEFAULT,
      height: raw.height != null && Number.isFinite(h) ? clampNumber(h, PAGE_HEIGHT_MIN, PAGE_HEIGHT_MAX) : null,
    };
  } catch {
    return { listWidth: LIST_WIDTH_DEFAULT, height: null };
  }
}

export function Inbox() {
  const plan = useAuthStore((s) => s.user?.plan);
  const toast = useToast();
  const { campaigns, fetchCampaigns } = useCampaignStore();

  // ── CRM step 6: "Needs reply" tab (leads that replied and wait for your answer) ──
  const crmEnabled = useCrmEnabled();
  const [searchParams, setSearchParams] = useSearchParams();
  const [needsReply, setNeedsReply] = useState<{
    leads: CrmWaitingLead[];
    counts: { waiting: number; overdue: number; snoozed: number };
    loading: boolean;
    error: string | null;
  }>({ leads: [], counts: { waiting: 0, overdue: 0, snoozed: 0 }, loading: false, error: null });
  const loadNeedsReply = async () => {
    if (!crmEnabled) return;
    setNeedsReply((s) => ({ ...s, loading: true }));
    try {
      const r = await crmApi.getNeedsReply(true);
      setNeedsReply({ leads: r.leads, counts: r.counts, loading: false, error: null });
    } catch (e) {
      setNeedsReply((s) => ({ ...s, loading: false, error: apiErrorMessage(e, 'Could not load the leads waiting for a reply') }));
    }
  };
  useEffect(() => {
    void loadNeedsReply();
    const t = window.setInterval(() => void loadNeedsReply(), 60_000);
    return () => window.clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crmEnabled]);
  const [replies, setReplies] = useState<ReplyListItem[]>([]);
  const [sentEmails, setSentEmails] = useState<SentEmailItem[]>([]);
  const [total, setTotal] = useState(0);
  // U-14: null until loaded, so tabs do not show "(0)" while counts are still loading.
  const [tabTotals, setTabTotals] = useState<{ replies: number; system: number; sent: number } | null>(null);
  const tabCount = (key: 'replies' | 'system' | 'sent') => (tabTotals ? ` (${tabTotals[key]})` : '');
  // N-16: start on the saved tab, so the Replies list is not fetched first and then replaced.
  const [activeTab, setActiveTab] = useState<InboxTab>(() => {
    // A shared or reloaded link (?view=sent) wins over the saved tab.
    const v = searchParams.get('view');
    if (v === 'replies' || v === 'system' || v === 'sent' || v === 'needs_reply') return v;
    try {
      const t = window.localStorage.getItem(INBOX_ACTIVE_TAB_STORAGE_KEY);
      if (t === 'replies' || t === 'system' || t === 'sent' || t === 'needs_reply') return t;
    } catch {}
    return 'replies';
  });
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(true);
  const [selectedThreadRootId, setSelectedThreadRootId] = useState<number | null>(null);
  const [detail, setDetail] = useState<ReplyThread | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [replyText, setReplyText] = useState('');
  const replyBoxRef = useRef<HTMLTextAreaElement | null>(null);
  // Reply box starts as one line and grows with the text (up to 160px, then it scrolls).
  useEffect(() => {
    const el = replyBoxRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [replyText]);
  const [isSendingReply, setIsSendingReply] = useState(false);
  const userId = useAuthStore((s) => s.user?.id);
  const signature = useMemo(() => (userId ? loadSignature(userId) : ''), [userId]);
  const [includeSignature, setIncludeSignature] = useState(true);
  const [sendReplyError, setSendReplyError] = useState<string | null>(null);
  const [readThreadOverrides, setReadThreadOverrides] = useState<Record<number, boolean>>({});
  // mobile: toggle between list and chat view (no effect on desktop)
  const [mobileShowChat, setMobileShowChat] = useState(false);
  const messagesContainerRef = useRef<HTMLDivElement | null>(null);
  const campaignMenuRef = useRef<HTMLDivElement | null>(null);
  // Drag handles: width of the chat list and height of the whole chat area (null = fit the screen).
  const pageRootRef = useRef<HTMLDivElement | null>(null);
  const [listWidth, setListWidth] = useState(() => readInboxLayout().listWidth);
  const [pageHeight, setPageHeight] = useState<number | null>(() => readInboxLayout().height);
  useEffect(() => {
    try {
      window.localStorage.setItem(INBOX_LAYOUT_STORAGE_KEY, JSON.stringify({ listWidth, height: pageHeight }));
    } catch {}
  }, [listWidth, pageHeight]);

  const startResize = (e: React.PointerEvent, axis: 'x' | 'y') => {
    if (e.button !== 0) return;
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const startWidth = listWidth;
    const startHeight = pageRootRef.current?.getBoundingClientRect().height ?? 680;
    const onMove = (ev: PointerEvent) => {
      if (axis === 'x') setListWidth(clampNumber(startWidth + ev.clientX - startX, LIST_WIDTH_MIN, LIST_WIDTH_MAX));
      else setPageHeight(clampNumber(startHeight + ev.clientY - startY, PAGE_HEIGHT_MIN, PAGE_HEIGHT_MAX));
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      document.body.style.userSelect = '';
      document.body.style.cursor = '';
    };
    document.body.style.userSelect = 'none';
    document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize';
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
  };

  /** Arrow keys move the focused handle by 20px. */
  const resizeWithKeys = (e: React.KeyboardEvent, axis: 'x' | 'y') => {
    const step = { ArrowLeft: -20, ArrowRight: 20, ArrowUp: -20, ArrowDown: 20 }[e.key];
    if (step == null) return;
    e.preventDefault();
    if (axis === 'x') setListWidth((w) => clampNumber(w + step, LIST_WIDTH_MIN, LIST_WIDTH_MAX));
    else setPageHeight((h) => clampNumber((h ?? pageRootRef.current?.getBoundingClientRect().height ?? 680) + step, PAGE_HEIGHT_MIN, PAGE_HEIGHT_MAX));
  };
  const limit = 20;
  // CRM step 2: reply label filter + sort (Replies tab).
  const [labelFilter, setLabelFilter] = useState<ReplyLabel[]>(() =>
    (searchParams.get('labels') ?? '').split(',').filter(isReplyLabel)
  );
  const [replySort, setReplySort] = useState<ReplySortMode>(() => {
    try {
      return window.localStorage.getItem(INBOX_SORT_STORAGE_KEY) === 'newest' ? 'newest' : 'interested';
    } catch {
      return 'interested';
    }
  });
  const labelApiOpts = useMemo(
    () => ({ labels: labelFilter.length > 0 ? labelFilter : undefined, sort: replySort }),
    [labelFilter, replySort],
  );
  // 'needs_reply' (CRM step 6) shows reply conversations, like the Replies tab.
  const currentKind = activeTab === 'replies' || activeTab === 'needs_reply' ? 'replies' : 'system';

  // Search + campaign filter (applies to active tab: replies / system / sent)
  // Filters start from the URL (?q=&labels=&campaigns=&view=), so a reload or a shared link keeps them.
  const [searchInput, setSearchInput] = useState(() => searchParams.get('q') ?? '');
  const [debouncedSearch, setDebouncedSearch] = useState(() => (searchParams.get('q') ?? '').trim());
  const [selectedCampaignIds, setSelectedCampaignIds] = useState<number[]>(() =>
    (searchParams.get('campaigns') ?? '')
      .split(',')
      .map(Number)
      .filter((n) => Number.isInteger(n) && n > 0)
  );
  const {
    scopeSmtpProfileId,
    scopedCampaignIds,
    scopedCampaigns,
  } = useReportingScope();
  // N-16: keyed on the filter's value, not on array identity. Loading the campaign list creates a new
  // scopedCampaignIds array, which re-ran every Inbox request although the filter had not changed.
  const reportingCampaignOptsKey = JSON.stringify(
    inboxApiCampaignFilter(selectedCampaignIds, scopedCampaignIds, scopeSmtpProfileId)
  );
  const reportingCampaignOpts = useMemo(
    () => JSON.parse(reportingCampaignOptsKey) as ReturnType<typeof inboxApiCampaignFilter>,
    [reportingCampaignOptsKey]
  );
  const [campaignMenuOpen, setCampaignMenuOpen] = useState(false);
  const [campaignPickerSearch, setCampaignPickerSearch] = useState('');

  // Sent-tab filter state
  const [sentFilter, setSentFilter] = useState<SentFilter>('all');
  const [sentCounts, setSentCounts] = useState<{ all: number; delivered: number; opened: number; replied: number; failed: number }>({
    all: 0,
    delivered: 0,
    opened: 0,
    replied: 0,
    failed: 0,
  });

  /** Sent-tab follow-up count filter only */
  const [followUpFilter, setFollowUpFilter] = useState<'all' | number | '5plus'>('all');
  const [replySendAnchorId, setReplySendAnchorId] = useState<number | null>(null);

  // Follow-up modal state
  const [followUpTarget, setFollowUpTarget] = useState<SentEmailItem | null>(null);
  const [followUpSubject, setFollowUpSubject] = useState('');
  const [followUpBody, setFollowUpBody] = useState('');
  const [followUpSending, setFollowUpSending] = useState(false);
  const [followUpError, setFollowUpError] = useState<string | null>(null);
  const [followUpCampaign, setFollowUpCampaign] = useState<Campaign | null>(null);
  const [followUpSelectedTemplateId, setFollowUpSelectedTemplateId] = useState('');
  const [followUpNeverAgain, setFollowUpNeverAgain] = useState(false);
  const [followUpRecipient, setFollowUpRecipient] = useState<{
    email: string;
    name: string | null;
    customFields: string | null;
  } | null>(null);

  const [selectedSentEmail, setSelectedSentEmail] = useState<SentEmailItem | null>(null);
  /** After paging due to thread Prev/Next, auto-open the first/last row of the freshly loaded page. */
  const pendingSentEdgeRef = useRef<null | 'first' | 'last'>(null);
  /** Monotonic request id to ignore stale Sent-thread async responses from rapid Prev/Next clicks. */
  const sentThreadRequestIdRef = useRef(0);

  const filteredSentEmails = sentEmails;

  useEffect(() => {
    setSelectedCampaignIds((prev) => {
      if (prev.length === 0) return prev;
      const allowed = new Set(scopedCampaignIds);
      const next = prev.filter((id) => allowed.has(Number(id)));
      return next.length === prev.length ? prev : next;
    });
  }, [scopedCampaignIds]);

  const openFollowUp = async (row: SentEmailItem) => {
    setFollowUpError(null);
    try {
      const [c, recipientRow] = await Promise.all([
        campaignApi.getById(row.campaignId),
        campaignApi.getRecipientById(row.campaignId, row.id),
      ]);
      const templates = c.followUpTemplates ?? [];
      if (c.followUpSkipConfirm && templates.length > 0) {
        const tpl = templates[0];
        setFollowUpSending(true);
        try {
          await campaignApi.sendFollowUp(row.campaignId, row.id, {
            subject: tpl.subject,
            body: tpl.body,
            templateId: tpl.id,
          });
          toast.success('Follow-up sent');
          await fetchList(page, 'sent', debouncedSearch, followUpApiOpts);
          await refreshTabTotals();
        } catch (e: unknown) {
          const msg =
            e && typeof e === 'object' && 'response' in e &&
            (e as { response?: { data?: { error?: string } } }).response?.data?.error;
          toast.error(typeof msg === 'string' && msg.length > 0 ? msg : 'Failed to send follow-up');
        } finally {
          setFollowUpSending(false);
        }
        return;
      }
      const tokens = {
        email: recipientRow.email,
        name: recipientRow.name ?? row.name,
        customFields: recipientRow.customFields,
      };
      setFollowUpRecipient(recipientRow);
      setFollowUpTarget(row);
      setFollowUpCampaign(c);
      const defaultIdx = Math.min(row.followUpCount ?? 0, Math.max(0, templates.length - 1));
      const tpl = templates[defaultIdx] ?? templates[0];
      if (tpl) {
        setFollowUpSelectedTemplateId(tpl.id);
        setFollowUpSubject(replacePlaceholders(tpl.subject, tokens));
        setFollowUpBody(replacePlaceholders(tpl.body, tokens));
      } else {
        setFollowUpSelectedTemplateId('');
        setFollowUpSubject(`Follow-up: ${row.campaignName}`);
        setFollowUpBody('');
      }
      setFollowUpNeverAgain(false);
    } catch {
      toast.error('Could not load campaign');
    }
  };

  const followUpTokens = useMemo(() => {
    if (!followUpTarget) return null;
    if (followUpRecipient) {
      return {
        email: followUpRecipient.email,
        name: followUpRecipient.name ?? followUpTarget.name,
        customFields: followUpRecipient.customFields,
      };
    }
    return {
      email: followUpTarget.email,
      name: followUpTarget.name,
      customFields: null as string | null,
    };
  }, [followUpTarget, followUpRecipient]);

  const closeFollowUp = () => {
    if (followUpSending) return;
    setFollowUpTarget(null);
    setFollowUpSubject('');
    setFollowUpBody('');
    setFollowUpError(null);
    setFollowUpCampaign(null);
    setFollowUpSelectedTemplateId('');
    setFollowUpNeverAgain(false);
    setFollowUpRecipient(null);
  };

  const toggleCampaignFilter = (id: number) => {
    setSelectedCampaignIds((prev) =>
      prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id],
    );
  };

  const handleSendFollowUp = async () => {
    if (!followUpTarget) return;
    const subject = followUpSubject.trim();
    const body = followUpBody.trim();
    if (!subject) {
      setFollowUpError('Subject is required');
      return;
    }
    if (!body) {
      setFollowUpError('Message body is required');
      return;
    }
    setFollowUpSending(true);
    setFollowUpError(null);
    try {
      if (followUpNeverAgain) {
        await campaignApi.patchFollowUpSettings(followUpTarget.campaignId, { followUpSkipConfirm: true });
      }
      await campaignApi.sendFollowUp(followUpTarget.campaignId, followUpTarget.id, {
        subject,
        body,
        ...(followUpSelectedTemplateId ? { templateId: followUpSelectedTemplateId } : {}),
      });
      toast.success('Follow-up sent');
      closeFollowUp();
      await fetchList(page, 'sent', debouncedSearch, followUpApiOpts);
      await refreshTabTotals();
    } catch (e: unknown) {
      const msg =
        e && typeof e === 'object' && 'response' in e &&
        (e as { response?: { data?: { error?: string } } }).response?.data?.error;
      setFollowUpError(typeof msg === 'string' && msg.length > 0 ? msg : 'Failed to send follow-up');
    } finally {
      setFollowUpSending(false);
    }
  };

  const selectedRow = useMemo((): ReplyListItem | null => {
    if (activeTab === 'sent' && selectedSentEmail && detail != null) {
      if (detail.recipientId !== selectedSentEmail.id) {
        return null;
      }
      const m0 = detail.messages[0];
      return {
        id: m0?.id ?? detail.threadRootId,
        threadRootId: detail.threadRootId,
        campaignId: detail.campaignId,
        recipientId: detail.recipientId,
        campaignName: detail.campaignName,
        recipientEmail: detail.recipientEmail,
        fromEmail: '',
        direction: 'outbound',
        isUnread: false,
        isSystemNotification: false,
        subject: detail.subject,
        snippet: '',
        receivedAt: m0?.receivedAt ?? '',
        followUpCount: selectedSentEmail.followUpCount ?? 0,
      };
    }
    if (selectedThreadRootId == null) return null;
    if (
      selectedThreadRootId < 0 &&
      detail != null &&
      detail.threadRootId === selectedThreadRootId
    ) {
      const m0 = detail.messages[0];
      return {
        id: m0?.id ?? selectedThreadRootId,
        threadRootId: selectedThreadRootId,
        campaignId: detail.campaignId,
        recipientId: detail.recipientId,
        campaignName: detail.campaignName,
        recipientEmail: detail.recipientEmail,
        fromEmail: '',
        direction: 'outbound',
        isUnread: false,
        isSystemNotification: false,
        subject: detail.subject,
        snippet: '',
        receivedAt: m0?.receivedAt ?? '',
        followUpCount: 0,
      };
    }
    const fromList = replies.find((r) => r.threadRootId === selectedThreadRootId);
    if (fromList) return fromList;
    if (
      detail != null &&
      detail.threadRootId === selectedThreadRootId &&
      replySendAnchorId != null
    ) {
      return {
        id: replySendAnchorId,
        threadRootId: selectedThreadRootId,
        campaignId: detail.campaignId,
        recipientId: detail.recipientId,
        campaignName: detail.campaignName,
        recipientEmail: detail.recipientEmail,
        fromEmail: '',
        direction: 'inbound',
        isUnread: false,
        isSystemNotification: detail.isSystemNotification,
        subject: detail.subject,
        snippet: '',
        receivedAt: '',
        followUpCount: 0,
      };
    }
    return null;
  }, [activeTab, selectedSentEmail, replies, selectedThreadRootId, detail, replySendAnchorId]);

  useEffect(() => {
    if (activeTab !== 'sent') {
      setSelectedSentEmail(null);
    }
  }, [activeTab]);

  /**
   * When the Sent view changes — search text, campaign/SMTP scope, the status sub-filter
   * (All/Delivered/Opened/Replied/Failed) or the follow-up filter — close any open recipient
   * preview and return to the list. Otherwise switching e.g. Delivered → Opened would keep showing
   * a stale preview of an email that isn't even in the new filter, and on mobile the user would be
   * stuck in the chat view until pressing Back. (Bug #59)
   */
  const campaignScopeKey = `${scopeSmtpProfileId ?? 'all'}:${[...selectedCampaignIds].sort((a, b) => a - b).join(',')}`;
  const sentFilterEpoch = useRef({
    debouncedSearch,
    campaignKey: campaignScopeKey,
    followUpFilter,
    sentFilter,
  });
  useEffect(() => {
    const next = {
      debouncedSearch,
      campaignKey: campaignScopeKey,
      followUpFilter,
      sentFilter,
    };
    if (activeTab !== 'sent') {
      sentFilterEpoch.current = next;
      return;
    }
    const prev = sentFilterEpoch.current;
    const unchanged =
      prev.debouncedSearch === next.debouncedSearch &&
      prev.campaignKey === next.campaignKey &&
      prev.followUpFilter === next.followUpFilter &&
      prev.sentFilter === next.sentFilter;
    sentFilterEpoch.current = next;
    if (unchanged) return;
    setSelectedSentEmail(null);
    setSelectedThreadRootId(null);
    setDetail(null);
    setReplySendAnchorId(null);
    setMobileShowChat(false);
  }, [debouncedSearch, campaignScopeKey, followUpFilter, sentFilter, activeTab]);

  // N-16: with an SMTP scope set, wait for the campaign list instead of first querying an empty scope.
  const [campaignsFetched, setCampaignsFetched] = useState(false);
  useEffect(() => {
    void fetchCampaigns().finally(() => setCampaignsFetched(true));
  }, [fetchCampaigns]);
  const scopeReady = scopeSmtpProfileId == null || campaignsFetched;

  useEffect(() => {
    const t = window.setTimeout(() => setDebouncedSearch(searchInput.trim()), 400);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  useEffect(() => {
    setPage(1);
  }, [debouncedSearch, selectedCampaignIds, activeTab, followUpFilter, scopeSmtpProfileId, scopedCampaignIds]);

  useEffect(() => {
    if (activeTab !== 'sent') return;
    setPage(1);
  }, [sentFilter, activeTab]);

  useEffect(() => {
    if (!campaignMenuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (campaignMenuRef.current?.contains(e.target as Node)) return;
      setCampaignMenuOpen(false);
    };
    const id = window.setTimeout(() => document.addEventListener('click', onDoc), 0);
    return () => {
      window.clearTimeout(id);
      document.removeEventListener('click', onDoc);
    };
  }, [campaignMenuOpen]);

  useEffect(() => {
    if (!campaignMenuOpen) setCampaignPickerSearch('');
  }, [campaignMenuOpen]);

  // Escape closes the campaign filter.
  useEffect(() => {
    if (!campaignMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setCampaignMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [campaignMenuOpen]);

  useEffect(() => {
    if (!campaignMenuOpen) return;
    const onWindowScroll = (e: Event) => {
      const t = e.target;
      if (t instanceof Node && campaignMenuRef.current?.contains(t)) return;
      setCampaignMenuOpen(false);
    };
    const onResize = () => setCampaignMenuOpen(false);
    window.addEventListener('scroll', onWindowScroll, true);
    window.addEventListener('resize', onResize);
    return () => {
      window.removeEventListener('scroll', onWindowScroll, true);
      window.removeEventListener('resize', onResize);
    };
  }, [campaignMenuOpen]);

  const inboxPickerQuery = campaignPickerSearch.trim().toLowerCase();
  const campaignsForInboxPicker = useMemo(() => {
    if (!inboxPickerQuery) return scopedCampaigns;
    return scopedCampaigns.filter((c) => {
      const name = (c.name || '').toLowerCase();
      const subject = (c.subject || '').toLowerCase();
      const idStr = String(c.id);
      return (
        name.includes(inboxPickerQuery)
        || subject.includes(inboxPickerQuery)
        || idStr.includes(inboxPickerQuery)
      );
    });
  }, [scopedCampaigns, inboxPickerQuery]);

  const refreshTabTotals = async () => {
    try {
      const cf = reportingCampaignOpts;
      const [repliesResult, systemResult, sentResult] = await Promise.all([
        repliesApi.getReplies({ page: 1, limit: 1, kind: 'replies', ...cf }),
        repliesApi.getReplies({ page: 1, limit: 1, kind: 'system', ...cf }),
        campaignApi.getSentEmails(1, 1, { ...cf, sentFilter: 'all' }),
      ]);
      setTabTotals({ replies: repliesResult.total, system: systemResult.total, sent: sentResult.total });
    } catch {
      setTabTotals(null);
    }
  };

  const followUpApiOpts = useMemo(() => {
    if (followUpFilter === 'all') return {};
    if (followUpFilter === '5plus') return { followUpCountMin: 5 };
    return { followUpCount: followUpFilter };
  }, [followUpFilter]);

  const fetchList = async (
    pageNum: number,
    kind: InboxTab,
    searchQ: string,
    followOpts?: { followUpCount?: number; followUpCountMin?: number },
  ) => {
    // CRM step 6: the Needs reply tab loads its own list (crmApi.getNeedsReply).
    if (kind === 'needs_reply') {
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const searchOpt = searchQ ? { search: searchQ } : {};
      const cf = reportingCampaignOpts;
      const fu = kind === 'sent' ? (followOpts ?? followUpApiOpts) : {};
      if (kind === 'sent') {
        const { emails, total: t, counts } = await campaignApi.getSentEmails(pageNum, limit, {
          ...searchOpt,
          ...cf,
          ...fu,
          sentFilter,
        });
        setSentEmails(emails);
        setTotal(t);
        setSentCounts(counts);
        setReplies([]);
      } else {
        const { replies: list, total: t } = await repliesApi.getReplies({
          page: pageNum,
          limit,
          kind: kind === 'replies' ? 'replies' : 'system',
          ...searchOpt,
          ...cf,
          ...fu,
          ...(kind === 'replies' ? labelApiOpts : { sort: 'newest' as const }),
        });
        setReplies(kind === 'replies' ? sortRepliesForView(list, replySort) : sortRepliesByNewest(list));
        setTotal(t);
        setReadThreadOverrides({});
        setSentEmails([]);
      }
    } catch {
      setReplies([]);
      setSentEmails([]);
      setTotal(0);
      setSelectedThreadRootId(null);
      setDetail(null);
      setReplySendAnchorId(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!scopeReady) return;
    void fetchList(page, activeTab, debouncedSearch);
  }, [page, activeTab, debouncedSearch, followUpApiOpts, sentFilter, reportingCampaignOpts, labelApiOpts, scopeReady]);

  useEffect(() => {
    if (!scopeReady) return;
    void refreshTabTotals();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, reportingCampaignOpts, scopeReady]);

  useEffect(() => {
    const storedTab = window.localStorage.getItem(INBOX_ACTIVE_TAB_STORAGE_KEY);
    // A tab in the URL (?view=) was already applied when the state was created; do not overwrite it.
    if (!searchParams.get('view') && (storedTab === 'replies' || storedTab === 'system' || storedTab === 'sent' || storedTab === 'needs_reply')) {
      setActiveTab(storedTab);
    }
    // U-01: on phones the list and the conversation share the screen, so start on the list
    // instead of re-opening the last conversation.
    if (window.matchMedia?.('(max-width: 767px)').matches) return;
    // Restore sent-tab selected email after refresh
    if (storedTab === 'sent') {
      const storedSentId = window.localStorage.getItem(INBOX_ACTIVE_SENT_EMAIL_KEY);
      if (storedSentId) {
        const parsedSentId = Number(storedSentId);
        if (Number.isFinite(parsedSentId) && parsedSentId > 0) {
          pendingRestoreSentIdRef.current = parsedSentId;
        }
      }
      return; // sent tab uses email ID restore, not threadRootId
    }
    const storedThreadId = window.localStorage.getItem(INBOX_ACTIVE_THREAD_STORAGE_KEY);
    if (!storedThreadId) return;
    const parsedThreadId = Number(storedThreadId);
    if (!Number.isFinite(parsedThreadId) || parsedThreadId < 0) {
      window.localStorage.removeItem(INBOX_ACTIVE_THREAD_STORAGE_KEY);
      return;
    }
    setSelectedThreadRootId(parsedThreadId);
  }, []);

  useEffect(() => {
    window.localStorage.setItem(INBOX_ACTIVE_TAB_STORAGE_KEY, activeTab);
  }, [activeTab]);

  useEffect(() => {
    if (selectedThreadRootId == null) {
      window.localStorage.removeItem(INBOX_ACTIVE_THREAD_STORAGE_KEY);
      return;
    }
    window.localStorage.setItem(INBOX_ACTIVE_THREAD_STORAGE_KEY, String(selectedThreadRootId));
  }, [selectedThreadRootId]);

  // Persist selected sent email ID so it can be restored after refresh
  useEffect(() => {
    if (selectedSentEmail == null) {
      window.localStorage.removeItem(INBOX_ACTIVE_SENT_EMAIL_KEY);
      return;
    }
    window.localStorage.setItem(INBOX_ACTIVE_SENT_EMAIL_KEY, String(selectedSentEmail.id));
  }, [selectedSentEmail]);

  // After sent emails load, restore the previously selected sent email (e.g. after refresh)
  const pendingRestoreSentIdRef = useRef<number | null>(null);
  useEffect(() => {
    if (activeTab !== 'sent' || loading) return;
    const id = pendingRestoreSentIdRef.current;
    if (id == null) return;
    pendingRestoreSentIdRef.current = null;
    const target = sentEmails.find((e) => e.id === id);
    if (target) void loadSentThread(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, sentEmails, activeTab]);

  const openDetail = (row: ReplyListItem) => {
    setReadThreadOverrides((prev) => ({ ...prev, [row.threadRootId]: true }));
    setSelectedThreadRootId(row.threadRootId);
    setReplySendAnchorId(row.id);
    setDetail(null);
    setDetailLoading(true);
    setReplyText('');
    setSendReplyError(null);
    setMobileShowChat(true);
    repliesApi
      .getReplyById(row.id)
      .then(setDetail)
      .catch(() => setDetail(null))
      .finally(() => setDetailLoading(false));
  };

  // CRM step 6: open / snooze / done from the Needs reply tab.
  const openWaitingLead = (lead: CrmWaitingLead) => {
    if (lead.replyId == null || lead.threadRootId == null) return;
    openDetail({ id: lead.replyId, threadRootId: lead.threadRootId } as ReplyListItem);
  };
  const snoozeWaitingLead = async (lead: CrmWaitingLead, until: Date) => {
    try {
      await crmApi.snoozeContact(lead.contactId, until);
      toast.success(`${lead.name || lead.email} snoozed until ${until.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit' })}`);
      await loadNeedsReply();
    } catch (e) {
      toast.error(apiErrorMessage(e, 'Could not snooze this lead'));
    }
  };
  const markWaitingLeadDone = async (lead: CrmWaitingLead) => {
    try {
      await crmApi.markNeedsReplyDone(lead.contactId);
      toast.success(`${lead.name || lead.email}: marked as done`);
      await loadNeedsReply();
    } catch (e) {
      toast.error(apiErrorMessage(e, 'Could not update this lead'));
    }
  };

  // Links from the notification bell / digest email: /inbox?tab=needs_reply&thread=ROOT&reply=ID
  useEffect(() => {
    const tab = searchParams.get('tab');
    const thread = Number(searchParams.get('thread'));
    const reply = Number(searchParams.get('reply'));
    if (!tab && !thread) return;
    if (tab === 'needs_reply' && crmEnabled) setActiveTab('needs_reply');
    else if (thread > 0) setActiveTab('replies');
    if (thread > 0 && reply > 0) openDetail({ id: reply, threadRootId: thread } as ReplyListItem);
    setSearchParams({}, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [searchParams]);

  // Keep the Inbox filters in the URL (?view=&q=&labels=&campaigns=) so reload and shared links show the same view.
  useEffect(() => {
    // A notification link (?tab= / ?thread=) is handled and cleared by the effect above first.
    if (searchParams.get('tab') || searchParams.get('thread')) return;
    const next = new URLSearchParams();
    if (activeTab !== 'replies') next.set('view', activeTab);
    if (debouncedSearch) next.set('q', debouncedSearch);
    if (labelFilter.length > 0) next.set('labels', labelFilter.join(','));
    if (selectedCampaignIds.length > 0) next.set('campaigns', selectedCampaignIds.join(','));
    if (next.toString() !== searchParams.toString()) setSearchParams(next, { replace: true });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, debouncedSearch, labelFilter, selectedCampaignIds]);

  const loadSentThread = async (row: SentEmailItem) => {
    const requestId = ++sentThreadRequestIdRef.current;
    const isLatestRequest = () => sentThreadRequestIdRef.current === requestId;

    setSelectedSentEmail(row);
    setSelectedThreadRootId(null);
    setDetail(null);
    setDetailLoading(true);
    setReplyText('');
    setSendReplyError(null);
    setMobileShowChat(true);
    try {
      const { threadRootId } = await repliesApi.getThreadRoot(row.campaignId, row.id);
      if (!isLatestRequest()) return;
      if (threadRootId == null) {
        try {
          const [campaign, recipient] = await Promise.all([
            campaignApi.getById(row.campaignId),
            campaignApi.getRecipientById(row.campaignId, row.id),
          ]);
          if (!isLatestRequest()) return;
          const syntheticRootId = -row.id;
          const sentAtIso = row.sentAt
            ? new Date(row.sentAt).toISOString()
            : new Date().toISOString();
          const hasHtml = Boolean(campaign.emailContent?.trim());

          const resolvedSubject = replacePlaceholders(campaign.subject ?? '', {
            email: recipient.email,
            name: recipient.name,
            customFields: recipient.customFields,
          });
          const resolvedHtml = hasHtml
            ? replacePlaceholders(campaign.emailContent, {
              email: recipient.email,
              name: recipient.name,
              customFields: recipient.customFields,
            })
            : campaign.emailContent;
          const synthetic: ReplyThread = {
            threadRootId: syntheticRootId,
            campaignId: row.campaignId,
            recipientId: row.id,
            campaignName: row.campaignName,
            recipientEmail: row.email,
            isSystemNotification: false,
            subject: resolvedSubject || campaign.subject,
            messages: [
              {
                id: -row.id,
                direction: 'outbound',
                fromEmail: campaign.fromEmail,
                subject: resolvedSubject || campaign.subject,
                bodyText: hasHtml ? null : '(No content in campaign template.)',
                bodyHtml: hasHtml ? resolvedHtml : null,
                receivedAt: sentAtIso,
              },
            ],
          };
          setSelectedThreadRootId(syntheticRootId);
          setReplySendAnchorId(null);
          setDetail(synthetic);
        } catch {
          if (!isLatestRequest()) return;
          toast.error('Could not load sent email');
          setDetail(null);
          setSelectedThreadRootId(null);
        } finally {
          if (!isLatestRequest()) return;
          setDetailLoading(false);
        }
        return;
      }
      setSelectedThreadRootId(threadRootId);
      setReplySendAnchorId(null);
      setDetailLoading(true);
      const thread = await repliesApi.getReplyThreadByRoot(threadRootId);
      if (!isLatestRequest()) return;
      setDetail(thread);
      setReplySendAnchorId(thread.messages[0]?.id ?? null);
    } catch {
      if (!isLatestRequest()) return;
      toast.error('Could not open conversation');
      setDetail(null);
      setSelectedThreadRootId(null);
    } finally {
      if (!isLatestRequest()) return;
      setDetailLoading(false);
    }
  };

  // ── Sent thread Prev/Next navigation (move between recipients in list order) ──
  const sentLocalIndex =
    activeTab === 'sent' && selectedSentEmail != null
      ? filteredSentEmails.findIndex((e) => e.id === selectedSentEmail.id)
      : -1;
  const sentGlobalIndex = sentLocalIndex >= 0 ? (page - 1) * limit + sentLocalIndex : -1;
  const isSentThreadNav = activeTab === 'sent' && selectedSentEmail != null;
  const sentNavAtFirst = sentGlobalIndex <= 0;
  const sentNavAtLast = sentGlobalIndex < 0 || sentGlobalIndex >= total - 1;

  /** After a page change triggered by thread nav, open the first/last row of the new page. */
  useEffect(() => {
    if (activeTab !== 'sent' || loading) return;
    const edge = pendingSentEdgeRef.current;
    if (!edge) return;
    pendingSentEdgeRef.current = null;
    if (filteredSentEmails.length === 0) return;
    const target = edge === 'first' ? filteredSentEmails[0] : filteredSentEmails[filteredSentEmails.length - 1];
    void loadSentThread(target);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, filteredSentEmails, activeTab]);

  const goToAdjacentSentThread = (direction: 1 | -1) => {
    if (sentLocalIndex < 0 || loading) return;
    const nextLocal = sentLocalIndex + direction;
    if (nextLocal >= 0 && nextLocal < filteredSentEmails.length) {
      void loadSentThread(filteredSentEmails[nextLocal]);
      return;
    }
    // Cross a page boundary, then auto-open the appropriate edge row once it loads.
    const nextGlobal = sentGlobalIndex + direction;
    if (nextGlobal < 0 || nextGlobal >= total) return;
    if (direction === 1) {
      pendingSentEdgeRef.current = 'first';
      setPage((p) => p + 1);
    } else {
      pendingSentEdgeRef.current = 'last';
      setPage((p) => Math.max(1, p - 1));
    }
  };

  /** Manual label change on one inbound message; keeps the open thread and the list in step. */
  const handleLabelChange = async (messageId: number, next: ReplyLabel) => {
    try {
      const updated = await repliesApi.updateLabel(messageId, next);
      const patch = (m: ReplyThread['messages'][number]) =>
        m.id === messageId
          ? { ...m, label: updated.label, labelSource: updated.labelSource, labelConfidence: updated.labelConfidence }
          : m;
      // Work out the new thread label from the thread that is open now (state setters run later).
      const openThread = detail;
      if (openThread && openThread.messages.some((m) => m.id === messageId)) {
        const root = openThread.threadRootId;
        const label = threadLabelFromMessages(openThread.messages.map(patch));
        setReplies((prev) => {
          const list = prev.map((r) => (r.threadRootId === root ? { ...r, label } : r));
          return activeTab === 'replies' ? sortRepliesForView(list, replySort) : list;
        });
      } else {
        // Changed from the chat list without opening the chat: the newest inbound message now has this label.
        setReplies((prev) => {
          const list = prev.map((r) => (r.labelReplyId === messageId ? { ...r, label: updated.label } : r));
          return activeTab === 'replies' ? sortRepliesForView(list, replySort) : list;
        });
      }
      setDetail((prev) => (prev ? { ...prev, messages: prev.messages.map(patch) } : prev));
      // CRM-08: a new label can make the lead wait for a reply (or stop waiting): refresh the
      // "Needs reply (n)" count now, and once more shortly after for the CRM's background update.
      void loadNeedsReply();
      window.setTimeout(() => void loadNeedsReply(), 2000);
    } catch (e: unknown) {
      const msg =
        e && typeof e === 'object' && 'response' in e && (e as { response?: { data?: { error?: string } } }).response?.data?.error;
      toast.error(typeof msg === 'string' && msg.length > 0 ? msg : 'Could not change the label');
    }
  };

  const changeReplySort = (next: ReplySortMode) => {
    setReplySort(next);
    setPage(1);
    try {
      window.localStorage.setItem(INBOX_SORT_STORAGE_KEY, next);
    } catch {
      /* ignore */
    }
  };

  const handleSendReply = async () => {
    const anchorId = selectedRow?.id ?? replySendAnchorId;
    if (!detail || detail.threadRootId < 0 || !replyText.trim() || isSendingReply || anchorId == null || anchorId < 0) return;
    setIsSendingReply(true);
    setSendReplyError(null);
    try {
      await repliesApi.sendReply(anchorId, includeSignature ? withTextSignature(replyText.trim(), signature) : replyText.trim());
      setReplyText('');
      setIncludeSignature(true);
      void loadNeedsReply(); // CRM step 6: the lead no longer waits
      const searchOpt = debouncedSearch ? { search: debouncedSearch } : {};
      const cf = reportingCampaignOpts;
      const { replies: list, total: t } = await repliesApi.getReplies({
        page: 1,
        limit,
        kind: currentKind,
        ...searchOpt,
        ...cf,
        ...(currentKind === 'replies' ? labelApiOpts : { sort: 'newest' as const }),
      });
      const sortedList = currentKind === 'replies' ? sortRepliesForView(list, replySort) : sortRepliesByNewest(list);
      setPage(1);
      setReplies(sortedList);
      setTotal(t);
      const latestThreadRow = sortedList.find((r) => r.threadRootId === detail.threadRootId) ?? sortedList[0];
      if (latestThreadRow) {
        setSelectedThreadRootId(latestThreadRow.threadRootId);
        const refreshedThread = await repliesApi.getReplyById(latestThreadRow.id);
        setDetail(refreshedThread);
      } else {
        setDetail(null);
      }
      await refreshTabTotals();
    } catch (e: unknown) {
      const msg =
        e && typeof e === 'object' && 'response' in e && (e as { response?: { data?: { error?: string } } }).response?.data?.error;
      setSendReplyError(typeof msg === 'string' && msg.length > 0 ? msg : 'Failed to send reply');
    } finally {
      setIsSendingReply(false);
    }
  };

  useEffect(() => {
    if (activeTab !== 'replies') return;
    if (selectedThreadRootId != null && selectedThreadRootId < 0) return;
    if (replies.length === 0) {
      if (selectedThreadRootId == null) setDetail(null);
      return;
    }
    const selectedRowInList = selectedThreadRootId != null
      ? replies.find((r) => r.threadRootId === selectedThreadRootId)
      : null;
    if (selectedRowInList) {
      openDetail(selectedRowInList);
      return;
    }
    if (selectedThreadRootId != null) return;
    // Phone width: show the conversation list first; a thread opens only when the user taps it.
    if (window.matchMedia?.('(max-width: 767px)').matches) return;
    const firstReply = replies[0];
    if (firstReply) openDetail(firstReply);
  }, [replies, selectedThreadRootId, activeTab]);

  useEffect(() => {
    const el = messagesContainerRef.current;
    if (!el || !detail) return;
    el.scrollTop = el.scrollHeight;
  }, [detail, detail?.messages.length]);

  const isSyntheticSentPreview = selectedThreadRootId != null && selectedThreadRootId < 0;

  const canReplyInThread =
    !isSyntheticSentPreview &&
    (selectedRow != null || replySendAnchorId != null) &&
    (selectedRow == null || !selectedRow.isSystemNotification);

  const showComposer =
    (activeTab === 'replies' || activeTab === 'needs_reply') &&
    detail != null &&
    !detailLoading &&
    !detail.isSystemNotification &&
    canReplyInThread;
  const showComposerLoadingShell =
    (activeTab === 'replies' || activeTab === 'needs_reply') &&
    detailLoading &&
    canReplyInThread &&
    selectedThreadRootId != null &&
    !isSyntheticSentPreview;

  if (plan !== undefined && plan !== null && !plan.inboxEnabled) {
    return <UpgradePrompt feature="Inbox" />;
  }

  return (
    <div
      ref={pageRootRef}
      className="app-page-shell inbox-page-root flex flex-col w-full max-w-full min-h-0"
      style={pageHeight != null ? ({ '--inbox-h': `${pageHeight}px` } as React.CSSProperties) : undefined}
    >

      {/* ── Title bar ── */}
      <div className="flex-shrink-0">
        <h1 className="text-2xl font-bold text-gray-900">Inbox</h1>
        <p className="text-gray-500 mt-0.5 text-sm">{loading ? 'Loading…' : `${total} conversation${total === 1 ? '' : 's'}`}</p>
        <ScopeNotice className="mt-1" />
      </div>

      <div className="flex-shrink-0 mt-3 inbox-filter-toolbar">
        <div className="inbox-search-wrap">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-gray-400 pointer-events-none" />
          <input
            type="search"
            placeholder={
              activeTab === 'sent'
                ? 'Search recipient or campaign…'
                : 'Search subject, email, campaign…'
            }
            value={searchInput}
            aria-label="Search inbox"
            onChange={(e) => setSearchInput(e.target.value)}
            className="w-full pl-9 pr-3 py-2 text-sm border border-gray-200 rounded-lg bg-white focus:outline-none focus:ring-2 focus:ring-gray-900/10"
          />
        </div>
        <div className="campaign-filter-wrap" ref={campaignMenuRef}>
          <button
            type="button"
            onClick={() => setCampaignMenuOpen((o) => !o)}
            className="campaign-filter-trigger"
          >
            <span className="truncate text-left">
              {selectedCampaignIds.length === 0
                ? 'All campaigns'
                : scopedCampaigns
                    .filter((c) => selectedCampaignIds.includes(c.id))
                    .map((c) => `${c.name} #${c.id}`)
                    .join(', ') || `${selectedCampaignIds.length} selected`}
            </span>
            <ChevronDown className="w-4 h-4 text-gray-500 flex-shrink-0" />
          </button>
          {campaignMenuOpen && (
            <div
              className="campaign-dropdown-panel"
              onMouseDown={(e) => e.stopPropagation()}
            >
              <div className="shrink-0 border-b border-gray-100 p-2">
                <input
                  type="search"
                  placeholder="Search campaigns…"
                  value={campaignPickerSearch}
                  onChange={(e) => setCampaignPickerSearch(e.target.value)}
                  onClick={(e) => e.stopPropagation()}
                  className="w-full rounded-md border border-gray-200 px-2.5 py-1.5 text-xs focus:outline-none focus:ring-1 focus:ring-gray-900/15"
                />
              </div>
              <div className="campaign-picker-list-scroll max-h-60 overflow-y-auto py-1">
                {scopedCampaigns.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-gray-500">No campaigns</p>
                ) : campaignsForInboxPicker.length === 0 ? (
                  <p className="px-3 py-2 text-xs text-gray-500">No matches</p>
                ) : (
                  campaignsForInboxPicker.map((c) => {
                    const checked = selectedCampaignIds.includes(c.id);
                    return (
                      <label
                        key={c.id}
                        className="flex cursor-pointer items-center gap-2 px-3 py-1.5 text-sm hover:bg-gray-50"
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleCampaignFilter(c.id)}
                          className="rounded border-gray-300"
                        />
                        <span className="min-w-0 flex-1 truncate" title={c.subject}>{c.name}</span>
                        <span className="shrink-0 text-xs text-gray-400">#{c.id}</span>
                      </label>
                    );
                  })
                )}
              </div>
              {selectedCampaignIds.length > 0 && (
                <button
                  type="button"
                  className="shrink-0 border-t border-gray-100 px-3 py-1.5 text-left text-xs text-gray-600 hover:bg-gray-50"
                  onClick={() => setSelectedCampaignIds([])}
                >
                  Clear selection
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* ── Tabs ── */}
      {/* U-14: tabs wrap on narrow screens instead of being cut off. */}
      <div className="flex-shrink-0 mt-2 mobile-filter-scroll w-full max-w-full">
        <div className="mobile-filter-scroll-inner rounded-lg border border-gray-200 bg-white p-1" style={{ flexWrap: 'wrap', width: 'auto', maxWidth: '100%' }}>
        <button
          type="button"
          onClick={() => { setActiveTab('replies'); setPage(1); setSelectedThreadRootId(null); setReplySendAnchorId(null); setMobileShowChat(false); }}
          className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-sm rounded-md transition-colors ${
            activeTab === 'replies' ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          Replies{tabCount('replies')}
        </button>
        <button
          type="button"
          onClick={() => { setActiveTab('system'); setPage(1); setSelectedThreadRootId(null); setReplySendAnchorId(null); setMobileShowChat(false); }}
          className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-sm rounded-md transition-colors ${
            activeTab === 'system' ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          System Notifications{tabCount('system')}
        </button>
        <button
          type="button"
          onClick={() => { setActiveTab('sent'); setPage(1); setSelectedThreadRootId(null); setReplySendAnchorId(null); setMobileShowChat(false); }}
          className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-sm rounded-md transition-colors ${
            activeTab === 'sent' ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'
          }`}
        >
          Sent{tabCount('sent')}
        </button>
        {crmEnabled && (
          <button
            type="button"
            onClick={() => { setActiveTab('needs_reply'); setPage(1); setSelectedThreadRootId(null); setReplySendAnchorId(null); setMobileShowChat(false); void loadNeedsReply(); }}
            className={`shrink-0 whitespace-nowrap px-3 py-1.5 text-sm rounded-md transition-colors ${
              activeTab === 'needs_reply' ? 'bg-gray-900 text-white' : 'text-gray-600 hover:bg-gray-100'
            }`}
            title="Leads that replied and are waiting for your answer"
          >
            Needs reply ({needsReply.counts.waiting})
            {needsReply.counts.overdue > 0 && (
              <span
                style={{ marginLeft: 6, display: 'inline-block', minWidth: 18, padding: '0 5px', borderRadius: 999, background: '#dc2626', color: '#fff', fontSize: 11, fontWeight: 700, lineHeight: '18px', textAlign: 'center' }}
                title={`${needsReply.counts.overdue} overdue`}
              >
                {needsReply.counts.overdue}
              </span>
            )}
          </button>
        )}
        </div>
      </div>

      {/* ── Reply label filter + sort (Replies tab only, CRM step 2) ── */}
      {activeTab === 'replies' && (
        <div className="flex-shrink-0 mt-2 mobile-filter-scroll w-full max-w-full">
          <LabelFilterBar
            selected={labelFilter}
            onChange={(labels) => { setLabelFilter(labels); setPage(1); }}
            sort={replySort}
            onSortChange={changeReplySort}
          />
        </div>
      )}

      {/* ── Follow-up count filter (Sent tab only) ── */}
      {activeTab === 'sent' && (
        <div className="flex-shrink-0 mt-2 mobile-filter-scroll w-full max-w-full">
          <div className="mobile-filter-scroll-inner items-center gap-1.5">
          <span className="text-xs font-medium text-gray-500 whitespace-nowrap shrink-0">Follow-ups sent</span>
          {(
            [
              { v: 'all' as const, label: 'All' },
              { v: 0 as const, label: '0' },
              { v: 1 as const, label: '1' },
              { v: 2 as const, label: '2' },
              { v: 3 as const, label: '3' },
              { v: 4 as const, label: '4' },
              { v: '5plus' as const, label: '5+' },
            ] as const
          ).map(({ v, label }) => {
            const active = followUpFilter === v;
            return (
              <button
                key={String(v)}
                type="button"
                onClick={() => setFollowUpFilter(v)}
                className={`px-2.5 py-1 text-xs font-medium rounded-full border transition-colors ${
                  active
                    ? 'bg-gray-900 text-white border-gray-900'
                    : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                }`}
              >
                {label}
              </button>
            );
          })}
          </div>
        </div>
      )}

      {/* ── Sent filter chips (only on Sent tab) ── */}
      {activeTab === 'sent' && (
        <div className="flex-shrink-0 mt-2 mobile-filter-scroll w-full max-w-full">
          <div className="mobile-filter-scroll-inner gap-2">
          {([
            { id: 'all' as const, label: 'All', count: sentCounts.all, icon: Mail },
            { id: 'delivered' as const, label: 'Delivered', count: sentCounts.delivered, icon: CheckCircle },
            { id: 'opened' as const, label: 'Opened', count: sentCounts.opened, icon: MailOpen },
            { id: 'replied' as const, label: 'Replied', count: sentCounts.replied, icon: MessageCircle },
            { id: 'failed' as const, label: 'Failed', count: sentCounts.failed, icon: AlertTriangle },
          ]).map((chip) => {
            const Icon = chip.icon;
            const active = sentFilter === chip.id;
            return (
              <button
                key={chip.id}
                type="button"
                onClick={() => setSentFilter(chip.id)}
                // The Sent "Replied" count is recipients marked as replied (a received reply or "Mark as replied"),
                // so it can be higher than the Replies tab, which counts received reply conversations.
                title={chip.id === 'replied' ? 'Recipients marked as replied: a reply was received, or "Mark as replied" was used. The Replies tab counts received reply conversations only.' : undefined}
                className={`inline-flex shrink-0 whitespace-nowrap items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-full border transition-colors ${
                  active
                    ? 'bg-gray-900 text-white border-gray-900'
                    : 'bg-white text-gray-700 border-gray-200 hover:bg-gray-50'
                }`}
              >
                <Icon className="w-3.5 h-3.5 flex-shrink-0" />
                {/* While loading show a dash, not (0), so the inbox does not look empty. */}
                {chip.label} ({loading ? '–' : chip.count})
              </button>
            );
          })}
          </div>
        </div>
      )}

      {/* ── Main content — fills remaining height ── */}
      <div className="inbox-main-panel">
        {loading ? (
          <div className="h-full flex items-center justify-center">
            <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
          </div>
        ) : activeTab === 'sent' ? (
          /* ── Sent emails view ── */
          sentEmails.length === 0 ? (
            <div className="h-full bg-white border border-gray-200 rounded-xl overflow-hidden">
              <EmptyState
                icon={<Send className="w-8 h-8 text-gray-400" />}
                title="No sent emails"
                description="When you send campaign emails, they'll appear here with their delivery status."
              />
            </div>
          ) : filteredSentEmails.length === 0 ? (
            <div className="h-full bg-white border border-gray-200 rounded-xl overflow-hidden">
              <EmptyState
                icon={<Send className="w-8 h-8 text-gray-400" />}
                title={`No ${sentFilter} emails`}
                description={`Switch to a different filter to see other sent emails.`}
              />
            </div>
          ) : (
            <div className="h-full flex bg-white border border-gray-200 rounded-xl overflow-hidden min-h-0">
              <div
                className={`${mobileShowChat ? 'hidden' : 'flex'} h-full min-h-0 w-full flex-shrink-0 flex-col overflow-hidden border-r border-gray-200`}
              >
                <div className="flex-1 min-h-0 overflow-y-auto overflow-x-auto overscroll-contain">
                <table className="w-full min-w-[640px]">
                  <thead className="bg-gray-50 sticky top-0">
                    <tr className="border-b border-gray-200">
                      <th className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase">Recipient</th>
                      <th className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase">Campaign</th>
                      <th className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase">Sent At</th>
                      <th className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase">Status</th>
                      <th className="text-left py-3 px-4 text-xs font-semibold text-gray-500 uppercase">Follow-ups</th>
                      <th className="py-3 px-4"></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredSentEmails.map((email) => {
                      const isFailed = FAILED_STATUSES.has(String(email.status));
                      const rowSelected = selectedSentEmail?.id === email.id;
                      return (
                      <tr
                        key={email.id}
                        onClick={() => void loadSentThread(email)}
                        className={`border-b border-gray-100 hover:bg-gray-50 cursor-pointer transition-colors ${rowSelected ? 'bg-gray-100' : ''}`}
                      >
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-3">
                            <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${getAvatarColor(email.email)}`}>
                              <span className="text-white text-xs font-semibold">{getInitials(email.email)}</span>
                            </div>
                            <div className="min-w-0">
                              <p className="text-sm font-medium text-gray-900 truncate">{email.name || displayNameFromEmail(email.email)}</p>
                              <p className="text-xs text-gray-500 truncate">{email.email}</p>
                            </div>
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <p className="text-sm text-gray-600 truncate max-w-[200px]" title={email.campaignName}>{email.campaignName}</p>
                        </td>
                        <td className="py-3 px-4">
                          <p className="text-sm text-gray-500">{formatShortDate(email.sentAt)}</p>
                        </td>
                        <td className="py-3 px-4">
                          <div className="flex items-center gap-2 flex-wrap">
                            {isFailed ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-red-100 px-2 py-0.5 text-xs font-medium text-red-700">
                                <AlertTriangle className="w-3 h-3" />
                                {String(email.status).charAt(0).toUpperCase() + String(email.status).slice(1)}
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 rounded-full bg-green-100 px-2 py-0.5 text-xs font-medium text-green-700">
                                <CheckCircle className="w-3 h-3" />
                                Sent
                              </span>
                            )}
                            {email.openedAt && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-blue-100 px-2 py-0.5 text-xs font-medium text-blue-700">
                                <MailOpen className="w-3 h-3" />
                                Opened
                              </span>
                            )}
                            {email.repliedAt && (
                              <span className="inline-flex items-center gap-1 rounded-full bg-purple-100 px-2 py-0.5 text-xs font-medium text-purple-700">
                                <MessageCircle className="w-3 h-3" />
                                Replied
                              </span>
                            )}
                          </div>
                        </td>
                        <td className="py-3 px-4">
                          <span className="text-sm text-gray-600 tabular-nums">{email.followUpCount ?? 0}</span>
                        </td>
                        <td className="py-3 px-4 text-right">
                          <button
                            type="button"
                            onClick={(e) => { e.stopPropagation(); void openFollowUp(email); }}
                            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-gray-900 text-white hover:bg-gray-800 transition-colors"
                            title="Send follow-up email"
                          >
                            <Send className="w-3.5 h-3.5" />
                            Follow up
                          </button>
                        </td>
                      </tr>
                      );
                    })}
                  </tbody>
                </table>
                </div>
              </div>

              <div className={`${mobileShowChat ? 'flex' : 'hidden'} h-full min-h-0 w-full flex-1 flex-col overflow-hidden min-w-0`}>
                {/* While a row is opening, threadRootId is cleared before the new thread loads — check loading first */}
                {selectedSentEmail != null && detailLoading && detail == null ? (
                  <div className="flex flex-1 min-h-[12rem] items-center justify-center px-4">
                    <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
                  </div>
                ) : selectedThreadRootId == null ? (
                  <div className="flex items-center justify-center flex-1 min-h-[12rem] text-gray-400 text-sm px-4 text-center">
                    Select a sent email to view the thread
                  </div>
                ) : detail == null || selectedRow == null ? (
                  <div className="flex flex-1 min-h-[12rem] items-center justify-center text-gray-400 text-sm px-4">
                    Loading conversation…
                  </div>
                ) : (
                  <>
                    <div className="flex-shrink-0 px-5 py-3 border-b border-gray-200 bg-white overflow-hidden">
                      <button
                        type="button"
                        className="mb-2 flex items-center gap-2 text-sm text-gray-500 hover:text-gray-900 transition-colors"
                        onClick={() => setMobileShowChat(false)}
                      >
                        <ArrowLeft className="w-4 h-4" />
                        Back to list
                      </button>
                      {(detail?.isSystemNotification ?? selectedRow.isSystemNotification) && (
                        <div className="mb-1.5">
                          <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">
                            System Generated
                          </span>
                        </div>
                      )}
                      {/* Compact header: subject and person in one row, so the messages get the height. */}
                      <div
                        className="grid items-center gap-3 overflow-hidden"
                        style={{ minWidth: 0, gridTemplateColumns: 'auto minmax(0,1fr) auto' }}
                      >
                        <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${getAvatarColor(detail?.recipientEmail ?? selectedRow.recipientEmail)}`}>
                          <span className="text-white text-xs font-semibold">
                            {getInitials(detail?.recipientEmail ?? selectedRow.recipientEmail)}
                          </span>
                        </div>
                        <div style={{ minWidth: 0, overflow: 'hidden' }}>
                          <h2
                            className="text-sm font-semibold text-gray-900 truncate"
                            title={detail?.subject ?? selectedRow.subject}
                          >
                            {detail?.subject ?? selectedRow.subject}
                          </h2>
                          <p className="text-xs text-gray-500 truncate" title={detail?.recipientEmail ?? selectedRow.recipientEmail}>
                            <span className="font-medium text-gray-700">{displayNameFromEmail(detail?.recipientEmail ?? selectedRow.recipientEmail)}</span>
                            {' · '}
                            {detail?.recipientEmail ?? selectedRow.recipientEmail}
                          </p>
                        </div>
                        <div style={{ flexShrink: 0, maxWidth: '200px', overflow: 'hidden' }} className="text-right">
                          <p className="text-xs text-gray-400 truncate" title={detail?.campaignName ?? selectedRow.campaignName}>
                            {detail?.campaignName ?? selectedRow.campaignName}
                          </p>
                        </div>
                      </div>
                      <p className="text-[10px] text-gray-400 mt-2 tabular-nums">
                        Follow-ups sent: {selectedSentEmail?.followUpCount ?? selectedRow.followUpCount ?? 0}
                      </p>
                    </div>

                    <div
                      ref={messagesContainerRef}
                      className="flex-1 min-h-0 p-5 overflow-y-auto overflow-x-hidden overscroll-contain space-y-4 bg-gray-50/50"
                    >
                      {detailLoading ? (
                        <div className="flex items-center justify-center py-16">
                          <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
                        </div>
                      ) : detail ? (
                        detail.messages.map((m) => {
                          const outbound = m.direction === 'outbound';
                          const inboundSystem = detail.isSystemNotification && !outbound;
                          const outboundText = m.bodyText || htmlToPlainText(m.bodyHtml) || '(no content)';
                          return (
                            <div key={m.id} className={`flex ${outbound ? 'justify-end' : 'justify-start'}`}>
                              <div
                                className={`rounded-xl px-4 py-3 shadow-sm border overflow-hidden ${
                                  outbound
                                    ? m.bodyHtml
                                      ? 'max-w-[90%] bg-gray-50 border-gray-200'
                                      : 'max-w-[90%]'
                                    : inboundSystem
                                      ? 'bg-amber-50 border-amber-200 text-amber-900 max-w-[90%]'
                                      : 'bg-white border-gray-200 text-gray-900 max-w-[90%]'
                                }`}
                                style={
                                  outbound && !m.bodyHtml
                                    ? { backgroundColor: '#2563eb', borderColor: '#1d4ed8' }
                                    : undefined
                                }
                              >
                                <div
                                  className="flex items-center justify-between gap-3 mb-2 text-xs"
                                  style={
                                    outbound && !m.bodyHtml
                                      ? { color: '#bfdbfe' }
                                      : { color: '#6b7280' }
                                  }
                                >
                                  <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                                    <span className="font-medium truncate">
                                      {outbound ? 'You' : displayNameFromEmail(m.fromEmail)}
                                    </span>
                                    {!outbound && m.id > 0 && (
                                      <ReplyLabelChip
                                        label={m.label}
                                        source={m.labelSource}
                                        confidence={m.labelConfidence}
                                        onChange={(next) => handleLabelChange(m.id, next)}
                                      />
                                    )}
                                  </span>
                                  <span className="flex-shrink-0" style={{ opacity: 0.9 }}>{formatFullDate(m.receivedAt)}</span>
                                </div>
                                {outbound ? (
                                  m.bodyHtml ? (
                                    <div className="rounded-lg bg-white text-gray-900 max-w-full overflow-x-auto prose prose-sm border border-gray-200">
                                      <div
                                        dangerouslySetInnerHTML={{
                                          __html: sanitizeInboundEmailHtmlForDisplay(m.bodyHtml),
                                        }}
                                      />
                                    </div>
                                  ) : (
                                    <div style={{ color: '#ffffff', fontSize: '0.875rem', lineHeight: '1.25rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                      {outboundText}
                                    </div>
                                  )
                                ) : m.bodyHtml ? (
                                  <div
                                    className="prose prose-sm text-gray-700 overflow-x-auto max-w-full"
                                    dangerouslySetInnerHTML={{
                                      __html: sanitizeInboundEmailHtmlForDisplay(m.bodyHtml),
                                    }}
                                  />
                                ) : (
                                  <p className="text-sm whitespace-pre-wrap text-gray-700 break-words">
                                    {m.bodyText || '(no content)'}
                                  </p>
                                )}
                              </div>
                            </div>
                          );
                        })
                      ) : null}
                    </div>
                  </>
                )}
              </div>
            </div>
          )
        ) : activeTab !== 'needs_reply' &&
          replies.length === 0 &&
          !(
            selectedThreadRootId != null &&
            selectedThreadRootId < 0 &&
            detail != null
          ) ? (
          <div className="h-full bg-white border border-gray-200 rounded-xl overflow-hidden">
            <EmptyState
              icon={<InboxIcon className="w-8 h-8 text-gray-400" />}
              // F-28: an empty search result is not an empty inbox.
              title={debouncedSearch ? `No results for "${debouncedSearch}"` : activeTab === 'system' ? 'No system notifications' : 'No replies yet'}
              description={
                debouncedSearch
                  ? 'Try a different search or clear the search box.'
                  : activeTab === 'system'
                    ? 'Mailer Daemon / Postmaster notifications will show up here.'
                    : "When recipients reply to your campaign emails, they'll show up here."
              }
            />
          </div>
        ) : (
          /* ── Split panel: left list + right chat ── */
          <div className="h-full flex bg-white border border-gray-200 rounded-xl overflow-hidden">

            {/* Left: recipient list — independent scroll
                desktop: fixed sidebar unchanged | mobile: full-width, hidden when chat open */}
            <div
              className={`${mobileShowChat ? 'hidden md:flex' : 'flex'} inbox-list-pane flex-shrink-0 border-r border-gray-200 flex-col overflow-hidden`}
              style={{ '--inbox-list-w': `${listWidth}px` } as React.CSSProperties}
            >
              <div className="flex-1 overflow-y-auto overflow-x-hidden overscroll-contain">
                {activeTab === 'needs_reply' ? (
                  <NeedsReplyList
                    leads={needsReply.leads.filter((l) => !l.snoozedUntil || new Date(l.snoozedUntil).getTime() <= Date.now())}
                    snoozed={needsReply.leads.filter((l) => l.snoozedUntil != null && new Date(l.snoozedUntil).getTime() > Date.now())}
                    loading={needsReply.loading}
                    error={needsReply.error}
                    selectedThreadRootId={selectedThreadRootId}
                    onOpen={openWaitingLead}
                    onSnooze={(l, until) => void snoozeWaitingLead(l, until)}
                    onDone={(l) => void markWaitingLeadDone(l)}
                  />
                ) : (
                  replies.map((r) => {
                    const isUnread = r.isUnread && readThreadOverrides[r.threadRootId] !== true;
                    return (
                    // A plain div (not role=button): the label chip inside is its own button, and buttons must not be nested.
                    // Mouse: click anywhere on the row. Keyboard: the name below is a real button; its click bubbles up here.
                    <div
                      key={r.id}
                      onClick={() => openDetail(r)}
                      className={`w-full text-left cursor-pointer px-4 py-3 border-b border-gray-100 transition-colors overflow-hidden ${
                        selectedThreadRootId === r.threadRootId ? 'bg-gray-50' : 'hover:bg-gray-50'
                      }`}
                    >
                      <div className="flex items-start gap-3 min-w-0">
                        <div className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${getAvatarColor(r.recipientEmail)}`}>
                          <span className="text-white text-xs font-semibold">{getInitials(r.recipientEmail)}</span>
                        </div>
                        <div className="min-w-0 flex-1 overflow-hidden">
                          <div className="flex items-center justify-between gap-2">
                            <button
                              type="button"
                              aria-label={`Open conversation with ${displayNameFromEmail(r.recipientEmail)}`}
                              className={`min-w-0 text-left text-sm truncate ${isUnread ? 'font-bold text-gray-900' : 'font-semibold text-gray-900'}`}
                              style={{ background: 'none', border: 0, padding: 0, cursor: 'pointer' }}
                            >
                              {displayNameFromEmail(r.recipientEmail)}
                            </button>
                            <span className={`text-xs flex-shrink-0 ${isUnread ? 'font-bold text-gray-600' : 'text-gray-400'}`}>
                              {formatShortDate(r.receivedAt)}
                            </span>
                          </div>
                          {r.isSystemNotification && (
                            <div className="mt-1">
                              <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                                Delivery Failure
                              </span>
                            </div>
                          )}
                          {(r.label || r.labelReplyId) && (
                            <div className="mt-1">
                              <ReplyLabelChip
                                label={r.label}
                                onChange={r.labelReplyId ? (next) => handleLabelChange(r.labelReplyId!, next) : undefined}
                              />
                            </div>
                          )}
                          <p
                            className={`text-xs truncate mt-0.5 ${isUnread ? 'font-bold line-through text-gray-700' : 'text-gray-600'}`}
                            title={r.subject}
                          >
                            {r.subject}
                          </p>
                          <p
                            className={`text-xs truncate mt-0.5 ${isUnread ? 'font-bold line-through text-gray-500' : 'text-gray-400'}`}
                            title={r.snippet}
                          >
                            {r.snippet}
                          </p>
                          <p className="text-[10px] text-gray-400 mt-0.5 tabular-nums">
                            Follow-ups sent: {r.followUpCount ?? 0}
                          </p>
                        </div>
                      </div>
                    </div>
                    );
                  })
                )}
              </div>
            </div>

            {/* Drag to change the list width (desktop). Double-click = default width. */}
            <div
              role="separator"
              aria-orientation="vertical"
              aria-label="Change the chat list width"
              aria-valuenow={listWidth}
              aria-valuemin={LIST_WIDTH_MIN}
              aria-valuemax={LIST_WIDTH_MAX}
              tabIndex={0}
              title="Drag to make the list wider or narrower · double-click to reset"
              className="hidden md:block flex-shrink-0 inbox-resize-x"
              onPointerDown={(e) => startResize(e, 'x')}
              onKeyDown={(e) => resizeWithKeys(e, 'x')}
              onDoubleClick={() => setListWidth(LIST_WIDTH_DEFAULT)}
            />

            {/* Right: chat area — fixed, independent scroll
                desktop: flex-1 remainder unchanged | mobile: full-width, hidden when list shown */}
            <div className={`${mobileShowChat ? 'flex' : 'hidden md:flex'} flex-1 flex-col min-w-0 overflow-hidden`}>
              {selectedThreadRootId == null ? (
                <div className="flex items-center justify-center flex-1 text-gray-400 text-sm">
                  Select an email to view
                </div>
              ) : detailLoading && detail == null ? (
                <div className="flex flex-1 items-center justify-center">
                  <Loader2 className="w-8 h-8 animate-spin text-gray-400" />
                </div>
              ) : detail == null || selectedRow == null ? (
                <div className="flex items-center justify-center flex-1 text-gray-400 text-sm">
                  Select an email to view
                </div>
              ) : (
                <>
                  {/* Chat header — never scrolls */}
                  <div className="flex-shrink-0 px-5 py-3 border-b border-gray-200 bg-white overflow-hidden">
                    {/* back button — only visible on mobile */}
                    <button
                      className="md:hidden flex items-center gap-2 text-sm text-gray-500 hover:text-gray-900 mb-2 transition-colors"
                      onClick={() => setMobileShowChat(false)}
                    >
                      <ArrowLeft className="w-4 h-4" />
                      Back
                    </button>
                    {(detail?.isSystemNotification ?? selectedRow.isSystemNotification) && (
                      <div className="mb-1.5">
                        <span className="inline-flex items-center rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-800">
                          System Generated
                        </span>
                      </div>
                    )}
                    {/* Compact header: subject and person in one row, so the messages get the height. */}
                    <div
                      className="grid items-center gap-3 overflow-hidden"
                      style={{ minWidth: 0, gridTemplateColumns: 'auto minmax(0,1fr) auto' }}
                    >
                      <div className={`w-8 h-8 rounded-full flex items-center justify-center flex-shrink-0 ${getAvatarColor(detail?.recipientEmail ?? selectedRow.recipientEmail)}`}>
                        <span className="text-white text-xs font-semibold">
                          {getInitials(detail?.recipientEmail ?? selectedRow.recipientEmail)}
                        </span>
                      </div>
                      <div style={{ minWidth: 0, overflow: 'hidden' }}>
                        <h2
                          className="text-sm font-semibold text-gray-900 truncate"
                          title={detail?.subject ?? selectedRow.subject}
                        >
                          {detail?.subject ?? selectedRow.subject}
                        </h2>
                        <p className="text-xs text-gray-500 truncate" title={detail?.recipientEmail ?? selectedRow.recipientEmail}>
                          <span className="font-medium text-gray-700">{displayNameFromEmail(detail?.recipientEmail ?? selectedRow.recipientEmail)}</span>
                          {' · '}
                          {detail?.recipientEmail ?? selectedRow.recipientEmail}
                        </p>
                      </div>
                      {/* Campaign name — hard pixel max so truncate works reliably */}
                      <div style={{ flexShrink: 0, maxWidth: '200px', overflow: 'hidden' }} className="text-right">
                        <p className="text-xs text-gray-400 truncate" title={detail?.campaignName ?? selectedRow.campaignName}>
                          {detail?.campaignName ?? selectedRow.campaignName}
                        </p>
                      </div>
                    </div>
                  </div>

                  {/* Messages — only this scrolls */}
                  <div
                    ref={messagesContainerRef}
                    className="flex-1 min-h-0 p-5 overflow-y-auto overflow-x-hidden overscroll-contain space-y-4 bg-gray-50/50"
                  >
                    {detailLoading ? (
                      <div className="flex items-center justify-center py-16">
                        <Loader2 className="w-6 h-6 animate-spin text-gray-400" />
                      </div>
                    ) : detail ? (
                      detail.messages.map((m) => {
                        const outbound = m.direction === 'outbound';
                        const inboundSystem = detail.isSystemNotification && !outbound;
                        const outboundText = m.bodyText || htmlToPlainText(m.bodyHtml) || '(no content)';
                        return (
                          <div key={m.id} className={`flex ${outbound ? 'justify-end' : 'justify-start'}`}>
                            <div
                              className={`rounded-xl px-4 py-3 shadow-sm border overflow-hidden ${
                                outbound
                                  ? m.bodyHtml
                                    ? 'max-w-[90%] bg-gray-50 border-gray-200'
                                    : 'max-w-[90%]'
                                  : inboundSystem
                                    ? 'bg-amber-50 border-amber-200 text-amber-900 max-w-[90%]'
                                    : 'bg-white border-gray-200 text-gray-900 max-w-[90%]'
                              }`}
                              style={
                                outbound && !m.bodyHtml
                                  ? { backgroundColor: '#2563eb', borderColor: '#1d4ed8' }
                                  : undefined
                              }
                            >
                              <div
                                className="flex items-center justify-between gap-3 mb-2 text-xs"
                                style={
                                  outbound && !m.bodyHtml
                                    ? { color: '#bfdbfe' }
                                    : { color: '#6b7280' }
                                }
                              >
                                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                                  <span className="font-medium truncate">
                                    {outbound ? 'You' : displayNameFromEmail(m.fromEmail)}
                                  </span>
                                  {!outbound && m.id > 0 && !detail.isSystemNotification && (
                                    <ReplyLabelChip
                                      label={m.label}
                                      source={m.labelSource}
                                      confidence={m.labelConfidence}
                                      onChange={(next) => handleLabelChange(m.id, next)}
                                    />
                                  )}
                                </span>
                                <span className="flex-shrink-0" style={{ opacity: 0.9 }}>{formatFullDate(m.receivedAt)}</span>
                              </div>
                              {outbound ? (
                                m.bodyHtml ? (
                                  <div className="rounded-lg bg-white text-gray-900 max-w-full overflow-x-auto prose prose-sm border border-gray-200">
                                    <div
                                      dangerouslySetInnerHTML={{
                                        __html: sanitizeInboundEmailHtmlForDisplay(m.bodyHtml),
                                      }}
                                    />
                                  </div>
                                ) : (
                                  <div style={{ color: '#ffffff', fontSize: '0.875rem', lineHeight: '1.25rem', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
                                    {outboundText}
                                  </div>
                                )
                              ) : m.bodyHtml ? (
                                /* overflow-x-auto so wide HTML email tables scroll inside the bubble, not the page */
                                <div
                                  className="prose prose-sm text-gray-700 overflow-x-auto max-w-full"
                                  dangerouslySetInnerHTML={{
                                    __html: sanitizeInboundEmailHtmlForDisplay(m.bodyHtml),
                                  }}
                                />
                              ) : (
                                <p className="text-sm whitespace-pre-wrap text-gray-700 break-words">
                                  {m.bodyText || '(no content)'}
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })
                    ) : null}
                  </div>

                  {/* Composer / footer — never scrolls */}
                  {showComposer && detail && (
                    <div className="border-t border-gray-200">
                      <AiDraftPanel
                        threadRootId={detail.threadRootId}
                        hasSignature={Boolean(signature.trim())}
                        onUse={(text) => {
                          setReplyText(text);
                          replyBoxRef.current?.focus();
                        }}
                      />
                    </div>
                  )}
                  {showComposer ? (
                    <div className="flex-shrink-0 px-4 py-3 border-t border-gray-200 bg-white">
                      <div className="flex items-end gap-2">
                      <SavedRepliesMenu
                        currentText={replyText}
                        onInsert={(body) => setReplyText((t) => (t.trim() ? `${t}\n${body}` : body))}
                      />
                      <MeetingLinkButton
                        onInsert={(line) => setReplyText((t) => (t.trim() ? `${t}\n${line}` : line))}
                      />
                      <textarea
                        ref={replyBoxRef}
                        aria-label="Reply message"
                        value={replyText}
                        onChange={(e) => setReplyText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key !== 'Enter' || e.shiftKey) return;
                          e.preventDefault();
                          void handleSendReply();
                        }}
                        placeholder="Write a reply…"
                        title="Press Enter to send · Shift+Enter for new line"
                        rows={1}
                        style={{ maxHeight: 160, overflowY: 'auto' }}
                        className="flex-1 min-w-0 px-3 py-2 bg-white border border-gray-300 rounded-lg text-gray-900 text-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-400 focus:border-transparent resize-none"
                      />
                        <Button
                          size="sm"
                          leftIcon={<Send className="w-3.5 h-3.5" />}
                          onClick={() => void handleSendReply()}
                          disabled={!replyText.trim() || isSendingReply}
                          isLoading={isSendingReply}
                        >
                          Send reply
                        </Button>
                      </div>
                      {signature.trim() && (
                        <label className="mt-1 inline-flex items-center gap-1.5 text-xs text-gray-500 cursor-pointer select-none">
                          <input
                            type="checkbox"
                            checked={includeSignature}
                            onChange={(e) => setIncludeSignature(e.target.checked)}
                            className="accent-gray-700"
                          />
                          Add my signature
                        </label>
                      )}
                      {sendReplyError && <p className="mt-2 text-sm text-red-600">{sendReplyError}</p>}
                    </div>
                  ) : showComposerLoadingShell ? (
                    <div className="flex-shrink-0 p-4 border-t border-gray-200 bg-white">
                      <textarea
                        disabled
                        placeholder="Loading conversation…"
                        rows={1}
                        className="w-full px-3 py-2 bg-gray-50 border border-gray-200 rounded-lg text-gray-500 text-sm resize-none cursor-wait"
                      />
                    </div>
                  ) : detailLoading ? (
                    <div className="flex-shrink-0 flex items-center gap-2 px-4 py-3 border-t border-gray-200 bg-gray-50 text-sm text-gray-500">
                      <Loader2 className="w-4 h-4 animate-spin flex-shrink-0" />
                      Loading conversation…
                    </div>
                  ) : detail?.isSystemNotification ? (
                    <div className="flex-shrink-0 p-4 border-t border-gray-200 bg-amber-50 text-sm text-amber-800">
                      System notifications are read-only.
                    </div>
                  ) : null}
                </>
              )}
            </div>

          </div>
        )}
      </div>

      {/* Drag to make the whole chat area taller or shorter (desktop). Double-click = fit the screen again. */}
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label="Change the chat area height"
        tabIndex={0}
        title="Drag to make the chat area taller or shorter · double-click to reset"
        className="inbox-resize-y"
        onPointerDown={(e) => startResize(e, 'y')}
        onKeyDown={(e) => resizeWithKeys(e, 'y')}
        onDoubleClick={() => setPageHeight(null)}
      />

      {/* ── Pagination / thread navigation ── (not on the Needs reply tab: it shows every waiting lead) */}
      <div className="flex-shrink-0 mt-2 flex items-center justify-between gap-3" style={activeTab === 'needs_reply' ? { display: 'none' } : undefined}>
        <p className="text-xs text-gray-500">
          {isSentThreadNav
            ? (sentGlobalIndex >= 0
                ? `Email ${sentGlobalIndex + 1} of ${total}`
                : `${total} email${total === 1 ? '' : 's'}`)
            : loading
              ? 'Loading…'
              : total <= 0
              ? 'Showing 0'
              : `Showing ${Math.min((page - 1) * limit + 1, total)}–${Math.min(page * limit, total)} of ${total}`}
        </p>
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={loading || (isSentThreadNav && detailLoading) || (isSentThreadNav ? sentNavAtFirst : page <= 1)}
            onClick={() =>
              isSentThreadNav
                ? goToAdjacentSentThread(-1)
                : setPage((p) => Math.max(1, p - 1))
            }
          >
            Previous
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={loading || (isSentThreadNav && detailLoading) || (isSentThreadNav ? sentNavAtLast : page * limit >= total)}
            onClick={() =>
              isSentThreadNav
                ? goToAdjacentSentThread(1)
                : setPage((p) => (p * limit >= total ? p : p + 1))
            }
          >
            Next
          </Button>
        </div>
      </div>

      {/* ── Follow-up compose modal ── */}
      <Modal
        isOpen={followUpTarget != null}
        onClose={closeFollowUp}
        title="Send follow-up email"
        size="lg"
      >
        {followUpTarget && (
          <div className="space-y-4">
            <div className="flex items-center gap-3 p-3 bg-gray-50 border border-gray-200 rounded-lg">
              <div className={`w-9 h-9 rounded-full flex items-center justify-center flex-shrink-0 ${getAvatarColor(followUpTarget.email)}`}>
                <span className="text-white text-xs font-semibold">{getInitials(followUpTarget.email)}</span>
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-xs text-gray-500 uppercase tracking-wide">To</p>
                <p className="text-sm font-medium text-gray-900 truncate">
                  {followUpTarget.name || displayNameFromEmail(followUpTarget.email)}
                </p>
                <p className="text-xs text-gray-500 truncate">{followUpTarget.email}</p>
              </div>
              <div className="text-right flex-shrink-0 max-w-[180px]">
                <p className="text-xs text-gray-500 uppercase tracking-wide">Campaign</p>
                <p className="text-xs text-gray-700 truncate" title={followUpTarget.campaignName}>
                  {followUpTarget.campaignName}
                </p>
              </div>
            </div>

            {followUpCampaign && (followUpCampaign.followUpTemplates ?? []).length > 0 && (
              <div>
                <label className="block text-xs font-medium text-gray-700 uppercase tracking-wide mb-1">
                  Template
                </label>
                <select
                  value={followUpSelectedTemplateId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setFollowUpSelectedTemplateId(id);
                    const t = (followUpCampaign.followUpTemplates ?? []).find((x) => x.id === id);
                    if (t && followUpTokens) {
                      setFollowUpSubject(replacePlaceholders(t.subject, followUpTokens));
                      setFollowUpBody(replacePlaceholders(t.body, followUpTokens));
                    } else if (t) {
                      setFollowUpSubject(t.subject);
                      setFollowUpBody(t.body);
                    }
                  }}
                  disabled={followUpSending}
                  className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg text-gray-900 text-sm focus:outline-none focus:ring-2 focus:ring-gray-400 disabled:bg-gray-50"
                >
                  {(followUpCampaign.followUpTemplates ?? []).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.title?.trim() ? t.title : t.subject}
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div>
              <label className="block text-xs font-medium text-gray-700 uppercase tracking-wide mb-1">
                Subject
              </label>
              <input
                type="text"
                value={followUpSubject}
                onChange={(e) => setFollowUpSubject(e.target.value)}
                placeholder="Subject"
                disabled={followUpSending}
                className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg text-gray-900 text-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-400 focus:border-transparent disabled:bg-gray-50 disabled:cursor-not-allowed"
              />
            </div>

            <div>
              <label className="block text-xs font-medium text-gray-700 uppercase tracking-wide mb-1">
                Message
              </label>
              <textarea
                aria-label="Follow-up message"
                value={followUpBody}
                onChange={(e) => setFollowUpBody(e.target.value)}
                placeholder="Write your follow-up message…"
                rows={8}
                disabled={followUpSending}
                className="w-full px-3 py-2 bg-white border border-gray-300 rounded-lg text-gray-900 text-sm placeholder-gray-400 focus:outline-none focus:ring-2 focus:ring-gray-400 focus:border-transparent resize-none disabled:bg-gray-50 disabled:cursor-not-allowed"
              />
              <p className="mt-1.5 text-xs text-gray-500">
                {PLACEHOLDER_HINT}
              </p>
            </div>

            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                className="mt-1 rounded border-gray-300"
                checked={followUpNeverAgain}
                onChange={(e) => setFollowUpNeverAgain(e.target.checked)}
                disabled={followUpSending}
              />
              <span className="text-sm text-gray-700">
                Never ask again for this campaign
                <span className="block text-xs text-gray-500 mt-0.5">
                  Next time, follow-ups send immediately using the first template (you can turn confirmations back on from Campaign detail).
                </span>
              </span>
            </label>

            {followUpError && (
              <div className="p-3 bg-red-50 border border-red-200 rounded-lg text-sm text-red-700">
                {followUpError}
              </div>
            )}

            <div className="flex justify-end gap-2 pt-2">
              <Button variant="secondary" onClick={closeFollowUp} disabled={followUpSending}>
                Cancel
              </Button>
              <Button
                leftIcon={<Send className="w-3.5 h-3.5" />}
                onClick={() => void handleSendFollowUp()}
                disabled={!followUpSubject.trim() || !followUpBody.trim() || followUpSending}
                isLoading={followUpSending}
              >
                Send follow-up
              </Button>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
