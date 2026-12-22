-- The primary manager and original sellers retain their existing semantics.
ALTER TABLE revenue_accounts ADD COLUMN co_manager_id uuid REFERENCES users(id);
