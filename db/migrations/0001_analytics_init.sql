-- gatekeeper_analytics: synthetic data, shared across tenants (DB1).
-- Money is integer cents. The runner wraps this file in one transaction.
CREATE SCHEMA analytics;

CREATE TABLE analytics.customers (
  id          integer PRIMARY KEY,
  name        text NOT NULL,
  region      text NOT NULL,
  notes       text,
  signed_up   date NOT NULL
);

CREATE TABLE analytics.orders (
  id           integer PRIMARY KEY,
  customer_id  integer NOT NULL REFERENCES analytics.customers (id),
  status       text NOT NULL,
  amount_cents bigint NOT NULL CHECK (amount_cents >= 0),
  memo         text,
  ordered_at   timestamptz NOT NULL
);

CREATE TABLE analytics.support_metrics (
  id               integer PRIMARY KEY,
  customer_id      integer NOT NULL REFERENCES analytics.customers (id),
  subject          text NOT NULL,
  comment          text,
  response_minutes integer NOT NULL CHECK (response_minutes >= 0),
  recorded_at      timestamptz NOT NULL
);

CREATE TABLE analytics.daily_revenue (
  day           date NOT NULL,
  region        text NOT NULL,
  revenue_cents bigint NOT NULL CHECK (revenue_cents >= 0),
  order_count   integer NOT NULL CHECK (order_count >= 0),
  annotation    text,
  PRIMARY KEY (day, region)
);
