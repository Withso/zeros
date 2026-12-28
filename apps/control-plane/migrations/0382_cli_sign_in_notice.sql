-- zeros-migration: expand
SET LOCAL lock_timeout = '5s';
ALTER TYPE security_event_kind ADD VALUE IF NOT EXISTS 'account.cli_signed_in';

-- zeros-expand-exception: widen-check Allow the command-line sign-in template alongside all earlier templates
ALTER TABLE security_notification_outbox
  DROP CONSTRAINT security_notification_outbox_template_check,
  ADD CONSTRAINT security_notification_outbox_template_check CHECK (template IN (
    'account_identity_disabled', 'account_recovered',
    'sessions_revoked', 'organization_access_revoked',
    'account_deletion_scheduled', 'account_deletion_restored',
    'account_deletion_completed', 'organization_deletion_scheduled',
    'organization_deletion_restored', 'organization_deletion_completed',
    'cli_signed_in'
  )) NOT VALID;
