-- Rien ne part à tort, rien ne se perd en silence.

-- VAL-03 : la colonne voit les mêmes espaces que \s en JavaScript (dont l'espace insécable).
-- PostgreSQL 16 ne sait pas modifier une colonne calculée : on la recrée.
ALTER TABLE post_versions DROP COLUMN has_blocking_markers;
ALTER TABLE post_versions ADD COLUMN has_blocking_markers boolean GENERATED ALWAYS AS (
  body ~* '\[[[:space:]   -     　﻿]*[ÀàAa][[:space:]   -     　﻿]+(compl[ÉéEe]ter|v[ÉéEe]rifier)'
) STORED;

-- PUB-04 : après une panne, le post repart seul jusqu'à cette date.
ALTER TABLE posts ADD COLUMN publish_resume_until timestamptz;

-- PUB-03 : issue incertaine, le post a été déclaré en ligne par une personne.
ALTER TABLE posts ADD COLUMN published_declared boolean NOT NULL DEFAULT false;

-- LNK-04 : LinkedIn a refusé ce jeton ; seule une reconnexion efface ce refus.
ALTER TABLE social_tokens ADD COLUMN revoked_at timestamptz;

-- RÈG-07 : un post validé qui revient en validation est annoncé à ceux qui décident (sauf à
-- l'auteur du changement), dans la même transaction, et ses rappels repartent. Les personnes
-- connectées n'écrivent pas dans les notifications : cette fonction le fait, pour un post de
-- leurs espaces, revenu « à valider ».
CREATE FUNCTION app.notify_back_to_validation(target uuid, cause text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  found_post record;
BEGIN
  IF cause NOT IN ('marqueur', 'modification') THEN
    RAISE EXCEPTION 'Motif inconnu : %', cause;
  END IF;
  SELECT p.id, p.workspace_id, p.account_id, a.display_name INTO found_post
  FROM posts p
  JOIN social_accounts a ON a.id = p.account_id
  WHERE p.id = target
    AND p.status = 'a_valider'
    AND p.workspace_id = ANY (app.accessible_workspace_ids());
  IF NOT FOUND THEN
    RETURN;
  END IF;
  UPDATE posts SET reminders_sent = '{}' WHERE id = target;
  INSERT INTO notifications (user_id, workspace_id, kind, channel, payload)
  SELECT d.user_id, found_post.workspace_id, 'post_a_revalider', c.channel,
         jsonb_build_object('postId', found_post.id, 'accountName', found_post.display_name, 'cause', cause)
  FROM (
    SELECT holder_user_id AS user_id FROM social_accounts WHERE id = found_post.account_id AND holder_user_id IS NOT NULL
    UNION
    SELECT user_id FROM account_delegates WHERE account_id = found_post.account_id
  ) d
  CROSS JOIN (VALUES ('email'), ('in_app')) AS c(channel)
  WHERE d.user_id IS DISTINCT FROM app.current_user_id();
END;
$$;
REVOKE ALL ON FUNCTION app.notify_back_to_validation(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notify_back_to_validation(uuid, text) TO app_web;

-- Récapitulatif du lundi : un seul par personne, espace, canal et semaine, même avec deux workers.
DELETE FROM notifications n
USING notifications d
WHERE n.kind = 'recap_hebdo'
  AND d.kind = 'recap_hebdo'
  AND n.user_id = d.user_id
  AND n.workspace_id IS NOT DISTINCT FROM d.workspace_id
  AND n.channel = d.channel
  AND n.payload ->> 'week' = d.payload ->> 'week'
  AND n.id > d.id;

CREATE UNIQUE INDEX notifications_recap_once_idx
  ON notifications (user_id, workspace_id, channel, (payload ->> 'week'))
  WHERE kind = 'recap_hebdo';
