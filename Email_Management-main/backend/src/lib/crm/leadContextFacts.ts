/**
 * Lead context pass-through (pure part: no database, no network). Unit tested.
 *
 * Turns a CRM lead (custom fields, name, stage, last reply) into the facts the script AI, first lines and the agent
 * can use. Lead Finder fields are written by lib/leadgen/leadContext.ts; imported CSV columns are read too.
 */
import { REPLY_LABEL_META, isReplyLabel } from '../../constants/replyLabels.js';

/** The script AI reads at most this many fields (MAX_EXTRA_FIELDS in the MCP server). */
const MAX_SCRIPT_FIELDS = 15;

/** Fields shown to the script AI first (most useful first). Everything else the lead has follows. */
const SCRIPT_FIELD_ORDER = [
  'contact_name', 'role', 'decision_maker', 'industry', 'website_insight', 'tech_stack', 'hiring', 'employees',
  'founded', 'city', 'country', 'previous_reply', 'stage',
] as const;

/** Never sent to the script AI: bookkeeping, links, contact data that does not help to write a script. */
const SCRIPT_SKIP = new Set([
  'source', 'website', 'phone', 'lead_score', 'lead_tier', 'company_linkedin', 'person_linkedin', 'company', 'email',
  'first_line', 'first_line_source',
]);

const humanLabel = (label: string) =>
  isReplyLabel(label) ? REPLY_LABEL_META[label].name : label.replace(/_/g, ' ').replace(/^./, (m) => m.toUpperCase());

export interface ContactRow {
  id: number;
  email: string;
  name: string | null;
  company: string | null;
  custom_fields: Record<string, string> | null;
  last_reply_label: string | null;
  stage_name: string | null;
}

const text = (v: unknown, max = 300): string => (typeof v === 'string' || typeof v === 'number' ? String(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** All known facts of a CRM lead as flat text fields (lead finder data, imported columns, stage, last reply). */
export function contactFacts(c: ContactRow): Record<string, string> {
  const facts: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.custom_fields ?? {})) {
    const key = k.trim().toLowerCase().replace(/[\s-]+/g, '_');
    const val = text(v);
    if (key && val) facts[key] = val;
  }
  // A lead's name is the contact person, unless it is just the company name again (company-only leads).
  const personName = c.name && c.name.trim().toLowerCase() !== (c.company ?? '').trim().toLowerCase() ? c.name.trim() : '';
  if (!facts.contact_name && personName) facts.contact_name = personName.slice(0, 120);
  // CSV imports often use title / job_title / position instead of role.
  if (!facts.role) {
    const alt = facts.job_title ?? facts.title ?? facts.position ?? facts.designation;
    if (alt) facts.role = alt;
  }
  if (c.last_reply_label) facts.previous_reply = humanLabel(c.last_reply_label);
  if (c.stage_name) facts.stage = c.stage_name;
  return facts;
}

/** The <= 15 fields the script AI gets: the useful ones first, then the lead's other columns. */
export function scriptFieldsOf(facts: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  const add = (k: string) => {
    if (Object.keys(out).length < MAX_SCRIPT_FIELDS && facts[k] && !(k in out)) out[k] = facts[k]!;
  };
  for (const k of SCRIPT_FIELD_ORDER) add(k);
  for (const k of Object.keys(facts)) {
    if (!SCRIPT_SKIP.has(k) && !['job_title', 'title', 'position', 'designation'].includes(k)) add(k);
  }
  return out;
}

