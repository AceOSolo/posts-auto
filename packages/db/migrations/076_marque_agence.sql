-- M12 / ROL-03 (docs/cadrage/02-ce-qui-manque.md) : logo et couleur de l'agence. Les contacts de ses
-- clients les voient à la place de ceux de Rostra : dans l'application, sur la page de validation
-- ouverte depuis un e-mail et dans le rapport mensuel. L'équipe de l'agence garde Rostra.
-- La couleur doit rester lisible sous un texte blanc (contraste AA, vérifié à l'enregistrement).
-- Le logo est petit (300 Ko au plus), en PNG ou JPEG : ce que le rapport PDF sait intégrer.

ALTER TABLE organizations
  ADD COLUMN white_label_color text CHECK (white_label_color IS NULL OR white_label_color ~ '^#[0-9a-f]{6}$'),
  ADD COLUMN white_label_logo bytea CHECK (white_label_logo IS NULL OR octet_length(white_label_logo) BETWEEN 1 AND 300000),
  ADD COLUMN white_label_logo_type text CHECK (white_label_logo_type IS NULL OR white_label_logo_type IN ('image/png', 'image/jpeg')),
  ADD COLUMN white_label_logo_at timestamptz,
  ADD CONSTRAINT organizations_white_label_logo_complete CHECK ((white_label_logo IS NULL) = (white_label_logo_type IS NULL) AND (white_label_logo IS NULL) = (white_label_logo_at IS NULL));
