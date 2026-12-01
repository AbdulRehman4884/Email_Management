/**
 * Lead context pass-through, CRM side.
 *
 *   GET  /api/crm/contacts/:id/context        what the CRM knows about this lead, as the fields scripts, first lines and
 *                                             the AI agent can use, plus the {{placeholders}} that are filled for it
 *   POST /api/crm/contacts/:id/script-company puts the lead into the Scripts page ("CRM leads" file) with all its
 *                                             context, so cold email / cold call / LinkedIn scripts are written for THIS
 *                                             lead without any copy-paste
 *
 * Every query is scoped to the logged-in user: another user's lead answers 404.
 */
import type { Request, Response } from 'express';
import { dbPool } from '../lib/db.js';
import { websiteFor } from '../lib/firstLines/core.js';
import { type ContactRow, contactFacts, scriptFieldsOf } from '../lib/crm/leadContextFacts.js';
import { LEAD_CONTEXT_PLACEHOLDERS, firstNameOf } from '../lib/leadgen/leadContext.js';

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

function userIdOf(req: Request): number {
  const id = req.user?.id;
  if (!id) throw new HttpError(401, 'Unauthorized');
  return id;
}

function idParam(req: Request, name: string): number {
  const n = Number(req.params[name]);
  if (!Number.isInteger(n) || n < 1) throw new HttpError(400, `Invalid ${name}`);
  return n;
}

function handle(fn: (req: Request, res: Response) => Promise<unknown>) {
  return async (req: Request, res: Response) => {
    try {
      await fn(req, res);
    } catch (err) {
      if (err instanceof HttpError) {
        res.status(err.status).json({ error: err.message });
        return;
      }
      console.error('[crm lead context]', err);
      res.status(500).json({ error: 'Something went wrong' });
    }
  };
}

/** File on the Scripts page that holds the leads sent from the CRM. */
export const CRM_SCRIPT_FILE = 'CRM leads';

async function loadContact(userId: number, contactId: number): Promise<ContactRow> {
  const r = await dbPool.query<ContactRow>(
    `SELECT cc.id, cc.email, cc.name, cc.company, cc.custom_fields, cc.last_reply_label, s.name AS stage_name
       FROM crm_contacts cc
       LEFT JOIN crm_pipeline_stages s ON s.id = cc.stage_id
      WHERE cc.id = $1 AND cc.user_id = $2`,
    [contactId, userId]
  );
  const row = r.rows[0];
  if (!row) throw new HttpError(404, 'Lead not found');
  return row;
}

/** Where the company's website is: the lead's website field, else the domain of a company (not free-mail) email. */
function websiteOf(c: ContactRow, facts: Record<string, string>): string | null {
  return websiteFor({ website: facts.website ?? '' }, c.email);
}

// ── GET /crm/contacts/:id/context ─────────────────────────────────────────────

export const getContactContext = handle(async (req, res) => {
  const userId = userIdOf(req);
  const c = await loadContact(userId, idParam(req, 'id'));
  const facts = contactFacts(c);
  const company = (c.company ?? '').trim() || facts.company || '';
  const firstName = firstNameOf(facts.contact_name);
  const website = websiteOf(c, facts);

  // The values a campaign email or script would fill in for this lead right now.
  const values: Record<string, string> = { company, first_name: firstName, ...facts };
  const placeholders = LEAD_CONTEXT_PLACEHOLDERS.map((p) => ({ key: p.key, label: p.label, value: values[p.key] ?? '' }));

  res.json({
    contactId: c.id,
    company,
    website,
    fields: scriptFieldsOf(facts),
    placeholders,
    canWriteScript: !!website && !!company,
    cannotWriteReason: !company ? 'This lead has no company name.' : !website ? 'This lead has no website. Add a website to the lead first.' : null,
  });
});

// ── POST /crm/contacts/:id/script-company ─────────────────────────────────────

/**
 * The lead as a company on the Scripts page. The same lead always maps to the same row (its row number is the CRM
 * lead id), so a second click reopens the saved scripts instead of making a copy; its details are refreshed, so
 * "Try again" on the Scripts page writes from the newest data.
 */
export const createContactScriptCompany = handle(async (req, res) => {
  const userId = userIdOf(req);
  const c = await loadContact(userId, idParam(req, 'id'));
  const facts = contactFacts(c);
  const company = ((c.company ?? '').trim() || facts.company || '').slice(0, 255);
  if (!company) throw new HttpError(422, 'This lead has no company name.');
  const website = websiteOf(c, facts);
  if (!website) throw new HttpError(422, 'This lead has no website. Add a website to the lead first.');
  const extraFields = scriptFieldsOf(facts);

  const client = await dbPool.connect();
  try {
    await client.query('BEGIN');
    // One writer at a time per user, so two quick clicks do not create two files.
    await client.query('SELECT pg_advisory_xact_lock(42060, $1)', [userId]);

    let fileId = (await client.query<{ id: number }>(
      `SELECT id FROM script_files WHERE user_id = $1 AND filename = $2 ORDER BY id LIMIT 1`,
      [userId, CRM_SCRIPT_FILE]
    )).rows[0]?.id;
    if (!fileId) {
      fileId = (await client.query<{ id: number }>(
        `INSERT INTO script_files (user_id, filename, user_instructions, total_rows, company_count, report)
         VALUES ($1, $2, NULL, 0, 0, '{}'::jsonb) RETURNING id`,
        [userId, CRM_SCRIPT_FILE]
      )).rows[0]!.id;
    }

    const existing = (await client.query<{ id: number }>(
      `SELECT id FROM script_companies WHERE file_id = $1 AND user_id = $2 AND row_number = $3`,
      [fileId, userId, c.id]
    )).rows[0];

    let companyId: number;
    let created = false;
    if (existing) {
      companyId = existing.id;
      // Fresh details; a changed website must be read again, so the cached text goes.
      await client.query(
        `UPDATE script_companies
            SET company_name = $2, extra_fields = $4::jsonb,
                website_content = CASE WHEN website = $3 THEN website_content ELSE NULL END,
                website_fetched_at = CASE WHEN website = $3 THEN website_fetched_at ELSE NULL END,
                website = $3
          WHERE id = $1`,
        [companyId, company, website.slice(0, 500), JSON.stringify(extraFields)]
      );
    } else {
      companyId = (await client.query<{ id: number }>(
        `INSERT INTO script_companies (file_id, user_id, row_number, company_name, website, extra_fields)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb) RETURNING id`,
        [fileId, userId, c.id, company, website.slice(0, 500), JSON.stringify(extraFields)]
      )).rows[0]!.id;
      created = true;
      await client.query(
        `UPDATE script_files
            SET company_count = company_count + 1, total_rows = total_rows + 1,
                report = jsonb_build_object('totalRows', total_rows + 1, 'validRows', company_count + 1)
          WHERE id = $1`,
        [fileId]
      );
    }
    await client.query('COMMIT');
    res.status(created ? 201 : 200).json({ companyId, fileId, created });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
});
