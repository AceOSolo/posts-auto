-- M12 / ROL-04 (docs/cadrage/02-ce-qui-manque.md) : marque blanche des agences. Les e-mails envoyés
-- aux contacts de leurs clients portent le nom choisi par l'agence comme expéditeur.

ALTER TABLE organizations ADD COLUMN white_label_name text CHECK (white_label_name IS NULL OR length(btrim(white_label_name)) BETWEEN 2 AND 60);
