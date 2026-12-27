'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const { baseCodeFor, createVoucherDiscount, markVoucherRedeemedByCode, runVoucherDiscountSweep } = require('../utils/voucherDiscount');

function makeClient({ vouchers = [], customers = [], settings = [] }) {
  const tables = { vouchers, customers, admin_settings: settings };
  class Q {
    constructor(t) { this.t = t; this.f = []; this.op = 'select'; }
    select() { return this; }
    eq(c, v) { this.f.push(r => String(r[c]) === String(v)); return this; }
    is(c, v) { this.f.push(r => (r[c] ?? null) === v); return this; }
    not(c, op, v) { this.f.push(r => (r[c] ?? null) !== v); return this; }
    ilike(c, v) { const p = v.replace(/\\(.)/g, '$1').toLowerCase(); this.f.push(r => String(r[c] || '').toLowerCase() === p); return this; }
    update(row) { this.op = 'update'; this.row = row; return this; }
    single() { this.one = true; return this._exec(); }
    maybeSingle() { this.one = true; return this._exec(); }
    then(a, b) { return this._exec().then(a, b); }
    async _exec() {
      const rows = (tables[this.t] || []).filter(r => this.f.every(fn => fn(r)));
      if (this.op === 'update') { rows.forEach(r => Object.assign(r, this.row)); return { data: rows, error: null }; }
      return { data: this.one ? rows[0] || null : rows, error: null };
    }
  }
  return { from: t => new Q(t) };
}

function makeGql({ existingCodes = [], shopifyCustomers = {}, usage = {} } = {}) {
  const calls = [];
  const gql = async (query, vars) => {
    calls.push({ query, vars });
    if (query.includes('codeDiscountNodeByCode')) return { codeDiscountNodeByCode: existingCodes.includes(vars.c) ? { id: 'x' } : null };
    if (query.includes('customers(first')) {
      const email = vars.q.replace('email:', '');
      return { customers: { nodes: shopifyCustomers[email] ? [{ id: shopifyCustomers[email] }] : [] } };
    }
    if (query.includes('customerCreate')) return { customerCreate: { customer: { id: 'gid://shopify/Customer/777' }, userErrors: [] } };
    if (query.includes('discountCodeBasicCreate')) return { discountCodeBasicCreate: { codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/1' }, userErrors: [] } };
    if (query.includes('asyncUsageCount')) return { codeDiscountNode: { codeDiscount: { asyncUsageCount: usage[vars.id] || 0 } } };
    throw new Error('unexpected query');
  };
  return { gql, calls };
}

test('code name is recipient name plus amount', () => {
  assert.strictEqual(baseCodeFor('Joanne Tan', '200.00'), 'JOANNETAN200');
  assert.strictEqual(baseCodeFor("Mei-Ling O'Neil", 480), 'MEILINGONEIL480');
});

test('creates a one-use, recipient-only, courses-only code and records it', async () => {
  const voucher = { id: 7, status: 'pending', amount: '200.00', recipient_customer_id: 50, recipient_name: 'Mei Tan', discount_code: null, notes: null };
  const client = makeClient({ vouchers: [voucher], customers: [{ id: 50, first_name: 'Mei', last_name: 'Tan', email: 'mei@x.com', shopify_customer_id: '123' }] });
  const { gql, calls } = makeGql();
  const r = await createVoucherDiscount(client, voucher, { gql });
  assert.strictEqual(r.status, 'created');
  assert.strictEqual(r.code, 'MEITAN200');
  const d = calls.find(c => c.query.includes('discountCodeBasicCreate')).vars.d;
  assert.strictEqual(d.usageLimit, 1);
  assert.deepStrictEqual(d.context, { customers: { add: ['gid://shopify/Customer/123'] } });
  assert.strictEqual(d.customerGets.value.discountAmount.amount, '200.00');
  assert.strictEqual(d.customerGets.items.products.productsToAdd.length, 5);
  assert.deepStrictEqual(d.combinesWith, { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false });
  assert.strictEqual(voucher.discount_code, 'MEITAN200');
});

test('never makes a second code for a voucher that has one (e.g. JOANNETAN200)', async () => {
  const voucher = { id: 6, status: 'pending', amount: '200', recipient_customer_id: 3522, discount_code: 'JOANNETAN200' };
  const { gql, calls } = makeGql();
  const r = await createVoucherDiscount(makeClient({ vouchers: [voucher] }), voucher, { gql });
  assert.strictEqual(r.status, 'exists');
  assert.strictEqual(calls.length, 0);
});

test('new recipient with a placeholder id gets a real Shopify customer first', async () => {
  const cust = { id: 51, first_name: 'Ann', last_name: 'Lee', email: 'ann@x.com', shopify_customer_id: 'VOUCHER-1700000000000' };
  const voucher = { id: 8, status: 'pending', amount: 480, recipient_customer_id: 51, recipient_name: 'Ann Lee', discount_code: null };
  const client = makeClient({ vouchers: [voucher], customers: [cust] });
  const { gql, calls } = makeGql({ existingCodes: ['ANNLEE480'] });
  const r = await createVoucherDiscount(client, voucher, { gql });
  assert.ok(calls.some(c => c.query.includes('customerCreate')));
  assert.strictEqual(cust.shopify_customer_id, '777');
  assert.strictEqual(r.code, 'ANNLEE480V8');
});

test('sweep marks a voucher redeemed once its code has been used, and the webhook path does too', async () => {
  const used = { id: 6, status: 'pending', amount: 200, recipient_customer_id: 3522, discount_code: 'JOANNETAN200', shopify_discount_id: 'gid://shopify/DiscountCodeNode/9', notes: null };
  const client = makeClient({ vouchers: [used] });
  const { gql } = makeGql({ usage: { 'gid://shopify/DiscountCodeNode/9': 1 } });
  const res = await runVoucherDiscountSweep(client, { gql });
  assert.strictEqual(res[0].status, 'redeemed');
  assert.strictEqual(used.status, 'redeemed');

  const other = { id: 9, status: 'pending', discount_code: 'ANNLEE480', notes: null };
  const c2 = makeClient({ vouchers: [other] });
  assert.strictEqual(await markVoucherRedeemedByCode(c2, 'annlee480', '#2900'), 9);
  assert.strictEqual(other.status, 'redeemed');
  assert.match(other.notes, /#2900/);
  assert.strictEqual(await markVoucherRedeemedByCode(c2, 'annlee480', '#2901'), null);
});
