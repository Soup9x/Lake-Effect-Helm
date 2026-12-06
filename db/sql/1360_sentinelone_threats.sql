-- =============================================================================
-- 1360 — SentinelOne threats, and a dashboard widget that shows them
--
-- 1340 kept, per agent, how many active threats SentinelOne counted and
-- whether it is infected. That says WHICH machines, not WHAT: a number on a
-- device card cannot tell a PUP somebody can look at tomorrow from ransomware
-- somebody must look at now. So the sync now also reads SentinelOne's
-- unresolved threats (incident status unresolved or in progress) for the
-- mapped sites, and keeps them here.
--
-- sentinelone_threat holds the CURRENT unresolved list, not a history.
-- SentinelOne is the record of what happened; Helm shows what is open. Each
-- run replaces the connection's list: a threat resolved in the console
-- disappears on the next sync. The rows are replaced whole each run.
--
-- WHICH CLIENT. The site's mapping in sentinelone_site, looked up here, not
-- passed in: a threat of a site nobody mapped is not stored, the same rule as
-- its agents. The row is organisation-scoped, so a client-side user sees their
-- own organisation's threats and nobody else's.
--
-- WHICH DEVICE is not stored: it is the configuration whose external_identity
-- is this agent, joined when read, so a device adopted or re-linked later
-- still lines up.
--
-- WIDGET. 'sentinelone_threats' joins helm.dashboard_layout_valid()'s list.
-- =============================================================================
SET search_path = public, extensions;

CREATE TABLE sentinelone_threat (
  tenant_id          uuid NOT NULL,
  connection_id      uuid NOT NULL,
  s1_threat_id       text NOT NULL,
  organization_id    uuid NOT NULL,
  s1_site_id         text NOT NULL,
  s1_agent_id        text,
  computer_name      text,
  threat_name        text NOT NULL,
  -- Malware, Ransomware, PUA, Trojan… as SentinelOne classifies it.
  classification     text,
  -- malicious or suspicious.
  confidence_level   text,
  -- not_mitigated, mitigated, marked_as_benign, active, blocked…
  mitigation_status  text,
  -- unresolved or in_progress (resolved ones are not kept).
  incident_status    text,
  -- undefined, true_positive, false_positive, suspicious.
  analyst_verdict    text,
  file_path          text,
  identified_at      timestamptz,
  seen_at            timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (connection_id, s1_threat_id),
  CONSTRAINT sentinelone_threat_connection_fk FOREIGN KEY (connection_id, tenant_id)
    REFERENCES integration_connection (id, tenant_id) ON DELETE CASCADE,
  CONSTRAINT sentinelone_threat_org_fk FOREIGN KEY (organization_id, tenant_id)
    REFERENCES organization (id, tenant_id) ON DELETE CASCADE
);

CREATE INDEX sentinelone_threat_org_idx ON sentinelone_threat (organization_id);
CREATE INDEX sentinelone_threat_agent_idx ON sentinelone_threat (connection_id, s1_agent_id);

-- Organisation-scoped: a client-side user reads their own. Written only by
-- the sync (rank 80, as sentinelone_site).
SELECT helm.apply_tenant_rls('sentinelone_threat', true, 80, NULL);

COMMENT ON TABLE sentinelone_threat IS
  'SentinelOne''s unresolved threats for mapped sites (1360). The current list, '
  'replaced each sync; not a history.';

-- -----------------------------------------------------------------------------
-- helm.record_sentinelone_threats — replace the connection's open threats with
-- the list SentinelOne returned. Threats of unmapped (or excluded, or archived)
-- sites are dropped.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.record_sentinelone_threats(p_connection_id uuid, p_threats jsonb)
  RETURNS integer
  LANGUAGE plpgsql VOLATILE
  SET search_path = public, helm, extensions, pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := helm.require_tenant_id();
  v_count  integer;
BEGIN
  IF jsonb_typeof(p_threats) <> 'array' THEN
    RAISE EXCEPTION 'helm: threats must be an array' USING ERRCODE = 'invalid_parameter_value';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM integration_connection
    WHERE id = p_connection_id AND tenant_id = v_tenant AND provider = 'sentinelone'
  ) THEN
    RAISE EXCEPTION 'helm: no such SentinelOne connection' USING ERRCODE = 'no_data_found';
  END IF;

  -- Replace, rather than merge: the list is small, and a threat whose site
  -- was remapped to another client must not linger under the first.
  DELETE FROM sentinelone_threat WHERE connection_id = p_connection_id;

  INSERT INTO sentinelone_threat (
    tenant_id, connection_id, s1_threat_id, organization_id, s1_site_id, s1_agent_id,
    computer_name, threat_name, classification, confidence_level, mitigation_status,
    incident_status, analyst_verdict, file_path, identified_at, seen_at)
  SELECT DISTINCT ON (t ->> 'id')
         v_tenant, p_connection_id, t ->> 'id', s.organization_id, s.s1_site_id,
         left(nullif(btrim(t ->> 'agentId'), ''), 100),
         left(nullif(btrim(t ->> 'computerName'), ''), 253),
         left(coalesce(nullif(btrim(t ->> 'threatName'), ''), 'Unnamed threat'), 300),
         left(nullif(btrim(t ->> 'classification'), ''), 60),
         left(lower(nullif(btrim(t ->> 'confidenceLevel'), '')), 30),
         left(lower(nullif(btrim(t ->> 'mitigationStatus'), '')), 40),
         left(lower(nullif(btrim(t ->> 'incidentStatus'), '')), 30),
         left(lower(nullif(btrim(t ->> 'analystVerdict'), '')), 30),
         left(nullif(btrim(t ->> 'filePath'), ''), 1000),
         CASE WHEN (t ->> 'identifiedAt') ~ '^\d{4}-\d{2}-\d{2}T'
              THEN (t ->> 'identifiedAt')::timestamptz END,
         now()
  FROM jsonb_array_elements(p_threats) AS t
  JOIN sentinelone_site s
    ON s.connection_id = p_connection_id AND s.s1_site_id = t ->> 'siteId'
  JOIN organization o
    ON o.id = s.organization_id AND o.archived_at IS NULL AND o.deleted_at IS NULL
  WHERE nullif(t ->> 'id', '') IS NOT NULL
  ORDER BY t ->> 'id';

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count;
END;
$$;

REVOKE ALL ON FUNCTION helm.record_sentinelone_threats(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION helm.record_sentinelone_threats(uuid, jsonb) TO helm_app;

-- -----------------------------------------------------------------------------
-- The widget key.
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION helm.dashboard_layout_valid(p_widgets jsonb)
  RETURNS boolean
  LANGUAGE sql IMMUTABLE
  SET search_path = public, extensions, pg_catalog, pg_temp
AS $$
  SELECT CASE
    WHEN jsonb_typeof(p_widgets) <> 'array' THEN false
    WHEN jsonb_array_length(p_widgets) > 20 THEN false
    ELSE NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements_text(p_widgets) AS w(key)
           WHERE w.key NOT IN (
             'favorites', 'recently_viewed', 'expirations', 'audit_activity',
             'client_health', 'quick_actions', 'usage_summary', 'sync_status',
             'integration_health', 'device_attention', 'expiring_domains',
             'expiring_warranties', 'notifications', 'my_tasks',
             'sentinelone_threats'
           )
         )
         AND (SELECT count(DISTINCT w.key) FROM jsonb_array_elements_text(p_widgets) AS w(key))
             = jsonb_array_length(p_widgets)
  END;
$$;

DO $widget_guard$
DECLARE
  v_key text;
BEGIN
  FOREACH v_key IN ARRAY ARRAY[
    'favorites', 'recently_viewed', 'expirations', 'audit_activity',
    'client_health', 'quick_actions', 'usage_summary', 'sync_status',
    'integration_health', 'device_attention', 'expiring_domains',
    'expiring_warranties', 'notifications', 'my_tasks', 'sentinelone_threats'
  ] LOOP
    IF NOT helm.dashboard_layout_valid(to_jsonb(ARRAY[v_key])) THEN
      RAISE EXCEPTION 'helm: dashboard_layout_valid() refuses the widget key %', v_key;
    END IF;
  END LOOP;

  IF helm.dashboard_layout_valid('["not_a_widget"]'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_layout_valid() now accepts unknown keys';
  END IF;
  IF helm.dashboard_layout_valid('["favorites", "favorites"]'::jsonb) THEN
    RAISE EXCEPTION 'helm: dashboard_layout_valid() no longer rejects duplicates';
  END IF;
END;
$widget_guard$;
