CREATE INDEX messages_context ON messages(user_id, bot_id, created_at);
--> statement-breakpoint
CREATE VIEW history_source AS
SELECT id AS message_id, item_json ->> '$.role' AS role,
  (SELECT group_concat(
    CASE
      WHEN part.value ->> '$.type' = 'markdown' AND json_type(part.value, '$.text') = 'text'
        THEN part.value ->> '$.text'
      WHEN item_json ->> '$.role' = 'assistant' AND part.value ->> '$.type' = 'interaction'
        AND json_type(part.value, '$.spec.fallback') = 'text' THEN part.value ->> '$.spec.fallback'
    END, char(10) ORDER BY part.key)
   FROM json_each(item_json, '$.parts') AS part WHERE part.type = 'object') AS body
FROM messages
WHERE json_valid(item_json) AND json_type(item_json, '$.parts') = 'array'
  AND item_json ->> '$.status' = 'complete' AND item_json ->> '$.role' IN ('user', 'assistant');
--> statement-breakpoint
CREATE TABLE history_text (
  id INTEGER PRIMARY KEY,
  message_id TEXT NOT NULL UNIQUE,
  role TEXT NOT NULL,
  body TEXT NOT NULL
);
--> statement-breakpoint
CREATE VIRTUAL TABLE history_fts USING fts5(
  owner, member, body, tokenize='trigram case_sensitive 1', content='', contentless_delete=1
);
--> statement-breakpoint
CREATE TRIGGER history_index_insert AFTER INSERT ON history_text BEGIN
  INSERT INTO history_fts(rowid, owner, member, body)
  SELECT NEW.id, '!' || hex(user_id) || '!', '!' || hex(bot_id) || '!', hex(lower(NEW.body)) || '!'
  FROM messages WHERE id = NEW.message_id;
END;
--> statement-breakpoint
CREATE TRIGGER history_index_delete AFTER DELETE ON history_text BEGIN
  DELETE FROM history_fts WHERE rowid = OLD.id;
END;
--> statement-breakpoint
CREATE TRIGGER messages_history_insert AFTER INSERT ON messages BEGIN
  INSERT INTO history_text(message_id, role, body)
  SELECT * FROM history_source WHERE message_id = NEW.id AND body <> '';
END;
--> statement-breakpoint
CREATE TRIGGER messages_history_update AFTER UPDATE OF id, user_id, bot_id, item_json ON messages BEGIN
  DELETE FROM history_text WHERE message_id = OLD.id;
  INSERT INTO history_text(message_id, role, body)
  SELECT * FROM history_source WHERE message_id = NEW.id AND body <> '';
END;
--> statement-breakpoint
CREATE TRIGGER messages_history_delete AFTER DELETE ON messages BEGIN
  DELETE FROM history_text WHERE message_id = OLD.id;
END;
--> statement-breakpoint
INSERT INTO history_text(message_id, role, body)
SELECT * FROM history_source WHERE body <> '';
