CREATE TABLE bot_avatars (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bot_id TEXT NOT NULL,
  slot TEXT NOT NULL,
  id TEXT NOT NULL UNIQUE,
  mime TEXT NOT NULL,
  bytes BLOB NOT NULL,
  PRIMARY KEY(user_id, bot_id, slot),
  FOREIGN KEY(user_id, bot_id) REFERENCES bots(user_id, slug) ON DELETE CASCADE,
  CONSTRAINT bot_avatars_slot CHECK(slot IN ('still', 'idle', 'thinking', 'working', 'waiting', 'error')),
  CONSTRAINT bot_avatars_mime CHECK(mime IN ('image/png', 'image/apng', 'image/jpeg', 'image/webp', 'image/gif', 'video/webm', 'video/mp4')),
  CONSTRAINT bot_avatars_size CHECK(typeof(bytes) = 'blob' AND length(bytes) BETWEEN 1 AND 5242880)
);
