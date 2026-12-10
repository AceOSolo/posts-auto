-- M11 : défi d'équipe. Le propriétaire ou un administrateur de l'espace fixe un objectif collectif :
-- nombre de posts publiés sur les profils de l'équipe dans le mois. Il vaut pour chaque mois jusqu'à
-- ce qu'on le change ; la progression repart de zéro le 1er. Aucun chiffre individuel (D5).
ALTER TABLE workspaces
  ADD COLUMN team_goal_posts integer CHECK (team_goal_posts BETWEEN 1 AND 500);
