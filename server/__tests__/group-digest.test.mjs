import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GroupDigest,
  statementSimilarity,
  backfillWindow,
  buildWikiWrite,
  chunkMessages,
  enrichmentChanges,
  localDateParts,
  phonesInText,
  splitMessages,
  verifiedWebsite,
  isNumberConflict,
  providerName,
} from '../group-digest.mjs';
import { MachuBot } from '../bot.mjs';
import { OpenAIProvider } from '../openai-provider.mjs';
import { DirectoryStore } from '../directory-store.mjs';
import { TwilioNotifier } from '../twilio-notifier.mjs';
import {
  applyWikiBlockEdits,
  createWikiContent,
  extractWikiText,
  rebaseWikiEdits,
  wikiBlocksForPlanning,
  wikiEditAnchors,
} from '../wiki-store.mjs';

const ADMIN = '+15550002222';
const LISTENER = '+15550001111';
const GROUP = '120363000000000001@g.us';
const NOW = new Date('2026-10-04T13:00:00Z'); // 07:00 in Costa Rica

const message = (id, body, extra = {}) => ({
  group_jid: GROUP,
  message_id: id,
  sender_hash: 'a'.repeat(64),
  sender_name: 'Ana',
  sent_at: `2026-10-03T1${id.length % 10}:00:00Z`,
  received_at: `2026-10-03T15:${String(id.length).padStart(2, '0')}:00Z`,
  body,
  contacts: [],
  quoted_message_id: null,
  ...extra,
});

class MemoryDigestStore {
  constructor({ groups = [], messages = [], listener = { status: 'connected', account_phone: LISTENER, last_seen_at: NOW.toISOString() } } = {}) {
    this.groups = groups;
    this.messages = messages;
    this.listener = listener;
    this.runs = [];
    this.items = [];
    this.adminInbound = new Map();
    this.undone = [];
    this.nextRef = 1;
  }
  async listGroups() { return this.groups; }
  async setGroupsEnabled(refs, enabled) {
    const matches = this.groups.filter((group) => refs === 'all' || refs.includes(group.ref));
    for (const group of matches) group.enabled = enabled;
    return matches;
  }
  async getMessages(jid, { after, through }) {
    return this.messages.filter((item) => item.group_jid === jid && (item.source ?? 'live') === 'live'
      && (!after || item.received_at > after) && item.received_at <= through);
  }
  async getMessagesSentBetween(jid, { start, end }) {
    return this.messages.filter((item) => item.group_jid === jid && item.sent_at >= start && item.sent_at < end);
  }
  async getMessagesSentBefore(jid, { before }) {
    return this.messages.filter((item) => item.group_jid === jid && item.sent_at < before);
  }
  async supersedeBackfillItems({ start, end, onlyGroups = null, exceptRunId }) {
    const runIds = this.runs.filter((run) => run.trigger === 'backfill' && run.window_start === start
      && run.window_end === end && run.id !== exceptRunId
      && JSON.stringify(run.stats?.onlyGroups ?? null) === JSON.stringify(onlyGroups ?? null)).map((run) => run.id);
    const pending = this.items.filter((item) => runIds.includes(item.run_id) && ['proposed', 'needs_review'].includes(item.status));
    for (const item of pending) item.status = 'superseded';
    return pending.length;
  }
  async getContextMessages(jid, { before }) {
    return this.messages.filter((item) => item.group_jid === jid && item.received_at <= before);
  }
  async markGroupProcessed(jid, through) {
    this.groups.find((group) => group.jid === jid).processed_through = through;
  }
  async purgeMessages() { return 0; }
  async claimRun({ runDate, trigger, mode, windowStart = null, windowEnd = null }) {
    if (this.runs.some((run) => run.status === 'running')) return null;
    if (trigger === 'schedule' && this.runs.some((run) => run.run_date === runDate && run.trigger === 'schedule')) return null;
    const run = {
      id: `run-${this.runs.length + 1}`, run_date: runDate, trigger, mode, status: 'running', stats: {},
      summary_sent_at: null, window_start: windowStart, window_end: windowEnd,
      started_at: new Date(NOW.getTime() + this.runs.length * 1000).toISOString(),
    };
    this.runs.push(run);
    return run.id;
  }
  async finishRun(id, { status, stats, error }) { Object.assign(this.runs.find((run) => run.id === id), { status, stats, error }); }
  async markSummarySent(id) { this.runs.find((run) => run.id === id).summary_sent_at = NOW.toISOString(); }
  async markEarlierSummariesSent(startedAt) {
    for (const run of this.runs) {
      if (run.status !== 'running' && !run.summary_sent_at && run.started_at <= startedAt) run.summary_sent_at = NOW.toISOString();
    }
  }
  async getRun(id) { return this.runs.find((run) => run.id === id) ?? null; }
  async getLatestRun({ status = null } = {}) {
    return [...this.runs].reverse().find((run) => !status || run.status === status) ?? null;
  }
  async getUndeliveredRun() {
    return [...this.runs].reverse().find((run) => run.status !== 'running' && !run.summary_sent_at) ?? null;
  }
  async createItem(item) {
    const row = { id: `item-${this.nextRef}`, ref: this.nextRef, action: null, reason: null, contact_id: null, payload: {}, ...item };
    this.nextRef += 1;
    this.items.push(row);
    return { ...row };
  }
  async updateItem(id, patch) {
    const row = this.items.find((item) => item.id === id);
    Object.assign(row, patch);
    return { ...row };
  }
  async getItemByRef(ref) { const row = this.items.find((item) => item.ref === ref); return row ? { ...row } : null; }
  async listItems(runId) { return this.items.filter((item) => item.run_id === runId).map((item) => ({ ...item })); }
  async listAdminRejections() {
    return this.items.filter((item) => item.status === 'undone' || (item.status === 'skipped' && item.decided_by)).map((item) => ({ ...item }));
  }
  async listPendingItems() {
    return this.items.filter((item) => ['proposed', 'needs_review'].includes(item.status)).map((item) => ({ ...item }));
  }
  async undoItem(id, admin) {
    const row = this.items.find((item) => item.id === id);
    if (row.contact_id === 'locked') {
      const error = new Error('Provider changed after the digest');
      error.code = '40001';
      throw error;
    }
    row.status = 'undone';
    this.undone.push({ id, admin });
    return row;
  }
  async getListenerStatus() { return this.listener; }
  async touchAdmin(phone) { this.adminInbound.set(phone, NOW); }
  async getAdminLastInbound(phone) { return this.adminInbound.get(phone) ?? null; }
}

class MemoryDirectory {
  constructor(contacts = []) {
    this.contacts = contacts;
    this.writes = [];
  }
  async findActiveContactByPhone(phone) { return this.contacts.find((contact) => contact.phone_number === phone) ?? null; }
  async findSearchCandidates() { return this.contacts; }
  async getContact(id) { return this.contacts.find((contact) => contact.id === id) ?? null; }
  async createOrGetContact({ name, phone }, audit) {
    this.writes.push({ type: 'create', name, phone, audit });
    const existing = await this.findActiveContactByPhone(phone);
    if (existing) return { contact: existing, created: false };
    const contact = { id: `contact-${this.contacts.length + 1}`, title: name, subtitle: '', category: 'Service', phone_number: phone };
    this.contacts.push(contact);
    return { contact, created: true };
  }
  async updateContact(id, values, audit) {
    this.writes.push({ type: 'update', id, values, audit });
    const contact = await this.getContact(id);
    Object.assign(contact, values);
    return contact;
  }
}

class MemoryWiki {
  constructor(pages = []) {
    this.pages = pages;
    this.changes = [];
  }
  async searchPages() { return this.pages; }
  async getPage(slug) { return this.pages.find((page) => page.slug === slug) ?? null; }
  async applyChange(change) {
    this.changes.push(change);
    const page = await this.getPage(change.slug);
    if (page) {
      page.content = change.content;
      page.plainText = extractWikiText(change.content);
      page.version += 1;
    }
    return { event_id: `event-${this.changes.length}` };
  }
}

const marketPage = () => ({
  slug: 'markets',
  title: 'Local Markets',
  category: 'Food',
  version: 3,
  content: createWikiContent('The Orotina feria runs on Fridays.'),
  plainText: 'The Orotina feria runs on Fridays.',
});

const fakeAi = (extraction, plan = null) => ({
  enabled: true,
  model: 'gpt-6-luna',
  calls: [],
  async extractGroupKnowledge(input) { this.calls.push(input); return extraction; },
  async planWikiChange() {
    return plan ?? {
      action: 'update', operation: 'append', target_slug: 'markets', title: 'Local Markets', category: 'Food',
      subject_name: '', proposed_fact: '', anchor_text: '', find_text: '', replacement_text: '',
      append_text: 'The Orotina feria also runs on Saturdays.', change_summary: 'Added Saturday market hours',
      needs_clarification: false, clarification_question: '',
    };
  },
});

class RecordingNotifier {
  constructor() { this.sent = []; }
  async send(message) { this.sent.push(message); return { sid: `SM${this.sent.length}` }; }
}

const digestMessages = () => [
  message('Q1', 'Does anyone know a good plumber?'),
  message('A11', 'Call José, 8888-7777, he fixed our pipes fast', { quoted_message_id: 'Q1', sender_name: 'Ben' }),
  message('C111', '', { contacts: [{ name: 'Mario Gardener', vcard: 'BEGIN:VCARD\nFN:Mario Gardener\nTEL:+506 8000 0107\nEND:VCARD' }] }),
  message('W1111', 'FYI the Orotina feria is now also on Saturdays'),
  message('S11111', 'Selling my couch, 50 mil, call 7000-1111'),
];

const extraction = {
  contacts: [
    { name: 'José — Plumbing', phone: '8888-7777', website: '', category: 'Construction', description: 'Plumber recommended for fast pipe repairs.', is_service_provider: true, confidence: 0.9, evidence_message_ids: ['m2'] },
    { name: 'Mario Gardener', phone: '', website: '', category: 'Service', description: 'Gardening and landscaping.', is_service_provider: true, confidence: 0.6, evidence_message_ids: ['m3'] },
    { name: 'Invented Phone Co', phone: '8999-0000', website: 'https://made-up.example', category: 'Service', description: 'Not real.', is_service_provider: true, confidence: 0.95, evidence_message_ids: ['m2'] },
    { name: 'Couch seller', phone: '7000-1111', website: '', category: 'Service', description: 'Selling a couch.', is_service_provider: false, confidence: 0.8, evidence_message_ids: ['m5'] },
    { name: 'Unsupported', phone: '', website: '', category: 'Service', description: '', is_service_provider: true, confidence: 0.9, evidence_message_ids: ['m99'] },
  ],
  wiki_facts: [
    { statement: 'The Orotina feria is also held on Saturdays.', topic: 'Orotina feria', search_terms: ['feria', 'market'], time_sensitive: false, confidence: 0.9, evidence_message_ids: ['m4'] },
    { statement: 'Road to Orotina closed today.', topic: 'Road closure', search_terms: [], time_sensitive: true, confidence: 0.9, evidence_message_ids: ['m4'] },
  ],
};

const createDigest = ({ mode = 'publish', storeOptions = {}, directory = new MemoryDirectory(), wiki = new MemoryWiki([marketPage()]), ai = fakeAi(extraction), templateSid = '' } = {}) => {
  const store = new MemoryDigestStore({
    groups: [{ jid: GROUP, ref: 1, name: 'San Mateo Neighbors', enabled: true, processed_through: null }],
    messages: digestMessages(),
    ...storeOptions,
  });
  const notifier = new RecordingNotifier();
  const digest = new GroupDigest({
    store, directory, wikiStore: wiki, ai, notifier, adminPhones: [ADMIN], mode, templateSid,
    now: () => NOW, log: { error() {}, warn() {} },
  });
  return { digest, store, directory, wiki, ai, notifier };
};

test('chunkMessages marks context, maps replies, and keeps model ids short', () => {
  const context = [message('OLD1', 'Earlier question?')];
  const [chunk] = chunkMessages([message('NEW1', 'Answer', { quoted_message_id: 'OLD1' })], context);
  assert.deepEqual(chunk.prompt.map((item) => [item.id, item.context_only, item.reply_to]), [
    ['m1', true, ''],
    ['m2', false, 'm1'],
  ]);
  assert.equal(chunk.byId.get('m2').message_id, 'NEW1');
});

test('chunkMessages splits long days and carries trailing context forward', () => {
  const messages = Array.from({ length: 650 }, (_, index) => message(`M${index}`, `message ${index}`));
  const chunks = chunkMessages(messages);
  assert.equal(chunks.length, 3);
  assert.equal(chunks[1].prompt.filter((item) => item.context_only).length, 15);
  assert.equal(chunks.reduce((total, chunk) => total + chunk.prompt.filter((item) => !item.context_only).length, 0), 650);
});

test('evidence helpers only accept phones and websites present in messages', () => {
  assert.deepEqual(phonesInText('Call 8888-7777 or +1 (555) 123-4567'), ['+50688887777', '+15551234567']);
  assert.equal(verifiedWebsite('greenpacifico.cr', [{ body: 'see www.greenpacifico.cr/servicios' }]), 'https://greenpacifico.cr');
  assert.equal(verifiedWebsite('https://made-up.example', [{ body: 'no links here' }]), '');
  assert.deepEqual(enrichmentChanges({ subtitle: '', category: 'Service', website_url: 'x' }, {
    description: 'New', category: 'Healer', website: 'https://y',
  }), { subtitle: 'New', category: 'Healer' });
  assert.deepEqual(localDateParts(NOW, 'America/Costa_Rica'), { date: '2026-10-04', hour: 7 });
  assert.ok(splitMessages(`${'a'.repeat(1000)}\n${'b'.repeat(1000)}`).every((part) => part.length <= 1500));
});

test('publish mode applies confident, verified items and records everything else', async () => {
  const { digest, store, directory, wiki, ai, notifier } = createDigest();
  await store.touchAdmin(ADMIN);
  const result = await digest.run({ trigger: 'manual' });

  assert.equal(ai.calls.length, 1);
  assert.equal(ai.calls[0].groupName, 'San Mateo Neighbors');
  const byTitle = Object.fromEntries(store.items.map((item) => [item.title, item]));
  assert.equal(byTitle['José — Plumbing'].status, 'applied');
  assert.equal(byTitle['José — Plumbing'].action, 'contact_create');
  assert.equal(byTitle['Mario Gardener'].status, 'needs_review', 'phone recovered from the card, but low confidence');
  assert.equal(byTitle['Mario Gardener'].payload.phone, '+50680000107');
  assert.equal(byTitle['Invented Phone Co'].status, 'skipped');
  assert.equal(byTitle['Invented Phone Co'].reason, 'No phone number in the messages');
  assert.equal(byTitle['Couch seller'].reason, 'Not a service provider');
  assert.equal(byTitle.Unsupported, undefined, 'items without real evidence are dropped');
  assert.equal(byTitle['Local Markets'].status, 'applied');
  assert.equal(byTitle['Road closure'].reason, 'Time-sensitive');

  const create = directory.writes.find((write) => write.type === 'create');
  assert.deepEqual(create.audit, {
    requesterWhatsapp: LISTENER,
    requesterName: 'Machu group digest',
    twilioMessageSid: `digest:${byTitle['José — Plumbing'].id}`,
    verificationMethod: 'group_digest',
  });
  assert.equal(directory.contacts[0].category, 'Construction');
  assert.equal(directory.contacts[0].subtitle, 'Plumber recommended for fast pipe repairs.');
  assert.equal(wiki.changes[0].verificationMethod, 'group_digest');
  assert.match(extractWikiText(wiki.pages[0].content), /also runs on Saturdays/);

  assert.equal(store.runs[0].status, 'completed');
  assert.equal(result.stats.messages, 5);
  assert.equal(result.stats.applied, 2);
  assert.equal(store.groups[0].processed_through, '2026-10-03T15:06:00Z');
  const summary = notifier.sent.map((item) => item.body).join('\n');
  assert.match(summary, /Added to the directory:\n#\d+ José — Plumbing/);
  assert.match(summary, /Needs your OK:\n#\d+ Mario Gardener/);
  assert.match(summary, /Wiki updates:/);
  assert.ok(store.runs[0].summary_sent_at);
});

test('existing listings are only enriched where fields are empty', async () => {
  const directory = new MemoryDirectory([{ id: 'existing', title: 'José Plumbing', subtitle: '', category: 'Service', phone_number: '+50688887777' }]);
  const ai = fakeAi({ contacts: [extraction.contacts[0]], wiki_facts: [] });
  const { digest, store } = createDigest({ directory, ai });
  await digest.run({ trigger: 'manual' });
  const [item] = store.items;
  assert.equal(item.action, 'contact_enrich');
  assert.equal(item.status, 'applied');
  assert.deepEqual(item.payload.before, { subtitle: '', category: 'Service' });
  assert.equal(directory.contacts[0].subtitle, 'Plumber recommended for fast pipe repairs.');
});

test('shadow mode proposes without writing, and approval publishes with the admin as actor', async () => {
  const { digest, store, directory, wiki, notifier } = createDigest({ mode: 'shadow' });
  await digest.run({ trigger: 'manual' });
  assert.equal(directory.writes.length, 0);
  assert.equal(wiki.changes.length, 0);
  const proposed = store.items.filter((item) => item.status === 'proposed');
  assert.deepEqual(proposed.map((item) => item.title).sort(), ['José — Plumbing', 'Local Markets']);

  const reply = await digest.handleAdminMessage({ senderPhone: ADMIN, body: `approve ${proposed[0].ref}` });
  assert.equal(reply.handled, true);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.items.find((item) => item.id === proposed[0].id).status, 'applied');
  assert.equal(directory.writes[0].audit.requesterWhatsapp, ADMIN);
  assert.match(notifier.sent.at(-1).body, /Published #/);
});

test('outside the 24-hour window the approved template is sent instead', async () => {
  const { digest, store, notifier } = createDigest({ templateSid: 'HX0123456789abcdef0123456789abcdef' });
  await digest.run({ trigger: 'manual' });
  assert.equal(notifier.sent.length, 1);
  assert.equal(notifier.sent[0].contentSid, 'HX0123456789abcdef0123456789abcdef');
  assert.deepEqual(notifier.sent[0].contentVariables, { 1: '1', 2: '1', 3: '1' });
  assert.equal(store.runs[0].summary_sent_at, null, 'the full summary waits for the next admin message');
});

test('scheduled runs happen once per day after the digest hour', async () => {
  const { digest, store } = createDigest();
  digest.now = () => new Date('2026-10-04T11:00:00Z'); // 05:00 local
  assert.equal(await digest.runIfDue(), null);
  digest.now = () => NOW;
  await digest.runIfDue();
  await digest.runIfDue();
  assert.equal(store.runs.length, 1);
  assert.equal(store.runs[0].run_date, '2026-10-04');
});

test('a model outage fails the run without advancing the group watermark', async () => {
  const { digest, store, notifier } = createDigest({ ai: { ...fakeAi(null), enabled: true } });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  assert.equal(store.runs[0].status, 'failed');
  assert.equal(store.groups[0].processed_through, null);
  assert.match(notifier.sent[0].body, /couldn’t finish/);
});

test('admin commands manage groups, undo, and skip; other messages get the pending summary first', async () => {
  const { digest, store } = createDigest({ mode: 'shadow' });
  store.groups.push({ jid: '120363000000000002@g.us', ref: 2, name: 'Buy & Sell', enabled: false });
  await digest.run({ trigger: 'manual' });

  const groups = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'groups' });
  assert.match(groups.messages[0].body, /1\. ✅ San Mateo Neighbors\n2\. ⏸️ Buy & Sell/);
  await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'enable 2' });
  assert.equal(store.groups[1].enabled, true);

  const proposed = store.items.find((item) => item.status === 'proposed');
  const skipped = await digest.handleAdminMessage({ senderPhone: ADMIN, body: `skip #${proposed.ref}` });
  assert.match(skipped.messages[0].body, /Skipped #/);
  assert.equal(proposed.status, 'skipped');

  store.items.push({ id: 'locked-item', ref: 99, title: 'Locked', status: 'applied', action: 'contact_create', contact_id: 'locked' });
  const undo = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'undo 99' });
  assert.match(undo.messages[0].body, /changed after the digest/);

  const bot = new MachuBot({
    store: { getConversation: async () => null, getSearchSession: async () => null },
    ai: null,
    signingSecret: 'secret',
    digest,
  });
  const replies = await bot.handle({ Body: 'help', WaId: ADMIN.slice(1), From: `whatsapp:${ADMIN}` });
  assert.match(replies[0].body, /Machu group digest/);
  assert.match(replies.at(-1).body, /I’m Machu/);
  const nonAdmin = await bot.handle({ Body: 'groups', WaId: '15559990000', From: 'whatsapp:+15559990000' });
  assert.doesNotMatch(nonAdmin[0].body, /listener has joined/);
});

test('a message to Machu brings only the newest undelivered summary, not a backlog', async () => {
  const { digest, store } = createDigest({ mode: 'shadow' });
  await digest.run({ trigger: 'manual' });
  await digest.run({ trigger: 'manual' });
  await digest.run({ trigger: 'manual' });
  assert.equal(store.runs.filter((run) => !run.summary_sent_at).length, 3);

  const bot = new MachuBot({
    store: { getConversation: async () => null, getSearchSession: async () => null },
    ai: null,
    signingSecret: 'secret',
    digest,
  });
  const first = await bot.handle({ Body: 'help', WaId: ADMIN.slice(1), From: `whatsapp:${ADMIN}` });
  assert.equal(first.filter((reply) => /Machu group digest/.test(reply.body)).length, 1);
  assert.ok(store.runs.every((run) => run.summary_sent_at));

  const second = await bot.handle({ Body: 'help', WaId: ADMIN.slice(1), From: `whatsapp:${ADMIN}` });
  assert.ok(second.every((reply) => !/Machu group digest/.test(reply.body)));
});

test('buildWikiWrite appends, replaces, and refuses to recreate existing pages', async () => {
  const wiki = new MemoryWiki([marketPage()]);
  const append = await buildWikiWrite({
    plan: { action: 'update', operation: 'append', target_slug: 'markets', append_text: 'Saturdays too.', title: '', category: '' },
    pages: wiki.pages,
    wikiStore: wiki,
  });
  assert.equal(append.expectedVersion, 3);
  assert.match(extractWikiText(append.content), /Saturdays too/);
  const replace = await buildWikiWrite({
    plan: { action: 'update', operation: 'replace', target_slug: 'markets', find_text: 'Fridays', replacement_text: 'Fridays and Saturdays', anchor_text: '', title: '', category: '' },
    pages: wiki.pages,
    wikiStore: wiki,
  });
  assert.match(extractWikiText(replace.content), /Fridays and Saturdays/);
  await assert.rejects(buildWikiWrite({
    plan: { action: 'create', title: 'Local Markets', target_slug: 'markets', append_text: 'x', category: '' },
    pages: [],
    wikiStore: wiki,
  }), /already exists/);
});

test('OpenAIProvider honors per-instance model, reasoning effort, and timeout', async () => {
  let body;
  const provider = new OpenAIProvider({
    apiKey: 'key',
    model: 'gpt-6-luna',
    reasoningEffort: 'medium',
    timeoutMs: 60_000,
    fetchImpl: async (_url, request) => {
      body = JSON.parse(request.body);
      return { ok: true, json: async () => ({ output: [{ type: 'message', content: [{ type: 'output_text', text: '{"contacts":[],"wiki_facts":[]}' }] }] }) };
    },
  });
  assert.deepEqual(await provider.extractGroupKnowledge({ groupName: 'G', messages: [] }), { contacts: [], wiki_facts: [] });
  assert.equal(body.model, 'gpt-6-luna');
  assert.deepEqual(body.reasoning, { effort: 'medium' });
  assert.equal(body.text.format.name, 'group_knowledge');
  assert.equal(body.text.format.strict, true);
});

test('DirectoryStore passes the digest source only when it is provided', async () => {
  const calls = [];
  const client = {
    rpc: async (name, params) => {
      calls.push({ name, params });
      return { data: [{ id: 'c1', created: true }], error: null };
    },
  };
  const directory = new DirectoryStore({ client });
  await directory.createOrGetContact({ name: 'A', phone: '+50688887777' }, {
    requesterWhatsapp: LISTENER, twilioMessageSid: 'digest:1', verificationMethod: 'group_digest',
  });
  await directory.createOrGetContact({ name: 'B', phone: '+50688887778' }, {
    requesterWhatsapp: LISTENER, twilioMessageSid: 'SM1',
  });
  assert.equal(calls[0].params.p_verification_method, 'group_digest');
  assert.equal('p_verification_method' in calls[1].params, false);
});

test('TwilioNotifier sends text and template messages through the REST API', async () => {
  const requests = [];
  const notifier = new TwilioNotifier({
    accountSid: 'AC123',
    authToken: 'token',
    from: 'whatsapp:+15550003333',
    fetchImpl: async (url, request) => {
      requests.push({ url, request });
      return { ok: true, text: async () => '{"sid":"SM1","status":"queued"}' };
    },
  });
  await notifier.send({ to: ADMIN, body: 'Hello' });
  await notifier.send({ to: ADMIN, contentSid: 'HX1', contentVariables: { 1: '2' } });
  const first = new URLSearchParams(requests[0].request.body);
  assert.equal(requests[0].url, 'https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json');
  assert.equal(first.get('To'), `whatsapp:${ADMIN}`);
  assert.equal(first.get('Body'), 'Hello');
  const second = new URLSearchParams(requests[1].request.body);
  assert.equal(second.get('ContentSid'), 'HX1');
  assert.equal(second.get('ContentVariables'), '{"1":"2"}');
  assert.equal(requests[0].request.headers.Authorization, `Basic ${Buffer.from('AC123:token').toString('base64')}`);
});

test('a manual run includes messages from moments ago and always replies', async () => {
  const fresh = message('F1', 'Carlos fixed our wiring, 8888-1234', { received_at: new Date(NOW.getTime() - 30_000).toISOString() });
  const { digest, store, notifier, ai } = createDigest({
    ai: fakeAi({ contacts: [], wiki_facts: [] }),
    storeOptions: { messages: [fresh] },
  });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  assert.equal(ai.calls.length, 1, 'a 30-second-old message is digested');
  assert.match(notifier.sent[0].body, /Read 1 new message/);
  assert.match(notifier.sent[0].body, /Nothing new for the directory or wiki/);
  assert.ok(store.runs[0].summary_sent_at);
});

test('a quiet scheduled run stays silent', async () => {
  const { digest, store, notifier } = createDigest({
    ai: fakeAi({ contacts: [], wiki_facts: [] }),
    storeOptions: { messages: [] },
  });
  await store.touchAdmin(ADMIN);
  await digest.runIfDue();
  assert.equal(notifier.sent.length, 0);
});

test('reply hints use the summary’s own item numbers', async () => {
  const { digest, store, notifier } = createDigest({ mode: 'shadow', ai: fakeAi({ contacts: [extraction.contacts[0]], wiki_facts: [] }) });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  const ref = store.items[0].ref;
  assert.match(notifier.sent.at(-1).body, new RegExp(`Reply “approve ${ref}” to publish it, or “skip ${ref}” to dismiss it\\.`));
  assert.doesNotMatch(notifier.sent.at(-1).body, /undo 12|approve 16/);
});

test('undecided items carry into later summaries and approve all', async () => {
  const { digest, store, notifier, directory } = createDigest({ mode: 'shadow', ai: fakeAi({ contacts: [extraction.contacts[0]], wiki_facts: [] }) });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  const [first] = store.items;
  await digest.run({ trigger: 'manual' });
  const second = notifier.sent.at(-1).body;
  assert.match(second, /Read 0 new messages/);
  assert.match(second, new RegExp(`Still waiting for your decision \\(from earlier digests\\):\\n#${first.ref} José — Plumbing`));
  assert.match(second, new RegExp(`Reply “approve ${first.ref}” to publish it`));

  await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'approve all' });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(store.items[0].status, 'applied');
  assert.equal(directory.contacts.length, 1);
});

test('a scheduled run that read messages reports even when nothing qualified', async () => {
  const { digest, store, notifier } = createDigest({ ai: fakeAi({ contacts: [], wiki_facts: [] }), storeOptions: { messages: digestMessages().filter((item) => item.contacts.length === 0) } });
  await store.touchAdmin(ADMIN);
  await digest.runIfDue();
  assert.equal(notifier.sent.length, 1);
  assert.match(notifier.sent[0].body, /Read 4 new messages/);
  assert.match(notifier.sent[0].body, /Nothing new for the directory or wiki/);
});

test('backfill windows cover whole local days', () => {
  assert.deepEqual(backfillWindow('2026-09-27', '2026-10-03', 'America/Costa_Rica'), {
    start: '2026-09-27T06:00:00.000Z', end: '2026-10-04T06:00:00.000Z', from: '2026-09-27', to: '2026-10-03',
  });
  assert.throws(() => backfillWindow('2026-10-03', '2026-09-27', 'America/Costa_Rica'), /must not be before/);
  assert.throws(() => backfillWindow('2026-01-01', '2026-06-01', 'America/Costa_Rica'), /at most 62 days/);
  assert.throws(() => backfillWindow('yesterday', '2026-06-01', 'America/Costa_Rica'), /Use dates like/);
});

const historical = () => [
  message('B1', 'Who can fix a car AC?', { sent_at: '2026-09-28T15:00:00Z', source: 'backfill' }),
  message('B11', 'Carlos, +506 8000 0101, best car AC repair', { sent_at: '2026-09-28T15:05:00Z', source: 'backfill', quoted_message_id: 'B1' }),
  message('B111', 'Outside the window', { sent_at: '2026-10-10T15:00:00Z', source: 'backfill' }),
];

const backfillExtraction = {
  contacts: [{ name: 'Carlos — Car AC Repair', phone: '+506 8000 0101', website: '', category: 'Mechanic', description: 'Car air-conditioning repair.', is_service_provider: true, confidence: 0.9, evidence_message_ids: ['m2'] }],
  wiki_facts: [],
};

test('the daily digest never processes imported history', async () => {
  const { digest, ai, store } = createDigest({ ai: fakeAi(backfillExtraction), storeOptions: { messages: historical() } });
  await digest.run({ trigger: 'manual' });
  assert.equal(ai.calls.length, 0);
  assert.equal(store.runs[0].stats.messages, 0);
});

test('backfill digests a sent-at window, and a rerun replaces undecided items', async () => {
  const { digest, store, notifier, ai } = createDigest({
    mode: 'shadow',
    ai: fakeAi(backfillExtraction),
    storeOptions: { messages: historical() },
  });
  await store.touchAdmin(ADMIN);
  await digest.backfill({ from: '2026-09-27', to: '2026-10-03' });
  assert.equal(ai.calls[0].messages.length, 2, 'only messages sent inside the window');
  assert.equal(store.groups[0].processed_through, null, 'the daily watermark is untouched');
  assert.equal(store.runs[0].window_start, '2026-09-27T06:00:00.000Z');
  assert.match(notifier.sent.at(-1).body, /^🌿 Machu backfill · Sun, Sep 27 – Sat, Oct 3/);
  assert.equal(store.items[0].status, 'proposed');

  await digest.backfill({ from: '2026-09-27', to: '2026-10-03' });
  assert.equal(store.items[0].status, 'superseded');
  assert.equal(store.items[1].status, 'proposed');
  const rerun = notifier.sent.at(-1).body;
  assert.match(rerun, /This rerun replaced 1 undecided item from the previous run of these dates/);
  assert.doesNotMatch(rerun, /Still waiting for your decision/, 'superseded items are not repeated');
});

test('admins start backfills by chatting with Machu', async () => {
  const { digest } = createDigest({ ai: fakeAi(backfillExtraction), storeOptions: { messages: historical() } });
  const bad = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'backfill 2026-10-03 2026-09-27' });
  assert.match(bad.messages[0].body, /must not be before/);
  const ok = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'backfill 2026-09-27 to 2026-10-03' });
  assert.match(ok.messages[0].body, /Backfilling 2026-09-27 to 2026-10-03/);
  await digest.activeRun;
});

test('a backfill can be limited to some groups, and reruns only replace that scope', async () => {
  const OTHER = '120363000000000002@g.us';
  const { digest, store, ai } = createDigest({
    mode: 'shadow',
    ai: fakeAi(backfillExtraction),
    storeOptions: {
      groups: [
        { jid: GROUP, ref: 1, name: 'San Mateo Neighbors', enabled: true, processed_through: null },
        { jid: OTHER, ref: 2, name: 'New Group', enabled: true, processed_through: null },
      ],
      messages: [...historical(), ...historical().map((item) => ({ ...item, group_jid: OTHER, message_id: `X${item.message_id}` }))],
    },
  });
  await digest.backfill({ from: '2026-09-27', to: '2026-10-03' });
  assert.equal(ai.calls.length, 2, 'the full backfill reads both groups');
  const fullRunItems = store.items.filter((item) => item.status === 'proposed').length;

  const reply = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'backfill 2026-09-27 2026-10-03 group 2' });
  assert.match(reply.messages[0].body, /Backfilling 2026-09-27 to 2026-10-03 for group #2/);
  await digest.activeRun;
  assert.equal(ai.calls.length, 3, 'the limited backfill reads only group 2');
  assert.equal(ai.calls.at(-1).groupName, 'New Group');
  assert.deepEqual(store.runs.at(-1).stats.onlyGroups, [2]);
  assert.equal(store.items.filter((item) => item.status === 'superseded').length, 0, 'a different scope replaces nothing');
  assert.ok(store.items.filter((item) => item.status === 'proposed').length > fullRunItems);

  await digest.backfill({ from: '2026-09-27', to: '2026-10-03', groups: [2] });
  assert.equal(ai.calls.at(-1).groupName, 'New Group');
  assert.ok(store.items.some((item) => item.status === 'superseded'), 'the same scope is replaced on rerun');

  const disabled = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'backfill 2026-09-27 2026-10-03 group 7' });
  assert.match(disabled.messages[0].body, /#7 isn’t enabled/);
});

const selfPromotion = (overrides = {}) => ({
  name: 'Daniel Ejemplo — Bodywork', phone: '', website: '', category: 'Healer', description: 'Bodywork sessions.',
  is_service_provider: true, offered_by_poster: true, confidence: 0.9, evidence_message_ids: ['m1'], ...overrides,
});

test('self-promotion uses the poster’s own WhatsApp number', async () => {
  const { digest, store, notifier } = createDigest({
    mode: 'shadow',
    ai: fakeAi({ contacts: [selfPromotion()], wiki_facts: [] }),
    storeOptions: { messages: [message('K1', 'I offer bodywork sessions, DM me', { sender_phone: '+50670001234' })] },
  });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  const [item] = store.items;
  assert.equal(item.status, 'proposed');
  assert.equal(item.payload.phone, '+50670001234');
  assert.equal(item.payload.phoneSource, 'poster');
  assert.match(notifier.sent.at(-1).body, /Daniel Ejemplo — Bodywork — wellness · \+50670001234 \(poster’s WhatsApp\)/);
});

test('the poster’s number is never used for recommendations or mixed evidence', async () => {
  const messages = [
    message('R1', 'Daniel does great bodywork', { sender_phone: '+50670001111' }),
    message('R11', 'Yes, he is great', { sender_phone: '+50670002222' }),
  ];
  for (const [candidate, label] of [
    [selfPromotion({ offered_by_poster: false }), 'recommendation'],
    [selfPromotion({ evidence_message_ids: ['m1', 'm2'] }), 'two posters'],
  ]) {
    const { digest, store } = createDigest({ ai: fakeAi({ contacts: [candidate], wiki_facts: [] }), storeOptions: { messages } });
    await digest.run({ trigger: 'manual' });
    assert.equal(store.items[0].reason, 'No phone number in the messages', label);
  }
});

test('a reply recommending a quoted contact card lists that person', async () => {
  const card = { name: 'Ramon Prueba Arquitecto DEMO', vcard: 'BEGIN:VCARD\nFN:Ramon Prueba Arquitecto DEMO\nTEL:+506 8811 2233\nEND:VCARD', quoted: true };
  const reply = message('L1', 'By far the best architect in the Valley. Reach out to Ramon.', { contacts: [card], quoted_message_id: 'CARD1' });
  const ai = fakeAi({
    contacts: [{ name: 'Ramon Prueba — Architect (DEMO)', phone: '', website: '', category: 'Construction', description: 'Architect and builder recommended for quality work in Alegría.', is_service_provider: true, offered_by_poster: false, confidence: 0.92, evidence_message_ids: ['m1'] }],
    wiki_facts: [],
  });
  const { digest, store } = createDigest({ mode: 'shadow', ai, storeOptions: { messages: [reply] } });
  await digest.run({ trigger: 'manual' });
  assert.deepEqual(ai.calls[0].messages[0].contacts, [{ name: 'Ramon Prueba Arquitecto DEMO', phone: '+50688112233', from_quoted_message: true }]);
  assert.equal(store.items[0].status, 'proposed');
  assert.equal(store.items[0].payload.phone, '+50688112233');
  assert.equal(store.items[0].payload.phoneSource, 'contact card');
});

test('approve all but publishes everything except the listed items', async () => {
  const { digest, store, notifier, directory } = createDigest({ mode: 'shadow' });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  const pending = store.items.filter((item) => ['proposed', 'needs_review'].includes(item.status));
  assert.ok(pending.length >= 3);
  assert.match(notifier.sent.at(-1).body, /“approve all but \d+ \d+” to hold some back/);
  const [held, ...rest] = pending.map((item) => ({ ...item }));

  const reply = await digest.handleAdminMessage({ senderPhone: ADMIN, body: `approve all except #${held.ref}` });
  assert.match(reply.messages[0].body, new RegExp(`Publishing everything waiting except #${held.ref}`));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(store.items.find((item) => item.id === held.id).status, held.status, 'the held item still waits');
  for (const item of rest) assert.ok(['applied', 'skipped', 'failed'].includes(store.items.find((row) => row.id === item.id).status));
  assert.ok(directory.contacts.length >= 1);
  assert.match(notifier.sent.at(-1).body, new RegExp(`Still waiting: #${held.ref}\\. Reply “skip all” to dismiss it\\.`));

  const skipped = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'skip all' });
  assert.match(skipped.messages[0].body, new RegExp(`Skipped #${held.ref}`));
});

test('skip all but dismisses everything except the listed items', async () => {
  const { digest, store } = createDigest({ mode: 'shadow' });
  await digest.run({ trigger: 'manual' });
  const pending = store.items.filter((item) => ['proposed', 'needs_review'].includes(item.status));
  const [keepA, keepB] = pending;
  const reply = await digest.handleAdminMessage({ senderPhone: ADMIN, body: `skip all but ${keepA.ref}, and ${keepB.ref}` });
  assert.match(reply.messages[0].body, /Still waiting: #\d+, #\d+\. Reply “approve all” to publish them\./);
  assert.deepEqual(
    store.items.filter((item) => ['proposed', 'needs_review'].includes(item.status)).map((item) => item.ref).sort(),
    [keepA.ref, keepB.ref].sort(),
  );
});

test('items an administrator skipped are not proposed again', async () => {
  const fact = extraction.wiki_facts[0];
  const ai = fakeAi({ contacts: [extraction.contacts[0]], wiki_facts: [fact] });
  const { digest, store } = createDigest({ mode: 'shadow', ai });
  await digest.run({ trigger: 'manual' });
  const firstContact = store.items.find((item) => item.kind === 'contact');
  const firstFact = store.items.find((item) => item.kind === 'wiki');
  await digest.handleAdminMessage({ senderPhone: ADMIN, body: `skip ${firstContact.ref} ${firstFact.ref}` });

  ai.extractGroupKnowledge = async () => ({
    contacts: [extraction.contacts[0]],
    wiki_facts: [{ ...fact, statement: 'The Orotina feria is also held on Saturdays now.' }],
  });
  await digest.backfill({ from: '2026-10-03', to: '2026-10-03' });
  const second = store.items.filter((item) => item.run_id === store.runs.at(-1).id);
  assert.equal(second.find((item) => item.kind === 'contact').reason, `You skipped this before (#${firstContact.ref})`);
  assert.equal(second.find((item) => item.kind === 'wiki').reason, `You skipped this before (#${firstFact.ref})`);
  assert.ok(statementSimilarity('Market moved to Saturdays', 'The bank opens at nine') < 0.6);
});

test('approving a new wiki page publishes the change shown in the summary', async () => {
  const createPlan = {
    action: 'create', operation: 'create', target_slug: 'golf-courses', title: 'Golf Courses Near San Mateo', category: 'Leisure',
    subject_name: '', proposed_fact: '', anchor_text: '', find_text: '', replacement_text: '',
    append_text: 'Three golf courses are within an hour of San Mateo.', change_summary: 'Create a golf courses page',
    needs_clarification: false, clarification_question: '',
  };
  const ai = fakeAi({ contacts: [], wiki_facts: [{ ...extraction.wiki_facts[0], statement: 'Three golf courses are within an hour.' }] }, createPlan);
  const wiki = new MemoryWiki([]);
  const { digest, store } = createDigest({ mode: 'shadow', ai, wiki });
  await digest.run({ trigger: 'manual' });
  const [item] = store.items;
  assert.equal(item.status, 'needs_review');
  ai.planWikiChange = async () => ({ ...createPlan, append_text: '', replacement_text: '' });
  await digest.handleAdminMessage({ senderPhone: ADMIN, body: `approve ${item.ref}` });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(store.items[0].status, 'applied');
  assert.equal(wiki.changes[0].actionType, 'wiki_create');
  assert.match(extractWikiText(wiki.changes[0].content), /Three golf courses/);
});

test('a skip only carries over for the same provider and the same kind of change', async () => {
  const directory = new MemoryDirectory([{ id: 'existing', title: 'DemoTour', subtitle: 'Tours', category: 'Service', phone_number: '+50688887777' }]);
  const categoryChange = { ...extraction.contacts[0], name: 'DemoTour', category: 'Construction' };
  const ai = fakeAi({ contacts: [categoryChange], wiki_facts: [] });
  const { digest, store } = createDigest({ mode: 'shadow', ai, directory });
  await digest.run({ trigger: 'manual' });
  const [proposedChange] = store.items;
  assert.equal(proposedChange.action, 'contact_enrich');
  assert.deepEqual(proposedChange.payload.changes, { category: 'Construction' });
  await digest.handleAdminMessage({ senderPhone: ADMIN, body: `skip ${proposedChange.ref}` });

  ai.extractGroupKnowledge = async () => ({ contacts: [categoryChange, { ...categoryChange, name: 'Khaya Vegan Foods', phone: '8888-7777' }], wiki_facts: [] });
  await digest.backfill({ from: '2026-10-03', to: '2026-10-03' });
  const latest = store.items.filter((item) => item.run_id === store.runs.at(-1).id);
  assert.equal(latest[0].reason, `You skipped this before (#${proposedChange.ref})`, 'the same change stays dismissed');

  directory.contacts.length = 0;
  ai.extractGroupKnowledge = async () => ({ contacts: [{ ...categoryChange, name: 'Khaya Vegan Foods' }], wiki_facts: [] });
  await digest.backfill({ from: '2026-10-02', to: '2026-10-03' });
  const other = store.items.filter((item) => item.run_id === store.runs.at(-1).id)[0];
  assert.equal(other.status, 'proposed', 'a different business from the same poster is still proposed');
});

test('short business names already listed under another number are not duplicated', async () => {
  const directory = new MemoryDirectory([{ id: 'd1', title: 'DeliDemo', subtitle: 'Living foods', category: 'Groceries', phone_number: '+50680000102' }]);
  const ai = fakeAi({ contacts: [{ ...extraction.contacts[0], name: 'DeliDemo' }], wiki_facts: [] });
  const { digest, store } = createDigest({ mode: 'shadow', ai, directory });
  await digest.run({ trigger: 'manual' });
  assert.equal(store.items[0].status, 'skipped');
  assert.equal(store.items[0].reason, 'Possibly already listed as DeliDemo');
});

const vcardMessage = (id, name, phone, extra = {}) => message(id, '', {
  contacts: [{ name, vcard: `BEGIN:VCARD\nFN:${name}\nTEL:${phone}\nEND:VCARD` }], ...extra,
});
const provider = (name, phone, id, overrides = {}) => ({
  name, phone, website: '', category: 'Construction', description: 'Air-conditioning technician.',
  is_service_provider: true, offered_by_poster: false, confidence: 0.85, evidence_message_ids: [id], ...overrides,
});
const airConditioningChat = () => [
  message('AC1', 'Hello, do you have good experience with AC technician?'),
  vcardMessage('AC11', 'Aire', '+506 8000 0106', { quoted_message_id: 'AC1' }),
  vcardMessage('AC111', 'Pedro Aire Acondcionado', '+506 8000 0105'),
];

test('a contact card the model passed over gets a second look', async () => {
  const ai = fakeAi(null);
  ai.extractGroupKnowledge = async function extract(input) {
    this.calls.push(input);
    return input.missedCards
      ? { contacts: [provider('Pedro — Air Conditioning', '+506 8000 0105', 'm3'), provider('Aire again', '+506 8000 0106', 'm2')], wiki_facts: [] }
      : { contacts: [provider('Aire — Air Conditioning Technician', '+506 8000 0106', 'm2')], wiki_facts: [] };
  };
  const { digest, store } = createDigest({ mode: 'shadow', ai, storeOptions: { messages: airConditioningChat() } });
  await digest.run({ trigger: 'manual' });
  assert.deepEqual(ai.calls[1].missedCards, [{ message_id: 'm3', name: 'Pedro Aire Acondcionado', phone: '+50680000105' }]);
  assert.deepEqual(store.items.map((item) => [item.payload.phone, item.status]), [['+50680000106', 'proposed'], ['+50680000105', 'proposed']]);
});

test('a contact card nobody can explain is named in the summary, and listed ones cost no extra call', async () => {
  const ai = fakeAi({ contacts: [], wiki_facts: [] });
  const directory = new MemoryDirectory([{ id: 'c1', title: 'Aire', subtitle: 'AC', category: 'Construction', phone_number: '+50680000106' }]);
  const { digest, store, notifier } = createDigest({ mode: 'shadow', ai, directory, storeOptions: { messages: airConditioningChat() } });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  assert.deepEqual(ai.calls[1].missedCards.map((card) => card.phone), ['+50680000105']);
  assert.equal(store.items.length, 1);
  assert.match(notifier.sent.at(-1).body, /Contact cards I couldn’t place: Pedro Aire Acondcionado \(\+50680000105\)/);
});

test('internal sender labels never become provider names', async () => {
  assert.equal(providerName('Member ab18c0 — Natural Deworming Products'), 'Natural Deworming Products');
  assert.equal(providerName('Yoga with member ab18c0'), 'Yoga with');
  assert.equal(providerName('Member ab18c0'), '');
  assert.equal(providerName('Member Services CR'), 'Member Services CR');
});

const emptyPlan = {
  subject_name: '', proposed_fact: '', anchor_text: '', find_text: '', replacement_text: '', append_text: '',
  edits: [], change_summary: '', needs_clarification: false, clarification_question: '',
};

test('buildWikiWrite applies block edits and fills in text a plan left out', async () => {
  const wiki = new MemoryWiki([marketPage()]);
  const build = (plan) => buildWikiWrite({
    plan: { ...emptyPlan, ...plan }, pages: wiki.pages, wikiStore: wiki, statement: 'The market is on Saturdays.', topic: 'Alegría Market',
  });
  const update = { action: 'update', target_slug: 'markets' };
  const edited = await build({ ...update, operation: 'edit', edits: [{ action: 'insert_after', index: 0, type: 'bulletListItem', text: 'Alegría: first Saturday' }] });
  assert.match(extractWikiText(edited.content), /Fridays[\s\S]*Alegría: first Saturday/);
  await assert.rejects(build({ ...update, operation: 'edit', edits: [{ action: 'replace', index: 0, type: 'paragraph', text: 'The Orotina feria runs on Fridays.' }] }), (error) => error.unchanged);
  await assert.rejects(build({ ...update, operation: 'edit' }), /incomplete/);
  assert.match(extractWikiText((await build({ ...update, operation: 'append' })).content), /on Saturdays/);

  const create = { action: 'create', operation: 'create', target_slug: '', title: '' };
  const fromFact = await build(create);
  assert.equal(fromFact.title, 'Alegría Market');
  assert.equal(extractWikiText(fromFact.content), 'The market is on Saturdays.');
  const fromEdits = await build({ ...create, edits: [
    { action: 'insert_after', index: 0, type: 'heading', text: 'When' }, { action: 'insert_after', index: 1, type: 'paragraph', text: 'Saturdays' },
  ] });
  assert.equal(extractWikiText(fromEdits.content).replace(/\s+/g, ' '), 'When Saturdays');
});

test('group chat never rewrites existing wiki wording without review', async () => {
  const plan = {
    ...emptyPlan, action: 'update', operation: 'edit', target_slug: 'markets', title: 'Local Markets', category: 'Food',
    edits: [{ action: 'replace', index: 0, type: 'paragraph', text: 'The Orotina feria runs on Fridays and Saturdays.' }],
  };
  const { digest, store, wiki } = createDigest({ ai: fakeAi({ contacts: [], wiki_facts: [extraction.wiki_facts[0]] }, plan) });
  await digest.run({ trigger: 'manual' });
  const item = store.items.find((candidate) => candidate.kind === 'wiki');
  assert.equal(item.status, 'needs_review');
  assert.equal(wiki.changes.length, 0);
  await digest.approveItems([item.ref], ADMIN);
  assert.match(wiki.pages[0].plainText, /Fridays and Saturdays/);
});

test('a wiki fact that could not be saved is reported and can be retried', async () => {
  const ai = fakeAi({ contacts: [], wiki_facts: [extraction.wiki_facts[0]] }, { ...emptyPlan, action: 'update', operation: 'edit', target_slug: 'markets', title: 'Local Markets', category: 'Food' });
  const { digest, store, notifier } = createDigest({ mode: 'shadow', ai, storeOptions: { messages: [message('W1', 'x'), message('W11', 'x'), message('W111', 'x'), message('W1111', 'The feria is on Saturdays')] } });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  assert.equal(store.items[0].status, 'failed');
  assert.equal(store.items[0].payload.failedPlan.operation, 'edit');
  assert.match(notifier.sent.at(-1).body, /Couldn’t save[\s\S]*#1 Orotina feria — The wiki change was incomplete/);

  ai.planWikiChange = fakeAi(null).planWikiChange;
  const reply = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'retry 1' });
  assert.match(reply.messages[0].body, /Trying #1 again/);
  await digest.activeRun;
  assert.deepEqual([store.items[0].status, store.items[0].reason], ['superseded', 'Retried as #2']);
  assert.equal(store.items[1].status, 'proposed');
  assert.equal(store.items[1].run_id, 'run-2');
  assert.match(notifier.sent.at(-1).body, /Tried again to save 1 wiki fact from/);

  await digest.skipItems([2], ADMIN);
  const refused = await digest.handleAdminMessage({ senderPhone: ADMIN, body: 'retry 2' });
  assert.match(refused.messages[0].body, /nothing to retry/);
});

test('a number listed under an unrelated name and trade is reported, not merged', async () => {
  const beto = { id: 'c1', title: 'Beto', subtitle: '', category: 'Taxi', phone_number: '+50680000105' };
  assert.equal(isNumberConflict(beto, { name: 'Pedro — Air Conditioning', category: 'Construction' }), true);
  assert.equal(isNumberConflict(beto, { name: 'Beto — Handyman', category: 'Construction' }), false);
  assert.equal(isNumberConflict(beto, { name: 'Airport Rides', category: 'Taxi' }), false);
  assert.equal(isNumberConflict({ ...beto, category: 'Service' }, { name: 'Pedro', category: 'Construction' }), false);

  const { digest, store, directory, notifier } = createDigest({
    directory: new MemoryDirectory([beto]),
    ai: fakeAi({ contacts: [provider('Pedro — Air Conditioning', '+506 8000 0105', 'm1')], wiki_facts: [] }),
    storeOptions: { messages: [vcardMessage('AC1', 'Pedro Aire Acondcionado', '+506 8000 0105')] },
  });
  await store.touchAdmin(ADMIN);
  await digest.run({ trigger: 'manual' });
  assert.equal(directory.writes.length, 0, 'the taxi listing does not gain an air-conditioning description');
  assert.match(notifier.sent.at(-1).body, /listed under another name:\n#1 Pedro — Air Conditioning — home & repairs · \+50680000105 is listed as Beto \(taxis & drivers\)/);
});

test('“already in the wiki” is believed only when the page contains the quoted text', async () => {
  const none = (quote) => ({ ...emptyPlan, action: 'none', operation: 'none', target_slug: '', title: '', category: '', find_text: quote });
  const add = await fakeAi(null).planWikiChange();
  const run = async (plans) => {
    const ai = fakeAi({ contacts: [], wiki_facts: [extraction.wiki_facts[0]] });
    const asked = [];
    ai.planWikiChange = async (input) => { asked.push(input); return plans[asked.length - 1]; };
    const { digest, store } = createDigest({ mode: 'shadow', ai });
    await digest.run({ trigger: 'manual' });
    return { asked, item: store.items.find((item) => item.kind === 'wiki') };
  };
  const real = await run([none('The Orotina feria runs on Fridays.')]);
  assert.deepEqual([real.asked.length, real.item.status, real.item.payload.foundText], [1, 'skipped', 'The Orotina feria runs on Fridays.']);
  const corrected = await run([none('The feria runs on Saturdays.'), add]);
  assert.match(corrected.asked[1].context.correction, /no supplied page says so/);
  assert.equal(corrected.item.status, 'proposed');
  const stubborn = await run([none(''), none('')]);
  assert.deepEqual([stubborn.item.status, stubborn.item.reason], ['failed', 'I couldn’t find the right place for it in the wiki']);
});

test('approve all publishes several edits to one page exactly as shown', async () => {
  const page = {
    ...marketPage(),
    content: applyWikiBlockEdits('[]', ['Orotina feria on Fridays', 'Macrobiótica in Atenas', 'Bakery'].map((text) => ({ action: 'insert_after', index: -1, type: 'bulletListItem', text }))),
  };
  page.plainText = extractWikiText(page.content);
  const plan = (edit) => ({ ...emptyPlan, action: 'update', operation: 'edit', target_slug: 'markets', title: 'Local Markets', category: 'Food', change_summary: edit.text, edits: [edit] });
  const plans = [
    plan({ action: 'insert_after', index: -1, type: 'bulletListItem', text: 'New first line' }),
    plan({ action: 'insert_after', index: 1, type: 'bulletListItem', text: 'Macrobiótica inside the market' }),
    plan({ action: 'replace', index: 2, type: 'bulletListItem', text: 'Bakery, open daily' }),
    plan({ action: 'replace', index: 2, type: 'bulletListItem', text: 'Bakery in Orotina' }),
  ];
  const ai = fakeAi({ contacts: [], wiki_facts: ['feria first', 'agar agar shop', 'bakery hours daily', 'bakery place town'].map((statement) => ({ ...extraction.wiki_facts[0], statement })) });
  let calls = 0;
  ai.planWikiChange = async () => plans[calls++]
    ?? plan({ action: 'replace', index: 4, type: 'bulletListItem', text: 'Bakery in Orotina, open daily' });
  const wiki = new MemoryWiki([page]);
  const { digest, store } = createDigest({
    mode: 'shadow', ai, wiki, storeOptions: { messages: digestMessages().map((item) => ({ ...item, contacts: [] })) },
  });
  await digest.run({ trigger: 'manual' });
  assert.equal(calls, 4);

  const lines = await digest.approveItems('all', ADMIN);
  assert.equal(calls, 5, 'only the edit whose line was reworded is planned again');
  assert.deepEqual(store.items.map((item) => item.status), ['applied', 'applied', 'applied', 'needs_review']);
  assert.deepEqual(wikiBlocksForPlanning(wiki.pages[0].content).map((block) => block.text), [
    'New first line', 'Orotina feria on Fridays', 'Macrobiótica in Atenas', 'Macrobiótica inside the market', 'Bakery, open daily',
  ]);
  assert.match(lines[3], /not published yet[\s\S]*Bakery in Orotina, open daily[\s\S]*approve 4/);
  assert.ok(wiki.changes.every((change) => !('anchors' in change)));

  await digest.approveItems([4], ADMIN);
  assert.equal(store.items[3].status, 'applied');
  assert.match(wiki.pages[0].plainText, /Bakery in Orotina, open daily/);
});

test('rebaseWikiEdits refuses targets it cannot identify', () => {
  const content = (texts) => applyWikiBlockEdits('[]', texts.map((text) => ({ action: 'insert_after', index: -1, type: 'paragraph', text })));
  const edits = [{ action: 'replace', index: 1, type: 'paragraph', text: 'x' }];
  const anchors = wikiEditAnchors(content(['A', 'Same', 'B']), edits);
  assert.equal(rebaseWikiEdits(content(['New', 'A', 'Same', 'B', 'Same']), edits, anchors)[0].index, 2);
  assert.equal(rebaseWikiEdits(content(['A', 'Changed', 'B']), edits, anchors), null);
  assert.equal(rebaseWikiEdits(content(['A', 'Same', 'A', 'Same']), edits, anchors), null);
  assert.equal(rebaseWikiEdits(content(['A', 'Same']), edits, undefined), null);
});
