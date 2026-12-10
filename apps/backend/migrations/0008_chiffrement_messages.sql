-- Le migrateur a déjà préparé les textes chiffrés dans la table temporaire.
CREATE FUNCTION pg_temp.texte_chiffre_message(message_id uuid) RETURNS bytea
LANGUAGE plpgsql STABLE STRICT AS $$
DECLARE
    resultat bytea;
BEGIN
    SELECT texte INTO STRICT resultat FROM pg_temp.migration_textes_chiffres WHERE id = message_id;
    RETURN resultat;
END;
$$;

-- Le changement de type réécrit la table. Les pièces jointes seules gardent un texte NULL.
ALTER TABLE messages DROP CONSTRAINT messages_texte_check;
ALTER TABLE messages ALTER COLUMN texte TYPE bytea
    USING (CASE WHEN texte IS NOT NULL THEN pg_temp.texte_chiffre_message(id) END);
ALTER TABLE messages RENAME COLUMN texte TO texte_chiffre;
ALTER TABLE messages ADD CONSTRAINT messages_texte_chiffre_check
    CHECK (texte_chiffre IS NULL OR (octet_length(texte_chiffre) >= 30 AND substring(texte_chiffre FOR 1) = '\x01'::bytea));
DROP FUNCTION pg_temp.texte_chiffre_message(uuid);

CREATE TABLE chiffrement_messages (
    unique_ligne boolean PRIMARY KEY DEFAULT true CHECK (unique_ligne),
    empreinte_cle text NOT NULL CHECK (empreinte_cle ~ '^[0-9a-f]{64}$')
);
