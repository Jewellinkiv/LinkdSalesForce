-- Billing evidence is separate from both CRM contract values and private pay data.
CREATE TABLE revenue_accounts (
  company_id uuid PRIMARY KEY REFERENCES companies(id),
  seller_id uuid REFERENCES users(id), manager_id uuid REFERENCES users(id),
  sold_on date, first_service_on date, active_from date, active_until date,
  verified boolean NOT NULL DEFAULT false, evidence text NOT NULL DEFAULT '',
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (active_until IS NULL OR active_until >= active_from)
);
CREATE TABLE revenue_links (
  provider text NOT NULL CHECK (provider IN ('stripe','rjo')),
  external_id text NOT NULL, company_id uuid NOT NULL REFERENCES companies(id),
  PRIMARY KEY(provider,external_id)
);
CREATE TABLE revenue_invoices (
  id uuid PRIMARY KEY, provider text NOT NULL CHECK (provider IN ('stripe','rjo')),
  external_id text NOT NULL, customer_id text NOT NULL,
  currency text NOT NULL CHECK (currency='usd'),
  issued_at timestamptz NOT NULL, service_start date, service_end date,
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  remaining_cents integer NOT NULL CHECK (remaining_cents >= 0),
  recurring_cents integer NOT NULL DEFAULT 0 CHECK (recurring_cents >= 0 AND recurring_cents <= total_cents),
  classification text NOT NULL CHECK (classification IN ('recurring','other','review')),
  status text NOT NULL, reviewed boolean NOT NULL DEFAULT false,
  reference text NOT NULL DEFAULT '', updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(provider,external_id)
);
CREATE INDEX revenue_invoice_customer ON revenue_invoices(provider,customer_id);
CREATE TABLE revenue_entries (
  id uuid PRIMARY KEY, provider text NOT NULL CHECK (provider IN ('stripe','rjo')),
  external_id text NOT NULL, invoice_id uuid NOT NULL REFERENCES revenue_invoices(id),
  kind text NOT NULL CHECK (kind IN ('payment','refund','credit','dispute','recovery')),
  amount_cents integer NOT NULL CHECK (amount_cents >= 0),
  occurred_at timestamptz NOT NULL,
  status text NOT NULL CHECK (status IN ('confirmed','pending','failed','void')),
  payment_reference text NOT NULL, source_reference text NOT NULL DEFAULT '',
  UNIQUE(provider,external_id)
);
CREATE INDEX revenue_entry_month ON revenue_entries(occurred_at);
CREATE INDEX revenue_entry_invoice ON revenue_entries(invoice_id);
CREATE TABLE revenue_checks (
  id uuid PRIMARY KEY, check_number text NOT NULL UNIQUE,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  received_on date NOT NULL, deposited_on date, cleared_on date, returned_on date,
  reference text NOT NULL, created_by uuid NOT NULL REFERENCES users(id),
  CHECK (deposited_on IS NULL OR deposited_on >= received_on),
  CHECK (cleared_on IS NULL OR (deposited_on IS NOT NULL AND cleared_on >= deposited_on)),
  CHECK (returned_on IS NULL OR (cleared_on IS NOT NULL AND returned_on >= cleared_on))
);
CREATE TABLE revenue_check_allocations (
  id uuid PRIMARY KEY, check_id uuid NOT NULL REFERENCES revenue_checks(id),
  invoice_id uuid NOT NULL REFERENCES revenue_invoices(id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  UNIQUE(check_id,invoice_id)
);
CREATE TABLE revenue_sync_runs (
  id uuid PRIMARY KEY, started_at timestamptz NOT NULL DEFAULT now(),
  completed_at timestamptz, status text NOT NULL, invoices integer NOT NULL DEFAULT 0,
  error text, source_account text
);
CREATE TABLE revenue_imports (
  fingerprint text PRIMARY KEY, imported_by uuid NOT NULL REFERENCES users(id),
  imported_at timestamptz NOT NULL DEFAULT now(), counts jsonb NOT NULL
);
CREATE TABLE revenue_audit (
  id uuid PRIMARY KEY, actor_id uuid NOT NULL REFERENCES users(id),
  action text NOT NULL, record_id text NOT NULL, detail jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- These tables must only be read through the owner-authorized service.
CREATE TABLE private_compensation_plans (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id),
  kind text NOT NULL CHECK (kind IN ('sales','operations')),
  effective_month text NOT NULL CHECK (effective_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  cohort_start date NOT NULL DEFAULT '2026-01-01',
  first_month_bps integer NOT NULL DEFAULT 10000 CHECK (first_month_bps BETWEEN 0 AND 10000),
  residual_bps integer NOT NULL DEFAULT 500 CHECK (residual_bps BETWEEN 0 AND 10000),
  bonus_cents integer CHECK (bonus_cents >= 0),
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid NOT NULL REFERENCES users(id),
  UNIQUE(user_id,effective_month)
);
CREATE TABLE private_compensation_statements (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), month text NOT NULL,
  total_cents integer NOT NULL, snapshot jsonb NOT NULL, reconciliation_note text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), created_by uuid NOT NULL REFERENCES users(id),
  UNIQUE(user_id,month)
);
CREATE TABLE private_compensation_payouts (
  id uuid PRIMARY KEY, statement_id uuid NOT NULL REFERENCES private_compensation_statements(id),
  amount_cents integer NOT NULL CHECK (amount_cents > 0), paid_on date NOT NULL,
  reference text NOT NULL, created_by uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(statement_id,reference)
);
CREATE TABLE private_compensation_adjustments (
  id uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES users(id), month text NOT NULL,
  amount_cents integer NOT NULL, reason text NOT NULL, source_statement_id uuid REFERENCES private_compensation_statements(id),
  created_by uuid NOT NULL REFERENCES users(id), created_at timestamptz NOT NULL DEFAULT now()
);
