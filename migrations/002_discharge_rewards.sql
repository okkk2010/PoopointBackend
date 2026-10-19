-- A discharge grants one reward for its device-link session. The existing
-- event_key uniqueness constraint makes retries share the committed reward.
ALTER TABLE point_transactions DROP CONSTRAINT point_transactions_type_check;
ALTER TABLE point_transactions DROP CONSTRAINT point_transactions_check;

ALTER TABLE point_transactions ADD CONSTRAINT point_transactions_type_check
  CHECK (type IN ('SIGNUP_BONUS', 'SHOP_REDEMPTION', 'DISCHARGE_REWARD'));

ALTER TABLE point_transactions ADD CONSTRAINT point_transactions_check CHECK (
  (type = 'SIGNUP_BONUS' AND amount = 5000 AND redemption_id IS NULL)
  OR (type = 'SHOP_REDEMPTION' AND amount < 0 AND redemption_id IS NOT NULL)
  OR (type = 'DISCHARGE_REWARD' AND amount BETWEEN 20 AND 50 AND redemption_id IS NULL)
);
