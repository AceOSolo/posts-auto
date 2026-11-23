-- La décision du titulaire est toujours respectée, et rien ne part hors des règles.

-- VAL-03 : une seule définition des marqueurs en base, le pendant de hasBlockingMarkers().
-- Le texte est lu tel qu'il se voit : sans caractères invisibles (formats Unicode et caractères
-- ignorables), puis en forme NFKC (accents combinants, crochets pleine largeur, ligatures).
-- Le texte stocké n'est pas modifié. Un test compare cette fonction et le code sur le même jeu
-- de cas et sur tous les caractères invisibles d'Unicode.
CREATE FUNCTION app.has_blocking_markers(content text) RETURNS boolean
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT normalize(
           regexp_replace(
             content,
             '[­͏؀-؅؜۝܏࢐࢑࣢ᅟᅠ឴឵᠋-᠏​-‏‪-‮⁠-⁯ㅤ︀-️﻿ﾠ￰-￻\U000110BD\U000110CD\U00013430-\U0001343F\U0001BCA0-\U0001BCA3\U0001D173-\U0001D17A\U000E0000-\U000E0FFF]',
             '',
             'g'
           ),
           NFKC
         ) ~* '\[[ \t\n\v\f\r   ]*[ÀàAa][ \t\n\v\f\r   ]+(compl[ÉéEe]ter|v[ÉéEe]rifier)'
$$;
REVOKE ALL ON FUNCTION app.has_blocking_markers(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.has_blocking_markers(text) TO app_web, app_worker;

-- PostgreSQL ne sait pas modifier une colonne calculée : on la recrée, ce qui recalcule toutes
-- les versions existantes.
ALTER TABLE post_versions DROP COLUMN has_blocking_markers;
ALTER TABLE post_versions ADD COLUMN has_blocking_markers boolean GENERATED ALWAYS AS (app.has_blocking_markers(body)) STORED;

-- Le premier commentaire part sur LinkedIn comme le texte : même détection, même blocage.
ALTER TABLE posts ADD COLUMN first_comment_has_markers boolean NOT NULL
  GENERATED ALWAYS AS (coalesce(app.has_blocking_markers(first_comment), false)) STORED;

-- Le titulaire a repris un post validé par quelqu'un d'autre : cette personne en est prévenue,
-- dans la même transaction. Les personnes connectées n'écrivent pas dans les notifications.
CREATE FUNCTION app.notify_validation_overridden(target uuid, decision text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, pg_temp AS $$
DECLARE
  found_post record;
  validator uuid;
BEGIN
  IF decision NOT IN ('refuse', 'modif') THEN
    RAISE EXCEPTION 'Décision inconnue : %', decision;
  END IF;
  SELECT p.id, p.workspace_id, a.display_name INTO found_post
  FROM posts p
  JOIN social_accounts a ON a.id = p.account_id
  WHERE p.id = target
    AND p.status = decision
    AND p.workspace_id = ANY (app.accessible_workspace_ids());
  IF NOT FOUND THEN
    RETURN;
  END IF;
  SELECT h.actor_user_id INTO validator
  FROM post_status_history h
  WHERE h.post_id = target AND h.to_status = 'valide' AND h.from_status = 'a_valider'
  ORDER BY h.id DESC
  LIMIT 1;
  IF validator IS NULL OR validator = app.current_user_id() THEN
    RETURN;
  END IF;
  INSERT INTO notifications (user_id, workspace_id, kind, channel, payload)
  SELECT validator, found_post.workspace_id, 'post_a_revalider', c.channel,
         jsonb_build_object('postId', found_post.id, 'accountName', found_post.display_name, 'cause', 'titulaire', 'decision', decision)
  FROM (VALUES ('email'), ('in_app')) AS c(channel);
END;
$$;
REVOKE ALL ON FUNCTION app.notify_validation_overridden(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.notify_validation_overridden(uuid, text) TO app_web;
