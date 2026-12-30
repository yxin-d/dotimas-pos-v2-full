-- ============================================================================
-- 0009 — performance: missing indexes + low-stock view
--
-- Run this BEFORE deploying the matching app code: the dashboard reads
-- low_stock_products. It only adds things, so the old code keeps working.
-- ============================================================================

-- Foreign keys without a covering index (Supabase performance advisor).
create index if not exists ledger_invoice_idx
  on public.ledger (invoice_id);
create index if not exists product_price_changes_category_idx
  on public.product_price_changes (category_id);

-- GCash page: one day's entries, newest first.
create index if not exists gcash_log_date_idx
  on public.gcash_log (txn_date, created_at desc);

-- The dashboard used to download EVERY active product and compare
-- stocks <= low_stock_threshold in the browser. Same rule, done in the
-- database: active, at/below its threshold, not in the Meals category.
create or replace view public.low_stock_products with (security_invoker = true) as
select p.id, p.name, p.stocks, p.low_stock_threshold, c.name as category_name
from public.products p
left join public.product_categories c on c.id = p.category_id
where p.is_active
  and p.stocks <= p.low_stock_threshold
  and lower(coalesce(c.name, '')) <> 'meals';

grant select on public.low_stock_products to authenticated, service_role;
