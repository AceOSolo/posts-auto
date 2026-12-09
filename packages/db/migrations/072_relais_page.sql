-- M10 (docs/cadrage/02-ce-qui-manque.md) : un post publié par la page est proposé en relais aux
-- profils de l'espace. Chaque relais est un post du profil (commentaire court dans sa voix, sans
-- visuel), validé par son titulaire, publié comme repartage du post de la page.

ALTER TABLE post_requests ADD COLUMN reshare_of_post_id uuid REFERENCES posts(id) ON DELETE SET NULL;
ALTER TABLE posts ADD COLUMN reshare_of_post_id uuid REFERENCES posts(id) ON DELETE SET NULL;
CREATE INDEX posts_reshare_of_idx ON posts (reshare_of_post_id) WHERE reshare_of_post_id IS NOT NULL;
-- Un post de la page n'est proposé en relais qu'une fois.
CREATE UNIQUE INDEX post_requests_one_reshare_idx ON post_requests (reshare_of_post_id) WHERE reshare_of_post_id IS NOT NULL;
