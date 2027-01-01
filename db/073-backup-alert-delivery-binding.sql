-- Scope-specific, receipt-bound evidence only. No provider token, address,
-- message body or raw claim token is stored here.
CREATE TABLE backup_alert_delivery_attempts (
  notification_id uuid NOT NULL REFERENCES background_notifications(notification_id) ON DELETE CASCADE,
  claim_ref text PRIMARY KEY CHECK (claim_ref ~ '^[a-f0-9]{64}$'),
  consumer_ref text NOT NULL CHECK (consumer_ref ~ '^[a-f0-9]{64}$'),
  destination_ref text NOT NULL CHECK (destination_ref ~ '^[a-f0-9]{64}$'),
  sender_ref text NOT NULL CHECK (sender_ref ~ '^[a-f0-9]{64}$'),
  outcome text CHECK (outcome IN ('delivered','rejected','delivery-uncertain')),
  receipt_ref text UNIQUE CHECK (receipt_ref ~ '^[a-f0-9]{64}$'),
  CHECK ((outcome IS NOT DISTINCT FROM 'delivered') = (receipt_ref IS NOT NULL)),
  created_at timestamptz(3) NOT NULL,
  updated_at timestamptz(3) NOT NULL
);
GRANT SELECT, INSERT ON backup_alert_delivery_attempts TO maintenance_writer;
GRANT UPDATE (outcome, receipt_ref, updated_at) ON backup_alert_delivery_attempts TO maintenance_writer;
GRANT SELECT ON backup_alert_delivery_attempts TO maintenance_reader;
