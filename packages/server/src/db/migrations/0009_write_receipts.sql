CREATE TABLE write_receipts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  pending_id TEXT,
  message_id TEXT REFERENCES messages(id) ON DELETE SET NULL,
  created_at INTEGER DEFAULT (unixepoch('subsec') * 1000) NOT NULL,
  PRIMARY KEY(user_id, client_request_id)
);
--> statement-breakpoint
CREATE UNIQUE INDEX write_receipts_message ON write_receipts(message_id);
