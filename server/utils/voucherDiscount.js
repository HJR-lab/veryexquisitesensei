/*
 * Gift voucher discount codes.
 *
 * Once a voucher has a recipient, the voucher's value becomes a one-time
 * Shopify discount code (e.g. JOANNETAN200) modelled on POHYEN20:
 *   - fixed amount off (the voucher's amount), once per order;
 *   - one use in total, and only by the recipient's Shopify customer;
 *   - only on the live course listings (COURSE_PRODUCT_IDS);
 *   - no end date, doesn't combine with other discounts.
 *
 * vouchers.discount_code is the guard against making a second code: a voucher
 * that already has one is never touched again (Joanne's JOANNETAN200 was made
 * by hand and recorded there). When the code has been used, the voucher is
 * marked redeemed so it can't also be turned into an enrollment.
 *
 * Needs the Shopify app scopes read_discounts + write_discounts (plus
 * read_customers + write_customers, which the app already has).
 */

const https = require('https');

// Newer than the 2024-04 used elsewhere: discounts are limited to customers
// with `context`, which older versions don't have.
const API_VERSION = '2025-10';

// The five live course listings, as on POHYEN20 (26 Dec 2026). Override with
// the admin setting `voucher_discount_product_ids` (comma-separated ids) if
// the listings change.
const COURSE_PRODUCT_IDS = [
  'gid://shopify/Product/8181705113758', // Wheelthrowing Beginner/Ext 6 Weeks
  'gid://shopify/Product/8611157639326', // Wheelthrowing Beginner/Ext 6 Weeks • 3 Course Package
  'gid://shopify/Product/7083371495582', // Wheelthrowing Intermediate 7 Weeks
  'gid://shopify/Product/7147380768926', // Handbuilding Beginner/Ext 4-8 Weeks
  'gid://shopify/Product/8573850943646', // Wheelthrowing & Handbuilding Beginner/Ext 10 Classes
];

function shopifyGraphQL(query, variables = {}) {
  const payload = JSON.stringify({ query, variables });
  return new Promise((resolve, reject) => {
    const req = https.request({
      host: process.env.SHOPIFY_SHOP_DOMAIN,
      path: `/admin/api/${API_VERSION}/graphql.json`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept-Encoding': 'identity',
        'Connection': 'close',
        'X-Shopify-Access-Token': process.env.SHOPIFY_ACCESS_TOKEN,
        'Content-Length': Buffer.byteLength(payload),
      },
    }, (res) => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { raw += c; });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          return reject(new Error(`Shopify HTTP ${res.statusCode}: ${raw.slice(0, 300)}`));
        }
        try {
          const parsed = JSON.parse(raw);
          if (parsed.errors) return reject(new Error(`Shopify GraphQL errors: ${JSON.stringify(parsed.errors).slice(0, 300)}`));
          resolve(parsed.data);
        } catch (e) {
          reject(new Error(`Shopify JSON parse failed: ${e.message}`));
        }
      });
      res.on('error', reject);
    });
    req.on('error', reject);
    req.setTimeout(30000, () => req.destroy(new Error('Shopify request timed out after 30s')));
    req.write(payload);
    req.end();
  });
}

/** JOANNE + TAN + 200 -> JOANNETAN200. Letters and digits only. */
function baseCodeFor(recipientName, amount) {
  const letters = String(recipientName || '').normalize('NFKD').replace(/[^A-Za-z]/g, '').toUpperCase().slice(0, 16) || 'VOUCHER';
  const value = Number(amount);
  const amt = Number.isFinite(value) ? (Number.isInteger(value) ? String(value) : value.toFixed(2).replace('.', '')) : '';
  return `${letters}${amt}`;
}

async function getCourseProductIds(client) {
  try {
    const { data } = await client
      .from('admin_settings')
      .select('setting_value')
      .eq('setting_key', 'voucher_discount_product_ids')
      .maybeSingle();
    const ids = String(data?.setting_value || '').split(',').map(s => s.trim()).filter(Boolean)
      .map(id => (id.startsWith('gid://') ? id : `gid://shopify/Product/${id}`));
    if (ids.length) return ids;
  } catch (e) { /* fall through to defaults */ }
  return COURSE_PRODUCT_IDS;
}

/**
 * The recipient's Shopify customer id. Uses the stored id when it is a real
 * Shopify id; otherwise (placeholders like VOUCHER-123 or 123-2) finds the
 * Shopify customer by email or creates one, and stores the id.
 */
async function ensureShopifyCustomer(client, gql, customer) {
  const stored = String(customer.shopify_customer_id || '');
  if (/^\d+$/.test(stored)) return `gid://shopify/Customer/${stored}`;

  const email = String(customer.email || '').trim().toLowerCase();
  if (!email) throw new Error(`customer ${customer.id} has no email`);

  const found = await gql(
    `query($q: String!) { customers(first: 1, query: $q) { nodes { id } } }`,
    { q: `email:${email}` }
  );
  let gid = found?.customers?.nodes?.[0]?.id || null;

  if (!gid) {
    const created = await gql(
      `mutation($input: CustomerInput!) { customerCreate(input: $input) { customer { id } userErrors { field message } } }`,
      { input: { email, firstName: customer.first_name || undefined, lastName: customer.last_name || undefined } }
    );
    const errs = created?.customerCreate?.userErrors || [];
    if (errs.length) throw new Error(`customerCreate: ${errs.map(e => e.message).join('; ')}`);
    gid = created.customerCreate.customer.id;
  }

  const numeric = gid.split('/').pop();
  const { error } = await client
    .from('customers')
    .update({ shopify_customer_id: numeric, updated_at: new Date().toISOString() })
    .eq('id', customer.id);
  if (error) throw error;
  return gid;
}

async function codeExists(gql, code) {
  const data = await gql(`query($c: String!) { codeDiscountNodeByCode(code: $c) { id } }`, { c: code });
  return !!data?.codeDiscountNodeByCode;
}

/**
 * Make the voucher's discount code if it doesn't have one yet.
 * Returns { status: 'created' | 'exists' | 'skipped', code?, reason? }.
 */
async function createVoucherDiscount(client, voucher, { gql = shopifyGraphQL } = {}) {
  if (voucher.discount_code) return { status: 'exists', code: voucher.discount_code };
  if (voucher.status !== 'pending') return { status: 'skipped', reason: `voucher is ${voucher.status}` };
  if (!voucher.recipient_customer_id) return { status: 'skipped', reason: 'no recipient yet' };
  const amount = Number(voucher.amount);
  if (!Number.isFinite(amount) || amount <= 0) return { status: 'skipped', reason: 'voucher has no amount' };

  const { data: customer, error: custErr } = await client
    .from('customers')
    .select('id, first_name, last_name, email, shopify_customer_id')
    .eq('id', voucher.recipient_customer_id)
    .single();
  if (custErr) throw custErr;

  const customerGid = await ensureShopifyCustomer(client, gql, customer);

  const name = voucher.recipient_name || `${customer.first_name || ''} ${customer.last_name || ''}`;
  let code = baseCodeFor(name, amount);
  if (await codeExists(gql, code)) code = `${code}V${voucher.id}`;
  if (await codeExists(gql, code)) return { status: 'skipped', reason: `code ${code} already exists in Shopify` };

  const productIds = await getCourseProductIds(client);
  const result = await gql(
    `mutation($d: DiscountCodeBasicInput!) {
      discountCodeBasicCreate(basicCodeDiscount: $d) {
        codeDiscountNode { id }
        userErrors { field message }
      }
    }`,
    {
      d: {
        title: code,
        code,
        startsAt: new Date().toISOString(),
        endsAt: null,
        usageLimit: 1,
        appliesOncePerCustomer: true,
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: false },
        context: { customers: { add: [customerGid] } },
        customerGets: {
          value: { discountAmount: { amount: amount.toFixed(2), appliesOnEachItem: false } },
          items: { products: { productsToAdd: productIds } },
        },
        tags: [`ves-voucher-${voucher.id}`],
      },
    }
  );
  const errs = result?.discountCodeBasicCreate?.userErrors || [];
  if (errs.length) throw new Error(`discountCodeBasicCreate: ${errs.map(e => e.message).join('; ')}`);
  const discountId = result.discountCodeBasicCreate.codeDiscountNode.id;

  // Only write if still empty, so two runs can never both record a code.
  const stamp = new Date().toISOString().slice(0, 10);
  const notes = [voucher.notes, `Discount code ${code} created ${stamp}: $${amount.toFixed(2)} off one course, ${name.trim()} only, one use.`]
    .filter(Boolean).join('\n');
  const { error: updErr } = await client
    .from('vouchers')
    .update({ discount_code: code, shopify_discount_id: discountId, notes, updated_at: new Date().toISOString() })
    .eq('id', voucher.id)
    .is('discount_code', null);
  if (updErr) throw updErr;

  return { status: 'created', code, discountId };
}

/** Mark a voucher redeemed because its code was used on an order. */
async function markVoucherRedeemedByCode(client, code, orderName) {
  if (!code) return null;
  const { data: rows, error } = await client
    .from('vouchers')
    .select('id, notes')
    .ilike('discount_code', String(code).replace(/[\\%_]/g, ch => `\\${ch}`))
    .eq('status', 'pending');
  if (error) throw error;
  const v = rows && rows[0];
  if (!v) return null;
  const now = new Date().toISOString();
  const notes = [v.notes, `Code ${String(code).toUpperCase()} used${orderName ? ` on order ${orderName}` : ''} (${now.slice(0, 10)}).`]
    .filter(Boolean).join('\n');
  const { error: updErr } = await client
    .from('vouchers')
    .update({ status: 'redeemed', redeemed_at: now, notes, updated_at: now })
    .eq('id', v.id)
    .eq('status', 'pending');
  if (updErr) throw updErr;
  return v.id;
}

/**
 * Twice-daily step: make codes for vouchers that have a recipient but no code,
 * and mark vouchers redeemed when Shopify shows their code was used (a backstop
 * for a missed order webhook).
 */
async function runVoucherDiscountSweep(client, { gql = shopifyGraphQL } = {}) {
  const { data: vouchers, error } = await client
    .from('vouchers')
    .select('id, status, amount, notes, recipient_customer_id, recipient_name, discount_code, shopify_discount_id')
    .eq('status', 'pending')
    .not('recipient_customer_id', 'is', null);
  if (error) throw error;

  const results = [];
  for (const v of vouchers || []) {
    try {
      if (!v.discount_code) {
        const r = await createVoucherDiscount(client, v, { gql });
        results.push({ voucherId: v.id, ...r });
        if (r.status === 'created') console.log(`[VoucherDiscount] Voucher ${v.id}: created ${r.code}`);
        continue;
      }
      if (v.shopify_discount_id) {
        const data = await gql(
          `query($id: ID!) { codeDiscountNode(id: $id) { codeDiscount { ... on DiscountCodeBasic { asyncUsageCount } } } }`,
          { id: v.shopify_discount_id }
        );
        const used = Number(data?.codeDiscountNode?.codeDiscount?.asyncUsageCount || 0);
        if (used > 0) {
          await markVoucherRedeemedByCode(client, v.discount_code, null);
          results.push({ voucherId: v.id, status: 'redeemed', code: v.discount_code });
          console.log(`[VoucherDiscount] Voucher ${v.id}: ${v.discount_code} has been used, marked redeemed`);
        }
      }
    } catch (err) {
      results.push({ voucherId: v.id, status: 'failed', reason: err.message });
      console.error(`[VoucherDiscount] Voucher ${v.id} failed: ${err.message}`);
    }
  }
  return results;
}

/** Which Admin API scopes the app's token has, for the admin check. */
async function getShopifyAccessScopes({ gql = shopifyGraphQL } = {}) {
  const data = await gql(`{ currentAppInstallation { accessScopes { handle } } }`);
  const scopes = (data?.currentAppInstallation?.accessScopes || []).map(s => s.handle);
  const needed = ['read_customers', 'write_customers', 'read_discounts', 'write_discounts'];
  return { scopes, missing: needed.filter(s => !scopes.includes(s)) };
}

module.exports = {
  baseCodeFor,
  createVoucherDiscount,
  markVoucherRedeemedByCode,
  runVoucherDiscountSweep,
  getShopifyAccessScopes,
  COURSE_PRODUCT_IDS,
};
