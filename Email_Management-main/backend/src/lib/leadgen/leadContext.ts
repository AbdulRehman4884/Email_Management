/**
 * Lead context pass-through (pure part: no database, no network).
 *
 * The Lead Finder knows a lot about a lead (industry, what the website says, tech stack, the decision maker's role...).
 * Until now only phone / website / city reached the CRM. This turns everything known into flat string fields so that:
 *   - the CRM contact keeps them (crm_contacts.custom_fields),
 *   - campaign recipients get them (recipients.custom_fields), so {{industry}}, {{role}}, {{website_insight}} work as
 *     placeholders and the AI first lines see the job title,
 *   - scripts and the AI agent can read them.
 *
 * All values are short plain text; empty values are left out (so a placeholder never prints "undefined").
 */

/** What the SQL in workspace.ts selects for one lead. Every field may be missing. */
export interface LeadContextInput {
  company: string;
  person?: string | null;
  personTitle?: string | null;
  personSeniority?: string | null;
  personLinkedin?: string | null;
  /** Best decision maker of the company when the chosen email is NOT theirs, e.g. "Ali Khan (CEO)". */
  decisionMaker?: string | null;
  email?: string | null;
  phone?: string | null;
  websiteUrl?: string | null;
  city?: string | null;
  region?: string | null;
  countryCode?: string | null;
  category?: string | null;
  industry?: string | null;
  description?: string | null;
  siteTopics?: string[] | null;
  techStack?: string[] | null;
  hiringSignals?: Record<string, unknown> | null;
  employeeRange?: string | null;
  foundedYear?: number | null;
  companyLinkedin?: string | null;
  fitScore?: number | null;
  scoreTier?: string | null;
}

export type LeadContextFields = Record<string, string>;

/** Keys written for every lead. The order is the order they are shown to the script AI (most useful first). */
export const LEAD_CONTEXT_KEYS = [
  'source',
  'contact_name',
  'role',
  'decision_maker',
  'industry',
  'website_insight',
  'website',
  'tech_stack',
  'hiring',
  'employees',
  'founded',
  'city',
  'country',
  'phone',
  'company_linkedin',
  'person_linkedin',
  'lead_score',
  'lead_tier',
] as const;

/** Placeholders the user can type in a campaign email or script, with a short explanation (shown in the CRM). */
export const LEAD_CONTEXT_PLACEHOLDERS: Array<{ key: string; label: string }> = [
  { key: 'company', label: 'Company name' },
  { key: 'first_name', label: 'Contact first name' },
  { key: 'role', label: 'Contact job title' },
  { key: 'industry', label: 'Industry' },
  { key: 'website_insight', label: 'What the company does (from its website)' },
  { key: 'tech_stack', label: 'Technologies the website uses' },
  { key: 'hiring', label: 'Hiring signal' },
  { key: 'city', label: 'City' },
  { key: 'country', label: 'Country' },
  { key: 'employees', label: 'Company size' },
];

const MAX_VALUE = 300;
const MAX_INSIGHT = 280;
const MAX_TOTAL_JSON = 3500;

const clean = (v: unknown, max = MAX_VALUE): string => {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  return String(v).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
};

/** First sentence(s) of the description that fit, cut at a word, never in the middle of a word. */
export function shortInsight(description: string | null | undefined, topics?: string[] | null): string {
  const text = clean(description, 2000);
  if (text) {
    if (text.length <= MAX_INSIGHT) return text;
    const cut = text.slice(0, MAX_INSIGHT);
    const lastStop = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
    if (lastStop >= 80) return cut.slice(0, lastStop + 1);
    const lastSpace = cut.lastIndexOf(' ');
    return `${cut.slice(0, lastSpace > 0 ? lastSpace : MAX_INSIGHT).replace(/[,;:\-–]+$/, '')}…`;
  }
  const t = (topics ?? []).map((x) => clean(x, 60)).filter(Boolean).slice(0, 5);
  return t.join(', ');
}

/** "open_roles: 4" or "careers_page: true" -> a sentence a person would write. Empty when there is no signal. */
export function hiringText(signals: Record<string, unknown> | null | undefined): string {
  if (!signals) return '';
  const roles = Number(signals.open_roles);
  if (Number.isFinite(roles) && roles > 0) return roles === 1 ? 'Hiring: 1 open role' : `Hiring: ${Math.round(roles)} open roles`;
  if (signals.careers_page === true) return 'Has a careers page';
  return '';
}

const humanTitleCase = (v: string) => v.replace(/[_-]+/g, ' ').replace(/\b\p{L}/gu, (m) => m.toUpperCase());

/** Flat fields of one lead. Keys are lowercase snake_case so replacePlaceholders() finds them. */
export function buildLeadContext(i: LeadContextInput): LeadContextFields {
  const out: LeadContextFields = {};
  const put = (key: string, value: string) => {
    if (value) out[key] = value;
  };

  put('source', 'lead_finder');
  put('contact_name', clean(i.person, 120));
  put('role', clean(i.personTitle, 120));
  put('decision_maker', clean(i.decisionMaker, 160));
  put('industry', clean(i.industry, 100) || (i.category ? humanTitleCase(clean(i.category, 100)) : ''));
  put('website_insight', shortInsight(i.description, i.siteTopics));
  put('website', clean(i.websiteUrl, 255));
  put('tech_stack', (i.techStack ?? []).map((x) => clean(x, 40)).filter(Boolean).slice(0, 8).join(', '));
  put('hiring', hiringText(i.hiringSignals));
  put('employees', clean(i.employeeRange, 20));
  put('founded', i.foundedYear ? String(i.foundedYear) : '');
  put('city', clean(i.city, 120));
  put('country', clean(i.countryCode, 2).toUpperCase());
  put('phone', clean(i.phone, 40));
  put('company_linkedin', clean(i.companyLinkedin, 255));
  put('person_linkedin', clean(i.personLinkedin, 255));
  if (i.fitScore != null && Number.isFinite(i.fitScore)) put('lead_score', String(Math.round(i.fitScore)));
  put('lead_tier', clean(i.scoreTier, 10));

  // Keep the stored JSON small (the recipient column is limited): drop the least useful fields from the end.
  const keys = LEAD_CONTEXT_KEYS.filter((k) => k in out);
  while (JSON.stringify(out).length > MAX_TOTAL_JSON && keys.length) {
    delete out[keys.pop()!];
  }
  return out;
}

/** First name of a full name ("Ali Khan" -> "Ali"). Empty when there is no usable name. */
export function firstNameOf(full: string | null | undefined): string {
  const first = clean(full, 120).split(' ')[0] ?? '';
  return /^[\p{L}][\p{L}'-]+$/u.test(first) ? first : '';
}
