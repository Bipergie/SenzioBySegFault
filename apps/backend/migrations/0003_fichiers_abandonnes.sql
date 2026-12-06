CREATE INDEX fichiers_abandonnes_idx ON fichiers (COALESCE(valide_le, cree_le), id)
    WHERE message_id IS NULL;
