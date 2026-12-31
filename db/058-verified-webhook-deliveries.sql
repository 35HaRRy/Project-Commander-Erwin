-- Only signature-verified opaque delivery fingerprints are persisted. No payload, signature,
-- authentication secret or response URL is stored. The primary key is shared across API replicas.
CREATE TABLE verified_webhook_deliveries (
  provider text NOT NULL CHECK (provider IN ('jira', 'slack')),
  delivery_digest text NOT NULL CHECK (delivery_digest ~ '^[0-9a-f]{64}$'),
  claim_token uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('processing', 'completed', 'failed')),
  attempt integer NOT NULL CHECK (attempt > 0),
  received_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  updated_at timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (provider, delivery_digest)
);
GRANT SELECT, INSERT, UPDATE ON verified_webhook_deliveries TO control_writer;
GRANT SELECT ON verified_webhook_deliveries TO event_reader, maintenance_reader;
