-- PLA-06 : synchronisation du planning avec la feuille Google Sheets importée (sens feuille → Rostra).
-- Toutes les heures, les nouvelles cases de la feuille (partagée par lien, en lecture) arrivent dans
-- le planning, avec la correspondance des lignes choisie à l'import. Une case déjà vue n'est jamais
-- reprise : un sujet modifié ou supprimé dans Rostra n'est pas recréé. Le sens Rostra → feuille
-- (case en vert, ligne cochée) demande une connexion Google : il n'est pas fait ici.
CREATE TABLE planning_sheet_syncs (
  workspace_id    uuid PRIMARY KEY REFERENCES workspaces ON DELETE CASCADE,
  url             text NOT NULL CHECK (length(url) BETWEEN 1 AND 500),
  -- Année des semaines de la feuille, choisie à l'import.
  plan_year       int NOT NULL CHECK (plan_year BETWEEN 2020 AND 2100),
  -- Libellé de ligne → cible (format RowTarget de @posts-auto/core).
  row_targets     jsonb NOT NULL,
  -- Cases déjà vues (« ligne | semaine »).
  seen_refs       text[] NOT NULL DEFAULT '{}',
  created_by      uuid REFERENCES users ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_synced_at  timestamptz,
  last_created    int NOT NULL DEFAULT 0,
  -- Code d'erreur de la dernière lecture (feuille_privee, format_non_reconnu, droits…), ou null.
  last_error      text,
  -- Lignes de la feuille sans correspondance : à relier par un nouvel import.
  unmapped_rows   text[] NOT NULL DEFAULT '{}'
);

SELECT app.protect_workspace_table('planning_sheet_syncs', 'SELECT, INSERT, UPDATE, DELETE');
