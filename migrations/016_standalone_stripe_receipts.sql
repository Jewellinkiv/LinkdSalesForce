CREATE TABLE revenue_stripe_receipts (
  charge_id text PRIMARY KEY,
  customer_id text NOT NULL,
  currency text NOT NULL CHECK(currency='usd'),
  captured_cents integer NOT NULL CHECK(captured_cents>0),
  unallocated_cents integer NOT NULL CHECK(unallocated_cents>=0 AND unallocated_cents<=captured_cents),
  occurred_at timestamptz NOT NULL,
  reference text NOT NULL DEFAULT '',
  classification text NOT NULL DEFAULT 'review' CHECK(classification IN ('review','recurring','other')),
  recurring_cents integer NOT NULL DEFAULT 0 CHECK(recurring_cents>=0 AND recurring_cents<=unallocated_cents),
  service_start date,service_end date,
  reviewed boolean NOT NULL DEFAULT false,
  review_reason text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE revenue_entries ALTER COLUMN invoice_id DROP NOT NULL;
ALTER TABLE revenue_entries ADD COLUMN stripe_receipt_id text REFERENCES revenue_stripe_receipts(charge_id);
ALTER TABLE revenue_entries ADD CONSTRAINT revenue_entry_document CHECK ((invoice_id IS NOT NULL)::int+(stripe_receipt_id IS NOT NULL)::int=1);
ALTER TABLE revenue_entries ADD CONSTRAINT revenue_receipt_provider CHECK(stripe_receipt_id IS NULL OR provider='stripe');
CREATE INDEX revenue_entry_receipt ON revenue_entries(stripe_receipt_id);
