import { normalizePhone } from './domain.mjs';

// WhatsApp allows free-form messages for 24 hours after the administrator last
// wrote to Machu; outside that window only approved templates are delivered.
const ADMIN_WINDOW_MS = 23 * 60 * 60 * 1000;
const PREVIEW_LIMIT = 800;
const COLUMNS = 'id,message,requester_whatsapp,created_at,previewed_at';

const storeError = (operation, error) => new Error(`Unable to ${operation}: ${error.message}`);

export class SiteSuggestionStore {
  constructor({ client }) {
    this.client = client;
  }

  async listUndelivered() {
    const { data, error } = await this.client
      .from('site_suggestions')
      .select(COLUMNS)
      .is('delivered_at', null)
      .order('created_at', { ascending: true })
      .limit(20);
    if (error) throw storeError('load undelivered suggestions', error);
    return data ?? [];
  }

  async listRecent(limit) {
    const { data, error } = await this.client
      .from('site_suggestions')
      .select(COLUMNS)
      .order('created_at', { ascending: false })
      .limit(limit);
    if (error) throw storeError('load recent suggestions', error);
    return (data ?? []).reverse();
  }

  async mark(id, column) {
    const { error } = await this.client
      .from('site_suggestions')
      .update({ [column]: new Date().toISOString() })
      .eq('id', id);
    if (error) throw storeError('record suggestion delivery', error);
  }
}

const fullMessage = (suggestion) => [
  '💡 New site suggestion',
  `From: ${suggestion.requester_whatsapp}`,
  '',
  suggestion.message,
].join('\n');

// Forwards suggestions from /suggest to the administrator's WhatsApp. They are
// already saved in the database, so anything that can't be sent now is retried.
export class SiteSuggestions {
  constructor({ store, activity, notifier, adminPhone, templateSid = '', now = () => new Date() }) {
    this.store = store;
    this.activity = activity;
    this.notifier = notifier;
    this.adminPhone = normalizePhone(adminPhone, '');
    this.templateSid = templateSid;
    this.now = now;
    this.queue = Promise.resolve();
  }

  isAdmin(phone) {
    return Boolean(this.adminPhone) && normalizePhone(phone, '') === this.adminPhone;
  }

  // One delivery at a time, so a new suggestion and the retry timer can't both
  // send the same one. Resolves to the number of suggestions sent in full.
  deliverPending() {
    const delivery = this.queue.then(() => this.sendPending());
    this.queue = delivery.catch(() => {});
    return delivery;
  }

  async sendPending() {
    if (!this.adminPhone) return 0;
    const pending = await this.store.listUndelivered();
    if (pending.length === 0) return 0;

    const lastInbound = await this.activity.getAdminLastInbound(this.adminPhone);
    const windowOpen = Boolean(lastInbound)
      && this.now().getTime() - lastInbound.getTime() < ADMIN_WINDOW_MS;
    let delivered = 0;
    for (const suggestion of pending) {
      if (windowOpen) {
        await this.notifier.send({ to: this.adminPhone, body: fullMessage(suggestion) });
        await this.store.mark(suggestion.id, 'delivered_at');
        delivered += 1;
      } else if (this.templateSid && !suggestion.previewed_at) {
        // Template variables can't contain line breaks.
        const text = suggestion.message.replace(/\s+/g, ' ').trim();
        const fits = text.length <= PREVIEW_LIMIT;
        await this.notifier.send({
          to: this.adminPhone,
          contentSid: this.templateSid,
          contentVariables: {
            1: suggestion.requester_whatsapp,
            2: fits ? text : `${text.slice(0, PREVIEW_LIMIT - 1)}…`,
          },
        });
        await this.store.mark(suggestion.id, fits ? 'delivered_at' : 'previewed_at');
        if (fits) delivered += 1;
      }
    }
    return delivered;
  }

  // Call for every message the administrator sends Machu: it opens the 24-hour
  // window. Returns replies for the "suggestions" command, otherwise null.
  async handleAdminMessage({ senderPhone, body }) {
    if (!this.isAdmin(senderPhone)) return null;
    await this.activity.touchAdmin(this.adminPhone);
    if (String(body ?? '').trim().toLowerCase() !== 'suggestions') {
      this.deliverPending().catch((error) => console.error('Suggestion delivery failed:', error));
      return null;
    }
    if (await this.deliverPending() > 0) return [];
    const recent = await this.store.listRecent(5);
    return recent.length > 0
      ? recent.map((suggestion) => ({ body: fullMessage(suggestion).replace('New site', 'Site') }))
      : [{ body: 'No site suggestions yet 🌱' }];
  }
}
