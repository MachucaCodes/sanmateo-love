import assert from 'node:assert/strict';
import test from 'node:test';
import { CommunityVerificationService } from '../community-verification.mjs';
import { SiteSuggestions } from '../site-suggestions.mjs';

const ADMIN = '+15555550199';
const SENDER = '+50680000108';
const NOW = new Date('2026-12-25T12:00:00Z');
const TEMPLATE = 'HX0123456789abcdef0123456789abcdef';

const setup = ({ lastInbound = null, templateSid = '', messages = ['Fix the map'], adminPhone = ADMIN } = {}) => {
  const rows = messages.map((message, index) => ({
    id: `s${index}`, message, requester_whatsapp: SENDER, previewed_at: null, delivered_at: null,
  }));
  const state = { lastInbound };
  const sent = [];
  const notifier = { send: async (message) => { sent.push(message); } };
  const suggestions = new SiteSuggestions({
    store: {
      listUndelivered: async () => rows.filter((row) => !row.delivered_at).map((row) => ({ ...row })),
      listRecent: async (limit) => rows.slice(-limit),
      mark: async (id, column) => { rows.find((row) => row.id === id)[column] = NOW; },
    },
    activity: {
      getAdminLastInbound: async () => state.lastInbound,
      touchAdmin: async () => { state.lastInbound = NOW; },
    },
    notifier,
    adminPhone,
    templateSid,
    now: () => NOW,
  });
  return { suggestions, rows, sent, notifier };
};

test('sends the full suggestion and its verified number inside the WhatsApp window', async () => {
  const { suggestions, sent } = setup({ lastInbound: new Date(NOW - 60_000), templateSid: TEMPLATE });
  // Overlapping deliveries must not send twice.
  await Promise.all([suggestions.deliverPending(), suggestions.deliverPending()]);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].to, ADMIN);
  assert.match(sent[0].body, /\+50680000108[\s\S]*Fix the map/);
});

test('uses the template outside the window and keeps long text for the next message', async () => {
  const long = `First line\nSecond ${'x'.repeat(1300)}`;
  const { suggestions, rows, sent } = setup({
    lastInbound: new Date(NOW - 25 * 60 * 60 * 1000), templateSid: TEMPLATE, messages: ['Fix\nthe map', long],
  });
  await suggestions.deliverPending();
  await suggestions.deliverPending();
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[0].contentVariables, { 1: SENDER, 2: 'Fix the map' });
  assert.equal(sent[1].contentVariables[2].length, 800);
  assert.doesNotMatch(sent[1].contentVariables[2], /\n/);
  assert.ok(rows[0].delivered_at);
  assert.equal(rows[1].delivered_at, null);

  assert.deepEqual(await suggestions.handleAdminMessage({ senderPhone: ADMIN, body: 'Suggestions' }), []);
  assert.equal(sent.length, 3);
  assert.ok(sent[2].body.endsWith(long));
  assert.ok(sent[2].body.length <= 1600);
});

test('without a template, holds suggestions until the administrator writes', async () => {
  const { suggestions, sent } = setup();
  assert.equal(await suggestions.deliverPending(), 0);
  assert.equal(sent.length, 0);
  assert.equal(await suggestions.handleAdminMessage({ senderPhone: ADMIN.slice(1), body: 'who does massages?' }), null);
  await suggestions.queue;
  assert.equal(sent.length, 1);
  const recent = await suggestions.handleAdminMessage({ senderPhone: ADMIN, body: 'suggestions' });
  assert.match(recent[0].body, /Fix the map/);
});

test('a failed send is retried', async () => {
  const { suggestions, sent, notifier } = setup({ lastInbound: NOW });
  const { send } = notifier;
  notifier.send = async () => { throw new Error('Twilio is down'); };
  await assert.rejects(suggestions.deliverPending());
  notifier.send = send;
  assert.equal(await suggestions.deliverPending(), 1);
  assert.equal(sent.length, 1);
});

test('never treats other senders, or anyone when unconfigured, as the administrator', async () => {
  const { suggestions, sent } = setup();
  assert.equal(await suggestions.handleAdminMessage({ senderPhone: SENDER, body: 'suggestions' }), null);
  const unset = setup({ adminPhone: undefined });
  assert.equal(await unset.suggestions.handleAdminMessage({ senderPhone: '', body: 'suggestions' }), null);
  assert.equal(await unset.suggestions.deliverPending(), 0);
  assert.equal(sent.length + unset.sent.length, 0);
});

const service = ({ status, onSiteSuggestion, rpcResult = { data: 'suggestion-id', error: null } }) => {
  const action = {
    id: '7a279684-13b7-4df4-b0e0-ac68d41cd656',
    action_type: 'site_suggestion',
    status,
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  };
  const chain = { select: () => chain, eq: () => chain, maybeSingle: async () => ({ data: action, error: null }) };
  const rpcCalls = [];
  return {
    rpcCalls,
    check: () => new CommunityVerificationService({
      supabase: { from: () => chain, rpc: async (...args) => { rpcCalls.push(args); return rpcResult; } },
      signingSecret: 'test',
      whatsappFrom: '+15555550100',
      onSiteSuggestion,
    }).check({ actionId: action.id, actionToken: 'a'.repeat(43) }),
  };
};

test('saves a verified suggestion, and a delivery failure does not fail the request', async () => {
  for (const status of ['verified', 'completed']) {
    const { check, rpcCalls } = service({ status, onSiteSuggestion: async () => { throw new Error('Twilio is down'); } });
    assert.deepEqual(await check(), { status: 'approved', actionType: 'site_suggestion' });
    assert.equal(rpcCalls[0][0], 'complete_verified_site_suggestion');
  }
});

test('refuses an unverified suggestion and does not notify when saving fails', async () => {
  let notified = 0;
  const onSiteSuggestion = async () => { notified += 1; };
  const pending = service({ status: 'pending', onSiteSuggestion });
  await assert.rejects(pending.check(), (error) => error.status === 409);
  assert.equal(pending.rpcCalls.length, 0);
  const failing = service({ status: 'verified', onSiteSuggestion, rpcResult: { data: null, error: { message: 'no' } } });
  await assert.rejects(failing.check(), (error) => error.status === 500);
  assert.equal(notified, 0);
});

test('requires suggestion text within the limit', async () => {
  const verification = new CommunityVerificationService({
    supabase: {}, signingSecret: 'test', whatsappFrom: '+15555550100',
  });
  for (const message of ['  ', undefined, 'x'.repeat(1401), 5]) {
    await assert.rejects(
      verification.start({ actionType: 'site_suggestion', payload: { message } }),
      (error) => error.status === 400,
    );
  }
});
