CREATE TABLE participants (
  id TEXT PRIMARY KEY,
  consent_version TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
--> statement-breakpoint
CREATE TABLE presentations (
  id TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id),
  query_id TEXT NOT NULL,
  model_id TEXT NOT NULL,
  model_version TEXT NOT NULL,
  corpus_version TEXT NOT NULL,
  cross_region INTEGER NOT NULL CHECK (cross_region IN (0, 1)),
  candidates_json TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
--> statement-breakpoint
CREATE INDEX presentations_participant_time ON presentations(participant_id, created_at);
--> statement-breakpoint
CREATE TABLE ratings (
  presentation_id TEXT NOT NULL REFERENCES presentations(id),
  candidate_id TEXT NOT NULL,
  similar INTEGER NOT NULL CHECK (similar IN (0, 1)),
  query_listened_ms INTEGER NOT NULL CHECK (query_listened_ms BETWEEN 0 AND 10000),
  candidate_listened_ms INTEGER NOT NULL CHECK (candidate_listened_ms BETWEEN 0 AND 10000),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (presentation_id, candidate_id)
);
