ALTER TABLE devices
  ADD COLUMN supports_bag_purchase boolean NOT NULL DEFAULT true;

CREATE TABLE device_service_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  link_id uuid NOT NULL UNIQUE REFERENCES device_link_sessions(id),
  state text NOT NULL DEFAULT 'CONNECTED_INTRO' CHECK (state IN (
    'CONNECTED_INTRO', 'SERVICE_SELECT', 'DISCHARGE_LOAD',
    'DISCHARGE_WEIGHING', 'DISCHARGE_RESULT', 'PURCHASE_READY',
    'PURCHASE_PROCESSING', 'PURCHASE_RESULT', 'CONTINUE_PROMPT', 'RELEASING'
  )),
  service_type text CHECK (service_type IN ('DISCHARGE', 'BAG_PURCHASE')),
  version integer NOT NULL DEFAULT 1 CHECK (version > 0),
  state_started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  next_transition_at timestamptz,
  completed_service_count integer NOT NULL DEFAULT 0 CHECK (completed_service_count >= 0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state = 'SERVICE_SELECT' AND service_type IS NULL) OR state <> 'SERVICE_SELECT')
);
CREATE INDEX device_service_sessions_transition_idx
  ON device_service_sessions (next_transition_at) WHERE next_transition_at IS NOT NULL;

CREATE TABLE device_service_operations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  service_session_id uuid NOT NULL REFERENCES device_service_sessions(id),
  sequence integer NOT NULL CHECK (sequence > 0),
  type text NOT NULL CHECK (type IN ('DISCHARGE', 'BAG_PURCHASE')),
  status text NOT NULL DEFAULT 'IN_PROGRESS' CHECK (status IN ('IN_PROGRESS', 'COMPLETED', 'FAILED')),
  weight_grams integer CHECK (weight_grams > 0),
  awarded_points integer CHECK (awarded_points BETWEEN 20 AND 50),
  point_transaction_id uuid UNIQUE REFERENCES point_transactions(id),
  payment_amount_won integer,
  payment_mode text CHECK (payment_mode IN ('DEMO')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  completed_at timestamptz,
  UNIQUE (service_session_id, sequence),
  CHECK (
    (type = 'DISCHARGE' AND payment_amount_won IS NULL AND payment_mode IS NULL)
    OR (type = 'BAG_PURCHASE' AND weight_grams IS NULL AND awarded_points IS NULL
      AND point_transaction_id IS NULL AND payment_amount_won = 1000 AND payment_mode = 'DEMO')
  ),
  CHECK (
    (status = 'IN_PROGRESS' AND completed_at IS NULL AND weight_grams IS NULL
      AND awarded_points IS NULL AND point_transaction_id IS NULL)
    OR (status = 'COMPLETED' AND completed_at IS NOT NULL
      AND ((type = 'DISCHARGE' AND weight_grams IS NOT NULL AND awarded_points IS NOT NULL
        AND point_transaction_id IS NOT NULL)
      OR type = 'BAG_PURCHASE'))
    OR status = 'FAILED'
  )
);
CREATE INDEX device_service_operations_session_idx
  ON device_service_operations (service_session_id, sequence DESC);
