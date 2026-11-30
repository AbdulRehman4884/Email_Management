/**
 * Lead automations: "Write with AI" for a follow-up email.
 *
 * Uses the AI the backend already has (OpenAI-compatible chat completions, like reply labeling):
 * AI_LABELING_API_KEY, or else OPENAI_API_KEY; AI_LABELING_BASE_URL and AI_LABELING_MODEL when set.
 * No new setting. Without a key the button answers "AI is not set up" and nothing else changes.
 *
 * The AI only writes text the user sees in the builder; nothing is sent until the user saves the automation.
 */

const AI_TIMEOUT_MS = 20_000;
const MAX_CONTEXT = 3000;
const MAX_SUBJECT = 255;
const MAX_BODY = 3000;
/** Per user, per hour (kept in memory; a restart resets it). */
const MAX_PER_HOUR = 30;

export interface AiWriteInput {
  kind: 'form' | 'campaign';
  /** 1 = first follow-up, 2 = second, ... */
  followUpNumber: number;
  /** The campaign's first email (campaign automations) or what the business offers (form automations). */
  context: string;
  /** Earlier emails of this automation, so the new one does not repeat them. */
  previous: string[];
  /** Optional wish of the user, e.g. "short, mention the free trial". */
  instruction: string;
}

export type AiWriteResult = { ok: true; subject: string; body: string } | { ok: false; status: number; error: string };

const clean = (v: unknown, max: number) =>
  String(v ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .trim()
    .slice(0, max);

/** The chat messages for the AI. Pure, unit tested. */
export function buildAiMessages(input: AiWriteInput): Array<{ role: 'system' | 'user'; content: string }> {
  const system = [
    'You write short, friendly, professional follow-up emails for a small business.',
    'Plain text only: no HTML, no markdown, no links unless the user gives one, no made-up facts, prices or names.',
    'Start with "Hi {{first_name}}," and end with "Best regards". Keep it under 90 words.',
    'Use the placeholder {{first_name}} exactly like that for the lead\'s first name. Do not use any other placeholder.',
    input.kind === 'campaign'
      ? 'The email is sent as a reply in the same thread as the first email, so it has no subject: return an empty subject.'
      : 'Also write a short subject line (under 60 characters).',
    'Answer with JSON only: {"subject": "<subject or empty>", "body": "<email text>"}',
  ].join('\n');
  const lines = [
    `Write follow-up number ${input.followUpNumber} for a lead who has not replied yet.`,
    input.context ? `${input.kind === 'campaign' ? 'The first email was' : 'About the business and the lead\'s request'}:\n"""${clean(input.context, MAX_CONTEXT)}"""` : '',
    ...input.previous.filter(Boolean).map((p, i) => `Earlier follow-up ${i + 1} (do not repeat it):\n"""${clean(p, 1000)}"""`),
    input.instruction ? `The user's wish: ${clean(input.instruction, 300)}` : '',
  ].filter(Boolean);
  return [
    { role: 'system', content: system },
    { role: 'user', content: lines.join('\n\n') },
  ];
}

/** Reads the AI answer. Pure, unit tested. Null when it is not usable. */
export function parseAiAnswer(content: string | undefined, kind: 'form' | 'campaign'): { subject: string; body: string } | null {
  if (!content) return null;
  try {
    const j = JSON.parse(content) as { subject?: unknown; body?: unknown };
    const body = clean(j.body, MAX_BODY).replace(/\r\n/g, '\n');
    if (!body) return null;
    return { subject: kind === 'campaign' ? '' : clean(j.subject, MAX_SUBJECT), body };
  } catch {
    return null;
  }
}

const usage = new Map<number, number[]>();

/** True when the user may ask the AI again (at most MAX_PER_HOUR per hour). */
function allow(userId: number): boolean {
  const now = Date.now();
  const recent = (usage.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= MAX_PER_HOUR) {
    usage.set(userId, recent);
    return false;
  }
  recent.push(now);
  usage.set(userId, recent);
  return true;
}

/** Asks the AI for one follow-up email. Never throws. */
export async function writeFollowUpWithAi(userId: number, input: AiWriteInput, fetchImpl: typeof fetch = fetch): Promise<AiWriteResult> {
  const apiKey = (process.env.AI_LABELING_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return { ok: false, status: 503, error: 'AI is not set up on this server. Write the follow-up yourself.' };
  if (!allow(userId)) return { ok: false, status: 429, error: `You can use AI ${MAX_PER_HOUR} times per hour. Try again later.` };
  const baseUrl = (process.env.AI_LABELING_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.AI_LABELING_MODEL?.trim() || 'gpt-4o-mini';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, temperature: 0.7, response_format: { type: 'json_object' }, messages: buildAiMessages(input) }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn('[automations] AI request failed with status', res.status);
      return { ok: false, status: 502, error: 'The AI did not answer. Try again in a moment.' };
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const parsed = parseAiAnswer(data.choices?.[0]?.message?.content, input.kind);
    if (!parsed) return { ok: false, status: 502, error: 'The AI answer could not be used. Try again.' };
    return { ok: true, ...parsed };
  } catch (err) {
    console.warn('[automations] AI error:', (err as Error)?.message ?? err);
    return { ok: false, status: 502, error: 'The AI did not answer. Try again in a moment.' };
  } finally {
    clearTimeout(timer);
  }
}

// ─── AI templates: finalized with the AI in the builder, then each lead's email is written when it is sent ───

/** Template chat + samples in the builder, per user per hour (sending is not limited: it is the automation itself). */
const TEMPLATE_CHAT_PER_HOUR = 120;
const chatUsage = new Map<number, number[]>();

function allowChat(userId: number): boolean {
  const now = Date.now();
  const recent = (chatUsage.get(userId) ?? []).filter((t) => now - t < 3_600_000);
  if (recent.length >= TEMPLATE_CHAT_PER_HOUR) {
    chatUsage.set(userId, recent);
    return false;
  }
  recent.push(now);
  chatUsage.set(userId, recent);
  return true;
}

type AiMessage = { role: 'system' | 'user' | 'assistant'; content: string };

/** One JSON answer from the AI; null when AI is not set up, fails, times out or the answer is not JSON. Never throws. */
export async function askAiJson(messages: AiMessage[], temperature: number, fetchImpl: typeof fetch = fetch): Promise<Record<string, unknown> | null> {
  const apiKey = (process.env.AI_LABELING_API_KEY || process.env.OPENAI_API_KEY || '').trim();
  if (!apiKey) return null;
  const baseUrl = (process.env.AI_LABELING_BASE_URL?.trim() || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = process.env.AI_LABELING_MODEL?.trim() || 'gpt-4o-mini';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), AI_TIMEOUT_MS);
  try {
    const res = await fetchImpl(`${baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model, temperature, response_format: { type: 'json_object' }, messages }),
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn('[automations] AI request failed with status', res.status);
      return null;
    }
    const data = (await res.json()) as { choices?: Array<{ message?: { content?: string } }> };
    const parsed = JSON.parse(data.choices?.[0]?.message?.content ?? '') as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch (err) {
    console.warn('[automations] AI error:', (err as Error)?.message ?? err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** The template finalized in the builder: the guide the AI follows, the subject pattern, and an example email. */
export interface AiTemplate {
  /** Rules for the AI that writes each lead's email (purpose, structure, tone, length, what to personalize). */
  guide: string;
  /** Subject pattern (emails that have their own subject), e.g. "Quick idea for {{company}}"; "" for a thread reply. */
  subject: string;
  /** One example written from the guide with {{first_name}}; also sent as it is when the AI cannot answer. */
  example: string;
}

export interface TemplateChatInput {
  kind: 'form' | 'campaign';
  followUpNumber: number;
  needsSubject: boolean;
  /** The campaign's first email, or what the business / form is about. */
  context: string;
  /** The template proposed so far (the user is changing it). */
  current?: AiTemplate | null;
  /** The conversation in the dialog, oldest first. */
  history: Array<{ role: 'user' | 'assistant'; content: string }>;
}

/** The messages for the template chat. Pure, unit tested. */
export function buildTemplateChatMessages(input: TemplateChatInput): AiMessage[] {
  const system = [
    'You help a small business owner finalize ONE email template for an email automation. The template is a guide:',
    'when the email is sent, an AI writes every lead their own email from it, with that lead\'s name, company and details.',
    'Answer in the language the user writes in (they may write Roman Urdu); keep your replies short and friendly.',
    'First understand what this email should do: its purpose, tone, length, structure, what to mention, the call to action.',
    'If the user only describes the format and nothing tells you what the email is for (not even the context), ask ONE short',
    'question about it; if they still do not say, go on with what they gave. Never ask more than one question at a time.',
    'As soon as you know enough, propose the template. Whenever the user asks for a change, propose the whole changed template.',
    'When the user says it is fine, keep the template unchanged and say they can press "Use this template".',
    'template.guide: clear rules, in English, for the AI that writes each email: purpose, structure, tone, length, what to',
    '  personalize from the lead\'s details, what never to say. Keep EVERYTHING the user asked for.',
    `template.subject: ${input.needsSubject ? 'a short subject pattern, e.g. "Quick idea for {{company}}".' : '"" (this email is a reply in the same thread, it has no subject).'}`,
    'template.example: one email written from the guide, plain text, first line "Hi {{first_name}},", using only the',
    '  placeholders {{first_name}}, {{name}} and {{company}}. It is also sent as it is if the AI ever cannot write.',
    'No invented facts, prices, clients or results; no links unless the user gives one; no spam words.',
    'Answer with JSON only: {"reply": "<your short message to the user>", "template": {"guide": "...", "subject": "...", "example": "..."} or null when you only ask a question}',
  ].join('\n');
  const about = [
    `This is email number ${input.followUpNumber} of a ${input.kind === 'campaign' ? 'campaign follow-up automation (sent to people who did not reply to the campaign email)' : 'form automation (sent to leads who filled a form)'}.`,
    input.context ? `${input.kind === 'campaign' ? 'The campaign email they got first' : 'About the business / the form'}:\n"""${clean(input.context, MAX_CONTEXT)}"""` : '',
    input.current ? `The template proposed so far:\n${JSON.stringify(input.current)}` : '',
  ].filter(Boolean).join('\n\n');
  const history = input.history.slice(-20).map((m) => ({ role: m.role, content: clean(m.content, 4000) }) as AiMessage);
  return [{ role: 'system', content: system }, { role: 'user', content: about }, { role: 'assistant', content: '{"reply": "Tell me how this email should be.", "template": null}' }, ...history];
}

const readTemplate = (v: unknown, needsSubject: boolean): AiTemplate | null => {
  if (!v || typeof v !== 'object') return null;
  const t = v as Record<string, unknown>;
  const guide = clean(t.guide, 4000);
  const example = clean(t.example, MAX_BODY).replace(/\r\n/g, '\n');
  if (!guide || !example) return null;
  return { guide, subject: needsSubject ? clean(t.subject, MAX_SUBJECT) : '', example };
};

export type TemplateChatResult = { ok: true; reply: string; template: AiTemplate | null } | { ok: false; status: number; error: string };

/** One turn of the template chat in the builder. Never throws. */
export async function templateChat(userId: number, input: TemplateChatInput, fetchImpl: typeof fetch = fetch): Promise<TemplateChatResult> {
  if (!(process.env.AI_LABELING_API_KEY || process.env.OPENAI_API_KEY || '').trim()) {
    return { ok: false, status: 503, error: 'AI is not set up on this server. Write the email yourself.' };
  }
  if (!allowChat(userId)) return { ok: false, status: 429, error: 'Too many AI requests this hour. Try again later.' };
  const a = await askAiJson(buildTemplateChatMessages(input), 0.5, fetchImpl);
  if (!a) return { ok: false, status: 502, error: 'The AI did not answer. Try again in a moment.' };
  const template = readTemplate(a.template, input.needsSubject);
  const reply = clean(a.reply, 2000) || (template ? 'Here is the template.' : 'Tell me how this email should be.');
  return { ok: true, reply, template };
}

/** What is known about one lead when their email is written. */
export interface DynamicLead {
  email: string;
  name: string | null;
  company: string | null;
  /** Other details: the campaign file's columns or the form's answers (ai_* columns left out). */
  fields: Record<string, string>;
}

export interface DynamicEmailInput {
  kind: 'form' | 'campaign';
  template: AiTemplate;
  needsSubject: boolean;
  followUpNumber: number;
  /** Campaign automations: the email this lead got first (the follow-up refers to it). */
  firstEmail: string;
  lead: DynamicLead;
}

const firstNameOf = (name: string | null) => (name ?? '').trim().split(/\s+/)[0] ?? '';

/** The messages for one lead's email. Pure, unit tested. */
export function buildDynamicMessages(input: DynamicEmailInput, feedback?: string[]): AiMessage[] {
  const system = [
    'You write ONE email to ONE person for a small business, following the template guide exactly.',
    'It must read like a normal 1-to-1 email typed by a real person. Plain text only: no HTML, markdown or bullet points.',
    'Use this lead\'s real details (first name, company and the other fields) where the guide asks for personalization.',
    'Never leave a placeholder ({{...}}, [Name], <company>): write the real value, or leave that part out when it is unknown.',
    'Greet the lead by first name ("Hi Sara,"), or "Hi there," when the name is unknown.',
    'No invented facts, prices, clients or results; no links unless the guide gives one; no spam words.',
    input.kind === 'campaign' ? 'It is a follow-up in the same thread as the first email they got: refer to it naturally, do not repeat it.' : '',
    input.needsSubject ? 'Write a subject that follows the template\'s subject pattern, with the real values.' : 'The subject is "" (reply in the same thread).',
    'Answer with JSON only: {"subject": "...", "body": "..."}',
  ].filter(Boolean).join('\n');
  const user = {
    template_guide: input.template.guide,
    subject_pattern: input.needsSubject ? input.template.subject : '',
    example_email: input.template.example,
    email_number: input.followUpNumber,
    lead: {
      first_name: firstNameOf(input.lead.name),
      name: input.lead.name ?? '',
      company: input.lead.company ?? '',
      details: Object.fromEntries(Object.entries(input.lead.fields).slice(0, 30).map(([k, v]) => [k, clean(v, 400)])),
    },
    ...(input.firstEmail ? { first_email_they_got: clean(input.firstEmail, MAX_CONTEXT) } : {}),
    ...(feedback?.length ? { fix_these_problems: feedback } : {}),
  };
  return [{ role: 'system', content: system }, { role: 'user', content: JSON.stringify(user) }];
}

/** Problems that make a written email unusable (empty = fine). Pure, unit tested. */
export function dynamicEmailProblems(e: { subject: string; body: string }, needsSubject: boolean): string[] {
  const problems: string[] = [];
  const text = `${e.subject}\n${e.body}`;
  if (/\{\{|\}\}|\[[A-Za-z _]{2,30}\]|<(?:first_?name|name|company)>/i.test(text)) problems.push('a placeholder is left: write the real value or leave it out');
  if (/<\s*[a-z]+[\s>]|\*\*|^#+\s/im.test(e.body)) problems.push('plain text only (no HTML or markdown)');
  const words = e.body.split(/\s+/).filter(Boolean).length;
  if (words < 8) problems.push('the email is too short');
  if (words > 300) problems.push('the email is too long (at most 300 words)');
  if (needsSubject && !e.subject.trim()) problems.push('write the subject');
  return problems;
}

/**
 * Writes one lead's email from the finalized template (up to 2 tries). Null when the AI is not set up or cannot write
 * a usable email: the caller then sends the template's own text. Never throws.
 */
export async function writeDynamicEmail(input: DynamicEmailInput, fetchImpl: typeof fetch = fetch): Promise<{ subject: string; body: string } | null> {
  let feedback: string[] | undefined;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const a = await askAiJson(buildDynamicMessages(input, feedback), 0.7, fetchImpl);
    if (!a) return null;
    const out = {
      subject: input.needsSubject ? clean(a.subject, MAX_SUBJECT).replace(/[\r\n]+/g, ' ') : '',
      body: clean(a.body, MAX_BODY).replace(/\r\n/g, '\n'),
    };
    const problems = dynamicEmailProblems(out, input.needsSubject);
    if (problems.length === 0) return out;
    feedback = problems;
  }
  return null;
}

/** A stored step's template (aiTemplate holds the AiTemplate as JSON; plain text = the guide only). */
export function storedTemplate(aiTemplate: string | undefined, step: { subject: string; body: string }): AiTemplate | null {
  if (!aiTemplate?.trim()) return null;
  try {
    const t = JSON.parse(aiTemplate) as Partial<AiTemplate>;
    if (t && typeof t.guide === 'string' && t.guide.trim()) return { guide: t.guide, subject: String(t.subject ?? step.subject), example: String(t.example ?? step.body) };
  } catch {
    /* a plain guide */
  }
  return { guide: aiTemplate, subject: step.subject, example: step.body };
}

/** The lead's details from a campaign row / contact's custom fields (JSON text or object), without ai_* columns. */
export function leadDetails(raw: unknown): Record<string, string> {
  let obj: unknown = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (/^ai_/i.test(k) || v == null || typeof v === 'object') continue;
    const s = String(v).trim();
    if (s) out[k] = s;
  }
  return out;
}
