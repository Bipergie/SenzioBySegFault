ALTER TABLE utilisateurs ADD COLUMN nom_affiche text
    CHECK (nom_affiche IS NULL OR char_length(nom_affiche) BETWEEN 1 AND 80);

-- Certains navigateurs exposent les statistiques RTP sans indiquer la paire ICE sélectionnée.
ALTER TABLE metriques_qos_appel ALTER COLUMN via_relais_turn DROP NOT NULL;
