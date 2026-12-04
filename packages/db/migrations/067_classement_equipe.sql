-- M11 (docs/cadrage/02-ce-qui-manque.md), décision D5 : les chiffres de l'équipe sont visibles de
-- tous ; le classement nominatif ne montre que les personnes qui ont choisi d'y figurer. La
-- participation reste volontaire (salariés, section 10.2 du cahier des charges).

ALTER TABLE workspace_members ADD COLUMN leaderboard_opt_in boolean NOT NULL DEFAULT false;
