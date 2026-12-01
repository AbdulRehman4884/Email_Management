/**
 * Lead context pass-through: Lead Finder data -> flat fields (CRM, recipients) -> script fields.
 * Run: npx tsx --test src/lib/__tests__/leadContext.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildLeadContext, firstNameOf, hiringText, shortInsight } from '../leadgen/leadContext.js';
import { contactFacts, scriptFieldsOf, type ContactRow } from '../crm/leadContextFacts.js';

test('buildLeadContext keeps what is known and leaves empty values out', () => {
  const f = buildLeadContext({
    company: 'ABC Tech',
    person: 'Ali Khan',
    personTitle: 'CTO',
    industry: 'AI',
    description: 'We build ML pipelines for banks.',
    techStack: ['React', 'AWS'],
    hiringSignals: { open_roles: 3 },
    countryCode: 'pk',
    fitScore: 81.6,
    scoreTier: 'hot',
    phone: '',
  });
  assert.equal(f.source, 'lead_finder');
  assert.equal(f.contact_name, 'Ali Khan');
  assert.equal(f.role, 'CTO');
  assert.equal(f.industry, 'AI');
  assert.equal(f.website_insight, 'We build ML pipelines for banks.');
  assert.equal(f.tech_stack, 'React, AWS');
  assert.equal(f.hiring, 'Hiring: 3 open roles');
  assert.equal(f.country, 'PK');
  assert.equal(f.lead_score, '82');
  assert.ok(!('phone' in f), 'empty phone is not stored');
  assert.ok(!('city' in f));
});

test('industry falls back to a readable category', () => {
  assert.equal(buildLeadContext({ company: 'X', category: 'software_house' }).industry, 'Software House');
});

test('shortInsight cuts long text at a sentence, never mid-word', () => {
  const long = `${'This company builds software for hospitals. '.repeat(12)}`;
  const out = shortInsight(long);
  assert.ok(out.length <= 280);
  assert.ok(out.endsWith('.'));
  assert.equal(shortInsight(null, ['dental', 'implants']), 'dental, implants');
  assert.equal(shortInsight(null, null), '');
});

test('hiringText', () => {
  assert.equal(hiringText({ open_roles: 1 }), 'Hiring: 1 open role');
  assert.equal(hiringText({ careers_page: true }), 'Has a careers page');
  assert.equal(hiringText({}), '');
  assert.equal(hiringText(null), '');
});

test('stored JSON stays small enough for the recipient column', () => {
  const f = buildLeadContext({ company: 'X', description: 'a '.repeat(2000), techStack: Array(50).fill('x'.repeat(100)), industry: 'y'.repeat(500) });
  assert.ok(JSON.stringify(f).length <= 3500);
});

test('firstNameOf', () => {
  assert.equal(firstNameOf('Ali Khan'), 'Ali');
  assert.equal(firstNameOf(''), '');
  assert.equal(firstNameOf('1234'), '');
});

const contact = (over: Partial<ContactRow> = {}): ContactRow => ({
  id: 1, email: 'ali@abc.com', name: 'Ali Khan', company: 'ABC Tech', custom_fields: {}, last_reply_label: null, stage_name: null, ...over,
});

test('contactFacts: person name, CSV title column, stage and last reply', () => {
  const f = contactFacts(contact({ custom_fields: { 'Job Title': 'Founder', Industry: 'AI' }, last_reply_label: 'interested', stage_name: 'Contacted' }));
  assert.equal(f.contact_name, 'Ali Khan');
  assert.equal(f.role, 'Founder');
  assert.equal(f.industry, 'AI');
  assert.equal(f.previous_reply, 'Interested');
  assert.equal(f.stage, 'Contacted');
});

test('contactFacts: a company-only lead has no contact_name', () => {
  assert.equal(contactFacts(contact({ name: 'ABC Tech' })).contact_name, undefined);
});

test('scriptFieldsOf: at most 15 fields, useful ones first, bookkeeping never', () => {
  const custom: Record<string, string> = { source: 'lead_finder', website: 'https://abc.com', phone: '1', lead_score: '90', first_line: 'Hi' };
  for (let i = 0; i < 30; i++) custom[`extra_${String(i).padStart(2, '0')}`] = `v${i}`;
  custom.industry = 'AI';
  custom.website_insight = 'ML pipelines';
  const out = scriptFieldsOf(contactFacts(contact({ custom_fields: custom })));
  const keys = Object.keys(out);
  assert.ok(keys.length <= 15);
  assert.deepEqual(keys.slice(0, 3), ['contact_name', 'industry', 'website_insight']);
  for (const bad of ['source', 'website', 'phone', 'lead_score', 'first_line']) assert.ok(!(bad in out), bad);
});
