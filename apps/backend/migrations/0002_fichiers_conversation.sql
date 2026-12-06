-- Le salon est fixé au téléversement et contrôlé à nouveau au rattachement au message.
-- Les fichiers historiques restent lisibles via leur message existant.
ALTER TABLE fichiers
    ADD COLUMN conversation_id uuid REFERENCES conversations (id),
    ADD CONSTRAINT fichiers_conversation_usage_check CHECK (conversation_id IS NULL OR usage = 'piece_jointe'),
    ADD CONSTRAINT fichiers_conversation_message_fkey
        FOREIGN KEY (conversation_id, message_id) REFERENCES messages (conversation_id, id);
