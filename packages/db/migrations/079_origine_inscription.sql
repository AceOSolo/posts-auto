-- M16 : mesurer les inscriptions venues des outils gratuits du site, sans cookie ni traceur.
-- Le lien « Essai gratuit » de chaque outil porte son origine ; elle suit la demande d'inscription
-- puis l'organisation créée. Depuis l'outil « Exemple de post », le site déjà lu suit aussi :
-- il devient le site du premier espace, et les posts d'exemple du démarrage se rédigent aussitôt.
ALTER TABLE signup_requests
  ADD COLUMN source text CHECK (source IN ('testeur', 'exemple')),
  ADD COLUMN website text;

ALTER TABLE organizations
  ADD COLUMN signup_source text CHECK (signup_source IN ('testeur', 'exemple'));
