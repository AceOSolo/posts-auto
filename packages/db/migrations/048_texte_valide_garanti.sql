-- Un texte qui part sur LinkedIn est toujours celui que le titulaire a validé.

-- VAL-03 : la détection des marqueurs ne dépend plus de la forme Unicode. « À » écrit « A » suivi
-- d'un accent combinant (copier-coller depuis un PDF) est un marqueur. Le texte stocké n'est pas
-- modifié : seule la lecture passe par la forme composée, comme hasBlockingMarkers().
-- PostgreSQL 16 ne sait pas modifier une colonne calculée : on la recrée, ce qui recalcule
-- toutes les versions existantes.
ALTER TABLE post_versions DROP COLUMN has_blocking_markers;
ALTER TABLE post_versions ADD COLUMN has_blocking_markers boolean GENERATED ALWAYS AS (
  normalize(body, NFC) ~* '\[[[:space:]   -     　﻿]*[ÀàAa][[:space:]   -     　﻿]+(compl[ÉéEe]ter|v[ÉéEe]rifier)'
) STORED;

-- LNK-05 : date de la dernière déconnexion. Un envoi commencé avant cette date et qui échoue
-- ensuite ne reprogramme aucune relance, même si le compte a été reconnecté entre-temps.
ALTER TABLE social_accounts ADD COLUMN disconnected_at timestamptz;
