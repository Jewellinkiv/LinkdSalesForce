-- A remittance is evidence of billing/receipt advice, not proof of bank clearing.
CREATE TABLE revenue_remittances (
  external_id text PRIMARY KEY,
  month text NOT NULL CHECK (month ~ '^20[0-9]{2}-(0[1-9]|1[0-2])$'),
  received_on date NOT NULL,
  amount_cents integer NOT NULL CHECK (amount_cents > 0),
  reference text NOT NULL,
  lines jsonb NOT NULL,
  check_id uuid UNIQUE REFERENCES revenue_checks(id),
  created_at timestamptz NOT NULL DEFAULT now()
);
