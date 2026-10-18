-- Initial contract schema. Catalog/device rows are created by explicit operator
-- actions; startup never resets data or inserts invented products or locations.

CREATE TABLE users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  nickname text NOT NULL CHECK (nickname ~ '^[가-힣A-Za-z0-9_-]{2,12}$'),
  nickname_key text NOT NULL UNIQUE,
  point_balance integer NOT NULL DEFAULT 0 CHECK (point_balance >= 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_nickname_key_matches CHECK (nickname_key = lower(nickname))
);

CREATE TABLE auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) > 0),
  user_id uuid NOT NULL REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  UNIQUE (id, user_id),
  CHECK (expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX auth_sessions_user_idx ON auth_sessions (user_id);
CREATE INDEX auth_sessions_expiry_idx ON auth_sessions (expires_at) WHERE revoked_at IS NULL;

CREATE TABLE shop_products (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  brand text NOT NULL,
  price_points integer NOT NULL CHECK (price_points > 0),
  image_url text,
  description text,
  category text,
  is_available boolean NOT NULL DEFAULT true,
  sort_order integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX shop_products_listing_idx ON shop_products (sort_order, id) WHERE is_available;

CREATE TABLE redemptions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  product_id uuid NOT NULL REFERENCES shop_products(id),
  product_name_snapshot text NOT NULL,
  brand_snapshot text,
  price_points_snapshot integer NOT NULL CHECK (price_points_snapshot > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, user_id)
);
CREATE INDEX redemptions_user_history_idx ON redemptions (user_id, created_at DESC, id DESC);
CREATE INDEX redemptions_product_idx ON redemptions (product_id);

CREATE TABLE point_transactions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  type text NOT NULL CHECK (type IN ('SIGNUP_BONUS', 'SHOP_REDEMPTION')),
  amount integer NOT NULL,
  balance_after integer NOT NULL CHECK (balance_after >= 0),
  description text NOT NULL,
  event_key text NOT NULL UNIQUE CHECK (length(event_key) > 0),
  redemption_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (redemption_id, user_id) REFERENCES redemptions(id, user_id),
  CHECK (
    (type = 'SIGNUP_BONUS' AND amount = 5000 AND redemption_id IS NULL)
    OR (type = 'SHOP_REDEMPTION' AND amount < 0 AND redemption_id IS NOT NULL)
  )
);
CREATE UNIQUE INDEX point_transactions_signup_once_idx ON point_transactions (user_id) WHERE type = 'SIGNUP_BONUS';
CREATE INDEX point_transactions_user_history_idx ON point_transactions (user_id, created_at DESC, id DESC);

CREATE TABLE demo_coupons (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES users(id),
  redemption_id uuid NOT NULL UNIQUE,
  display_code text NOT NULL UNIQUE CHECK (display_code LIKE 'DEMO-%'),
  image_url_snapshot text,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  FOREIGN KEY (redemption_id, user_id) REFERENCES redemptions(id, user_id),
  CHECK (expires_at IS NULL OR expires_at > created_at)
);
CREATE INDEX demo_coupons_user_history_idx ON demo_coupons (user_id, created_at DESC, id DESC);

CREATE TABLE idempotency_records (
  user_id uuid NOT NULL REFERENCES users(id),
  operation text NOT NULL CHECK (length(operation) > 0),
  key text NOT NULL CHECK (length(key) > 0),
  request_hash text NOT NULL CHECK (length(request_hash) > 0),
  state text NOT NULL CHECK (state IN ('PROCESSING', 'COMPLETED')),
  response_status integer,
  response_body jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  PRIMARY KEY (user_id, operation, key),
  CHECK (expires_at > created_at),
  CHECK (
    (state = 'PROCESSING' AND response_status IS NULL AND response_body IS NULL)
    OR (state = 'COMPLETED' AND response_status IS NOT NULL AND response_status BETWEEN 200 AND 599 AND response_body IS NOT NULL)
  )
);
CREATE INDEX idempotency_records_expiry_idx ON idempotency_records (expires_at);

CREATE TABLE stations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  address text NOT NULL,
  region text NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  demo_status text NOT NULL DEFAULT 'AVAILABLE' CHECK (demo_status IN ('AVAILABLE', 'MAINTENANCE', 'UNAVAILABLE')),
  supports_bag_purchase boolean NOT NULL DEFAULT false,
  description text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stations_region_idx ON stations (region);

CREATE TABLE devices (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  station_id uuid REFERENCES stations(id),
  name text NOT NULL CHECK (length(btrim(name)) > 0),
  status text NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'DISABLED')),
  qr_token text NOT NULL UNIQUE CHECK (length(qr_token) > 0),
  qr_version integer NOT NULL DEFAULT 1 CHECK (qr_version > 0),
  registered_at timestamptz,
  latitude double precision CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision CHECK (longitude BETWEEN -180 AND 180),
  location_accuracy_meters double precision CHECK (location_accuracy_meters >= 0 AND location_accuracy_meters < 'Infinity'::double precision),
  location_captured_at timestamptz CHECK (isfinite(location_captured_at)),
  location_updated_at timestamptz CHECK (isfinite(location_updated_at)),
  location_source text CHECK (location_source IN ('DEVICE', 'ADMIN')),
  is_map_visible boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT devices_complete_location CHECK (
    (latitude IS NULL AND longitude IS NULL AND location_accuracy_meters IS NULL
      AND location_captured_at IS NULL AND location_updated_at IS NULL AND location_source IS NULL)
    OR (latitude IS NOT NULL AND longitude IS NOT NULL
      AND location_captured_at IS NOT NULL AND location_updated_at IS NOT NULL AND location_source IS NOT NULL)
  ),
  CONSTRAINT devices_registration_needs_location CHECK (registered_at IS NULL OR latitude IS NOT NULL)
);
CREATE INDEX devices_station_idx ON devices (station_id) WHERE station_id IS NOT NULL;
CREATE INDEX devices_public_listing_idx ON devices (created_at DESC, id DESC)
  WHERE registered_at IS NOT NULL AND status = 'ACTIVE' AND is_map_visible;

CREATE TABLE device_credentials (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id uuid NOT NULL REFERENCES devices(id),
  token_hash text NOT NULL UNIQUE CHECK (length(token_hash) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  device_info jsonb,
  CHECK (expires_at > created_at),
  CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CHECK (device_info IS NULL OR jsonb_typeof(device_info) = 'object')
);
-- Expired credentials still count until explicitly revoked before replacement.
CREATE UNIQUE INDEX device_credentials_one_unrevoked_idx ON device_credentials (device_id) WHERE revoked_at IS NULL;
CREATE INDEX device_credentials_device_idx ON device_credentials (device_id);
CREATE INDEX device_credentials_expiry_idx ON device_credentials (expires_at) WHERE revoked_at IS NULL;

CREATE TABLE device_enrollments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id uuid NOT NULL REFERENCES devices(id),
  code_hash text NOT NULL UNIQUE CHECK (length(code_hash) > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  CHECK (expires_at >= created_at),
  CHECK (used_at IS NULL OR used_at >= created_at)
);
CREATE INDEX device_enrollments_device_idx ON device_enrollments (device_id);
CREATE INDEX device_enrollments_expiry_idx ON device_enrollments (expires_at) WHERE used_at IS NULL;

CREATE TABLE device_qr_revocations (
  token_hash text PRIMARY KEY CHECK (length(token_hash) > 0),
  device_id uuid NOT NULL REFERENCES devices(id),
  qr_version integer NOT NULL CHECK (qr_version > 0),
  revoked_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (device_id, qr_version)
);
CREATE INDEX device_qr_revocations_time_idx ON device_qr_revocations (revoked_at);

CREATE TABLE device_link_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id uuid NOT NULL REFERENCES devices(id),
  user_id uuid NOT NULL REFERENCES users(id),
  auth_session_id uuid NOT NULL,
  status text NOT NULL DEFAULT 'LINKED' CHECK (status IN ('LINKED', 'EXPIRED', 'RELEASED')),
  linked_at timestamptz NOT NULL DEFAULT now(),
  link_expires_at timestamptz NOT NULL,
  released_at timestamptz,
  UNIQUE (id, device_id),
  FOREIGN KEY (auth_session_id, user_id) REFERENCES auth_sessions(id, user_id),
  CHECK (link_expires_at > linked_at),
  CHECK (status <> 'LINKED' OR released_at IS NULL),
  CHECK (released_at IS NULL OR released_at >= linked_at)
);
-- Expired LINKED rows must be transitioned before claiming another device.
CREATE UNIQUE INDEX device_link_sessions_one_link_per_user_idx ON device_link_sessions (user_id) WHERE status = 'LINKED';
CREATE INDEX device_link_sessions_device_history_idx ON device_link_sessions (device_id, linked_at DESC, id DESC);
CREATE INDEX device_link_sessions_auth_idx ON device_link_sessions (auth_session_id);
CREATE INDEX device_link_sessions_expiry_idx ON device_link_sessions (link_expires_at) WHERE status = 'LINKED';

CREATE TABLE device_occupancies (
  device_id uuid PRIMARY KEY REFERENCES devices(id),
  active_link_id uuid NOT NULL UNIQUE,
  CONSTRAINT device_occupancies_matching_link FOREIGN KEY (active_link_id, device_id)
    REFERENCES device_link_sessions(id, device_id)
);
