/*
 * Gift voucher recipients.
 *
 * When someone buys a gift voucher, the order webhook creates a pending
 * `vouchers` row and emails the buyer ("VES — Your Gift Voucher Purchase")
 * asking who it is for. This module turns the buyer's reply into a recipient
 * on that voucher, so the voucher sits on the recipient's name without anyone
 * copying details across by hand:
 *
 *   - the recipient is matched to an existing customer by EMAIL only (never by
 *     name — there are several Joannes, and the gift recipient is usually not
 *     the student with the same first name), case-insensitively;
 *   - if nobody has that email, a new student account is created for them;
 *   - "it's for me" assigns the voucher to the buyer.
 *
 * It runs twice a day, at 8am and 8pm Singapore time (runVoucherReplySweep).
 * Nothing here sends email. The reply still goes through normal inbox triage
 * so the studio can answer the buyer and recipient.
 */

const EMAIL_RE = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const STUDIO_DOMAIN_RE = /@(?:[a-z0-9-]+\.)*ves\.sg$/i;
const VOUCHER_SUBJECT_RE = /gift voucher purchase/i;

// Lines that start the quoted original in common mail clients.
const QUOTE_START_RES = [
  /^\s*On .+wrote:\s*$/im,
  /^\s*From:\s.*$/im,
  /^\s*-{2,}\s*Original Message\s*-{2,}/im,
  /^\s*Sent from my /im,
  /^\s*Get Outlook for /im,
];

function stripQuoted(body) {
  let text = String(body || '');
  let cut = text.length;
  for (const re of QUOTE_START_RES) {
    const m = re.exec(text);
    if (m && m.index < cut) cut = m.index;
  }
  text = text.slice(0, cut);
  return text
    .split(/\r?\n/)
    .filter(line => !/^\s*>/.test(line))
    .join('\n')
    .trim();
}

function uniqueEmails(list, exclude) {
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const e = String(raw || '').trim().toLowerCase().replace(/^mailto:/, '');
    if (!e || seen.has(e) || exclude.has(e) || STUDIO_DOMAIN_RE.test(e)) continue;
    seen.add(e);
    out.push(e);
  }
  return out;
}

function titleCase(s) {
  return s.replace(/\b([a-z])([a-z']*)/gi, (_, a, b) => a.toUpperCase() + b.toLowerCase());
}

const NAME_STOPWORDS = new Set(['my', 'her', 'his', 'a', 'the', 'someone', 'somebody', 'friend', 'myself', 'me', 'you', 'him', 'them', 'mum', 'mom', 'dad', 'sister', 'brother', 'wife', 'husband', 'daughter', 'son']);

// "It is for Joanne", "for my friend Joanne Tan", "Name: Joanne Tan"
function extractName(text) {
  const labelled = /\bname\s*[:\-]\s*([A-Za-z][A-Za-z'\-]*(?:\s+[A-Za-z][A-Za-z'\-]*){0,2})/i.exec(text);
  if (labelled) return titleCase(labelled[1].trim());

  const re = /\b[Ff]or\s+(?:my\s+(?:\w+\s+)?)?([A-Z][A-Za-z'\-]+(?:\s+[A-Z][A-Za-z'\-]+){0,2})/g;
  let m;
  while ((m = re.exec(text))) {
    const words = m[1].split(/\s+/).filter(w => !NAME_STOPWORDS.has(w.toLowerCase()));
    if (words.length) return titleCase(words.join(' '));
  }
  return null;
}

function nameFromEmail(email) {
  const local = String(email || '').split('@')[0].replace(/[0-9]+/g, '');
  const parts = local.split(/[._\-+]+/).filter(Boolean);
  return parts.length ? titleCase(parts.join(' ')) : '';
}

/**
 * Read a buyer's reply to the voucher purchase email.
 *
 * Returns one of:
 *   { kind: 'recipient', email, name, schedule }
 *   { kind: 'self', schedule }
 *   { kind: 'unclear', reason }
 */
function parseVoucherReply({ fromEmail, ccEmails = [], body }) {
  const sender = String(fromEmail || '').trim().toLowerCase();
  const reply = stripQuoted(body);
  const exclude = new Set([sender]);

  const scheduleMatch = /\b(?:schedule|time ?slot|timing|prefer(?:red|s)?|available)\b[^\n]*/i.exec(reply);
  const schedule = scheduleMatch ? scheduleMatch[0].trim().slice(0, 300) : null;

  const inBody = uniqueEmails(reply.match(EMAIL_RE) || [], exclude);
  const inCc = uniqueEmails(ccEmails, exclude);
  const candidates = inBody.length ? inBody : inCc;

  if (candidates.length > 1) {
    return { kind: 'unclear', reason: `more than one possible recipient email (${candidates.join(', ')})` };
  }

  if (candidates.length === 1) {
    return { kind: 'recipient', email: candidates[0], name: extractName(reply), schedule };
  }

  if (/\b(?:for\s+(?:myself|me)\b|it'?s\s+mine|my\s+own\s+use|for\s+my\s+own)/i.test(reply)) {
    return { kind: 'self', schedule };
  }

  return { kind: 'unclear', reason: 'no recipient email found in the reply' };
}

function splitName(full) {
  const parts = String(full || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return { first_name: '', last_name: '' };
  return { first_name: parts[0], last_name: parts.slice(1).join(' ') };
}

// Escape % and _ so an email is matched literally by ilike.
function ilikeExact(value) {
  return String(value).replace(/[\\%_]/g, ch => `\\${ch}`);
}

async function findCustomerByEmail(client, email) {
  const { data, error } = await client
    .from('customers')
    .select('id, first_name, last_name, email')
    .ilike('email', ilikeExact(email))
    .order('id', { ascending: true })
    .limit(1);
  if (error) throw error;
  return (data && data[0]) || null;
}

/**
 * Put a voucher on a recipient's name. Finds the customer by email, or creates
 * a new student account for them. Returns { voucher, customer, isNewCustomer }.
 */
async function assignVoucherRecipient(client, { voucherId, firstName, lastName, email, phone, notes }) {
  if (!email) throw new Error('Email is required');
  const normalizedEmail = String(email).toLowerCase().trim();

  let customer = await findCustomerByEmail(client, normalizedEmail);
  let isNewCustomer = false;

  if (!customer) {
    const fallback = splitName(nameFromEmail(normalizedEmail));
    const now = new Date().toISOString();
    const { data: created, error: createErr } = await client
      .from('customers')
      .insert({
        first_name: firstName || fallback.first_name,
        last_name: lastName ?? fallback.last_name,
        email: normalizedEmail,
        customer_type: 'student',
        shopify_customer_id: `VOUCHER-${Date.now()}`,
        updated_at: now,
      })
      .select()
      .single();
    if (createErr) throw createErr;
    customer = created;
    isNewCustomer = true;
  }

  // The name the buyer gave wins; otherwise use the account's own name.
  const givenName = `${firstName || ''} ${lastName || ''}`.trim();
  const recipientName = givenName || `${customer.first_name || ''} ${customer.last_name || ''}`.trim();

  const update = {
    recipient_customer_id: customer.id,
    recipient_name: recipientName,
    recipient_email: normalizedEmail,
    recipient_phone: phone || null,
  };
  if (notes) update.notes = notes;

  const { data: voucher, error } = await client
    .from('vouchers')
    .update(update)
    .eq('id', voucherId)
    .select()
    .single();
  if (error) throw error;

  return { voucher, customer, isNewCustomer };
}

/**
 * If this inbound email is a buyer's reply to the voucher purchase email, put
 * their pending voucher on the recipient's name.
 *
 * Returns null when the email isn't a voucher reply (or there is no pending,
 * unassigned voucher for this sender), otherwise
 * { status: 'assigned' | 'needs_review', voucherId, ... }.
 */
async function processVoucherReply(client, { fromEmail, fromName, ccEmails = [], subject, body }) {
  if (!VOUCHER_SUBJECT_RE.test(subject || '')) return null;
  const sender = String(fromEmail || '').trim().toLowerCase();
  if (!sender) return null;

  const { data: vouchers, error } = await client
    .from('vouchers')
    .select('id, purchaser_name, purchaser_email, purchaser_customer_id, shopify_order_name, variant_title, notes')
    .ilike('purchaser_email', ilikeExact(sender))
    .eq('status', 'pending')
    .is('recipient_customer_id', null)
    .order('created_at', { ascending: true });
  if (error) throw error;
  if (!vouchers || !vouchers.length) return null;

  const voucher = vouchers[0];
  if (vouchers.length > 1) {
    return { status: 'needs_review', voucherId: voucher.id, reason: `${sender} has ${vouchers.length} unassigned vouchers; assign by hand` };
  }

  const parsed = parseVoucherReply({ fromEmail: sender, ccEmails, body });
  if (parsed.kind === 'unclear') {
    return { status: 'needs_review', voucherId: voucher.id, reason: parsed.reason };
  }

  const stamp = new Date().toISOString().slice(0, 10);
  const noteLines = [voucher.notes, `Recipient set automatically from ${sender}'s email reply (${stamp}).`];
  if (parsed.schedule) noteLines.push(`Preferred schedule: ${parsed.schedule}`);
  const notes = noteLines.filter(Boolean).join('\n');

  if (parsed.kind === 'self') {
    const buyer = splitName(voucher.purchaser_name || fromName);
    const result = await assignVoucherRecipient(client, {
      voucherId: voucher.id, firstName: buyer.first_name, lastName: buyer.last_name, email: sender, notes,
    });
    return { status: 'assigned', voucherId: voucher.id, forSelf: true, ...result };
  }

  const name = splitName(parsed.name || nameFromEmail(parsed.email));
  const result = await assignVoucherRecipient(client, {
    voucherId: voucher.id, firstName: name.first_name, lastName: name.last_name, email: parsed.email, notes,
  });
  return { status: 'assigned', voucherId: voucher.id, forSelf: false, ...result };
}

/**
 * Twice-daily check: for every pending voucher with no recipient, look for the
 * buyer's reply in Gmail (read or unread) and assign the recipient from it.
 *
 * `search(query)` returns parsed Gmail messages (gmailClient.searchEmails).
 */
async function runVoucherReplySweep(client, search) {
  const { data: vouchers, error } = await client
    .from('vouchers')
    .select('id, purchaser_email')
    .eq('status', 'pending')
    .is('recipient_customer_id', null)
    .not('purchaser_email', 'is', null);
  if (error) throw error;

  const results = [];
  const seen = new Set();
  for (const v of vouchers || []) {
    const buyer = String(v.purchaser_email || '').trim().toLowerCase();
    if (!buyer || seen.has(buyer)) continue;
    seen.add(buyer);

    const messages = await search(`from:${buyer} subject:"Gift Voucher Purchase" newer_than:365d`);
    // Oldest reply first; stop once one of them names the recipient.
    const ordered = [...(messages || [])].sort((a, b) => String(a.receivedAt).localeCompare(String(b.receivedAt)));
    let last = null;
    for (const m of ordered) {
      const r = await processVoucherReply(client, {
        fromEmail: m.fromEmail, fromName: m.fromName, ccEmails: m.ccEmails || [], subject: m.subject, body: m.body,
      });
      if (!r) continue;
      last = r;
      if (r.status === 'assigned') break;
    }
    if (last) results.push(last);
  }

  for (const r of results) {
    if (r.status === 'assigned') {
      console.log(`[VoucherSweep] Voucher ${r.voucherId} -> ${r.customer.email} (customer ${r.customer.id}, ${r.isNewCustomer ? 'new' : 'existing'} student)`);
    } else {
      console.log(`[VoucherSweep] Voucher ${r.voucherId} needs review: ${r.reason}`);
    }
  }
  return results;
}

module.exports = {
  runVoucherReplySweep,
  parseVoucherReply,
  stripQuoted,
  assignVoucherRecipient,
  processVoucherReply,
  VOUCHER_SUBJECT_RE,
};
