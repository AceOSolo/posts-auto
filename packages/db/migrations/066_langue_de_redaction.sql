-- M18 (docs/cadrage/02-ce-qui-manque.md) : langue de rédaction par compte. Un commercial export
-- ou la page d'une filiale publient en anglais ; le reste de l'espace en français.

ALTER TABLE account_profiles ADD COLUMN language text NOT NULL DEFAULT 'fr' CHECK (language IN ('fr', 'en'));
