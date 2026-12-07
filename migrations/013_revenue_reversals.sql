-- Keep issued credits in their original month when Stripe later voids them.
ALTER TABLE revenue_entries DROP CONSTRAINT revenue_entries_kind_check;
ALTER TABLE revenue_entries ADD CHECK (kind IN ('payment','refund','credit','credit_reversal','dispute','recovery'));
-- A check can be returned before it ever clears; that produces no cash reversal.
ALTER TABLE revenue_checks DROP CONSTRAINT revenue_checks_check2;
ALTER TABLE revenue_checks ADD CHECK (returned_on IS NULL OR returned_on >= COALESCE(cleared_on,deposited_on,received_on));
