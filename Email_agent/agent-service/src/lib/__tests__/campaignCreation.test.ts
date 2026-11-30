import { beforeEach, describe, expect, it, vi } from "vitest";

const { mockDispatch, mockCompleteJson } = vi.hoisted(() => ({
  mockDispatch: vi.fn(),
  mockCompleteJson: vi.fn(),
}));

vi.mock("../redisClient.js", () => ({ getRedisClient: async () => undefined }));
vi.mock("../../services/mcpClient.service.js", () => ({ mcpClientService: { dispatch: mockDispatch } }));
vi.mock("../../services/openai.service.js", () => ({
  getOpenAIService: () => ({ completeJson: mockCompleteJson }),
  OpenAIServiceError: class OpenAIServiceError extends Error {},
}));

import { classifyLink, guessLayout, layoutFromLlm, recipientKey, recipientsFromTable, type CampaignRecipient } from "../campaignCreationTable.js";
import { DEFAULT_TEMPLATES } from "../campaignTemplates.js";
import { bodyToHtml } from "../emailRealism.js";
import { handleCampaignCreation, startsCampaignCreation, zonedToIso } from "../campaignCreationFlow.js";
import { startPersonalize } from "../personalizeEmailsFlow.js";
import { isBlockedPage, jobKey, loadJob, saveJob, startWhenWritten, writeEmail, type CreationJob } from "../../services/campaignCreationJob.service.js";
import {
  COLUMN_READER_PROMPT,
  INSTRUCTIONS_PROMPT,
  PURPOSE_CHECK_PROMPT,
  EMAIL_REWRITE_PROMPT,
  EMAIL_WRITER_PROMPT,
  FOLLOWUP_WRITER_PROMPT,
  SCHEDULE_PARSE_PROMPT,
  TEMPLATE_SUGGEST_PROMPT,
} from "../../prompts/campaignCreation.prompt.js";
import type { AgentGraphStateType } from "../../graph/state/agentGraph.state.js";

describe("reading the file row by row", () => {
  it("structured file: header row, every column kept, links classified", () => {
    const table = [
      ["Name", "Email", "Company", "Website", "Job"],
      ["Ali Khan", "ali@acme.pk", "Acme", "acme.pk", "https://www.upwork.com/jobs/~01abc"],
      ["Sara", "sara@beta.io", "Beta", "https://beta.io", ""],
    ];
    const layout = guessLayout(table);
    expect(layout.hasHeader).toBe(true);
    const { recipients, skipped } = recipientsFromTable(table, layout);
    expect(skipped).toEqual([]);
    expect(recipients[0]).toMatchObject({ row: 2, email: "ali@acme.pk", name: "Ali Khan", firstName: "Ali", company: "Acme" });
    expect(recipients[0]!.fields).toEqual({ Name: "Ali Khan", Email: "ali@acme.pk", Company: "Acme", Website: "acme.pk", Job: "https://www.upwork.com/jobs/~01abc" });
    // Job post first: its research is mandatory.
    expect(recipients[0]!.links).toEqual([
      { url: "https://www.upwork.com/jobs/~01abc", kind: "job_post" },
      { url: "https://acme.pk", kind: "website" },
    ]);
  });

  it("unstructured file: no header, the email in any column, links inside notes, bad rows skipped with the reason", () => {
    const table = [
      ["Acme Corp", "needs a react dev see https://www.fiverr.com/x/y and www.acme.com", "ceo: ali@acme.com"],
      ["Beta", "linkedin https://linkedin.com/in/sara", "sara@beta.io"],
      ["Gamma", "no contact here", ""],
      ["Acme again", "", "ALI@acme.com"],
    ];
    const layout = guessLayout(table);
    expect(layout.hasHeader).toBe(false);
    const { recipients, skipped } = recipientsFromTable(table, layout);
    // The same email again (row 4) is its own recipient: every row with data gets its own email.
    expect(recipients.map((r) => [r.row, r.email])).toEqual([[1, "ali@acme.com"], [2, "sara@beta.io"], [4, "ALI@acme.com"]]);
    expect(recipients[0]!.links).toEqual([
      { url: "https://www.fiverr.com/x/y", kind: "job_post" },
      { url: "https://www.acme.com", kind: "website" },
    ]);
    expect(recipients[1]!.links).toEqual([{ url: "https://linkedin.com/in/sara", kind: "linkedin" }]);
    expect(skipped).toEqual([{ row: 3, reason: "no email address" }]);
  });

  it("one email in every row (C Suite file): every row is a recipient and is saved, with its own email", async () => {
    const table = [
      ["First Name", "Last Name", "Title", "Company Name", "Primary Email Source"],
      ["Sunny", "Leonard", "Resource Executive", "Locum People", "nov49939@gmail.com"],
      ["Alexander", "Waldron", "Managing Director", "Paragon Education", "nov49939@gmail.com"],
      ["Wendy", "Bartlett", "Managing Director", "MedTeam Primary Care", "nov49939@gmail.com"],
    ];
    const { recipients, skipped, thinRows } = recipientsFromTable(table, guessLayout(table));
    expect(recipients.map((r) => [recipientKey(r), r.firstName, r.company])).toEqual([
      ["row 2", "Sunny", "Locum People"], ["row 3", "Alexander", "Paragon Education"], ["row 4", "Wendy", "MedTeam Primary Care"],
    ]);
    expect(skipped).toEqual([]);
    expect(thinRows).toEqual([]);

    // Each row keeps its own written email (results by row), and all of them are saved with allowDuplicates.
    const mail = (to: string) => ({ email: "nov49939@gmail.com", subject: `for ${to}`, body: `Hi ${to}`, bodyHtml: `<p>Hi ${to}</p>`, fact: "", level: "medium" as const, links: [], research: "" });
    const results = Object.fromEntries(recipients.map((r) => [recipientKey(r), mail(r.firstName!) as never]));
    await saveJob(jobKey("u1", "s1"), { status: "done", kind: "generate", recipients, results, doneInRun: [], updatedAt: "" });
    mockDispatch.mockImplementation(async (tool: string) => {
      if (tool === "create_campaign") return { data: { success: true, data: { id: 77, name: "C Suite" } } };
      if (tool === "save_csv_recipients") return { data: { success: true, data: { added: 3, rejected: 0 } } };
      return { data: { success: true, data: {} } };
    });
    const p = await handleCampaignCreation(state({
      userMessage: "Send from: a@x.io",
      senderChoice: { smtpSettingIds: [1], aliasIds: [] },
      campaignCreation: { step: "smtp", name: "C Suite", smtpChoices: [{ id: 1, fromEmail: "a@x.io" }], template: { name: "Proposal", structure: "x" }, atIso: new Date().toISOString() } as never,
    }));
    const save = mockDispatch.mock.calls.find((c) => c[0] === "save_csv_recipients")![1] as { rows: Array<Record<string, string>>; allowDuplicates: boolean };
    expect(save.allowDuplicates).toBe(true);
    expect(save.rows.map((r) => [r.email, r.ai_subject])).toEqual([
      ["nov49939@gmail.com", "for Sunny"], ["nov49939@gmail.com", "for Alexander"], ["nov49939@gmail.com", "for Wendy"],
    ]);
    expect(p.campaignCreation?.step).toBe("schedule");
  });

  it("the LLM's column reading is used, but a column full of addresses stays the email column", () => {
    const table = [["x", "y"], ["a@b.com", "Acme"], ["c@d.com", "Beta"]];
    const layout = layoutFromLlm({ hasHeader: true, columns: [{ index: 0, label: "Contact", kind: "notes" }, { index: 1, label: "Company", kind: "company" }] }, table);
    expect(layout.columns).toEqual([
      { index: 0, label: "Contact", kind: "email" },
      { index: 1, label: "Company", kind: "company" },
    ]);
  });

  it("rows with only an email / name are marked as having nothing to write from", () => {
    const table = [["Name", "Email", "Company"], ["Ali", "ali@acme.pk", "Acme"], ["Sara", "sara@beta.io", ""], ["", "zed@z.io", ""]];
    expect(recipientsFromTable(table, guessLayout(table)).thinRows).toEqual([3, 4]);
  });

  it("link kinds", () => {
    expect(classifyLink("https://www.linkedin.com/jobs/view/123")).toBe("job_post");
    expect(classifyLink("https://linkedin.com/company/acme")).toBe("linkedin");
    expect(classifyLink("https://acme.com/careers/frontend-dev")).toBe("job_post");
    expect(classifyLink("https://acme.com/about")).toBe("website");
  });
});

describe("blocked pages are not research", () => {
  it("Upwork's Cloudflare CAPTCHA page (real Jina answer) counts as a failed link; a normal page does not", () => {
    const upwork = ["Cloudflare Ray ID: **a58bcb159e0d2419**", "", "Your IP: 34.34.225.251", "", "© 2015 - 2026 Upwork® Global Inc."].join("\n");
    expect(isBlockedPage("Just a moment...", upwork)).toBe(true);
    expect(isBlockedPage("", upwork)).toBe(true);
    expect(isBlockedPage("Acme — React development", "We build dashboards for logistics companies. ".repeat(10))).toBe(false);
  });
});

describe("templates and times", () => {
  it("templates are writing structures only: no HTML, no design", () => {
    for (const t of DEFAULT_TEMPLATES) {
      expect(t.structure.length).toBeGreaterThan(20);
      expect(t.structure).not.toMatch(/<[a-z]|style=|\{\{/i);
    }
  });

  it("a local time in the user's timezone becomes an ISO time", () => {
    expect(zonedToIso("2026-11-12 10:00", "Asia/Karachi")).toBe("2026-11-12T05:00:00.000Z");
    expect(zonedToIso("2026-11-12 10:00", "UTC")).toBe("2026-11-12T10:00:00.000Z");
    expect(zonedToIso("tomorrow", "UTC")).toBeUndefined();
  });
});

// ── The whole flow, steps 1–8 ───────────────────────────────────────────────

function state(over: Partial<AgentGraphStateType>): AgentGraphStateType {
  return {
    userId: "u1",
    sessionId: "s1",
    rawToken: "t",
    userMessage: "",
    intent: "create_campaign",
    llmExtractedArgs: undefined,
    senderDefaults: { fromName: "Bassam", fromEmail: "bassam@dev.io" },
    clientTimezone: "Asia/Karachi",
    ...over,
  } as unknown as AgentGraphStateType;
}

const message = (patch: Partial<AgentGraphStateType>) => JSON.parse(String(patch.formattedResponse)).message as string;

/** Writer answers that pass every realism check (different per recipient). */
const DRAFTS: Record<string, { subject: string; body: string; personalization_fact: string }> = {
  Ali: {
    subject: "Your dashboard rebuild in React",
    personalization_fact: "need a React developer to rebuild our dashboard",
    body: [
      "Hi Ali,",
      "",
      "You need someone to rebuild your dashboard in React. Rebuilds like that usually stall when the old screens still have to work.",
      "",
      "I've moved three admin dashboards from jQuery to React without downtime. The trick is shipping one screen at a time behind a flag, so users never notice the switch.",
      "",
      "Worth a quick chat next week?",
      "",
      "Best,",
      "Bassam",
    ].join("\n"),
  },
  Sara: {
    subject: "React rebuild plan for Beta",
    personalization_fact: "need a React developer to rebuild our dashboard",
    body: [
      "Hi Sara,",
      "",
      "Your dashboard rebuild in React sounds like a big job for a small team. Most of the risk sits in moving the reports without breaking them.",
      "",
      "Last spring I rebuilt a booking dashboard in React for a clinic group. We moved it page by page and kept the old version live until the end.",
      "",
      "Would a short call this week help?",
      "",
      "Best,",
      "Bassam",
    ].join("\n"),
  },
};

describe("chat campaign creation flow", () => {
  beforeEach(() => {
    mockDispatch.mockReset();
    mockCompleteJson.mockReset();
  });

  it("'create campaign' starts the new flow; a message with subject and body keeps the old direct path", () => {
    expect(startsCampaignCreation(state({ userMessage: "create campaign" }))).toBe(true);
    expect(startsCampaignCreation(state({ userMessage: "create campaign called X, subject Hi, body Hello" }))).toBe(false);
  });

  it("name → file → purpose → one researched email per recipient → template → schedule → approval", async () => {
    mockDispatch.mockImplementation(async (tool: string, args: Record<string, unknown>) => {
      if (tool === "read_table_file") {
        return { data: { success: true, data: { totalRows: 3, table: [
          ["Name", "Email", "Job link"],
          ["Ali", "ali@acme.pk", "https://www.upwork.com/jobs/~01"],
          ["Sara", "sara@beta.io", "beta.io"],
        ] } } };
      }
      if (tool === "fetch_website_content") {
        return { data: { success: true, data: { content: `Page of ${String(args.url)}: we need a React developer to rebuild our dashboard, budget $2k. `.repeat(3) } } };
      }
      if (tool === "create_campaign") return { data: { success: true, data: { id: 77 } } };
      if (tool === "save_csv_recipients") return { data: { success: true, data: { added: 2, rejected: 0 } } };
      throw new Error(`unexpected tool ${tool}`);
    });
    mockCompleteJson.mockImplementation(async (system: string, user: string) => {
      if (system === COLUMN_READER_PROMPT) return { hasHeader: true, columns: [{ index: 0, label: "Name", kind: "name" }, { index: 1, label: "Email", kind: "email" }, { index: 2, label: "Job link", kind: "job_link" }] };
      if (system === EMAIL_WRITER_PROMPT) {
        const input = JSON.parse(user) as { recipient: { first_name: string } };
        return { status: "ok", ...DRAFTS[input.recipient.first_name]! };
      }
      if (system === EMAIL_REWRITE_PROMPT) {
        // Applying the template keeps the (already valid) email.
        const input = JSON.parse(user) as { subject: string; body: string; personalization_fact: string };
        return { status: "ok", subject: input.subject, body: input.body, personalization_fact: input.personalization_fact };
      }
      if (system === TEMPLATE_SUGGEST_PROMPT) {
        return { suggestions: [{ name: "Proposal", reason: "fits job replies", structure: "Paragraph 1: their project. Paragraph 2: one similar project of mine. Last line: ask for a short call." }] };
      }
      if (system === SCHEDULE_PARSE_PROMPT) return { status: "now" };
      return {};
    });

    let s = state({ userMessage: "create campaign" });
    let p = await handleCampaignCreation(s);
    expect(message(p)).toMatch(/What should the campaign be called/);

    s = state({ userMessage: "Upwork outreach", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    expect(p.campaignCreation?.step).toBe("file");

    s = state({ userMessage: "", campaignCreation: p.campaignCreation, pendingCsvFile: { filename: "leads.csv", fileContent: "eA==" } });
    p = await handleCampaignCreation(s);
    expect(p.campaignCreation?.step).toBe("purpose");
    expect(message(p)).toMatch(/\*\*2\*\* recipients/);
    expect(message(p)).toMatch(/1 websites, 1 job posts/);
    expect(p).toHaveProperty("pendingCsvFile", undefined);

    s = state({ userMessage: "I'm a React developer offering to build their dashboard", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    // Once: the master writing instruction ("default" keeps the template step for later).
    expect(p.campaignCreation?.step).toBe("instructions");
    s = state({ userMessage: "default", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    // Then once: how the subject lines should be.
    expect(p.campaignCreation?.step).toBe("subject_instructions");
    s = state({ userMessage: "default", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    // The template comes before any email is written.
    expect(p.campaignCreation?.step).toBe("template_category");
    expect(message(p)).toMatch(/1\. Job \/ Proposal ← my guess/);

    s = state({ userMessage: "1", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    expect(p.campaignCreation?.step).toBe("template_pick");
    expect(message(p)).toMatch(/1\. \*\*Proposal\*\* — fits job replies \*\(suggested/);
    expect(message(p)).toMatch(/2\. \*\*Promotional\*\*/);

    // Picking a template writes 2 samples (here: both recipients); nothing is saved yet.
    s = state({ userMessage: "1", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    expect(p.campaignCreation).toMatchObject({ step: "template_review", template: { name: "Proposal" } });
    expect(message(p)).toMatch(/plain text, no design/);
    expect(message(p)).toContain("> Hi Ali,\n> \n> You need someone to rebuild your dashboard in React.");
    expect(message(p)).toMatch(/approve\*\* to write all \*\*2\*\* emails/);
    expect(mockDispatch).toHaveBeenCalledWith("fetch_website_content", { url: "https://www.upwork.com/jobs/~01", includeSubpages: false }, expect.anything());
    expect(mockDispatch).toHaveBeenCalledWith("fetch_website_content", { url: "https://beta.io", includeSubpages: true }, expect.anything());
    expect(mockDispatch.mock.calls.some((c) => c[0] === "create_campaign" || c[0] === "save_csv_recipients")).toBe(false);

    // Approve: the rest is written in the background, the draft is created and every written email saved to it.
    s = state({ userMessage: "approve", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    expect(p.campaignCreation).toMatchObject({ step: "schedule", background: true, campaignId: "77" });
    expect(p.activeCampaignId).toBe("77");
    expect(mockDispatch).toHaveBeenCalledWith(
      "create_campaign",
      { name: "Upwork outreach", subject: "{{ai_subject}}", body: "{{ai_body}}", bodyFormat: "html" },
      expect.anything(),
    );
    const saveCall = mockDispatch.mock.calls.find((c) => c[0] === "save_csv_recipients")!;
    expect(saveCall[1]).toEqual({
      campaignId: "77",
      allowDuplicates: true,
      rows: [
        { email: "ali@acme.pk", name: "Ali", ai_subject: "Your dashboard rebuild in React", ai_body: bodyToHtml(DRAFTS.Ali!.body) },
        { email: "sara@beta.io", name: "Sara", ai_subject: "React rebuild plan for Beta", ai_body: bodyToHtml(DRAFTS.Sara!.body) },
      ],
    });
    // Every question while the emails are written carries the progress line.
    expect(message(p)).toMatch(/📨 \*\*(2\/2 emails ready|All 2 emails are written)/);

    const key = jobKey("u1", "s1");
    for (let i = 0; i < 50 && (await loadJob(key))?.status !== "done"; i++) await new Promise((r) => setTimeout(r, 10));
    s = state({ userMessage: "now", campaignCreation: p.campaignCreation });
    p = await handleCampaignCreation(s);
    expect(p).toMatchObject({ toolName: "start_campaign", toolArgs: { campaignId: "77" }, intent: "start_campaign", campaignCreation: undefined });
    expect(p.crmAction?.requiresApproval).toBe(true);
    expect(p.crmAction?.confirmText).toMatch(/Recipients: \*\*2\*\* saved/);
    expect(p.crmAction?.confirmText).toMatch(/Template: \*\*Proposal\*\*/);
  });

  it("emails still being written after the schedule: a waiting step with a progress box, then the approval by itself", async () => {
    const sid = "s-wait";
    const key = jobKey("u1", sid);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    mockDispatch.mockImplementation(async (tool: string) => {
      if (tool === "read_table_file") {
        return { data: { success: true, data: { totalRows: 4, table: [
          ["Name", "Email", "Company"], ["Ali", "ali@acme.pk", "Acme"], ["Sara", "sara@beta.io", "Beta"], ["Zoe", "zoe@gamma.io", "Gamma"], ["Max", "max@delta.io", "Delta"],
        ] } } };
      }
      if (tool === "create_campaign") return { data: { success: true, data: { id: 91 } } };
      if (tool === "save_csv_recipients") return { data: { success: true, data: { added: 1, rejected: 0 } } };
      return { data: { success: true, data: {} } };
    });
    mockCompleteJson.mockImplementation(async (system: string, user: string) => {
      if (system === EMAIL_WRITER_PROMPT) {
        const name = (JSON.parse(user) as { recipient: { first_name: string } }).recipient.first_name;
        const company = (JSON.parse(user) as { recipient: { company: string } }).recipient.company;
        if (name === "Max") await gate; // the fourth email (not a sample) takes a while
        const zoe = [
          "Hi Zoe,",
          "",
          "A dashboard rebuild in React is a big step for a growing team. The hard part is usually keeping the reports right while the new screens go live.",
          "",
          "I recently helped a logistics company move their reporting screens to React one page at a time. Their team kept working the whole way through.",
          "",
          "Open to a short call next week?",
          "",
          "Best,",
          "Bassam",
        ].join("\n");
        const max = [
          "Hi Max,",
          "",
          "Moving old reports into a new React dashboard often breaks the numbers people rely on every Monday. Getting that right matters more than the new look.",
          "",
          "For an energy client I rebuilt the reporting pages one by one and compared every figure with the old system before switching.",
          "",
          "Would a quick call help?",
          "",
          "Best,",
          "Bassam",
        ].join("\n");
        return {
          status: "ok",
          subject: `Dashboard rebuild plan for ${company}`,
          body: name === "Zoe" ? zoe : name === "Max" ? max : DRAFTS[name]!.body,
          personalization_fact: `${company} dashboard rebuild`,
        };
      }
      if (system === SCHEDULE_PARSE_PROMPT) return { status: "now" };
      return {};
    });
    const at = new Date().toISOString();
    let p = await handleCampaignCreation(state({ sessionId: sid, campaignCreation: { step: "file", name: "Wait test", atIso: at }, pendingCsvFile: { filename: "a.csv", fileContent: "eA==" } }));
    const answer = async (text: string) => {
      p = await handleCampaignCreation(state({ sessionId: sid, userMessage: text, campaignCreation: p.campaignCreation }));
    };
    await answer("React developer offering dashboards");
    await answer("default");
    await answer("default");
    await answer("1");
    await answer("1");
    expect(p.campaignCreation?.step).toBe("template_review");
    await answer("approve");
    expect(p.campaignCreation?.step).toBe("schedule");
    expect(message(p)).toMatch(/📨 \*\*3\/4 emails ready\*\* — still writing in the background/);

    // No waiting: the approval right away, while Max is still being written.
    await answer("now");
    expect(p.campaignCreation).toBeUndefined();
    expect(p).toMatchObject({ toolName: "start_campaign", toolArgs: { campaignId: "91", writingJobKey: key } });
    expect(p.crmAction?.confirmText).toMatch(/\*\*3\/4\*\* written so far/);
    expect(p.crmAction?.confirmText).toMatch(/starts by itself as soon as every email is written/);

    // The user confirms now: nothing is started yet, the run starts it after the last email.
    const later = await startWhenWritten(key, { userId: "u1", rawToken: "t" } as never);
    expect(later).toEqual({ when: "later", done: 3, total: 4 });
    expect(mockDispatch).not.toHaveBeenCalledWith("start_campaign", expect.anything(), expect.anything());

    release();
    for (let i = 0; i < 100 && !mockDispatch.mock.calls.some((c) => c[0] === "start_campaign"); i++) await new Promise((r) => setTimeout(r, 10));
    expect(mockDispatch).toHaveBeenCalledWith("start_campaign", { campaignId: "91" }, expect.anything());
    // Saved as they were written, all 4 before the start.
    const calls = mockDispatch.mock.calls.map((c) => c[0]);
    expect(calls.lastIndexOf("save_csv_recipients")).toBeLessThan(calls.indexOf("start_campaign"));
    const saves = mockDispatch.mock.calls.filter((c) => c[0] === "save_csv_recipients").map((c) => (c[1] as { rows: Array<{ email: string }> }).rows.map((r) => r.email));
    expect(saves.flat().sort()).toEqual(["ali@acme.pk", "max@delta.io", "sara@beta.io", "zoe@gamma.io"]);
  });

  it("\"compaign create krni ha yar\" is the request, not the name: the name is asked; a given name is kept", async () => {
    mockCompleteJson.mockResolvedValue({});
    let p = await handleCampaignCreation(state({ userMessage: "compaign create krni ha yar", llmExtractedArgs: { name: "compaign" } } as never));
    expect(p.campaignCreation?.step).toBe("name");
    expect(message(p)).toMatch(/What should the campaign be called/);

    p = await handleCampaignCreation(state({ userMessage: "campaign banao naam Spring Leads", llmExtractedArgs: { name: "Spring Leads" } } as never));
    expect(p.campaignCreation).toMatchObject({ step: "file", name: "Spring Leads" });
  });

  it("schedule box: every setting is saved on the draft, the approval lists them; a past start or a backend error shows the box again", async () => {
    const at = { step: "schedule" as const, name: "Upwork outreach", campaignId: "77", saved: { added: 2, rejected: 0, failedEmails: 0 }, smtpSettingsId: 5 };
    const ctx = () => ({ ...at, atIso: new Date().toISOString() });
    const form = (p: Partial<AgentGraphStateType>) => JSON.parse(String(p.formattedResponse)).form;
    const choice = {
      startAt: "2099-01-05T10:00", dailyLimit: 15, weekdays: [5, 1, 2, 3, 4],
      windowStart: "09:00", windowEnd: "17:00", stopAt: null, stopAfterMinutes: 120,
    };

    // A typed answer the agent cannot read keeps the box.
    mockCompleteJson.mockImplementation(async (system: string) => (system === SCHEDULE_PARSE_PROMPT ? { status: "unclear" } : {}));
    let p = await handleCampaignCreation(state({ userMessage: "hmm", campaignCreation: ctx() }));
    expect(form(p)).toEqual({ kind: "schedule", recipientCount: 2, smtpSettingsId: 5 });

    // Start in the past: nothing is saved, the box comes back.
    p = await handleCampaignCreation(state({ userMessage: "Schedule set", scheduleChoice: { ...choice, startAt: "2020-01-01T10:00" }, campaignCreation: ctx() }));
    expect(message(p)).toMatch(/already passed/);
    expect(form(p)?.kind).toBe("schedule");
    expect(mockDispatch).not.toHaveBeenCalled();

    // The backend refuses (e.g. over the account's daily capacity): its reason + the box.
    mockDispatch.mockResolvedValueOnce({ data: { success: false, error: { message: "Request failed", details: { error: "Campaign daily cap (15) cannot exceed the selected aliases' daily capacity (10)." } } } });
    p = await handleCampaignCreation(state({ userMessage: "Schedule set", scheduleChoice: choice, campaignCreation: ctx() }));
    expect(message(p)).toMatch(/could not save that schedule: Campaign daily cap \(15\)/);
    expect(form(p)?.kind).toBe("schedule");

    mockDispatch.mockReset();
    mockDispatch.mockResolvedValue({ data: { success: true, data: { id: 77 } } });
    p = await handleCampaignCreation(state({ userMessage: "Schedule set", scheduleChoice: choice, campaignCreation: ctx() }));
    expect(mockDispatch).toHaveBeenCalledWith("update_campaign", {
      campaignId: "77",
      scheduledAt: zonedToIso("2099-01-05 10:00", "Asia/Karachi"),
      pauseAt: null,
      autoPauseAfterMinutes: 120,
      dailySendLimit: 15,
      sendWeekdays: [1, 2, 3, 4, 5],
      dailySendWindowStart: "09:00",
      dailySendWindowEnd: "17:00",
    }, expect.anything());
    expect(p).toMatchObject({ toolName: "start_campaign", toolArgs: { campaignId: "77" }, campaignCreation: undefined });
    const text = p.crmAction?.confirmText ?? "";
    expect(text).toMatch(/Ready to schedule "Upwork outreach"/);
    expect(text).toContain("- Start: **2099-01-05 10:00** (Asia/Karachi)");
    expect(text).toContain("- Speed: up to **15** emails a day");
    expect(text).toContain("- Days: weekdays (Mon–Fri)");
    expect(text).toContain("- Hours: 09:00–17:00");
    expect(text).toContain("- Stops: pauses after 2 hours, then resumes and repeats until everyone is emailed");

    // "Right away" with no limits: every setting is turned off, the approval says start.
    mockDispatch.mockClear();
    const off = { startAt: null, dailyLimit: null, weekdays: null, windowStart: null, windowEnd: null, stopAt: null, stopAfterMinutes: null };
    p = await handleCampaignCreation(state({ userMessage: "Schedule set", scheduleChoice: off, campaignCreation: ctx() }));
    expect(mockDispatch.mock.calls[0]![1]).toEqual({
      campaignId: "77", scheduledAt: null, pauseAt: null, autoPauseAfterMinutes: null, dailySendLimit: null,
      sendWeekdays: null, dailySendWindowStart: null, dailySendWindowEnd: null,
    });
    expect(p.crmAction?.confirmText).toMatch(/Ready to start/);
    expect(p.crmAction?.confirmText).toContain("- Stops: when everyone is emailed");
  });

  it("back: every step goes one step back with a Previous step button; keep moves on without redoing anything", async () => {
    const recipient: CampaignRecipient = { row: 2, email: "ali@acme.pk", name: "Ali", firstName: "Ali", fields: {}, links: [] };
    const email = { email: "ali@acme.pk", subject: "hello", body: "Hi Ali", bodyHtml: "<p>Hi Ali</p>", fact: "", level: "medium" as const, links: [], research: "" };
    await saveJob(jobKey("u1", "s1"), { status: "done", kind: "rewrite", recipients: [recipient], results: { "row 2": email as never }, doneInRun: [], updatedAt: "" });
    const json = (p: Partial<AgentGraphStateType>) => JSON.parse(String(p.formattedResponse));
    const base = {
      name: "Upwork", purpose: "I build React apps", afterRun: "review" as const, category: "Job / Proposal",
      file: { fileName: "leads.xlsx", totalRows: 2, recipients: 1, skipped: 0, skippedSample: [], columns: [], withLinks: 0, overLimit: 0 },
      templateChoices: DEFAULT_TEMPLATES, template: DEFAULT_TEMPLATES[0], smtpChoices: [{ id: 1, fromEmail: "a@x.io" }],
    };
    const go = async (step: string, userMessage = "back") =>
      handleCampaignCreation(state({ userMessage, campaignCreation: { ...base, step, atIso: new Date().toISOString() } as never }));

    let p = await go("smtp");
    expect(p.campaignCreation?.step).toBe("template_review");
    expect(json(p).back).toBe(true);
    p = await go("template_review", "peeche jao");
    expect(p.campaignCreation?.step).toBe("template_pick");
    expect(json(p).message).toMatch(/Templates you can use/);
    p = await go("template_pick", "previous step");
    expect(p.campaignCreation?.step).toBe("template_category");
    p = await go("template_category");
    expect(p.campaignCreation?.step).toBe("review");
    p = await go("review");
    expect(p.campaignCreation?.step).toBe("purpose");
    expect(json(p).message).toMatch(/I build React apps/);
    p = await go("purpose", "keep");
    expect(p.campaignCreation?.step).toBe("review");
    p = await go("purpose");
    expect(p.campaignCreation?.step).toBe("file");
    expect(json(p).message).toMatch(/leads\.xlsx/);
    p = await go("file", "keep");
    expect(p.campaignCreation?.step).toBe("purpose");
    p = await go("file");
    expect(p.campaignCreation?.step).toBe("name");
    expect(json(p).back).toBeUndefined();
    p = await go("name", "keep");
    expect(p.campaignCreation?.step).toBe("file");
    p = await go("name");
    expect(json(p).message).toMatch(/first step/);
    expect(mockDispatch).not.toHaveBeenCalled();
    expect(mockCompleteJson).not.toHaveBeenCalled();

    // The draft exists at the schedule step: no going back, the schedule box stays.
    p = await go("schedule");
    expect(p.campaignCreation?.step).toBe("schedule");
    expect(json(p).form?.kind).toBe("schedule");
    expect(json(p).back).toBeUndefined();
  });

  it("sender box: several accounts + chosen aliases create the draft; the approval names every sender", async () => {
    const choices = [{ id: 1, fromEmail: "a@x.io" }, { id: 2, fromEmail: "b@x.io" }, { id: 3, fromEmail: "c@x.io" }];
    const recipient: CampaignRecipient = { row: 2, email: "ali@acme.pk", name: "Ali", firstName: "Ali", fields: {}, links: [] };
    const email = { email: "ali@acme.pk", subject: "hello", body: "Hi Ali", bodyHtml: "<p>Hi Ali</p>", fact: "", level: "medium" as const, links: [], research: "" };
    await saveJob(jobKey("u1", "s1"), { status: "done", kind: "generate", recipients: [recipient], results: { "row 2": email as never }, doneInRun: [], updatedAt: "" });
    const ctx = () => ({ step: "smtp" as const, name: "Multi", smtpChoices: choices, template: { name: "Proposal", structure: "x" }, atIso: new Date().toISOString() });
    const form = (p: Partial<AgentGraphStateType>) => JSON.parse(String(p.formattedResponse)).form;

    // A typed answer that is no account keeps the box.
    let p = await handleCampaignCreation(state({ userMessage: "hmm", campaignCreation: ctx() as never }));
    expect(form(p)).toEqual({ kind: "sender" });
    expect(message(p)).toMatch(/Which email account should send this campaign/);

    // An account that is not offered: nothing is created.
    p = await handleCampaignCreation(state({ userMessage: "Send from: z", senderChoice: { smtpSettingIds: [9], aliasIds: [] }, campaignCreation: ctx() as never }));
    expect(form(p)).toEqual({ kind: "sender" });
    expect(mockDispatch).not.toHaveBeenCalled();

    mockDispatch.mockImplementation(async (tool: string) => {
      if (tool === "create_campaign") return { data: { success: true, data: { id: 88 } } };
      if (tool === "save_csv_recipients") return { data: { success: true, data: { added: 1, rejected: 0 } } };
      return { data: { success: true, data: {} } };
    });
    p = await handleCampaignCreation(state({ userMessage: "Send from: a@x.io, c@x.io", senderChoice: { smtpSettingIds: [1, 3], aliasIds: [11, 31] }, campaignCreation: ctx() as never }));
    expect(mockDispatch).toHaveBeenCalledWith(
      "create_campaign",
      { name: "Multi", subject: "{{ai_subject}}", body: "{{ai_body}}", bodyFormat: "html", smtpSettingIds: [1, 3], aliasIds: [11, 31] },
      expect.anything(),
    );
    expect(p.campaignCreation).toMatchObject({ step: "schedule", smtpSettingsId: 1, smtpSettingIds: [1, 3] });
    expect(form(p)).toMatchObject({ kind: "schedule", smtpSettingsId: 1 });

    p = await handleCampaignCreation(state({ userMessage: "now", campaignCreation: p.campaignCreation }));
    expect(p.crmAction?.confirmText).toContain("- Sender: **a@x.io**, **c@x.io** — they take turns (2 selected aliases)");
  });

  it("a draft that fails the checks is written again with the failed checks as feedback", async () => {
    mockDispatch.mockResolvedValue({ data: { success: true, data: { content: "We need a React developer to rebuild our dashboard before the busy season starts. ".repeat(2) } } });
    const bad = { status: "ok", ...DRAFTS.Ali!, body: DRAFTS.Ali!.body.replace("next week?", "next week!!") };
    mockCompleteJson.mockResolvedValueOnce(bad).mockResolvedValueOnce({ status: "ok", ...DRAFTS.Ali! });
    const recipient: CampaignRecipient = { row: 2, email: "ali@acme.pk", name: "Ali", firstName: "Ali", fields: { Name: "Ali" }, links: [{ url: "https://acme.pk", kind: "website" }] };
    const job: CreationJob = { status: "running", kind: "generate", recipients: [recipient], results: {}, doneInRun: [], updatedAt: "", brief: { name: "X", purpose: "React developer", senderName: "Bassam Ilyas", language: "English" } };

    const email = await writeEmail(recipient, job, { userId: "u1", rawToken: "t" } as never);
    expect(email.error).toBeUndefined();
    expect(email.body).toBe(DRAFTS.Ali!.body);
    expect(email.bodyHtml).toBe(bodyToHtml(DRAFTS.Ali!.body));
    const second = JSON.parse(mockCompleteJson.mock.calls[1]![1] as string) as { feedback: string };
    expect(second.feedback).toMatch(/^Your previous draft failed these checks: .*V10/);
  });

  it("only style issues after every try: the email is still kept for the recipient; a placeholder left in is not", async () => {
    mockDispatch.mockResolvedValue({ data: { success: true, data: { content: "We need a React developer to rebuild our dashboard before the busy season starts. ".repeat(2) } } });
    const recipient: CampaignRecipient = { row: 2, email: "ali@acme.pk", name: "Ali", firstName: "Ali", fields: { Name: "Ali" }, links: [{ url: "https://acme.pk", kind: "website" }] };
    const job = (): CreationJob => ({ status: "running", kind: "generate", recipients: [recipient], results: {}, doneInRun: [], updatedAt: "", brief: { name: "X", purpose: "React developer", senderName: "Bassam Ilyas", language: "English" } });

    // "!!" (V10) on every attempt: a style issue → kept, with the issue noted.
    mockCompleteJson.mockResolvedValue({ status: "ok", ...DRAFTS.Ali!, body: DRAFTS.Ali!.body.replace("next week?", "next week!!") });
    const styled = await writeEmail(recipient, job(), { userId: "u1", rawToken: "t" } as never);
    expect(styled.error).toBeUndefined();
    expect(styled.body).toContain("next week!!");
    expect(styled.issues?.join(" ")).toMatch(/V10/);

    // A placeholder left in (V8) on every attempt: unusable → needs review, not saved.
    mockCompleteJson.mockResolvedValue({ status: "ok", ...DRAFTS.Ali!, body: DRAFTS.Ali!.body.replace("Ali,", "{{first_name}},") });
    const broken = await writeEmail(recipient, job(), { userId: "u1", rawToken: "t" } as never);
    expect(broken.error).toMatch(/did not pass the checks/);
  });

  it("no usable fact: the writer skips, the recipient needs review and is not saved", async () => {
    mockDispatch.mockResolvedValue({ data: { success: true, data: { content: "" } } });
    mockCompleteJson.mockResolvedValueOnce({ status: "skip", reason: "the row only has an email address" });
    const recipient: CampaignRecipient = { row: 3, email: "x@y.com", fields: { Email: "x@y.com" }, links: [] };
    const job: CreationJob = { status: "running", kind: "generate", recipients: [recipient], results: {}, doneInRun: [], updatedAt: "", brief: { name: "X", purpose: "React developer", senderName: "Bassam", language: "English" } };

    const email = await writeEmail(recipient, job, { userId: "u1", rawToken: "t" } as never);
    expect(email).toMatchObject({ error: "no usable fact (the row only has an email address)", body: "" });
    expect(mockCompleteJson).toHaveBeenCalledTimes(1);
  });

  it("purpose answered with only a writing structure: asked once more; a second answer without a purpose is accepted", async () => {
    const STRUCTURE = "Write one paragraph, start with Noticed, then the problem, our solution and the value. End with Worth a quick chat?";
    mockCompleteJson.mockImplementation(async (system: string, user: string) =>
      system === PURPOSE_CHECK_PROMPT ? { has_purpose: /we build|we offer/i.test((JSON.parse(user) as { answer: string }).answer) } : {},
    );
    const at = () => ({ step: "purpose" as const, name: "X", atIso: new Date().toISOString() });

    // 1st: only structure → asked once, the text kept.
    let p = await handleCampaignCreation(state({ userMessage: STRUCTURE, campaignCreation: at() }));
    expect(p.campaignCreation).toMatchObject({ step: "purpose", purposeNotes: STRUCTURE });
    expect(message(p)).toMatch(/what is this campaign for, and what do you offer/);

    // 2nd: the purpose → both kept, on to the instructions.
    const after = await handleCampaignCreation(state({ userMessage: "We build custom AI automation for small businesses", campaignCreation: p.campaignCreation }));
    expect(after.campaignCreation?.step).toBe("instructions");
    expect(after.campaignCreation?.purpose).toContain("We build custom AI automation");
    expect(after.campaignCreation?.purpose).toContain(STRUCTURE);

    // Or the 2nd is again no purpose: not asked a third time, the user's text is used.
    p = await handleCampaignCreation(state({ userMessage: "just follow my structure please, keep it short", campaignCreation: p.campaignCreation }));
    expect(p.campaignCreation?.step).toBe("instructions");
    expect(p.campaignCreation?.purpose).toContain(STRUCTURE);

    // A real purpose the first time: no extra question.
    p = await handleCampaignCreation(state({ userMessage: "We offer AI automation to recruitment agencies", campaignCreation: at() }));
    expect(p.campaignCreation?.step).toBe("instructions");
  });

  it("a file with only email addresses is sent back with what to fix; nothing is written", async () => {
    mockDispatch.mockResolvedValue({ data: { success: true, data: { totalRows: 3, table: [["Email"], ["a@x.io"], ["b@y.io"]] } } });
    mockCompleteJson.mockResolvedValue({});
    const p = await handleCampaignCreation(state({
      sessionId: "s-thin",
      campaignCreation: { step: "file", name: "X", atIso: new Date().toISOString() },
      pendingCsvFile: { filename: "emails.csv", fileContent: "eA==" },
    }));
    expect(p.campaignCreation?.step).toBe("file");
    expect(message(p)).toMatch(/all 2 rows only have an email address/);
    expect(message(p)).toMatch(/Please fix the file and upload it again/);
    expect(p).toHaveProperty("pendingCsvFile", undefined);
    expect(mockCompleteJson).not.toHaveBeenCalledWith(EMAIL_WRITER_PROMPT, expect.anything(), expect.anything());
  });

  it("samples with nothing to write from: the preview says why; upload again keeps the template and shows new samples", async () => {
    const table = [["Email", "Notes"], ["ali@acme.pk", "hi"]];
    mockDispatch.mockResolvedValue({ data: { success: true, data: { totalRows: 2, table } } });
    mockCompleteJson.mockImplementation(async (system: string) => (system === EMAIL_WRITER_PROMPT ? { status: "skip", reason: "nothing about this person" } : {}));
    const sid = "s-data";
    const at = new Date().toISOString();
    let p = await handleCampaignCreation(state({ sessionId: sid, campaignCreation: { step: "file", name: "X", atIso: at }, pendingCsvFile: { filename: "a.csv", fileContent: "eA==" } }));
    expect(p.campaignCreation?.step).toBe("purpose");
    const answer = async (text: string, over: Partial<AgentGraphStateType> = {}) => {
      p = await handleCampaignCreation(state({ sessionId: sid, userMessage: text, campaignCreation: p.campaignCreation, ...over }));
    };
    await answer("React developer offering dashboards");
    await answer("default");
    await answer("default");
    await answer("1");
    await answer("1");
    expect(p.campaignCreation?.step).toBe("template_review");
    expect(message(p)).toMatch(/row 2 of your file has nothing about this person/);

    await answer("upload again");
    expect(p.campaignCreation?.step).toBe("file");

    // The corrected file: same name, purpose and template — new samples right away.
    await answer("", { pendingCsvFile: { filename: "fixed.csv", fileContent: "eA==" } });
    expect(p.campaignCreation).toMatchObject({ step: "template_review", purpose: "React developer offering dashboards" });
    expect(message(p)).toMatch(/I read \*\*fixed.csv\*\*[\s\S]*Template \*\*/);
  });

  it("cancel stops the flow and says what exists", async () => {
    const p = await handleCampaignCreation(state({ userMessage: "cancel", campaignCreation: { step: "file", name: "X", atIso: new Date().toISOString() } }));
    expect(p.campaignCreation).toBeUndefined();
    expect(JSON.parse(String(p.formattedResponse)).message).toMatch(/Nothing was created/);
  });
});

describe("generate personalized emails (existing campaign)", () => {
  beforeEach(() => {
    mockDispatch.mockReset();
    mockCompleteJson.mockReset();
  });

  const FOLLOW_UPS = [
    "Hi NAME,\n\nQuick thought on the dashboard: moving the reports first usually removes most of the risk. Want me to sketch the order I would use?\n\nBest,\nBassam",
    "Hi NAME,\n\nI'll leave this here so I don't crowd your inbox. If the React rebuild comes back on the list later, I'm happy to help with it.\n\nBest,\nBassam",
  ];

  it("asks the campaign (any status) and every choice, rewrites the existing emails + follow-ups, saves them to a new draft copy", async () => {
    const rewritten: string[][] = [];
    mockDispatch.mockImplementation(async (tool: string, args: Record<string, unknown>) => {
      if (tool === "get_all_campaigns") {
        return { data: { success: true, data: [{ id: "12", name: "Old draft", status: "draft" }, { id: "31", name: "Q4 outreach", status: "running" }] } };
      }
      if (tool === "get_campaign_recipients") {
        expect(args.campaignId).toBe("31");
        return { data: { success: true, data: {
          campaign: { id: "31", name: "Q4 outreach", status: "running", subject: "Dashboard help", body: "<p>Hi {{name}}, I'm a React developer and I rebuild old admin dashboards for small teams without downtime.</p>", smtpSettingsId: 5 },
          recipients: [
            { id: 1, email: "ali@acme.pk", name: "Ali", status: "sent", repliedAt: null, customFields: {
              job: "We need a React developer to rebuild our dashboard", website: "acme.pk",
              ai_subject: "old subject", ai_body: "<p>Hi Ali,</p><p>Old email about your React dashboard.</p><p>Best,<br>Bassam</p>",
            } },
            { id: 2, email: "sara@beta.io", name: "Sara", status: "pending", repliedAt: null, customFields: { job: "We need a React developer to rebuild our dashboard" } },
            { id: 3, email: "old@x.io", name: "Old", status: "sent", repliedAt: "2026-11-01T00:00:00Z", customFields: {} },
          ],
          total: 3,
        } } };
      }
      if (tool === "fetch_website_content") {
        return { data: { success: true, data: { content: `Page of ${String(args.url)}: we need a React developer to rebuild our dashboard, budget $2k. `.repeat(3) } } };
      }
      if (tool === "create_campaign") return { data: { success: true, data: { id: 88 } } };
      if (tool === "save_csv_recipients") return { data: { success: true, data: { added: 2, rejected: 0 } } };
      if (tool === "save_follow_up_templates") return { data: { success: true, data: { saved: 2 } } };
      throw new Error(`unexpected tool ${tool}`);
    });
    mockCompleteJson.mockImplementation(async (system: string, user: string) => {
      if (system === COLUMN_READER_PROMPT) {
        return { hasHeader: true, columns: [{ index: 0, label: "Email address", kind: "email" }, { index: 1, label: "Name", kind: "name" }, { index: 2, label: "Job", kind: "notes" }, { index: 3, label: "Site", kind: "website" }] };
      }
      if (system === EMAIL_REWRITE_PROMPT) {
        // Every recipient's existing email is rewritten to the settings (no new email is written).
        const input = JSON.parse(user) as { recipient: { first_name: string }; change_request: string; subject: string; body: string };
        expect(input.change_request).toMatch(/Tone: a founder/);
        rewritten.push([input.recipient.first_name, input.subject, input.body]);
        return { status: "ok", ...DRAFTS[input.recipient.first_name]! };
      }
      if (system === FOLLOWUP_WRITER_PROMPT) {
        const input = JSON.parse(user) as { recipient: { first_name: string }; sequence: { count: number; breakup: boolean } };
        expect(input.sequence).toMatchObject({ count: 2, breakup: true, type: "cold_outreach" });
        return { followups: FOLLOW_UPS.map((b) => ({ body: b.replace("NAME", input.recipient.first_name) })) };
      }
      if (system === SCHEDULE_PARSE_PROMPT) return { status: "now" };
      return {};
    });

    let p = await startPersonalize(state({ userMessage: "Generate personalized emails", intent: "generate_personalized_emails" }));
    expect(p.campaignCreation).toMatchObject({ step: "pick_campaign", kind: "personalize" });
    expect(message(p)).toMatch(/2\. \*\*Q4 outreach\*\* — running/);

    const answer = async (text: string) => {
      p = await handleCampaignCreation(state({ userMessage: text, campaignCreation: p.campaignCreation }));
    };
    await answer("2");
    expect(p.campaignCreation?.step).toBe("p_mode");
    expect(message(p)).toMatch(/\*\*2\*\* recipients to write to/);
    expect(message(p)).toMatch(/1 left out \(already replied/);
    expect(message(p)).toMatch(/not changed/);

    await answer("skip");
    expect(p.campaignCreation?.step).toBe("p_tone");
    await answer("founder style");
    expect(p.campaignCreation?.step).toBe("p_cta");
    await answer("2");
    expect(p.campaignCreation?.step).toBe("p_sequence");
    await answer("1");
    expect(p.campaignCreation?.step).toBe("p_length");
    await answer("3");
    expect(p.campaignCreation?.step).toBe("p_breakup");
    await answer("yes");
    expect(p.campaignCreation?.step).toBe("p_short");
    await answer("no");
    // No more questions: right after the last choice the existing emails are rewritten.
    expect(p.campaignCreation?.step).toBe("generating");
    expect(message(p)).toMatch(/Rewriting the existing email of \*\*2\*\* recipients/);
    expect(p.campaignCreation?.personalize).toEqual({
      mode: "low_promotional_plaintext", tone: "founder_style", cta: "soft_meeting_cta", sequenceType: "cold_outreach", length: 3, breakup: true, short: false,
    });

    const key = jobKey("u1", "s1");
    for (let i = 0; i < 50 && (await loadJob(key))?.status !== "done"; i++) await new Promise((r) => setTimeout(r, 10));
    // Ali's own earlier email; Sara had none, so the campaign's email with her row filled in.
    expect(rewritten.sort()).toEqual([
      ["Ali", "old subject", "Hi Ali,\n\nOld email about your React dashboard.\n\nBest,\nBassam"],
      ["Sara", "Dashboard help", "Hi Sara, I'm a React developer and I rebuild old admin dashboards for small teams without downtime."],
    ]);

    await answer("status");
    expect(p.campaignCreation?.step).toBe("review");
    expect(message(p)).toContain("**Follow-up 2:**");
    expect(message(p)).toMatch(/approve\*\* — save these emails to a new draft campaign/);

    await answer("approve");
    expect(p.campaignCreation?.step).toBe("schedule");
    expect(mockDispatch).toHaveBeenCalledWith(
      "create_campaign",
      { name: "Q4 outreach (personalized)", subject: "{{ai_subject}}", body: "{{ai_body}}", bodyFormat: "html", smtpSettingsId: 5 },
      expect.anything(),
    );
    const rows = (mockDispatch.mock.calls.find((c) => c[0] === "save_csv_recipients")![1] as { rows: Array<Record<string, string>> }).rows;
    expect(rows[0]).toEqual({
      email: "ali@acme.pk",
      name: "Ali",
      job: "We need a React developer to rebuild our dashboard",
      website: "acme.pk",
      ai_subject: "Your dashboard rebuild in React",
      ai_body: bodyToHtml(DRAFTS.Ali!.body),
      ai_followup_1: FOLLOW_UPS[0]!.replace("NAME", "Ali"),
      ai_followup_2: FOLLOW_UPS[1]!.replace("NAME", "Ali"),
    });
    expect(mockDispatch).toHaveBeenCalledWith(
      "save_follow_up_templates",
      { campaignId: "88", templates: [
        { id: "ai-followup-1", title: "AI follow-up 1", subject: "Re: {{ai_subject}}", body: "{{ai_followup_1}}" },
        { id: "ai-followup-2", title: "AI follow-up 2 (breakup)", subject: "Re: {{ai_subject}}", body: "{{ai_followup_2}}" },
      ] },
      expect.anything(),
    );
    // The chosen campaign is only read, never changed.
    expect(mockDispatch.mock.calls.some((c) => (c[1] as { campaignId?: string }).campaignId === "31" && c[0] !== "get_campaign_recipients")).toBe(false);

    await answer("now");
    expect(p).toMatchObject({ toolName: "start_campaign", toolArgs: { campaignId: "88" } });
    expect(p.crmAction?.confirmText).toMatch(/Settings: mode \*\*Plain text, low-promotional\*\*, tone \*\*Founder style\*\*/);
    expect(p.crmAction?.confirmText).toMatch(/Q4 outreach\*\* is still running/);
  });
});

describe("multi-industry campaign with one master instruction", () => {
  beforeEach(() => {
    mockDispatch.mockReset();
    mockCompleteJson.mockReset();
  });

  const BODY: Record<string, string> = {
    Tom: "Hi Tom,\n\nSwift Haul Trucking runs a regional freight fleet, and most dispatch teams in trucking still juggle loads, drivers and calls by phone and spreadsheet. That is where missed pickups and empty miles creep in. I build dispatch tools that match loads to drivers and send updates to customers automatically, so your dispatchers spend less time on the phone and trucks run fuller. Would a quick 15-minute call next week be useful?\n\nBest,\nBassam",
    Mia: "Hi Mia,\n\nGlow Beauty Co sells skincare online, and for beauty brands the hard part is rarely the first order but getting customers to come back. Refill reminders and product suggestions based on skin type usually sit in a backlog. I set up simple email flows that do this from your store data, so more first-time buyers turn into regulars without extra work for your team. Open to a short call to see if it fits?\n\nBest,\nBassam",
    Raj: "Hi Raj,\n\nPrime Realty handles residential listings, and in real estate a sale is often lost in the first hour after an enquiry arrives. Agents are out at viewings, so new leads wait and go cold. I build a small assistant that answers new enquiries at once, asks the key questions and books viewings into your calendar. Your agents get warmer leads and fewer missed follow-ups. Worth a 15-minute chat this week?\n\nBest,\nBassam",
  };
  const DRAFT: Record<string, Record<string, unknown>> = {
    Tom: { industry: "Trucking", pain_points: ["manual dispatching", "empty miles"], subject: "Faster Dispatch and Fuller Trucks at Swift Haul Trucking", personalization_fact: "Swift Haul Trucking runs a regional freight fleet" },
    Mia: { industry: "Cosmetics", pain_points: ["customer retention", "refill reminders"], subject: "Helping Glow Beauty Co Keep More Repeat Customers", personalization_fact: "Glow Beauty Co sells skincare online" },
    Raj: { industry: "Real estate", pain_points: ["slow lead follow-up", "missed enquiries"], subject: "Faster Lead Follow-Up for Prime Realty", personalization_fact: "Prime Realty handles residential listings" },
  };

  it("every row gets its own industry, pain points and company subject; the instruction and the template are followed", async () => {
    const sid = "s-industries";
    mockDispatch.mockImplementation(async (tool: string) => {
      if (tool === "read_table_file") {
        return { data: { success: true, data: { totalRows: 4, table: [
          ["First Name", "Email", "Company", "Industry", "Notes"],
          ["Tom", "tom@swifthaul.com", "Swift Haul Trucking", "Trucking", "regional freight fleet"],
          ["Mia", "mia@glowbeauty.co", "Glow Beauty Co", "Cosmetics", "sells skincare online"],
          ["Raj", "raj@primerealty.com", "Prime Realty", "Real estate", "residential listings"],
        ] } } };
      }
      if (tool === "create_campaign") return { data: { success: true, data: { id: 91 } } };
      if (tool === "save_csv_recipients") return { data: { success: true, data: { added: 3, rejected: 0 } } };
      if (tool === "update_campaign") return { data: { success: true, data: {} } };
      throw new Error(`unexpected tool ${tool}`);
    });
    const writerInputs: Array<Record<string, unknown>> = [];
    mockCompleteJson.mockImplementation(async (system: string, user: string) => {
      if (system === INSTRUCTIONS_PROMPT) {
        return { structure: "1. A real problem of the prospect's industry that affects their company.\n2. How our service solves it.\n3. The value for them.\n4. Ask for a short call.", paragraphs: { min: 1, max: 1 }, words: { min: 40, max: 120 } };
      }
      if (system === EMAIL_WRITER_PROMPT) {
        const input = JSON.parse(user) as Record<string, unknown> & { recipient: { first_name: string } };
        writerInputs.push(input);
        const name = input.recipient.first_name;
        return { status: "ok", ...DRAFT[name], body: BODY[name] };
      }
      return {};
    });

    let p = await handleCampaignCreation(state({ sessionId: sid, campaignCreation: { step: "file", name: "Mixed industries", atIso: new Date().toISOString() }, pendingCsvFile: { filename: "prospects.xlsx", fileContent: "eA==" } }));
    const answer = async (text: string) => {
      p = await handleCampaignCreation(state({ sessionId: sid, userMessage: text, campaignCreation: p.campaignCreation }));
    };
    expect(message(p)).toMatch(/\*\*3\*\* recipients/);
    expect(message(p)).toMatch(/Industry \(industry\)/);
    await answer("We build AI automation for small businesses");
    expect(p.campaignCreation?.step).toBe("instructions");
    await answer("One paragraph: their industry's real problem, our solution, the value, then ask for a short call");
    expect(p.campaignCreation?.instructions).toMatchObject({ paragraphs: { min: 1, max: 1 } });
    expect(p.campaignCreation?.step).toBe("subject_instructions");
    await answer("Short, with the company name and the result for them");
    expect(p.campaignCreation?.subjectInstructions).toBe("Short, with the company name and the result for them");
    expect(p.campaignCreation?.step).toBe("template_category");
    await answer("1");
    await answer("1");
    expect(p.campaignCreation?.step).toBe("template_review");
    // The 3 samples show each prospect's industry and its challenges.
    expect(message(p)).toMatch(/Industry: Trucking — challenges: manual dispatching; empty miles/);
    expect(message(p)).toMatch(/Industry: Cosmetics/);
    await answer("approve");
    expect(p.campaignCreation?.step).toBe("schedule");
    const key = jobKey("u1", sid);
    for (let i = 0; i < 100 && (await loadJob(key))?.status !== "done"; i++) await new Promise((r) => setTimeout(r, 10));

    // The writer got the instruction as the structure, the format and each row's industry.
    expect(writerInputs.filter((i) => i.feedback).map((i) => i.feedback)).toEqual([]);
    expect(writerInputs).toHaveLength(3);
    for (const input of writerInputs) {
      // The template structure plus the user's own instructions (they win).
      expect(String(input.structure)).toMatch(/The user's own instructions[\s\S]*real problem of the prospect's industry/);
      expect(input.format).toEqual({ paragraphs: { min: 1, max: 1 }, words: { min: 40, max: 120 } });
      // The user's own words, unchanged, and their subject instructions.
      expect(input.user_instructions).toBe("One paragraph: their industry's real problem, our solution, the value, then ask for a short call");
      expect(input.subject_instructions).toBe("Short, with the company name and the result for them");
    }
    expect(writerInputs.map((i) => (i.recipient as { industry: string }).industry)).toEqual(["Trucking", "Cosmetics", "Real estate"]);

    const job = (await loadJob(key))!;
    const results = job.recipients.map((r) => job.results[recipientKey(r)]!);
    expect(results.map((e) => [e.error, e.issues])).toEqual([[undefined, undefined], [undefined, undefined], [undefined, undefined]]);
    expect(results.map((e) => e.industry)).toEqual(["Trucking", "Cosmetics", "Real estate"]);
    expect(results.map((e) => e.subject)).toEqual([
      "Faster Dispatch and Fuller Trucks at Swift Haul Trucking",
      "Helping Glow Beauty Co Keep More Repeat Customers",
      "Faster Lead Follow-Up for Prime Realty",
    ]);

    expect(mockDispatch.mock.calls.some((c) => c[0] === "create_campaign")).toBe(true);
    const saved = mockDispatch.mock.calls.filter((c) => c[0] === "save_csv_recipients").flatMap((c) => (c[1] as { rows: Array<Record<string, string>> }).rows);
    expect(saved.map((r) => r.ai_subject).sort()).toEqual(results.map((e) => e.subject).sort());
    await answer("now");
    expect(p).toMatchObject({ toolName: "start_campaign", toolArgs: { campaignId: "91" } });
  });
});
