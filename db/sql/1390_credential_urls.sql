-- =============================================================================
-- 1390  Credentials: more than one website, each with its own match rule
-- =============================================================================
--
-- A credential had one free-text `url`, and the browser extension matched it
-- by host and registrable domain (1120). Plenty of logins are used on more
-- than one address (a portal and its admin console, a vendor with two
-- domains), and some want a tighter or looser rule than "same site".
--
-- `urls` is an ordered JSON list of {"uri": text, "match": text} on both
-- client credentials and the personal vault, Bitwarden-style. The modes:
--
--   base_domain  same registrable domain (eTLD+1); the default, and what the
--                single `url` always did
--   host         same host name and port
--   starts_with  the page address begins with this text
--   exact        the page address is exactly this
--   regex        the page address matches this regular expression
--   never        listed for reference, never used to match
--
-- 0070 deliberately left regex out of credential_domain, and that table is
-- untouched. Here it is the person's own choice per website and is evaluated
-- by the server against the address the browser reported (never a page-
-- supplied string), case-insensitive, and a credential matched only by regex
-- still asks before filling exactly as any other match does over plain http.
--
-- `url` STAYS, as the first website. Everything that only ever needed one
-- address (lists, search, exports, imports, the Field view) keeps reading it.
-- A trigger keeps the two in step whichever one a writer sets:
--   * writing `urls` sets `url` to the first entry's address;
--   * writing only `url` replaces the first entry's address (keeping its
--     mode), adds one if the list was empty, or drops it when `url` is cleared.
--
-- Existing rows get their `url` as the first entry with match base_domain,
-- which is the behaviour they had.
-- =============================================================================

SET search_path = public, extensions;

CREATE OR REPLACE FUNCTION helm.valid_credential_urls(p jsonb) RETURNS boolean
  LANGUAGE sql IMMUTABLE PARALLEL SAFE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_typeof(p) = 'array'
     AND jsonb_array_length(p) <= 20
     AND NOT EXISTS (
       SELECT 1 FROM jsonb_array_elements(p) e
       WHERE jsonb_typeof(e) <> 'object'
          OR jsonb_typeof(e -> 'uri') <> 'string'
          OR length(btrim(e ->> 'uri')) NOT BETWEEN 1 AND 2048
          OR coalesce(e ->> 'match', '') NOT IN
               ('base_domain', 'host', 'starts_with', 'exact', 'regex', 'never')
          OR (SELECT count(*) FROM jsonb_object_keys(e)) <> 2
     );
$$;

COMMENT ON FUNCTION helm.valid_credential_urls(jsonb) IS
  'Shape of credential.urls / personal_credential.urls (1390): up to 20 '
  '{"uri","match"} objects, match one of base_domain, host, starts_with, exact, regex, never.';

GRANT EXECUTE ON FUNCTION helm.valid_credential_urls(jsonb) TO helm_app;

-- Keeps `url` (the first website) and `urls` in step. BEFORE, so the search
-- index trigger (0120, AFTER ... OF url) sees the final `url`.
CREATE OR REPLACE FUNCTION helm.sync_credential_urls() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_url text := nullif(btrim(NEW.url), '');
BEGIN
  NEW.urls := coalesce(NEW.urls, '[]'::jsonb);
  IF TG_OP = 'INSERT' THEN
    IF jsonb_array_length(NEW.urls) > 0 THEN
      NEW.url := NEW.urls -> 0 ->> 'uri';
    ELSIF v_url IS NOT NULL THEN
      NEW.urls := jsonb_build_array(jsonb_build_object('uri', v_url, 'match', 'base_domain'));
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.urls IS DISTINCT FROM OLD.urls THEN
    NEW.url := NEW.urls -> 0 ->> 'uri';
  ELSIF NEW.url IS DISTINCT FROM OLD.url THEN
    IF v_url IS NULL THEN
      NEW.urls := CASE WHEN jsonb_array_length(NEW.urls) > 0 THEN NEW.urls - 0 ELSE NEW.urls END;
      NEW.url := NEW.urls -> 0 ->> 'uri';
    ELSIF jsonb_array_length(NEW.urls) > 0 THEN
      NEW.urls := jsonb_set(NEW.urls, '{0,uri}', to_jsonb(v_url));
    ELSE
      NEW.urls := jsonb_build_array(jsonb_build_object('uri', v_url, 'match', 'base_domain'));
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE credential ADD COLUMN urls jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE personal_credential ADD COLUMN urls jsonb NOT NULL DEFAULT '[]'::jsonb;

UPDATE credential
   SET urls = jsonb_build_array(jsonb_build_object('uri', left(btrim(url), 2048), 'match', 'base_domain'))
 WHERE nullif(btrim(url), '') IS NOT NULL;

UPDATE personal_credential
   SET urls = jsonb_build_array(jsonb_build_object('uri', left(btrim(url), 2048), 'match', 'base_domain'))
 WHERE nullif(btrim(url), '') IS NOT NULL;

ALTER TABLE credential
  ADD CONSTRAINT credential_urls_shape CHECK (helm.valid_credential_urls(urls));
ALTER TABLE personal_credential
  ADD CONSTRAINT personal_credential_urls_shape CHECK (helm.valid_credential_urls(urls));

CREATE TRIGGER credential_sync_urls
  BEFORE INSERT OR UPDATE ON credential
  FOR EACH ROW EXECUTE FUNCTION helm.sync_credential_urls();

CREATE TRIGGER personal_credential_sync_urls
  BEFORE INSERT OR UPDATE ON personal_credential
  FOR EACH ROW EXECUTE FUNCTION helm.sync_credential_urls();

COMMENT ON COLUMN credential.urls IS
  'Websites this credential is used on, in order, each {"uri","match"} (1390). '
  'url mirrors the first one.';
COMMENT ON COLUMN personal_credential.urls IS
  'Websites this entry is used on, in order, each {"uri","match"} (1390). '
  'url mirrors the first one.';

-- The search index (0120) fires on UPDATE OF username, url: an UPDATE that
-- sets only `urls` changes `url` through the trigger above without naming it,
-- so the index would miss it. Name `urls` too.
DROP TRIGGER credential_search_identifiers ON credential;
CREATE TRIGGER credential_search_identifiers
  AFTER INSERT OR UPDATE OF username, url, urls ON credential
  FOR EACH ROW EXECUTE FUNCTION helm.index_node_identifiers('username', 'url');
