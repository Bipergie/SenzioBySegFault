ALTER TABLE utilisateurs
    ADD COLUMN presence_visibility text NOT NULL DEFAULT 'conversations'
    CHECK (presence_visibility IN ('all', 'conversations', 'hidden'));

ALTER TABLE messages ADD COLUMN reactions_version integer NOT NULL DEFAULT 0;
