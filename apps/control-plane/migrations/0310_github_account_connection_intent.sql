-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';

-- An attempt for the account's GitHub App connection records what the person
-- asked for when it started, so the callback can keep, replace or refuse the
-- saved connection without changing anything while the browser is open.
ALTER TABLE github_oauth_states
  ADD COLUMN account_intent text CHECK (account_intent IN ('connect','reconnect','switch')),
  ADD COLUMN expected_github_user_id text CHECK (expected_github_user_id ~ '^[1-9][0-9]{0,15}$');
ALTER TABLE cloud_github_oauth_states
  ADD COLUMN account_intent text CHECK (account_intent IN ('connect','reconnect','switch')),
  ADD COLUMN expected_github_user_id text CHECK (expected_github_user_id ~ '^[1-9][0-9]{0,15}$');
