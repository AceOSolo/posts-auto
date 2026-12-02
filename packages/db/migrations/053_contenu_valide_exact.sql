-- Ce qui part est exactement ce que le titulaire a vu et validé, texte et image.

-- Un visuel rendu reprend les mots du post : on retient la version du texte dont il est tiré, et
-- celle pour laquelle une personne qui décide a expressément gardé l'image. Sans l'une ni l'autre
-- pour la version courante, l'image est à revoir avant toute validation et tout départ.
ALTER TABLE post_media
  ADD COLUMN visual_text_version_id uuid REFERENCES post_versions (id) ON DELETE SET NULL,
  ADD COLUMN visual_kept_version_id uuid REFERENCES post_versions (id) ON DELETE SET NULL;

-- Visuels existants : la dernière version antérieure à l'image, ou la première version du post.
-- Une reprise qui a seulement recopié le visuel de l'ancien post reste sans version : à revoir.
UPDATE post_media pm
SET visual_text_version_id = COALESCE(
  (
    SELECT v.id FROM post_versions v
    WHERE v.post_id = pm.post_id AND v.created_at <= m.created_at
    ORDER BY v.revision DESC
    LIMIT 1
  ),
  CASE WHEN p.replaces_post_id IS NULL THEN (
    SELECT v.id FROM post_versions v WHERE v.post_id = pm.post_id ORDER BY v.revision LIMIT 1
  ) END
)
FROM media_assets m, posts p
WHERE m.id = pm.asset_id AND p.id = pm.post_id AND m.kind = 'rendered';

-- PUB-09 : chaque départ par e-mail a son identifiant. Un e-mail d'un départ annulé ne part plus,
-- même si le post repart ensuite.
ALTER TABLE posts ADD COLUMN manual_send_id uuid;
