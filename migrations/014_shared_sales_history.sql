-- Historical co-sellers are explicit and do not replace the individual seller.
ALTER TABLE revenue_accounts ADD COLUMN shared_seller_ids uuid[] NOT NULL DEFAULT '{}';

ALTER TABLE revenue_accounts ADD COLUMN history_cohort text CHECK(history_cohort IS NULL OR history_cohort ~ '^20[0-9]{2}$');
