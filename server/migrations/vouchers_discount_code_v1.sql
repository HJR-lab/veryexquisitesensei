-- Gift voucher discount codes (applied 26 Dec 2026).
-- Each voucher gets one Shopify discount code once its recipient is known.
alter table vouchers add column if not exists discount_code text, add column if not exists shopify_discount_id text;
create unique index if not exists vouchers_discount_code_key on vouchers (upper(discount_code)) where discount_code is not null;
