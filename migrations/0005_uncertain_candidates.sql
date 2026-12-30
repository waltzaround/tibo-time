ALTER TABLE alerts ADD COLUMN held_at INTEGER;
ALTER TABLE alerts ADD COLUMN evidence_key TEXT;
ALTER TABLE alerts ADD COLUMN tentative_sent_at INTEGER;
ALTER TABLE alerts ADD COLUMN tentative_discord_message_id TEXT;
ALTER TABLE alerts ADD COLUMN tentative_slack_sent_at INTEGER;
CREATE INDEX alerts_recent_evidence ON alerts(username, published_at);
CREATE INDEX alerts_held ON alerts(username, held_at, sent_at, dismissed_at);
