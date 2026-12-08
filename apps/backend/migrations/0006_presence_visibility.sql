ALTER TABLE utilisateurs ALTER COLUMN presence_visibility SET DEFAULT 'hidden';

UPDATE utilisateurs
   SET presence_visibility = 'hidden'
 WHERE presence_visibility = 'conversations';

ALTER TABLE utilisateurs
    DROP CONSTRAINT utilisateurs_presence_visibility_check,
    ADD CONSTRAINT utilisateurs_presence_visibility_check CHECK (presence_visibility IN ('all', 'hidden'));
