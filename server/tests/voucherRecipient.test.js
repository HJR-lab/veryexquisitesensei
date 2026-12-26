'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { parseVoucherReply, processVoucherReply, runVoucherReplySweep } = require('../utils/voucherRecipient');

// Sarah's real reply shape (order #2854): recipient in the body and in Cc,
// Outlook footer, then the quoted original.
const SARAH_BODY = `It is for Joanne joanneodilia@outlook.com
I have cc her

Get Outlook for iOS
________________________________
From: VES Studio <info@ves.sg>
Sent: Wednesday, 23 December 2026 05:03:00
To: sthl@live.com <sthl@live.com>
Subject: VES — Your Gift Voucher Purchase

Is this voucher for yourself or someone else?
If for someone else, please provide their name and email address`;

test('reads recipient name and email from a reply, ignoring the quoted original', () => {
  const r = parseVoucherReply({ fromEmail: 'sthl@live.com', ccEmails: ['joanneodilia@outlook.com'], body: SARAH_BODY });
  assert.deepStrictEqual(r, { kind: 'recipient', email: 'joanneodilia@outlook.com', name: 'Joanne', schedule: null });
});

test('falls back to the Cc address when the body has no email', () => {
  const r = parseVoucherReply({ fromEmail: 'buyer@x.com', ccEmails: ['info@ves.sg', 'Friend@Y.com'], body: "It's for my friend Mei Ling Tan, I've copied her in." });
  assert.strictEqual(r.kind, 'recipient');
  assert.strictEqual(r.email, 'friend@y.com');
  assert.strictEqual(r.name, 'Mei Ling Tan');
});

test('a reply saying it is for the buyer assigns it to them', () => {
  const r = parseVoucherReply({ fromEmail: 'buyer@x.com', body: 'Hi, this is for myself. Preferred schedule: weekday evenings' });
  assert.strictEqual(r.kind, 'self');
  assert.match(r.schedule, /weekday evenings/);
});

test('two possible recipients is left for a human', () => {
  const r = parseVoucherReply({ fromEmail: 'buyer@x.com', body: 'For a@x.com or b@x.com, not sure yet' });
  assert.strictEqual(r.kind, 'unclear');
});

test('a reply with no recipient is left for a human', () => {
  const r = parseVoucherReply({ fromEmail: 'buyer@x.com', body: 'Thanks! Will let you know.' });
  assert.strictEqual(r.kind, 'unclear');
});

// ── processVoucherReply with a fake Supabase client ──────────────────────────

function makeClient({ vouchers = [], customers = [] }) {
  const writes = { customersInserted: [], vouchersUpdated: [] };
  let nextId = 9000;
  class Q {
    constructor(t) { this.t = t; this.f = []; this.op = 'select'; }
    select() { return this; }
    ilike(c, v) { const pat = v.replace(/\\(.)/g, '$1').toLowerCase(); this.f.push(r => String(r[c] || '').toLowerCase() === pat); return this; }
    eq(c, v) { this.f.push(r => String(r[c]) === String(v)); return this; }
    is(c, v) { this.f.push(r => (r[c] ?? null) === v); return this; }
    not(c, op, v) { this.f.push(r => (r[c] ?? null) !== v); return this; }
    order() { return this; }
    limit() { return this; }
    insert(row) { this.op = 'insert'; this.row = row; return this; }
    update(row) { this.op = 'update'; this.row = row; return this; }
    single() { this.one = true; return this._exec(); }
    then(a, b) { return this._exec().then(a, b); }
    async _exec() {
      const table = this.t === 'vouchers' ? vouchers : customers;
      if (this.op === 'insert') {
        const created = { id: nextId++, ...this.row };
        table.push(created);
        writes.customersInserted.push(created);
        return { data: created, error: null };
      }
      const rows = table.filter(r => this.f.every(fn => fn(r)));
      if (this.op === 'update') {
        rows.forEach(r => Object.assign(r, this.row));
        writes.vouchersUpdated.push(...rows);
        return { data: rows[0] || null, error: null };
      }
      return { data: this.one ? rows[0] || null : rows, error: null };
    }
  }
  return { writes, from: t => new Q(t) };
}

const PENDING = () => ({ id: 6, purchaser_name: 'Sarah caella Tan', purchaser_email: 'sthl@live.com', status: 'pending', recipient_customer_id: null, notes: null });

test('current student: voucher goes on the account with that email, not a same-name student', async () => {
  const client = makeClient({
    vouchers: [PENDING()],
    customers: [
      { id: 1767, first_name: 'Joanne', last_name: 'Lim', email: 'joandjonchee@gmail.com' },
      { id: 3522, first_name: 'Joanne Tan', last_name: 'Joanne Tan', email: 'JoanneOdilia@outlook.com' },
    ],
  });
  const r = await processVoucherReply(client, {
    fromEmail: 'STHL@live.com', ccEmails: ['joanneodilia@outlook.com'], subject: 'Re: VES — Your Gift Voucher Purchase', body: SARAH_BODY,
  });
  assert.strictEqual(r.status, 'assigned');
  assert.strictEqual(r.isNewCustomer, false);
  assert.strictEqual(r.voucher.recipient_customer_id, 3522);
  assert.strictEqual(r.voucher.recipient_name, 'Joanne');
  assert.match(r.voucher.notes, /set automatically/);
  assert.strictEqual(client.writes.customersInserted.length, 0);
});

test('new student: an account is created for the recipient', async () => {
  const client = makeClient({ vouchers: [PENDING()], customers: [] });
  const r = await processVoucherReply(client, {
    fromEmail: 'sthl@live.com', subject: 'RE: VES — Your Gift Voucher Purchase', body: 'It is for Joanne Tan joanneodilia@outlook.com',
  });
  assert.strictEqual(r.status, 'assigned');
  assert.strictEqual(r.isNewCustomer, true);
  const created = client.writes.customersInserted[0];
  assert.strictEqual(created.email, 'joanneodilia@outlook.com');
  assert.strictEqual(created.first_name, 'Joanne');
  assert.strictEqual(created.last_name, 'Tan');
  assert.strictEqual(created.customer_type, 'student');
  assert.strictEqual(r.voucher.recipient_customer_id, created.id);
});

test('ignores emails that are not voucher replies, and senders with no pending voucher', async () => {
  const client = makeClient({ vouchers: [PENDING()], customers: [] });
  assert.strictEqual(await processVoucherReply(client, { fromEmail: 'sthl@live.com', subject: 'Class tomorrow', body: 'for a@b.com' }), null);
  assert.strictEqual(await processVoucherReply(client, { fromEmail: 'other@x.com', subject: 'Re: VES — Your Gift Voucher Purchase', body: 'for a@b.com' }), null);
});

test('already-assigned voucher is not overwritten', async () => {
  const v = { ...PENDING(), recipient_customer_id: 1 };
  const client = makeClient({ vouchers: [v], customers: [] });
  const r = await processVoucherReply(client, { fromEmail: 'sthl@live.com', subject: 'Re: VES — Your Gift Voucher Purchase', body: 'for x@y.com' });
  assert.strictEqual(r, null);
  assert.strictEqual(v.recipient_customer_id, 1);
});

test('twice-daily sweep finds the buyer\'s reply in Gmail, even if already read, and assigns it', async () => {
  const client = makeClient({
    vouchers: [PENDING(), { id: 5, purchaser_email: 'quiet@x.com', status: 'pending', recipient_customer_id: null }],
    customers: [{ id: 3522, first_name: 'Joanne', last_name: 'Tan', email: 'joanneodilia@outlook.com' }],
  });
  const queries = [];
  const search = async (q) => {
    queries.push(q);
    if (!q.includes('sthl@live.com')) return [];
    return [
      { fromEmail: 'sthl@live.com', subject: 'Re: VES — Your Gift Voucher Purchase', body: 'Thanks, will get back to you', receivedAt: '2026-12-23T01:00:00Z' },
      { fromEmail: 'sthl@live.com', ccEmails: ['joanneodilia@outlook.com'], subject: 'Re: VES — Your Gift Voucher Purchase', body: SARAH_BODY, receivedAt: '2026-12-25T15:02:21Z' },
    ];
  };
  const results = await runVoucherReplySweep(client, search);
  assert.strictEqual(queries.length, 2);
  assert.strictEqual(results.length, 1);
  assert.strictEqual(results[0].status, 'assigned');
  assert.strictEqual(results[0].voucher.recipient_customer_id, 3522);

  // Next run: nothing left to do for that voucher.
  queries.length = 0;
  const again = await runVoucherReplySweep(client, search);
  assert.deepStrictEqual(again, []);
  assert.ok(queries.every(q => !q.includes('sthl@live.com')));
});
