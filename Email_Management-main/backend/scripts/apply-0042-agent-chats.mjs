// Applies drizzle/0042_agent_chats.sql (additive: creates the agent_chats table if missing).
// Run from the backend folder: node scripts/apply-0042-agent-chats.mjs
import pg from 'pg';
import fs from 'fs';

const url = fs.readFileSync('.env', 'utf8').match(/^DATABASE_URL=(.*)$/m)[1].trim();
const client = new pg.Client({ connectionString: url });
await client.connect();
await client.query(fs.readFileSync('drizzle/0042_agent_chats.sql', 'utf8'));
const { rows } = await client.query("select to_regclass('public.agent_chats') as t");
console.log(rows[0].t ? 'OK: agent_chats table exists' : 'FAILED: table not found');
await client.end();
