-- M1 (docs/cadrage/02-ce-qui-manque.md) : voix apprise sur les anciens posts du titulaire.
--
-- Le titulaire dépose l'archive de ses données LinkedIn (ou son seul fichier des partages).
-- Seuls les textes de ses posts sont lus ; ils deviennent des exemples « à imiter » marqués
-- « archive », et l'IA en tire une empreinte de voix, visible et modifiable. Rien n'est
-- utilisé sans le consentement à l'apprentissage du titulaire (LNK-09).

ALTER TABLE reference_posts
  ADD COLUMN source text NOT NULL DEFAULT 'colle' CHECK (source IN ('colle', 'archive')),
  ADD COLUMN published_at timestamptz;
CREATE INDEX reference_posts_archive_idx ON reference_posts (account_id, published_at DESC) WHERE source = 'archive';

CREATE TABLE voice_fingerprints (
  account_id   uuid PRIMARY KEY,
  workspace_id uuid NOT NULL,
  -- Un point par ligne, 8 au plus.
  summary      text NOT NULL DEFAULT '' CHECK (length(summary) <= 4000),
  sample_count integer NOT NULL DEFAULT 0 CHECK (sample_count >= 0),
  -- Personne qui a modifié l'empreinte à la main (null : telle que tirée par l'IA).
  edited_by    uuid REFERENCES users ON DELETE SET NULL,
  created_by   uuid REFERENCES users ON DELETE SET NULL,
  updated_at   timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (account_id, workspace_id) REFERENCES social_accounts (id, workspace_id) ON DELETE CASCADE
);
CREATE TRIGGER voice_fingerprints_touch BEFORE UPDATE ON voice_fingerprints FOR EACH ROW EXECUTE FUNCTION app.touch_updated_at();

SELECT app.protect_workspace_table('voice_fingerprints', 'SELECT, INSERT, UPDATE, DELETE');
