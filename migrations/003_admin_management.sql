-- Administrator credentials and sessions are independent of nickname login.
CREATE TABLE admin_accounts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username text NOT NULL UNIQUE CHECK (username ~ '^[A-Za-z0-9_.-]{3,64}$'),
  password_hash text NOT NULL CHECK (length(password_hash) > 0),
  role text NOT NULL CHECK (role IN ('OWNER', 'OPERATOR', 'VIEWER')),
  is_active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE admin_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  admin_id uuid NOT NULL REFERENCES admin_accounts(id),
  token_hash text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  CHECK (expires_at > created_at)
);
CREATE INDEX admin_sessions_account_idx ON admin_sessions (admin_id);
CREATE INDEX admin_sessions_expiry_idx ON admin_sessions (expires_at) WHERE revoked_at IS NULL;

ALTER TABLE users ADD COLUMN status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'WITHDRAWN'));
ALTER TABLE users ADD COLUMN last_login_at timestamptz;
ALTER TABLE users ADD COLUMN last_device_access_at timestamptz;
ALTER TABLE users ADD COLUMN withdrawn_at timestamptz;
-- Existing users keep unknown historical timestamps as NULL. This records when
-- observation began, and deliberately does not fabricate earlier activity.
ALTER TABLE users ADD COLUMN activity_tracking_started_at timestamptz NOT NULL DEFAULT clock_timestamp();
ALTER TABLE users ADD COLUMN activity_has_earlier_gap boolean NOT NULL DEFAULT true;
ALTER TABLE users ALTER COLUMN activity_has_earlier_gap SET DEFAULT false;
ALTER TABLE users ADD CONSTRAINT users_withdrawal_status CHECK ((status = 'WITHDRAWN') = (withdrawn_at IS NOT NULL));
ALTER TABLE device_link_sessions ADD COLUMN end_reason text;
CREATE INDEX users_admin_created_idx ON users (created_at DESC, id DESC);
CREATE INDEX users_admin_login_idx ON users (last_login_at DESC, id DESC);
CREATE INDEX users_admin_access_idx ON users (last_device_access_at DESC, id DESC);

CREATE TABLE member_access_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid REFERENCES users(id),
  event_type text NOT NULL,
  result text NOT NULL CHECK (result IN ('SUCCESS', 'FAILURE')),
  result_code text,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  device_id uuid REFERENCES devices(id),
  link_id uuid REFERENCES device_link_sessions(id),
  correlation_id uuid NOT NULL
);
CREATE INDEX member_access_logs_user_idx ON member_access_logs (user_id, occurred_at DESC, id DESC);
CREATE INDEX member_access_logs_device_idx ON member_access_logs (device_id, occurred_at DESC, id DESC);
CREATE INDEX member_access_logs_time_idx ON member_access_logs (occurred_at DESC, id DESC);

CREATE TABLE admin_audit_logs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  target_type text NOT NULL CHECK (target_type IN ('USER', 'DEVICE')),
  target_id uuid NOT NULL,
  admin_id uuid NOT NULL REFERENCES admin_accounts(id),
  action text NOT NULL,
  reason text NOT NULL,
  changes jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  correlation_id uuid NOT NULL
);
CREATE INDEX admin_audit_logs_target_idx ON admin_audit_logs (target_type, target_id, occurred_at DESC, id DESC);
CREATE INDEX admin_audit_logs_time_idx ON admin_audit_logs (occurred_at DESC, id DESC);

CREATE TABLE admin_idempotency_records (
  admin_id uuid NOT NULL REFERENCES admin_accounts(id),
  operation text NOT NULL,
  key text NOT NULL CHECK (length(key) BETWEEN 8 AND 200),
  request_hash text NOT NULL,
  response_status integer NOT NULL CHECK (response_status BETWEEN 200 AND 299),
  response_body jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (admin_id, operation, key)
);
