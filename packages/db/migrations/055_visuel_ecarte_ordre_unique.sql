-- Une image écartée ne part plus, un départ manuel ne donne qu'un ordre de publier, et un double
-- clic à l'échéance d'un lien reçoit une seule réponse.

-- La demande de visuel a annulé une validation : ceux qui décident sont prévenus de son issue.
ALTER TABLE visual_tasks ADD COLUMN from_validated boolean NOT NULL DEFAULT false;

-- Heure du premier clic d'une même rafale, inscrite avant de prendre le verrou du post.
ALTER TABLE approval_links ADD COLUMN click_started_at timestamptz;

-- Un nouveau visuel demandé sur un post validé est annoncé dans la transaction de la demande.
CREATE OR REPLACE FUNCTION app.notify_back_to_validation(target uuid, cause text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  found_post record;
BEGIN
  IF cause NOT IN ('marqueur', 'modification', 'visuel_demande') THEN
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

-- Posts déjà validés dont l'image a été écartée avant ce correctif : ils quittent l'état validé.
WITH discarded AS (
  SELECT p.id, p.workspace_id, p.account_id, a.display_name, a.holder_user_id
  FROM posts p
  JOIN social_accounts a ON a.id = p.account_id
  WHERE p.status = 'valide'
    AND EXISTS (SELECT 1 FROM visual_tasks t WHERE t.post_id = p.id)
), moved AS (
  UPDATE posts p
  SET status = 'a_valider', reminders_sent = '{}', next_publish_attempt_at = NULL, publish_lease_until = NULL,
      publish_resume_until = NULL, last_error = NULL, published_manually = false, manual_send_id = NULL
  FROM discarded d
  WHERE p.id = d.id
  RETURNING p.id
), history AS (
  INSERT INTO post_status_history (workspace_id, post_id, from_status, to_status, actor_kind, reason, at)
  SELECT d.workspace_id, d.id, 'valide', 'a_valider', 'system', 'Nouveau visuel demandé : l’image actuelle est écartée, nouvelle validation nécessaire', now()
  FROM discarded d
  RETURNING post_id
), flagged AS (
  UPDATE visual_tasks t SET from_validated = true FROM discarded d WHERE t.post_id = d.id RETURNING t.post_id
)
INSERT INTO notifications (user_id, workspace_id, kind, channel, payload)
SELECT people.user_id, d.workspace_id, 'post_a_revalider', c.channel,
       jsonb_build_object('postId', d.id, 'accountName', d.display_name, 'cause', 'visuel_demande')
FROM discarded d
CROSS JOIN LATERAL (
  SELECT d.holder_user_id AS user_id WHERE d.holder_user_id IS NOT NULL
  UNION
  SELECT g.user_id FROM account_delegates g WHERE g.account_id = d.account_id
) people
CROSS JOIN (VALUES ('email'), ('in_app')) AS c(channel);

-- Ordres de publication encore en file pour un même départ : un seul reste.
UPDATE notifications n
SET delivery_status = 'skipped', last_error = 'Un seul ordre de publication par départ'
WHERE n.kind = 'publication_manuelle'
  AND n.channel = 'email'
  AND n.delivery_status IS NULL
  AND EXISTS (
    SELECT 1
    FROM notifications o
    WHERE o.kind = 'publication_manuelle'
      AND o.channel = 'email'
      AND o.payload ->> 'sendId' = n.payload ->> 'sendId'
      AND (o.delivery_status = 'sent' OR (o.delivery_status IS NULL AND o.id < n.id))
  );

-- Les ordres désignent leur destinataire : la base refuse un second ordre pour un même départ.
CREATE UNIQUE INDEX notifications_one_manual_order_idx
  ON notifications ((payload ->> 'sendId'))
  WHERE kind = 'publication_manuelle' AND channel = 'email' AND payload ? 'publisherId';
