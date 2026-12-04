-- Le propriétaire d'une organisation a accès à tous ses espaces sans en être membre. Les membres
-- d'un espace doivent donc pouvoir le voir : sinon ses comptes y paraissent « sans titulaire »
-- et son nom manque partout où il agit (validation, historique, notifications).
--
-- Seuls les propriétaires sont ajoutés : les autres membres d'une agence travaillent sur
-- d'autres clients et restent invisibles à un client qui ne partage pas d'espace avec eux.
CREATE OR REPLACE FUNCTION app.visible_user_ids() RETURNS uuid[]
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT coalesce(array_agg(DISTINCT x.user_id), '{}')
  FROM (
    SELECT app.current_user_id() AS user_id
    UNION
    SELECT m.user_id FROM workspace_members m WHERE m.workspace_id = ANY (app.accessible_workspace_ids())
    UNION
    SELECT o2.user_id FROM org_members o1 JOIN org_members o2 ON o2.org_id = o1.org_id
    WHERE o1.user_id = app.current_user_id()
    UNION
    SELECT o.user_id FROM workspaces w JOIN org_members o ON o.org_id = w.org_id AND o.role = 'owner'
    WHERE w.id = ANY (app.accessible_workspace_ids())
  ) x
  WHERE x.user_id IS NOT NULL
$$;
