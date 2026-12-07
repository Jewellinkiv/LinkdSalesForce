CREATE TABLE revenue_customer_credits (
  external_id text PRIMARY KEY, customer_id text NOT NULL,
  amount_cents integer NOT NULL, occurred_at timestamptz NOT NULL,
  reference text NOT NULL
);
ALTER TABLE revenue_invoices ADD COLUMN review_reason text NOT NULL DEFAULT '';
