-- Intentionally empty. This version originally soft-deleted specific duplicate
-- listings in the production directory. The file remains so migration history
-- stays aligned with existing databases. If you add this schema to a directory
-- that already has contacts, resolve duplicate phone numbers before the next
-- migration creates the unique phone index.
SELECT 1;
