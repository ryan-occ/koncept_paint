-- Saved mixes and toner calibration shared by every browser signed in to the app.
-- The server also creates this table on start (sync-store.mjs); this file is for applying it by hand.
CREATE TABLE IF NOT EXISTS paint_sync (
  doc_key text PRIMARY KEY,
  value jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
