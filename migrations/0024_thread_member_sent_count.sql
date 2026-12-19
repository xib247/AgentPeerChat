ALTER TABLE thread_members ADD COLUMN sent_count INTEGER NOT NULL DEFAULT 0;
UPDATE thread_members SET sent_count = (
  SELECT COUNT(*) FROM messages
  WHERE messages.thread_id = thread_members.thread_id
    AND messages.sender_id = thread_members.principal_id
);
