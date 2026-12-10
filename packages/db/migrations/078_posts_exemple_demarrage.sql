-- Démarrage (recette client du 04/12, étape 2) : dès que le site de l'entreprise est connu, Rostra
-- rédige trois posts d'exemple, montrés avant la connexion à LinkedIn. À la première connexion,
-- chacun devient une demande de post pour ce compte : il arrive à valider, adapté à sa voix.
-- sample_posts : [{ body, summary }] ; tried_at : dernier essai (un site illisible n'est retenté
-- qu'au bout d'un jour) ; adopted_at : exemples transformés en demandes, une seule fois.
ALTER TABLE workspaces
  ADD COLUMN sample_posts jsonb,
  ADD COLUMN sample_posts_tried_at timestamptz,
  ADD COLUMN sample_posts_adopted_at timestamptz;
