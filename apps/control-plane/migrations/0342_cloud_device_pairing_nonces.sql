-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- Commit-reveal for a device pairing's six-character comparison code. The app commits to its nonce when it issues the
-- code; the device sends its nonce only after it was given that commitment; the app reveals its nonce only after the
-- device's is in. Each value is written once (the store updates only a null column), so neither side's code can be
-- chosen after the other side's random value is known. Rows from before this change have no commitment and can no
-- longer be redeemed; nothing is deployed with the pairing routes on.
ALTER TABLE cloud_v2_device_pairings
  ADD COLUMN approver_commitment text CHECK (approver_commitment ~ '^[0-9a-f]{64}$'),
  ADD COLUMN machine_nonce text CHECK (machine_nonce ~ '^[A-Za-z0-9_-]{43}$'),
  ADD COLUMN approver_nonce text CHECK (approver_nonce ~ '^[A-Za-z0-9_-]{43}$'),
  ADD CONSTRAINT cloud_v2_device_pairings_nonce_order CHECK (
    (machine_nonce IS NULL OR (machine_key IS NOT NULL AND approver_commitment IS NOT NULL))
    AND (approver_nonce IS NULL OR machine_nonce IS NOT NULL));
-- A pairing completes only over both nonces. Not validated: a Dev database may hold pairings confirmed before this.
ALTER TABLE cloud_v2_device_pairings
  ADD CONSTRAINT cloud_v2_device_pairings_confirmed_nonces CHECK (state <> 'confirmed' OR approver_nonce IS NOT NULL) NOT VALID;
