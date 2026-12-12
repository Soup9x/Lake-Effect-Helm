-- =============================================================================
-- db/tests/security.sql — isolation and audit guarantees.
-- Run as helm_app. Any failed assertion aborts the run.
-- =============================================================================
\set ON_ERROR_STOP on
\set QUIET on
\pset pager off
\set t1        '''11111111-1111-1111-1111-111111111111'''
\set t2        '''22222222-2222-2222-2222-222222222222'''
\set t1_acme   '''1a000000-0000-0000-0000-000000000002'''
\set t1_globex '''1a000000-0000-0000-0000-000000000003'''
\set u_admin1  '''1b000000-0000-0000-0000-000000000001'''
\set u_tech1   '''1b000000-0000-0000-0000-000000000002'''
\set u_acme    '''1b000000-0000-0000-0000-000000000003'''
\set u_ro      '''1b000000-0000-0000-0000-000000000004'''
\set u_admin2  '''2b000000-0000-0000-0000-000000000001'''
\set s_dom_adm '''1e000000-0000-0000-0000-000000000001'''
\set s_wifi    '''1e000000-0000-0000-0000-000000000002'''
\set s_gx      '''1e000000-0000-0000-0000-000000000003'''
\set s_t2      '''2e000000-0000-0000-0000-000000000001'''
-- The guest WiFi credential's TOTP seed. §46 probes the reveal ladder on it.
\set s_seed    '''1e000000-0000-0000-0000-00000000000a'''
\set n_fw      '''1d000000-0000-0000-0000-000000000001'''
\set n_net     '''1d000000-0000-0000-0000-000000000002'''
\set n_cred    '''1d000000-0000-0000-0000-000000000004'''
\set n_dc      '''1d000000-0000-0000-0000-000000000003'''
\set n_ssl     '''1d000000-0000-0000-0000-000000000005'''
\set n_dom     '''1d000000-0000-0000-0000-000000000006'''
\set n_wifi    '''1d000000-0000-0000-0000-000000000008'''
\set n_gx_srv  '''1d000000-0000-0000-0000-000000000007'''
\set k1        '''1c000000-0000-0000-0000-000000000001'''
\set sa1       '''1f000000-0000-0000-0000-000000000001'''

\echo ''
\echo '== 1. Fail-closed: a connection with no session context sees nothing =='
SELECT helm_test.check('organization returns 0 rows without context',
                       (SELECT count(*) FROM organization) = 0);
SELECT helm_test.check('asset_node returns 0 rows without context',
                       (SELECT count(*) FROM asset_node) = 0);
SELECT helm_test.check('audit_log returns 0 rows without context',
                       (SELECT count(*) FROM audit_log) = 0);
SELECT helm_test.check_raises('writing without context is refused outright',
  $$INSERT INTO organization (tenant_id, slug, name)
    VALUES ('11111111-1111-1111-1111-111111111111', 'sneaky', 'Sneaky')$$);

\echo ''
\echo '== 2. Session context must be opened inside an explicit transaction =='
-- Called at psql top level, so this statement IS the whole transaction:
-- SET LOCAL would evaporate and, behind a transaction-pooling proxy, could leak.
SELECT helm_test.check_raises_like('set_session_context outside a transaction is refused',
  format('SELECT helm.set_session_context(%L, %L)', :t1, :u_admin1), 'explicit transaction');

\echo ''
\echo '== 3. Tenant isolation =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('T1 super admin sees exactly T1''s 3 organisations',
                       (SELECT count(*) FROM organization) = 3);
SELECT helm_test.check('T1 super admin sees no T2 organisation',
                       NOT EXISTS (SELECT 1 FROM organization WHERE tenant_id = :t2));
SELECT helm_test.check('T1 super admin cannot see the T2 firewall',
                       NOT EXISTS (SELECT 1 FROM device WHERE hostname = 'contoso-fw-01'));
SELECT helm_test.check('T1 super admin cannot see T2 secrets',
                       NOT EXISTS (SELECT 1 FROM secret WHERE tenant_id = :t2));
SELECT helm_test.check('the tenant row itself is scoped',
                       (SELECT count(*) FROM tenant) = 1);
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('T2 super admin sees only Contoso',
                       (SELECT count(*) FROM organization) = 1);
SELECT helm_test.check('T2 super admin cannot see ACME devices',
                       NOT EXISTS (SELECT 1 FROM device WHERE hostname LIKE 'acme%'));
ROLLBACK;

\echo ''
\echo '== 4. Organisation scoping inside one tenant =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('client admin sees only their own organisation',
                       (SELECT count(*) FROM organization) = 1);
SELECT helm_test.check('client admin sees the ACME organisation specifically',
                       (SELECT slug FROM organization) = 'acme');
SELECT helm_test.check('client admin cannot see the Globex server',
                       NOT EXISTS (SELECT 1 FROM device WHERE hostname = 'globex-app-01'));
-- 7: network, firewall, DC, domain, certificate, and two credentials.
SELECT helm_test.check('client admin sees ACME assets',
                       (SELECT count(*) FROM asset_node) = 7);
SELECT helm_test.check('client admin cannot see the Globex secret',
                       NOT EXISTS (SELECT 1 FROM secret WHERE id = :s_gx));
SELECT helm_test.check('client admin CAN see that the ACME credential exists',
                       EXISTS (SELECT 1 FROM secret WHERE id = :s_dom_adm));
ROLLBACK;

\echo ''
\echo '== 5. Ciphertext is unreachable by any direct query =='
SELECT helm_test.check_raises('helm_app cannot SELECT secret_version at all',
  'SELECT count(*) FROM secret_version');

\echo ''
\echo '== 6. Reveal authorisation ladder — every refusal is still audited =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_tech1);
CREATE TEMP TABLE r1 AS
  SELECT * FROM helm.reveal_secret(:s_dom_adm, 'ticket 1234 rebuild of DC01', 'view');
SELECT helm_test.check('tier1 is refused a secret requiring rank 60',
                       (SELECT NOT granted FROM r1));
SELECT helm_test.check('refusal reason is insufficient_role_rank',
                       (SELECT denial_reason FROM r1) = 'insufficient_role_rank');
SELECT helm_test.check('refusal returns no ciphertext',
                       (SELECT ciphertext IS NULL FROM r1));
SELECT helm_test.check('refusal wrote an audit event',
                       EXISTS (SELECT 1 FROM audit_log a
                               WHERE a.event_uid = (SELECT audit_event_uid FROM r1)
                                 AND a.action = 'secret.reveal_denied'
                                 AND a.outcome = 'denied'));
COMMIT;   -- commit so the denial audit row survives, which is the whole point

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
CREATE TEMP TABLE r2 AS
  SELECT * FROM helm.reveal_secret(:s_dom_adm, 'ticket 1234 rebuild of DC01', 'view');
SELECT helm_test.check('super admin without step-up is refused a critical secret',
                       (SELECT denial_reason FROM r2) = 'step_up_required');
COMMIT;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- A direct insert, deliberately. This suite runs as helm_app and tests what the
-- LADDER does with a verification; obtaining one is an application concern it
-- cannot reach (the password check happens outside the database). That shortcut
-- was the only coverage step-up had anywhere, which is how a schema function
-- nobody called went unnoticed: helm.record_step_up() was correct, granted, and
-- unreachable from the product. tests/integration/step-up.test.ts now drives the
-- real route and writes no step_up_verification row of its own.
INSERT INTO step_up_verification (tenant_id, user_id, method, expires_at)
  VALUES (:t1, :u_admin1, 'webauthn', now() + interval '15 minutes');
COMMIT;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
CREATE TEMP TABLE r3 AS SELECT * FROM helm.reveal_secret(:s_dom_adm, 'short', 'view');
SELECT helm_test.check('a critical secret still demands a real justification',
                       (SELECT denial_reason FROM r3) = 'reason_required');

CREATE TEMP TABLE r4 AS
  SELECT * FROM helm.reveal_secret(:s_dom_adm, 'INC-4471 emergency DC restore', 'view');
SELECT helm_test.check('with step-up and a reason, the reveal is granted',
                       (SELECT granted FROM r4));
SELECT helm_test.check('granted reveal returns ciphertext',
                       (SELECT octet_length(ciphertext) = 48 FROM r4));
SELECT helm_test.check('granted reveal returns a 12-byte nonce',
                       (SELECT octet_length(nonce) = 12 FROM r4));
SELECT helm_test.check('granted reveal returns a 16-byte auth tag',
                       (SELECT octet_length(auth_tag) = 16 FROM r4));
SELECT helm_test.check('granted reveal returns the wrapped DEK, never a raw key',
                       (SELECT wrapped_dek IS NOT NULL AND kek_id = 'alias/helm-test-kek' FROM r4));
SELECT helm_test.check('granted reveal wrote a secret.revealed audit event',
                       EXISTS (SELECT 1 FROM audit_log a
                               WHERE a.event_uid = (SELECT audit_event_uid FROM r4)
                                 AND a.action = 'secret.revealed'
                                 AND a.outcome = 'success'
                                 AND a.reason = 'INC-4471 emergency DC restore'));
SELECT helm_test.check('audit metadata records purpose and sensitivity, not material',
                       (SELECT a.metadata ->> 'purpose' = 'view'
                               AND a.metadata ->> 'sensitivity' = 'critical'
                               AND NOT (a.metadata ? 'plaintext')
                          FROM audit_log a
                         WHERE a.event_uid = (SELECT audit_event_uid FROM r4)));
COMMIT;

BEGIN;
SELECT helm_test.ctx(:t1, :u_ro);
CREATE TEMP TABLE r5 AS SELECT * FROM helm.reveal_secret(:s_wifi, NULL, 'view');
SELECT helm_test.check('read-only client user has no secret:reveal',
                       (SELECT denial_reason FROM r5) = 'missing_permission');
COMMIT;

BEGIN;
SELECT helm_test.ctx(:t2, :u_admin2);
CREATE TEMP TABLE r6 AS SELECT * FROM helm.reveal_secret(:s_dom_adm, 'probing', 'view');
SELECT helm_test.check('cross-tenant reveal is refused',
                       (SELECT NOT granted FROM r6));
SELECT helm_test.check('cross-tenant refusal says not_found, leaking nothing about existence',
                       (SELECT denial_reason FROM r6) = 'not_found');
COMMIT;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
CREATE TEMP TABLE r7 AS
  SELECT * FROM helm.reveal_secret(:s_dom_adm, 'autofill attempt', 'autofill');
SELECT helm_test.check('critical credentials are never released for browser autofill',
                       (SELECT denial_reason FROM r7) = 'autofill_not_permitted_for_sensitivity');
COMMIT;

\echo ''
\echo '== 7. Audit log is append-only =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('audit rows cannot be updated',
  $$UPDATE audit_log SET action = 'tampered' WHERE action = 'secret.revealed'$$);
SELECT helm_test.check_raises('audit rows cannot be deleted',
  $$DELETE FROM audit_log WHERE action = 'secret.revealed'$$);
SELECT helm_test.check_raises('audit rows cannot be inserted directly',
  $$INSERT INTO audit_log (tenant_id, actor_type, actor_label, action, chain_seq, prev_hash, row_hash)
    VALUES ('11111111-1111-1111-1111-111111111111', 'user', 'forged', 'secret.revealed',
            1, '\x00'::bytea, '\x00'::bytea)$$);
ROLLBACK;

\echo ''
\echo '== 8. Audit hash chain =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('chain verifies as intact',
                       (SELECT is_intact FROM helm.verify_audit_chain(:t1)));
SELECT helm_test.check('chain covers every event written so far',
                       (SELECT verified_rows FROM helm.verify_audit_chain(:t1))
                       = (SELECT count(*) FROM audit_log WHERE tenant_id = :t1));
SELECT helm_test.check('chain_seq is contiguous from 1',
                       (SELECT last_seq FROM helm.verify_audit_chain(:t1))
                       = (SELECT count(*) FROM audit_log WHERE tenant_id = :t1));
SELECT helm_test.check('each row''s prev_hash equals the previous row''s row_hash',
  (SELECT bool_and(a.prev_hash = prev.row_hash)
   FROM audit_log a
   JOIN audit_log prev ON prev.tenant_id = a.tenant_id AND prev.chain_seq = a.chain_seq - 1
   WHERE a.tenant_id = :t1));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('an auditor cannot verify a tenant they are not in',
  format('SELECT * FROM helm.verify_audit_chain(%L)', :t2));
ROLLBACK;

\echo ''
\echo '== 9. Structural tenant integrity (holds even without RLS) =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('a node cannot reference another tenant''s organisation',
  format($$INSERT INTO asset_node (tenant_id, organization_id, node_type, name)
           VALUES (%L, '2a000000-0000-0000-0000-000000000001', 'device', 'smuggled')$$, :t1));
SELECT helm_test.check_raises('UPDATE cannot move a row into another tenant',
  format($$UPDATE asset_node SET tenant_id = %L WHERE name = 'acme-fw-01'$$, :t2));
SELECT helm_test.check_raises('a device row cannot attach to a node declared as a domain',
  $$INSERT INTO device (id, tenant_id, device_type, hostname)
    VALUES ('1d000000-0000-0000-0000-000000000006',
            '11111111-1111-1111-1111-111111111111', 'server', 'type-confusion')$$);
ROLLBACK;

\echo ''
\echo '== 10. AES-GCM nonce reuse is a hard error =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- Recover a nonce already in use under key k1, then try to write new material
-- with it. This goes through the real write path, so it exercises the unique
-- index rather than stopping at a table grant.
CREATE TEMP TABLE used_nonce AS
  SELECT nonce FROM helm.reveal_secret(:s_wifi, NULL, 'rotation');
SELECT helm_test.check('probe recovered a 12-byte nonce',
  (SELECT octet_length(nonce) = 12 FROM used_nonce));
SELECT helm_test.check_raises('reusing a (key, nonce) pair is rejected by the database',
  format($$SELECT helm.write_secret_version(%L, %L, gen_random_bytes(32),
             (SELECT nonce FROM used_nonce), gen_random_bytes(16), 'replayed-aad')$$,
         :s_wifi, :k1));
SELECT helm_test.check('a fresh nonce under the same key is accepted',
  (SELECT version FROM helm.write_secret_version(:s_wifi, :k1, gen_random_bytes(32),
     gen_random_bytes(12), gen_random_bytes(16), 'aad-v2')) = 2);
ROLLBACK;

\echo ''
\echo '== 11. Expiration projection =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('the expiring certificate was projected',
  EXISTS (SELECT 1 FROM expiration WHERE kind = 'ssl_certificate' AND label = '*.acme.test'));
SELECT helm_test.check('the expiring domain was projected',
  EXISTS (SELECT 1 FROM expiration WHERE kind = 'domain_registration' AND label = 'acme.test'));
SELECT helm_test.check('device warranty and EOL are projected as separate rows',
  (SELECT count(*) FROM expiration WHERE kind = 'device_warranty') = 2
  AND (SELECT count(*) FROM expiration WHERE kind = 'device_eol') = 1);
SELECT helm_test.check('a certificate 10 days out on a criticality-4 asset reads critical',
  (SELECT severity FROM v_expiration_dashboard WHERE label = '*.acme.test') = 'critical');
SELECT helm_test.check('days_remaining is computed, not stored',
  (SELECT days_remaining FROM v_expiration_dashboard WHERE label = 'acme.test') BETWEEN 19 AND 21);

UPDATE ssl_certificate SET not_after = now() + interval '400 days'
  WHERE common_name = '*.acme.test';
SELECT helm_test.check('moving the source date updates the projection',
  (SELECT severity FROM v_expiration_dashboard WHERE label = '*.acme.test') = 'info');

DELETE FROM ssl_certificate WHERE common_name = '*.acme.test';
SELECT helm_test.check('deleting the source removes the projected expiry',
  NOT EXISTS (SELECT 1 FROM expiration WHERE label = '*.acme.test'));
ROLLBACK;

\echo ''
\echo '== 12. Bi-directional asset graph =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('the explicit firewall->network edge is visible forward',
  EXISTS (SELECT 1 FROM v_asset_edge
          WHERE from_node_id = :n_fw AND to_node_id = :n_net AND relation = 'secures'));
SELECT helm_test.check('the same edge is visible in reverse with the inverse relation',
  EXISTS (SELECT 1 FROM v_asset_edge
          WHERE from_node_id = :n_net AND to_node_id = :n_fw AND relation = 'secured_by'));
SELECT helm_test.check('the intrinsic device->network edge exists without an asset_link row',
  EXISTS (SELECT 1 FROM v_asset_edge
          WHERE from_node_id = :n_fw AND to_node_id = :n_net
            AND relation = 'member_of' AND origin = 'intrinsic'));
SELECT helm_test.check('the intrinsic edge inverts too',
  EXISTS (SELECT 1 FROM v_asset_edge
          WHERE from_node_id = :n_net AND to_node_id = :n_fw AND relation = 'contains'));
SELECT helm_test.check('walking from the network reaches the firewall and the DC',
  (SELECT count(*) FROM helm.asset_graph_walk(:n_net, 2)) >= 3);
SELECT helm_test.check('the walk terminates on a cyclic graph',
  (SELECT max(depth) FROM helm.asset_graph_walk(:n_net, 3)) <= 3);
ROLLBACK;

-- The graph must stop at the isolation boundary, not merely hide labels.
BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client user walking the graph never reaches another org''s node',
  NOT EXISTS (SELECT 1 FROM helm.asset_graph_walk(:n_net, 5)
              WHERE name = 'globex-app-01'));
ROLLBACK;

\echo ''
\echo '== 13. Search index carries no secret material =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('a device is findable by hostname',
  EXISTS (SELECT 1 FROM helm.search('acme-fw-01')));
SELECT helm_test.check('a device is findable by serial number',
  EXISTS (SELECT 1 FROM helm.search('FGT60F0001')));
SELECT helm_test.check('the credential is findable by its name',
  EXISTS (SELECT 1 FROM helm.search('domain admin')));
SELECT helm_test.check('no search document contains ciphertext or a secret id',
  NOT EXISTS (SELECT 1 FROM search_document
              WHERE coalesce(body, '') || coalesce(subtitle, '') ILIKE '%'
                    || (SELECT id::text FROM secret WHERE id = :s_dom_adm) || '%'));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('search results are organisation-scoped',
  NOT EXISTS (SELECT 1 FROM helm.search('globex')));
ROLLBACK;

\echo ''
\echo '== 14. Flexible assets refuse inline secrets =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO flexible_asset_type (id, tenant_id, key, name)
  VALUES ('1f000000-0000-0000-0000-000000000001', :t1, 'backup_job', 'Backup Job');
INSERT INTO flexible_asset_type_version
  (id, tenant_id, type_id, version, status, json_schema, secret_fields, searchable_fields, published_at)
VALUES
  ('1f000000-0000-0000-0000-000000000002', :t1, '1f000000-0000-0000-0000-000000000001', 1,
   'published',
   '{"type":"object","properties":{"target":{"type":"string"},"repo_password":{"type":"string","x-helm-secret":true}}}',
   ARRAY['/repo_password'], ARRAY['/target'], now());

INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name)
  VALUES ('1f000000-0000-0000-0000-000000000003', :t1, :t1_acme, 'flexible_asset', 'ACME Nightly Backup');

SELECT helm_test.check_raises('a schema-declared secret field cannot be stored inline',
  $$INSERT INTO flexible_asset_record (id, tenant_id, type_id, type_version_id, data)
    VALUES ('1f000000-0000-0000-0000-000000000003',
            '11111111-1111-1111-1111-111111111111',
            '1f000000-0000-0000-0000-000000000001',
            '1f000000-0000-0000-0000-000000000002',
            '{"target":"nas01","repo_password":"hunter2"}')$$);

INSERT INTO flexible_asset_record (id, tenant_id, type_id, type_version_id, data)
  VALUES ('1f000000-0000-0000-0000-000000000003', :t1,
          '1f000000-0000-0000-0000-000000000001',
          '1f000000-0000-0000-0000-000000000002',
          '{"target":"nas01"}');
SELECT helm_test.check('the same record is accepted with the secret field omitted',
  EXISTS (SELECT 1 FROM flexible_asset_record WHERE id = '1f000000-0000-0000-0000-000000000003'));
SELECT helm_test.check('only allow-listed fields are indexed',
  (SELECT body FROM search_document WHERE entity_id = '1f000000-0000-0000-0000-000000000003') = 'nas01');

SELECT helm_test.check_raises('a published schema body is immutable',
  $$UPDATE flexible_asset_type_version
    SET json_schema = '{"type":"object","properties":{}}'
    WHERE id = '1f000000-0000-0000-0000-000000000002'$$);
ROLLBACK;

\echo ''
\echo '== 15. A credential export needs ONE authorised person =='
-- CHANGED POSTURE, 0400. This section used to assert that a secret-bearing
-- export could not render until a second person approved it. That requirement
-- was deliberately removed; these assertions are its replacement, and they are
-- written as the INVERSE of the old ones so a silent revert shows up here.
--
-- §35 checks the catalogue — what was dropped, renamed and kept. This section
-- checks BEHAVIOUR, with a real actor, against real rows.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

-- Requesting is still permissioned, and secret:export is now the whole of the
-- gate rather than the first half of it. u_acme is a client-side user and
-- may never hold it.
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check_raises('a user without secret:export cannot request one',
  format($$SELECT helm.request_export(%L, 'client_offboarding'::export_kind, 'zip',
                                      'trying to take the passwords home', true)$$, :t1_acme));
SELECT helm_test.ctx(:t1, :u_admin1);

SELECT helm_test.check_raises('an export still needs a written reason',
  format($$SELECT helm.request_export(%L, 'client_offboarding'::export_kind, 'zip',
                                      'x', true)$$, :t1_acme));

-- THE CHANGE. Under the old rule this row could exist but could not start:
-- begin_export_render refused it and the backlog did not offer it.
INSERT INTO export_job (id, tenant_id, organization_id, kind, format,
                        include_secrets, reason, requested_by, expires_at)
  VALUES ('e0000000-0000-0000-0000-000000000001', :t1, :t1_acme,
          'client_offboarding', 'zip', true,
          'offboarding handover for Acme', :u_admin1, now() + interval '7 days');

SELECT helm_test.check('a secret-bearing export with no approver starts rendering',
  helm.begin_export_render('e0000000-0000-0000-0000-000000000001'));
SELECT helm_test.check('...and is in running, where credentials get decrypted',
  EXISTS (SELECT 1 FROM export_job
          WHERE id = 'e0000000-0000-0000-0000-000000000001' AND status = 'running'));

-- The one that would have shipped a silently EMPTY handover pack. The worker
-- reveals each credential through the 'export' purpose, and that purpose asks
-- is_in_live_secret_export(). While it still asked for an approver, nothing was
-- ever in an approved export and every credential was omitted without an error.
SELECT helm_test.check('the render worker can actually reach the material',
  helm.is_in_live_secret_export(:s_dom_adm));

-- ...and the conditions it DOES still impose, checked by changing the job
-- rather than by reading the function's text.
UPDATE export_job SET revoked_at = now(), status = 'revoked'
  WHERE id = 'e0000000-0000-0000-0000-000000000001';
SELECT helm_test.check('a revoked export stops yielding material immediately',
  NOT helm.is_in_live_secret_export(:s_dom_adm));

UPDATE export_job SET revoked_at = NULL, status = 'queued',
                      expires_at = now() - interval '1 hour'
  WHERE id = 'e0000000-0000-0000-0000-000000000001';
SELECT helm_test.check('an expired export stops yielding material too',
  NOT helm.is_in_live_secret_export(:s_dom_adm));

UPDATE export_job SET expires_at = now() + interval '7 days', include_secrets = false
  WHERE id = 'e0000000-0000-0000-0000-000000000001';
SELECT helm_test.check('a job that never asked for credentials cannot reveal any',
  NOT helm.is_in_live_secret_export(:s_dom_adm));

-- Revocation survived the change. export:approve was renamed to
-- export:revoke_any rather than deleted precisely so this still works: pulling
-- back somebody else's export is the containment action, and removing a gate
-- must not remove the brakes.
UPDATE export_job SET include_secrets = true, requested_by = :u_tech1
  WHERE id = 'e0000000-0000-0000-0000-000000000001';
SELECT helm_test.check('a senior reviewer can still revoke somebody else''s export',
  helm.revoke_export('e0000000-0000-0000-0000-000000000001',
                     'this should not have left the building'));
SELECT helm_test.check('...and the revocation is on the record',
  EXISTS (SELECT 1 FROM audit_log
          WHERE action = 'export.revoked'
            AND entity_id = 'e0000000-0000-0000-0000-000000000001'
            AND actor_id = :u_admin1));
ROLLBACK;

\echo ''
\echo '== 16. Browser-extension autofill resolution =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE credential_domain SET allow_autofill = true WHERE host = 'dc01.acme.test';
SELECT helm_test.check('a critical credential is not offered for autofill even when allowed',
  NOT EXISTS (SELECT 1 FROM helm.resolve_autofill_candidates('dc01.acme.test', 'acme.test')));

INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name)
  VALUES ('1d000000-0000-0000-0000-0000000000aa', :t1, :t1_acme, 'credential', 'ACME Portal Login');
INSERT INTO credential (id, tenant_id, credential_type, username, secret_id)
  VALUES ('1d000000-0000-0000-0000-0000000000aa', :t1, 'standard_user', 'svc-portal', :s_wifi);
INSERT INTO credential_domain (tenant_id, credential_id, host, match_type, allow_autofill)
  VALUES (:t1, '1d000000-0000-0000-0000-0000000000aa', 'portal.acme.test', 'exact_host', true);

SELECT helm_test.check('a standard credential IS offered on an exact host match',
  EXISTS (SELECT 1 FROM helm.resolve_autofill_candidates('portal.acme.test', 'acme.test')));
SELECT helm_test.check('a lookalike domain matches nothing',
  NOT EXISTS (SELECT 1 FROM helm.resolve_autofill_candidates(
                'portal.acme.test.attacker.tld', 'attacker.tld')));
-- Structural, not behavioural: the function's signature must not be capable of
-- returning material, so no future edit can quietly start doing so.
SELECT helm_test.check('autofill resolution cannot return secret material by construction',
  NOT EXISTS (
    SELECT 1
    FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    CROSS JOIN LATERAL unnest(p.proargnames) AS col
    WHERE n.nspname = 'helm'
      AND p.proname = 'resolve_autofill_candidates'
      AND col IN ('ciphertext', 'nonce', 'auth_tag', 'secret_id',
                  'wrapped_dek', 'plaintext', 'aad')));
ROLLBACK;

\echo ''
\echo '== 17. Rotation writes a new version and never overwrites =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
CREATE TEMP TABLE w1 AS SELECT * FROM helm.write_secret_version(
  :s_wifi, :k1, gen_random_bytes(32), gen_random_bytes(12), gen_random_bytes(16),
  'aad-v2', NULL, 4::smallint, 20::smallint, 'quarterly rotation');
SELECT helm_test.check('rotation allocates version 2',
  (SELECT version FROM w1) = 2);
SELECT helm_test.check('secret.current_version advances',
  (SELECT current_version FROM secret WHERE id = :s_wifi) = 2);
SELECT helm_test.check('rotation is audited',
  EXISTS (SELECT 1 FROM audit_log WHERE event_uid = (SELECT audit_event_uid FROM w1)
                                    AND action = 'secret.rotated'));
SELECT helm_test.check('the previous version is still retrievable',
  (SELECT granted FROM helm.reveal_secret(:s_wifi, NULL, 'view', 1)));
ROLLBACK;

\echo ''
\echo '== 18. Writes are rank-gated =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_ro);
SELECT helm_test.check_raises('a read-only client user cannot create an asset',
  format($$INSERT INTO asset_node (tenant_id, organization_id, node_type, name)
           VALUES (%L, %L, 'device', 'unauthorised')$$, :t1, :t1_acme));
-- USING lets the row be targeted (a client user CAN read this asset) but
-- WITH CHECK rejects the rank, so the write fails loudly instead of silently
-- affecting zero rows. That is the behaviour we want: a permissions bug in the
-- UI surfaces as an error, not as an edit that appears to save and does not.
SELECT helm_test.check_raises('a read-only client user''s UPDATE is refused, not silently dropped',
  $$UPDATE asset_node SET name = 'renamed' WHERE name = 'acme-fw-01'$$);
SELECT helm_test.check('the asset is unchanged',
  (SELECT name FROM asset_node WHERE id = :n_fw) = 'acme-fw-01');
ROLLBACK;

\echo ''
\echo '== 19. Revoked and expired access is refused at the door =='
BEGIN;
-- Suspend under an admin context; revoking access is itself a permissioned act.
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE membership SET status = 'suspended' WHERE user_id = :u_tech1 AND tenant_id = :t1;
SELECT helm_test.check('the suspension was written',
  (SELECT status FROM membership WHERE user_id = :u_tech1) = 'suspended');
-- Signed in (helm_test.ctx), so the refusal is the membership's, not the
-- missing sign-in's (1580).
SELECT helm_test.check_raises_like('a suspended membership cannot open a session',
  format('SELECT helm_test.ctx(%L, %L)', :t1, :u_tech1), 'no active membership');
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE membership SET expires_at = now() - interval '1 day'
  WHERE user_id = :u_tech1 AND tenant_id = :t1;
SELECT helm_test.check_raises_like('an expired membership cannot open a session',
  format('SELECT helm_test.ctx(%L, %L)', :t1, :u_tech1), 'no active membership');
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- Through the fixture helper: since 1540 helm_app may not write disabled_at
-- itself (section 54).
SELECT helm_test.disable_user(:u_tech1);
SELECT helm_test.check_raises_like('a disabled user cannot open a session in any tenant',
  format('SELECT helm_test.ctx(%L, %L)', :t1, :u_tech1), 'no active membership');
ROLLBACK;

BEGIN;
SELECT helm_test.check_raises_like('a user with no membership in a tenant cannot enter it',
  format('SELECT helm_test.ctx(%L, %L)', :t2, :u_tech1), 'no active membership');
ROLLBACK;

\echo ''
\echo '== 20. Local authentication is unreachable from the request role =='
BEGIN;
-- The whole point of putting local passwords behind helm_auth: a bug anywhere
-- in the request path must not be able to read a hash, mint a reset token, or
-- forge a session.
SELECT helm_test.check('helm_app cannot read a password hash',
  NOT has_column_privilege('helm_app', 'local_credential', 'password_phc', 'SELECT'));
SELECT helm_test.check('helm_app cannot read the password history either',
  NOT has_column_privilege('helm_app', 'local_credential', 'previous_phc', 'SELECT'));
SELECT helm_test.check('no runtime role but helm_auth can read a password hash',
  NOT (has_column_privilege('helm_auditor', 'local_credential', 'password_phc', 'SELECT')
    OR has_column_privilege('helm_worker',  'local_credential', 'password_phc', 'SELECT')
    OR has_column_privilege('helm_key_admin','local_credential','password_phc', 'SELECT')));

SELECT helm_test.check('the throttling ledger is helm_auth''s alone',
  NOT has_table_privilege('helm_app', 'auth_attempt', 'SELECT'));
SELECT helm_test.check('reset tokens are helm_auth''s alone',
  NOT has_table_privilege('helm_app', 'password_reset', 'SELECT'));

SELECT helm_test.check('helm_app cannot run the pre-context login challenge',
  NOT has_function_privilege('helm_app', 'helm.local_login_challenge(text, inet)', 'EXECUTE'));
SELECT helm_test.check('helm_app cannot forge a session',
  NOT has_function_privilege('helm_app',
    'helm.create_local_session(uuid, text, integer, auth_method, inet, text)', 'EXECUTE'));
-- 0360 replaced the three-argument form. Asserting it is gone as well as that
-- the new one is ungranted: an overload left behind would be an ungated
-- session constructor sitting next to a gated one.
SELECT helm_test.check('the session constructor that records nothing is gone',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.proname = 'create_local_session' AND p.pronargs = 3));
SELECT helm_test.check('helm_app cannot mint or redeem a reset token',
  NOT (has_function_privilege('helm_app', 'helm.issue_password_reset(uuid, bytea, text, integer, uuid, inet)', 'EXECUTE')
    OR has_function_privilege('helm_app', 'helm.redeem_password_reset(bytea)', 'EXECUTE')));

-- ...and the column grants helm_app DOES hold are the ones its two views need.
-- A security_invoker view over a table the invoker cannot read creates cleanly,
-- grants cleanly, and fails only when somebody opens the page.
SELECT helm_test.check('helm_app can read the columns v_my_local_credential selects',
  has_column_privilege('helm_app', 'local_credential', 'must_change', 'SELECT')
  AND has_column_privilege('helm_app', 'local_credential', 'locked_until', 'SELECT')
  AND has_column_privilege('helm_app', 'local_credential', 'password_changed_at', 'SELECT'));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- Selecting the hash must be refused even for one's own row: the policy scopes
-- which rows are visible, the column grant scopes which columns are.
SELECT helm_test.check_raises('even your own hash is not selectable',
  'SELECT password_phc FROM local_credential');
SELECT helm_test.check('but your own credential state is',
  (SELECT count(*) FROM v_my_local_credential) >= 0);
ROLLBACK;

\echo ''
\echo '== 21. A local session is the same object an SSO session is =='
BEGIN;
-- If these ever diverge, "cut this technician's access now" starts meaning two
-- different things depending on which door they came through.
SELECT helm_test.check('local sign-in writes into auth_session, not a table of its own',
  to_regclass('public.local_session') IS NULL);
SELECT helm_test.check('helm_app cannot read auth_session by any path',
  NOT has_table_privilege('helm_app', 'auth_session', 'SELECT'));
ROLLBACK;

\echo ''
\echo '== 22. Nobody can grant a role that outranks them =='
BEGIN;
-- tier3 holds every permission but three, so it holds user:write, and the
-- membership policies check only the tenant and that permission. Without the
-- 0350 trigger a rank-80 technician could mint themselves a rank-100
-- super_admin membership and be an administrator a moment later.
--
-- Claiming a rank is what a compromised request role would try. Since 1570 it
-- cannot (the context is sealed, see 55), so helm_test.forge_context() plays
-- one that could, and the trigger is tested as the second wall. The tenant
-- context is set too, because the INSERT policy requires one before the
-- trigger is ever reached.
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.forge_context('role_rank', '80');

SELECT helm_test.check_raises('a rank-80 actor cannot grant super_admin',
  format($$INSERT INTO membership (tenant_id, user_id, role_key, org_scope_all)
           VALUES (%L, %L, 'super_admin', true)$$, :t1, :u_tech1));

SELECT helm_test.check_raises('a client-side role cannot hold tenant-wide scope',
  format($$INSERT INTO membership (tenant_id, user_id, role_key, org_scope_all)
           VALUES (%L, %L, 'client_admin', true)$$, :t1, :u_tech1));

-- And the same actor may grant at or below its own rank: a guard that refused
-- everything would pass both assertions above and be useless.
UPDATE membership SET role_key = 'tier1'
WHERE tenant_id = :t1 AND user_id = :u_tech1;

SELECT helm_test.check('a rank-80 actor can still grant below its own rank',
  (SELECT role_key FROM membership WHERE tenant_id = :t1 AND user_id = :u_tech1) = 'tier1');
ROLLBACK;

\echo ''
\echo '== 23. The RADIUS shared secret is behind the same door as a password hash =='
BEGIN;
-- The secret authenticates the RADIUS SERVER to Helm. Anyone who can read it
-- can forge an Access-Accept and sign in as anybody in the directory, so it
-- belongs behind helm_auth exactly as password_phc does — and NOT in front of
-- helm_app, which renders every page in the product.
--
-- Worth asserting rather than assuming: 0220 sets ALTER DEFAULT PRIVILEGES
-- granting helm_app full DML on tables created by later migrations, so this
-- table arrived readable and had to be explicitly revoked. A future migration
-- that recreates it and forgets will be caught here.
SELECT helm_test.check('helm_app cannot read radius_config',
  NOT has_table_privilege('helm_app', 'radius_config', 'SELECT'));
SELECT helm_test.check('helm_app cannot write radius_config directly',
  NOT has_table_privilege('helm_app', 'radius_config', 'INSERT')
  AND NOT has_table_privilege('helm_app', 'radius_config', 'UPDATE'));
SELECT helm_test.check('the background worker cannot read it either',
  NOT has_table_privilege('helm_worker', 'radius_config', 'SELECT'));
SELECT helm_test.check('nor can the auditor role',
  NOT has_table_privilege('helm_auditor', 'radius_config', 'SELECT'));
SELECT helm_test.check('helm_auth can, because the sign-in path needs it',
  has_table_privilege('helm_auth', 'radius_config', 'SELECT'));

-- Column-level, because one convenient grant on one column is all it takes.
--
-- Enumerated from pg_attribute rather than information_schema.columns, and that
-- is not a style preference: information_schema hides columns the current role
-- has no privilege on, so run as helm_app it returns NOTHING for this table and
-- every column assertion over it passes vacuously. A test that cannot fail is
-- worse than no test, because it reads like coverage.
SELECT helm_test.check('no column of radius_config is readable by helm_app',
  NOT EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid = 'public.radius_config'::regclass
      AND a.attnum > 0 AND NOT a.attisdropped
      AND has_column_privilege('helm_app', a.attrelid, a.attnum, 'SELECT')));

-- ...and that the enumeration found columns at all, so the assertion above is
-- quantifying over something.
SELECT helm_test.check('radius_config has columns to have been checked',
  (SELECT count(*) FROM pg_attribute a
   WHERE a.attrelid = 'public.radius_config'::regclass
     AND a.attnum > 0 AND NOT a.attisdropped) > 10);

-- The secret is never stored beside its key: the DEK in the row is WRAPPED, and
-- unwrapping it needs the master key, which lives outside the database
-- entirely. A row read from a stolen dump is not a usable secret.
SELECT helm_test.check('the stored DEK is wrapped, not a bare key',
  EXISTS (SELECT 1 FROM pg_attribute
          WHERE attrelid = 'public.radius_config'::regclass AND attname = 'wrapped_dek')
  AND NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.radius_config'::regclass
      AND attname IN ('shared_secret', 'secret', 'password', 'plaintext')));
ROLLBACK;

\echo ''
\echo '== 24. Your own sessions, and nobody else''s =='
BEGIN;
-- helm_app still cannot touch auth_session (§21), so the account page reaches
-- it through SECURITY DEFINER functions. The risk that introduces is that a
-- definer function is a hole the size of whatever it forgets to filter on.
SELECT helm_test.check('the session helpers are SECURITY DEFINER',
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm'
     AND p.proname IN ('my_sessions', 'revoke_my_session', 'revoke_my_other_sessions')
     AND p.prosecdef) = 3);

-- Each one filters on the actor from the session context. A definer function
-- that took a user id as an argument would be an account-takeover primitive.
SELECT helm_test.check('none of them accepts a user id from the caller',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm'
      AND p.proname IN ('my_sessions', 'revoke_my_session', 'revoke_my_other_sessions')
      AND 'uuid'::regtype::oid = ANY (p.proargtypes)));

SELECT helm_test.check('helm_app still cannot delete from auth_session directly',
  NOT has_table_privilege('helm_app', 'auth_session', 'DELETE'));

-- The table holds a hash of the token (1290), and the reference is a prefix of
-- that hash, so neither the table nor the page holds a bearer token.
SELECT helm_test.check('a session reference is the first 32 characters of the stored hash',
  helm.session_ref(encode(sha256(convert_to('a-token-that-is-at-least-32-characters-long', 'UTF8')), 'hex'))
    = substr(encode(sha256(convert_to('a-token-that-is-at-least-32-characters-long', 'UTF8')), 'hex'), 1, 32));
SELECT helm_test.check('auth_session accepts only a hash in session_token',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'auth_session'::regclass AND conname = 'auth_session_token_is_hash'));
ROLLBACK;

\echo ''
\echo '== 25. Configuring authentication is a super_admin act =='
BEGIN;
-- tier3 holds every permission except organization:delete, tenant:write and
-- key:rotate. Gating RADIUS on tenant:write is what keeps "change how the whole
-- MSP signs in" out of a senior technician's hands, and it is one seed row away
-- from not being true.
SELECT helm_test.check('tier3 does not hold tenant:write',
  NOT EXISTS (SELECT 1 FROM role_permission
              WHERE role_key = 'tier3' AND permission_key = 'tenant:write'));
SELECT helm_test.check('super_admin does',
  EXISTS (SELECT 1 FROM role_permission
          WHERE role_key = 'super_admin' AND permission_key = 'tenant:write'));
SELECT helm_test.check('no client-side role holds it',
  NOT EXISTS (
    SELECT 1 FROM role_permission rp JOIN app_role r ON r.key = rp.role_key
    WHERE rp.permission_key = 'tenant:write' AND NOT r.is_tenant_wide));
ROLLBACK;

\echo ''
\echo '== 26. Personal workspace state is personal, not merely tenant-scoped =='
-- user_favorite, user_recent_view and user_dashboard are scoped by a policy
-- naming both the tenant AND the acting user. Almost every other table in this
-- schema is scoped by tenant alone, so this is the one place where the usual
-- reasoning — "same tenant, therefore visible" — is deliberately wrong.
--
-- It matters because a recently-viewed list is a record of WHICH CLIENTS
-- SOMEBODY HAS BEEN LOOKING AT. In an MSP that is exactly the question the
-- audit log exists to answer under supervision, and not one every colleague
-- should be able to answer casually over the same connection.
--
-- These assertions use a live session context rather than reading pg_policies,
-- because a policy whose text mentions current_actor_id() can still be wrong.
BEGIN;
SELECT helm_test.ctx(:t1, :u_tech1);
INSERT INTO user_favorite (tenant_id, user_id, organization_id)
  VALUES (:t1, :u_tech1, :t1_acme);
SELECT helm.record_view(:t1_acme, NULL);
SELECT helm.record_view(NULL, :n_fw);
INSERT INTO user_dashboard (tenant_id, user_id, widgets)
  VALUES (:t1, :u_tech1, '["favorites","expirations"]'::jsonb);

SELECT helm_test.check('a technician sees their own favourite',
  (SELECT count(*) FROM user_favorite) = 1);
SELECT helm_test.check('...and the two things they just opened',
  (SELECT count(*) FROM user_recent_view) = 2);
SELECT helm_test.check('record_view took the actor from the context, not an argument',
  (SELECT count(*) FROM user_recent_view WHERE user_id = :u_tech1) = 2);

-- Writing a row onto somebody else's list. The INSERT policy's WITH CHECK
-- names the actor, so this is refused rather than silently landing in a
-- colleague's favourites.
SELECT helm_test.check_raises('cannot favourite on another user''s behalf',
  format($$INSERT INTO user_favorite (tenant_id, user_id, organization_id)
           VALUES (%L, %L, %L)$$, :t1, :u_admin1, :t1_globex));

-- And the same for moving an existing row across. USING would find it; the
-- WITH CHECK is what refuses the destination.
SELECT helm_test.check_raises('cannot hand a favourite to another user',
  format($$UPDATE user_favorite SET user_id = %L$$, :u_admin1));

-- A layout the interface cannot render is refused at write time by
-- helm.dashboard_layout_valid(), so a broken dashboard is never a row somebody
-- has to find in the database.
SELECT helm_test.check_raises('an unknown widget key is refused',
  format($$UPDATE user_dashboard SET widgets = '["favorites","not_a_widget"]'::jsonb
           WHERE user_id = %L$$, :u_tech1));
SELECT helm_test.check_raises('a duplicated widget is refused',
  format($$UPDATE user_dashboard SET widgets = '["favorites","favorites"]'::jsonb
           WHERE user_id = %L$$, :u_tech1));
SELECT helm_test.check_raises('a layout that is not an array is refused',
  format($$UPDATE user_dashboard SET widgets = '{"favorites": true}'::jsonb
           WHERE user_id = %L$$, :u_tech1));
SELECT helm_test.check('an empty dashboard is allowed — it is a choice',
  helm.dashboard_layout_valid('[]'::jsonb));
COMMIT;

-- A colleague in the SAME TENANT, on the same connection pool, reading the
-- same tables. This is the assertion the whole section exists for.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('a colleague cannot see the technician''s favourites',
  (SELECT count(*) FROM user_favorite) = 0);
SELECT helm_test.check('nor which clients they have been opening',
  (SELECT count(*) FROM user_recent_view) = 0);
SELECT helm_test.check('nor their dashboard layout',
  (SELECT count(*) FROM user_dashboard) = 0);
SELECT helm_test.check('...not even a super admin, who can see everything else',
  (SELECT count(*) FROM organization) > 1);

-- Deleting what you cannot see. The DELETE policy filters on the actor, so
-- this removes nothing rather than clearing somebody else's list.
DELETE FROM user_favorite;
SELECT helm_test.check('a colleague''s DELETE reaches no row of theirs',
  (SELECT count(*) FROM user_favorite) = 0);
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check('the favourite survived the colleague''s DELETE',
  (SELECT count(*) FROM user_favorite) = 1);
ROLLBACK;

-- Another MSP entirely. §19 establishes that u_tech1 has no membership in T2
-- and cannot open a context there at all, so the live assertion available here
-- is from T2's own administrator: the row is invisible from the other side of
-- the tenant boundary as well as from the next desk.
BEGIN;
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('another MSP cannot see it either',
  (SELECT count(*) FROM user_favorite) = 0);
SELECT helm_test.check('nor the recently viewed behind it',
  (SELECT count(*) FROM user_recent_view) = 0);
ROLLBACK;

-- What that does NOT establish is the consultant case: one person holding
-- memberships in two MSPs must keep two separate lists, or the names of one
-- MSP's clients appear in the other's interface. No fixture user has two
-- memberships, so this is asserted from the key: tenant_id leads the primary
-- key and the unique indexes, which is what makes the same (user, client) pair
-- two rows rather than one shared one.
SELECT helm_test.check('a favourite is keyed by tenant, not by user alone',
  (SELECT array_agg(a.attname::text ORDER BY k.ord)
     FROM pg_constraint c
     CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE c.conrelid = 'public.user_favorite'::regclass AND c.contype = 'p')
  = ARRAY['tenant_id', 'user_id', 'organization_id']);
SELECT helm_test.check('so is a dashboard layout',
  (SELECT array_agg(a.attname::text ORDER BY k.ord)
     FROM pg_constraint c
     CROSS JOIN LATERAL unnest(c.conkey) WITH ORDINALITY AS k(attnum, ord)
     JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
    WHERE c.conrelid = 'public.user_dashboard'::regclass AND c.contype = 'p')
  = ARRAY['tenant_id', 'user_id']);
SELECT helm_test.check('and every unique index on the recent list leads with the tenant',
  NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = 'public.user_recent_view'::regclass AND i.indisunique
      AND (SELECT attname::text FROM pg_attribute
           WHERE attrelid = i.indrelid AND attnum = i.indkey[0]) <> 'tenant_id'));

-- The background worker. It is a MEMBER of helm_app, so it holds the table
-- grants by inheritance and no REVOKE can take them away — 0370 says so
-- outright rather than implying a protection that is not there. What keeps it
-- out is the policy: it runs as a service account, and there is no app_user
-- row whose id it carries.
BEGIN;
SELECT helm_test.ctx_service(:t1, :sa1);
SELECT helm_test.check('a non-person actor sees no personal state at all',
  (SELECT count(*) FROM user_favorite) = 0
  AND (SELECT count(*) FROM user_recent_view) = 0
  AND (SELECT count(*) FROM user_dashboard) = 0);
-- record_view returns quietly rather than raising: a worker touching an
-- organisation is not a person browsing, and a job that fails because it
-- incidentally read a client is worse than one that records nothing.
SELECT helm.record_view(:t1_acme, NULL);
SELECT helm_test.check('record_view records nothing for a non-person actor',
  (SELECT count(*) FROM user_recent_view WHERE user_id = :sa1) = 0);
ROLLBACK;

-- Clean up the rows §26 committed, so a re-run starts where it started.
BEGIN;
SELECT helm_test.ctx(:t1, :u_tech1);
DELETE FROM user_favorite;
DELETE FROM user_recent_view;
DELETE FROM user_dashboard;
COMMIT;

\echo ''
\echo '== 27. Client health is derived, and scoped like everything else =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
-- v_client_health reads organization, which is behind RLS, so the view is
-- scoped by the tables under it rather than by a filter of its own. A client
-- admin must see a health badge for their own client and no others.
SELECT helm_test.check('a client admin sees health for their own client only',
  (SELECT count(*) FROM v_client_health) = 1);
SELECT helm_test.check('and it is theirs',
  (SELECT organization_id FROM v_client_health) = :t1_acme);
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- Every client appears, including the quiet ones. A health view that omits the
-- clients with nothing expiring makes an MSP look busier than it is, and hides
-- the clients nobody is tracking anything for.
SELECT helm_test.check('every visible client has a health row',
  (SELECT count(*) FROM v_client_health)
    = (SELECT count(*) FROM organization WHERE deleted_at IS NULL));
SELECT helm_test.check('health is one of exactly three values',
  NOT EXISTS (SELECT 1 FROM v_client_health WHERE health NOT IN ('red', 'amber', 'green')));
SELECT helm_test.check('a green client has nothing to explain',
  NOT EXISTS (
    SELECT 1 FROM v_client_health
    WHERE health = 'green' AND (expired_count > 0 OR critical_count > 0 OR warning_count > 0
                                OR threat_count > 0 OR quiet_device_count > 0)));
-- The severity thresholds are helm.expiration_severity()'s, not a second copy.
-- Asserted by agreement rather than by reading the view definition: if someone
-- inlines their own CASE over days-remaining, these stop matching.
-- 1550: an unresolved SentinelOne threat is the other way to be red.
SELECT helm_test.check('red means expired/critical on the expiration dashboard, or a threat',
  NOT EXISTS (
    SELECT 1 FROM v_client_health h
    WHERE (h.health = 'red') <> (h.threat_count > 0 OR EXISTS (
      SELECT 1 FROM v_expiration_dashboard e
      WHERE e.organization_id = h.organization_id
        AND e.severity IN ('expired', 'critical')))));
SELECT helm_test.check('the hover text names at most three things',
  NOT EXISTS (SELECT 1 FROM v_client_health WHERE array_length(reasons, 1) > 3));
ROLLBACK;

-- Every view in the schema, not just this one.
--
-- A view without security_invoker runs with its OWNER's privileges. Every view
-- in db/sql is owned by the migrating role, which bypasses RLS deliberately —
-- so ONE omitted option turns a view into a hole that publishes every tenant's
-- rows to anybody holding SELECT on it, with no error, no warning and no
-- visible difference until somebody looks.
--
-- v_client_health shipped that way for the length of one test run. This
-- assertion is why that was the length of one test run: it is quantified over
-- every view rather than the ones somebody remembered, because the next view is
-- the one nobody will think to check.
SELECT helm_test.check('no view in the schema runs with the owner''s privileges',
  NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind = 'v'
      AND NOT coalesce(c.reloptions @> ARRAY['security_invoker=true'], false)));
SELECT helm_test.check('...and there are views for that to have been true of',
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'v') >= 8);

\echo ''
\echo '== 28. The search index is not a way around anything =='
-- The index is the least protected copy of the data: denormalised, widely
-- read, and the one table a future Meilisearch mirror would be built from. Two
-- properties have to hold no matter what a projector is later taught to write.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

-- 1. No secret material, ever. Asserted against the generated blob rather than
--    against any one column, so it covers every field a projector writes and
--    every projector added later.
SELECT helm_test.check('no search document contains a stored credential',
  NOT EXISTS (
    SELECT 1 FROM search_document d
    WHERE d.search_text LIKE '%a-domain-admin-password%'
       OR d.search_text LIKE '%correct horse%'));

-- 2. The blob is GENERATED. A plain column maintained by five projectors is one
--    forgotten assignment away from a document that is findable by word and
--    not by fragment — the hardest kind of search bug to notice, because the
--    feature still works for everything else.
SELECT helm_test.check('search_text is generated, not written',
  (SELECT attgenerated FROM pg_attribute
    WHERE attrelid = 'public.search_document'::regclass AND attname = 'search_text') = 's');
ROLLBACK;

-- Every kind the constraint allows is one the interface groups under. A kind
-- nothing can render is a heading that never appears, which reads to the person
-- searching as "there are none of those".
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('no document carries a kind outside the known set',
  NOT EXISTS (
    SELECT 1 FROM search_document
    WHERE kind NOT IN ('client', 'site', 'credential', 'document', 'asset', 'contact')));
ROLLBACK;

\echo ''
\echo '== 29. Search withholds what a co-managed client may not see =='
-- search_document is scoped by helm.apply_tenant_rls, which names the tenant
-- and the organisation and says NOTHING about is_internal_only. So the flag
-- that marks documentation a client must never see is not enforced by the
-- policy — helm.search() enforces it, and these assertions are what keep that
-- true, because a rewrite of the function would otherwise silently drop it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = true, description = 'zzinternalmarker'
 WHERE id = :n_fw;
SELECT helm_test.check('the MSP finds its own internal note',
  EXISTS (SELECT 1 FROM helm.search('zzinternalmarker')));
COMMIT;

BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client administrator does NOT',
  NOT EXISTS (SELECT 1 FROM helm.search('zzinternalmarker')));
-- ...and the reason is the flag, not the scoping: the same actor finds other
-- documents belonging to the same client, so this is not vacuous.
SELECT helm_test.check('...and still finds their own non-internal documentation',
  EXISTS (SELECT 1 FROM helm.search('acme')));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = false, description = NULL WHERE id = :n_fw;
COMMIT;

SELECT helm_test.check('helm.search is not SECURITY DEFINER',
  NOT (SELECT prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'helm' AND p.proname = 'search'));

\echo ''
\echo '== 30. Archiving is not deleting =='
-- The whole promise of the feature. If a migration ever made archived_at an
-- alias for deleted_at, rows already hidden would become indistinguishable
-- from deleted ones and "recoverable" would quietly stop being true.
SELECT helm_test.check('organization carries BOTH archived_at and deleted_at',
  (SELECT count(*) FROM pg_attribute
    WHERE attrelid = 'public.organization'::regclass
      AND attname IN ('archived_at', 'deleted_at')
      AND attnum > 0 AND NOT attisdropped) = 2);

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE organization SET archived_at = now() WHERE id = :t1_globex;
SELECT helm_test.check('an archived client keeps its row and its name',
  (SELECT name FROM organization WHERE id = :t1_globex) = 'Globex Corporation');
SELECT helm_test.check('...and is not marked deleted',
  (SELECT deleted_at FROM organization WHERE id = :t1_globex) IS NULL);
SELECT helm_test.check('...and its assets are untouched',
  EXISTS (SELECT 1 FROM asset_node WHERE organization_id = :t1_globex AND archived_at IS NULL));
SELECT helm_test.check('...and it leaves the search index while archived',
  NOT EXISTS (SELECT 1 FROM search_document
              WHERE entity_type = 'organization' AND entity_id = :t1_globex));

UPDATE organization SET archived_at = NULL WHERE id = :t1_globex;
SELECT helm_test.check('restoring puts it back in the index',
  EXISTS (SELECT 1 FROM search_document
          WHERE entity_type = 'organization' AND entity_id = :t1_globex));
ROLLBACK;

-- THE CASCADE, which is what was missing. The client row left the index
-- correctly and everything underneath it stayed: archiving a client does not
-- set archived_at on its assets, so its credentials and devices remained
-- findable and a search for the client's name still returned them. Measured
-- before 0490: eight documents, one removed, seven left behind.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('a live client is findable, and so is its documentation',
  (SELECT count(*) FROM helm.search('acme')) = 8);

UPDATE organization SET archived_at = now() WHERE id = :t1_acme;
SELECT helm_test.check('archiving takes the whole client out of search, not just its row',
  (SELECT count(*) FROM helm.search('acme')) = 0);
-- Named individually, because a count reaching zero could equally mean the
-- search broke. These are the rows that were left behind.
SELECT helm_test.check('...including an asset under it',
  (SELECT count(*) FROM helm.search('ACME-DC01')) = 0);
SELECT helm_test.check('...and a credential under it',
  (SELECT count(*) FROM helm.search('ACME Domain Admin')) = 0);

-- A document written while the client is archived is born excluded. This is
-- the case a per-projector fix would have missed: the flag is derived where the
-- row is written, so a projector added later cannot forget it.
INSERT INTO asset_node (tenant_id, organization_id, node_type, name)
VALUES (:t1, :t1_acme, 'device', 'zz-switch-added-while-archived');
SELECT helm_test.check('a NEW item under an archived client is excluded too',
  (SELECT count(*) FROM helm.search('zz-switch-added-while-archived')) = 0);

UPDATE organization SET archived_at = NULL WHERE id = :t1_acme;
SELECT helm_test.check('...and unarchiving brings all of it back',
  (SELECT count(*) FROM helm.search('acme')) = 8);
SELECT helm_test.check('...including the one added while it was archived',
  (SELECT count(*) FROM helm.search('zz-switch-added-while-archived')) = 1);
ROLLBACK;

-- The rule lives where the row is written, so it cannot be skipped by a
-- projector that does not know about it.
SELECT helm_test.check('the archived flag is derived on every search_document write',
  EXISTS (SELECT 1 FROM pg_trigger
           WHERE tgrelid = 'search_document'::regclass
             AND tgname = 'search_document_archived'
             AND NOT tgisinternal
             AND (tgtype & 2) <> 0 AND (tgtype & 4) <> 0 AND (tgtype & 16) <> 0));
SELECT helm_test.check('...and helm.search() actually applies it',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.proname = 'search') ~ 'NOT d\.organization_archived');

\echo ''
\echo '== 31. A bulk action cannot outrank the actor doing it =='
-- Bulk endpoints issue one UPDATE over a set of ids. The protection is that
-- the statement runs under the caller's RLS, so rows the policy refuses are
-- simply not matched — there is no application-side permission check to get
-- wrong. These assertions establish that at the statement level, which is
-- where it actually lives; tests/integration/bulk.test.ts establishes that the
-- route then REFUSES the shortfall rather than half-applying it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
-- A client administrator may read their own organisation and may not write it.
CREATE TEMP TABLE bulk_probe AS
  SELECT id FROM organization WHERE id IN (:t1_acme, :t1_globex);
SELECT helm_test.check('a client admin sees only their own client in a two-id selection',
  (SELECT count(*) FROM bulk_probe) = 1);
SELECT helm_test.check_raises('...and writing it is refused outright',
  format($$UPDATE organization SET tags = ARRAY['x'] WHERE id = %L$$, :t1_acme));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_tech1);
-- tier1 holds asset:write and not organization:write. An UPDATE naming a
-- client it can SEE is still refused, which is the case an application-side
-- check gets wrong: the actor holds the endpoint's declared permission and the
-- loop proceeds.
SELECT helm_test.check('tier1 can see the clients',
  (SELECT count(*) FROM organization) > 1);
SELECT helm_test.check_raises('tier1 cannot archive a client in bulk or otherwise',
  format($$UPDATE organization SET archived_at = now() WHERE id = %L$$, :t1_acme));
-- The other half of the same claim: the refusal above is about clients, not
-- about tier1. A check that only showed the refusal would be satisfied by a
-- policy that refused everything.
WITH touched AS (
  UPDATE asset_node SET archived_at = now() WHERE id = :n_fw RETURNING id
)
SELECT helm_test.check('tier1 CAN archive an asset, so the refusal above is about clients',
  (SELECT count(*) FROM touched) = 1);
ROLLBACK;

\echo ''
\echo '== 32. Internal-only documentation, through every path that reaches it =='
-- Helm's premise is that an MSP can document a co-managed client in the system
-- the client logs into and keep what the client must never see behind a flag.
-- Until 0390 NO POLICY ANYWHERE CONSULTED THAT FLAG: every table carrying it
-- was protected by tenant and organisation scoping alone, which is exactly the
-- scoping a co-managed client PASSES.
--
-- This section is an enumeration of PATHS rather than of tables. The bug was
-- not that one predicate was wrong; it was that the rule lived in nobody's head
-- as a rule, and a dozen query paths each independently did not implement it. A
-- test per table would have the same shape as the bug.
--
-- ONE TRANSACTION, ROLLED BACK. The context is switched mid-transaction — mark
-- as the MSP, read as the client — so the suite leaves no residue. Written as
-- COMMITted setup first, and that was wrong: an assertion failing mid-section
-- left an asset flagged internal in the database, and the NEXT run failed in §4
-- with "client admin sees ACME assets" for reasons that had nothing to do with
-- §4.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

-- Mark one of everything. That a tenant-wide role can still write these rows
-- is itself the first assertion.
UPDATE asset_node SET is_internal_only = true,
       description = 'zzsecretmarker escalation politics'
 WHERE id = :n_fw;
INSERT INTO note (tenant_id, organization_id, node_id, body, is_internal_only)
VALUES (:t1, :t1_acme, :n_fw, 'zzsecretmarker they are 60 days late paying', true);
INSERT INTO attachment (tenant_id, organization_id, node_id, filename, content_type,
                        byte_size, storage_key, content_sha256, is_internal_only)
VALUES (:t1, :t1_acme, :n_fw, 'zzsecretmarker-margins.xlsx', 'application/vnd.ms-excel',
        2048, 'k/guard', sha256('guard'::bytea), true);
-- The credential under test is the one documenting the internal asset. A
-- credential is hidden by the asset it documents, NOT by
-- credential.client_visible: that column defaults to false and no write path in
-- the product ever sets it, so enforcing it would hide every credential from
-- every client. See helm.secret_node_visible() in 0390.
UPDATE asset_node SET is_internal_only = true WHERE id = :n_cred;

SELECT helm_test.check('the MSP can see the internal asset it just marked',
  EXISTS (SELECT 1 FROM asset_node WHERE id = :n_fw AND is_internal_only));
SELECT helm_test.check('...its internal note',
  EXISTS (SELECT 1 FROM note WHERE is_internal_only AND body LIKE 'zzsecretmarker%'));
SELECT helm_test.check('...its internal attachment',
  EXISTS (SELECT 1 FROM attachment WHERE is_internal_only AND filename LIKE 'zzsecretmarker%'));
SELECT helm_test.check('...and the credential on the internal asset',
  EXISTS (SELECT 1 FROM credential WHERE id = :n_cred));
SELECT helm_test.check('...and that secret''s metadata',
  EXISTS (SELECT 1 FROM v_secret_metadata WHERE id = :s_dom_adm));

-- ---------------------------------------------------------------------------
-- The same rows, same transaction, read by the co-managed client administrator
-- of that very organisation. EVERY ONE of these returned the row before 0390.
-- ---------------------------------------------------------------------------
SELECT helm_test.ctx(:t1, :u_acme);

\echo '-- direct table reads --'
SELECT helm_test.check('asset_node: the internal asset is invisible',
  NOT EXISTS (SELECT 1 FROM asset_node WHERE id = :n_fw));
SELECT helm_test.check('note: the internal note is invisible',
  NOT EXISTS (SELECT 1 FROM note WHERE body LIKE 'zzsecretmarker%'));
SELECT helm_test.check('attachment: the internal file is invisible',
  NOT EXISTS (SELECT 1 FROM attachment WHERE filename LIKE 'zzsecretmarker%'));
SELECT helm_test.check('credential: one on an internal asset is invisible',
  NOT EXISTS (SELECT 1 FROM credential WHERE id = :n_cred));
SELECT helm_test.check('search_document: the indexed copy is invisible',
  NOT EXISTS (SELECT 1 FROM search_document WHERE search_text LIKE '%zzsecretmarker%'));

\echo '-- rows that are ABOUT an internal node without carrying the flag --'
-- expiration.label is the asset's hostname, so this leaked the name itself.
SELECT helm_test.check('expiration: an internal asset''s expiry is invisible',
  NOT EXISTS (SELECT 1 FROM expiration WHERE node_id = :n_fw));
-- secret.label is the credential's name, and v_secret_metadata reads `secret`
-- directly — so hiding the credential row was not enough on its own.
SELECT helm_test.check('secret: the label of a secret on an internal asset is invisible',
  NOT EXISTS (SELECT 1 FROM secret WHERE id = :s_dom_adm));

\echo '-- views, which are security_invoker and inherited the hole --'
SELECT helm_test.check('v_expiration_dashboard',
  NOT EXISTS (SELECT 1 FROM v_expiration_dashboard WHERE node_id = :n_fw));
SELECT helm_test.check('v_secret_metadata',
  NOT EXISTS (SELECT 1 FROM v_secret_metadata WHERE id = :s_dom_adm));
-- The projected branches of v_asset_edge_stored build an edge from a visible
-- subtype row and a bare node id, so they leaked the internal node's uuid and
-- its topology even though the LABELLED view came back empty.
SELECT helm_test.check('v_asset_edge_stored: no edge names it',
  NOT EXISTS (SELECT 1 FROM v_asset_edge_stored
              WHERE source_node_id = :n_fw OR target_node_id = :n_fw));
SELECT helm_test.check('v_asset_edge: nor in either direction',
  NOT EXISTS (SELECT 1 FROM v_asset_edge WHERE from_node_id = :n_fw OR to_node_id = :n_fw));
SELECT helm_test.check('v_asset_edge_labelled',
  NOT EXISTS (SELECT 1 FROM v_asset_edge_labelled
              WHERE from_node_id = :n_fw OR to_node_id = :n_fw));

\echo '-- functions --'
SELECT helm_test.check('helm.search finds nothing',
  NOT EXISTS (SELECT 1 FROM helm.search('zzsecretmarker')));
SELECT helm_test.check('helm.asset_graph_walk cannot reach it from a visible node',
  NOT EXISTS (SELECT 1 FROM helm.asset_graph_walk(:n_net, 3) WHERE node_id = :n_fw));
SELECT helm_test.check('...nor can it be walked FROM, as a root',
  NOT EXISTS (SELECT 1 FROM helm.asset_graph_walk(:n_fw, 3)));

\echo '-- and none of the above is vacuous --'
-- A policy that returned nothing at all would satisfy every assertion above.
-- These establish that the same client, through the same paths, still reads
-- their own documentation.
SELECT helm_test.check('the client still sees their non-internal assets',
  (SELECT count(*) FROM asset_node) >= 4);
SELECT helm_test.check('...their expirations',
  (SELECT count(*) FROM expiration) > 0);
SELECT helm_test.check('...their graph',
  (SELECT count(*) FROM v_asset_edge) > 0);
SELECT helm_test.check('...and search still returns their own documentation',
  EXISTS (SELECT 1 FROM helm.search('acme')));
ROLLBACK;

-- Audit needs its own transaction, because helm.audit() writes a hash-chained
-- row and the reader must see it committed.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = true WHERE id = :n_fw;
SELECT helm.audit('asset.updated', 'asset_node', :n_fw, 'success', :t1_acme, :n_fw, NULL,
                  '{"label":"zzsecretmarker"}'::jsonb) IS NOT NULL AS wrote_internal;
SELECT helm.audit('asset.updated', 'asset_node', :n_dc, 'success', :t1_acme, :n_dc, NULL,
                  '{"label":"ACME-DC01"}'::jsonb) IS NOT NULL AS wrote_visible;

SELECT helm_test.ctx(:t1, :u_acme);
-- audit metadata quotes what changed, so this leaked the label and the change.
SELECT helm_test.check('audit_log: events about an internal node are invisible',
  NOT EXISTS (SELECT 1 FROM audit_log WHERE node_id = :n_fw));
-- ...and the client's own audit trail is intact, which is the point of giving
-- a co-managed customer audit:read in the first place.
SELECT helm_test.check('...while events about their own assets remain readable',
  EXISTS (SELECT 1 FROM audit_log WHERE node_id = :n_dc));
ROLLBACK;

\echo ''
\echo '== 33. Visibility is load-bearing on the reveal path, not incidental =='
-- helm.reveal_secret is SECURITY DEFINER, so the policies in §32 do not apply
-- inside it. Before 0390 it never consulted visibility at all: a co-managed
-- client was refused only because the shipped client roles hold neither
-- secret:reveal nor a rank reaching any secret. Two coincidences, not a rule —
-- and an MSP granting a client reveal over their own credentials would have
-- found the flag bought them nothing.
--
-- Proving that end to end needs secret:reveal granted to a client role, and
-- this suite runs as helm_app, which cannot write role_permission — correctly,
-- since the request path must never edit the permission catalogue. So the
-- end-to-end version lives in tests/integration/internal-only.test.ts, which
-- has superuser access; what is asserted here is the predicate itself and the
-- shape of the ladder that calls it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = true WHERE id = :n_cred;

SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a secret on an internal asset is not visible to a client role',
  NOT helm.secret_node_visible(:s_dom_adm));

SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = false WHERE id = :n_cred;
SELECT helm_test.ctx(:t1, :u_acme);
-- The other half. Without it the check above is satisfied by a predicate that
-- returns false for everything.
SELECT helm_test.check('...and IS visible once the asset is not internal',
  helm.secret_node_visible(:s_dom_adm));
-- ...and a secret referenced by NOTHING is now not visible either. 0390 left
-- this permissive, reasoning that such a secret "was never part of the
-- credential model". That premise was already false when it was written —
-- flexible_asset_secret existed — and the default was quietly doing two jobs:
-- standing for "genuinely unattached" AND for "attached by a path this function
-- does not know about". 0460 covers every path and closes the default; see its
-- header for the full argument.
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO secret (id, tenant_id, organization_id, kind, sensitivity, label)
VALUES ('1e000000-0000-0000-0000-0000000000f0', :t1, :t1_acme, 'generic', 'standard', 'zz orphan');
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a secret referenced by nothing is NOT visible to a client',
  NOT helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f0'));
-- ...and an MSP-side role still reaches it, because the rung is gated on
-- helm.is_tenant_wide(). Fail-closed costs the internal user nothing; if this
-- check ever fails, the flip has locked the MSP out of its own material.
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('...while an internal role is unaffected by the flip',
  (SELECT granted FROM helm.reveal_secret('1e000000-0000-0000-0000-0000000000f0',
                                          NULL, 'view')) IS NOT NULL);
SELECT helm_test.check('...and the refusal it would get is never internal_only',
  coalesce((SELECT denial_reason FROM helm.reveal_secret('1e000000-0000-0000-0000-0000000000f0',
                                                         NULL, 'view')), '') <> 'internal_only');
ROLLBACK;

\echo '-- every path to a secret, not just the credential one --'
-- THE GAP 0460 CLOSED. A secret reached by anything other than a credential
-- produced zero rows, and the coalesce turned that into "visible" — so the
-- label, kind, sensitivity and rotation state of a secret explicitly marked
-- internal-only were readable by a client-side actor.
--
-- Three paths had the hole. The report named one; the catalogue named the
-- other two, and a TLS private key and a licence key were exposed by exactly
-- the same mechanism. Each gets its own secret here so no assertion can pass
-- by borrowing another path's reference.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

INSERT INTO secret (id, tenant_id, organization_id, kind, sensitivity, label) VALUES
  ('1e000000-0000-0000-0000-0000000000f1', :t1, :t1_acme, 'api_key',     'standard', 'zz flexible field'),
  ('1e000000-0000-0000-0000-0000000000f2', :t1, :t1_acme, 'private_key', 'standard', 'zz cert key'),
  ('1e000000-0000-0000-0000-0000000000f3', :t1, :t1_acme, 'license_key', 'standard', 'zz licence key');

-- (a) A flexible asset record, marked internal, with a secret field.
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name, is_internal_only)
VALUES ('1d000000-0000-0000-0000-0000000000f1', :t1, :t1_acme, 'flexible_asset', 'zz internal record', true);
INSERT INTO flexible_asset_type (id, tenant_id, key, name)
VALUES ('1f000000-0000-0000-0000-0000000000f2', :t1, 'zz_probe', 'ZZ probe');
INSERT INTO flexible_asset_type_version (id, tenant_id, type_id, version, status, published_at,
                                         json_schema, secret_fields)
VALUES ('1f000000-0000-0000-0000-0000000000f3', :t1, '1f000000-0000-0000-0000-0000000000f2',
        1, 'published', now(), '{"type":"object"}'::jsonb, ARRAY['/api_key']);
INSERT INTO flexible_asset_record (id, tenant_id, type_id, type_version_id)
VALUES ('1d000000-0000-0000-0000-0000000000f1', :t1,
        '1f000000-0000-0000-0000-0000000000f2', '1f000000-0000-0000-0000-0000000000f3');
INSERT INTO flexible_asset_secret (record_id, tenant_id, field_path, secret_id)
VALUES ('1d000000-0000-0000-0000-0000000000f1', :t1, '/api_key', '1e000000-0000-0000-0000-0000000000f1');

-- (b) The fixture certificate, marked internal, holding a private key.
UPDATE asset_node SET is_internal_only = true WHERE id = :n_ssl;
UPDATE ssl_certificate SET private_key_secret_id = '1e000000-0000-0000-0000-0000000000f2'
 WHERE id = :n_ssl;

-- (c) A licence, marked internal, holding a licence key.
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name, is_internal_only)
VALUES ('1d000000-0000-0000-0000-0000000000f4', :t1, :t1_acme, 'license', 'zz internal licence', true);
INSERT INTO license (id, tenant_id, license_key_secret_id)
VALUES ('1d000000-0000-0000-0000-0000000000f4', :t1, '1e000000-0000-0000-0000-0000000000f3');

SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('flexible asset: a secret on an internal record is invisible',
  NOT helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f1'));
SELECT helm_test.check('certificate: a private key on an internal cert is invisible',
  NOT helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f2'));
SELECT helm_test.check('licence: a key on an internal licence is invisible',
  NOT helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f3'));
-- ...and the policy that calls it agrees, which is the fact that matters: the
-- predicate could be right while nothing consulted it.
SELECT helm_test.check('...and none of the three is selectable under RLS',
  (SELECT count(*) FROM secret
    WHERE id IN ('1e000000-0000-0000-0000-0000000000f1',
                 '1e000000-0000-0000-0000-0000000000f2',
                 '1e000000-0000-0000-0000-0000000000f3')) = 0);

-- The other half, so none of the above is satisfied by a predicate that just
-- says false. Un-mark each node and the secret comes back.
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = false
 WHERE id IN ('1d000000-0000-0000-0000-0000000000f1', :n_ssl, '1d000000-0000-0000-0000-0000000000f4');
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('...and each is visible once its node is not internal',
  helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f1')
  AND helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f2')
  AND helm.secret_node_visible('1e000000-0000-0000-0000-0000000000f3'));
SELECT helm_test.check('...and all three become selectable under RLS',
  (SELECT count(*) FROM secret
    WHERE id IN ('1e000000-0000-0000-0000-0000000000f1',
                 '1e000000-0000-0000-0000-0000000000f2',
                 '1e000000-0000-0000-0000-0000000000f3')) = 3);
ROLLBACK;

\echo '-- the credential rule is preserved: one non-internal reference wins --'
-- 0390's behaviour, restated because 0460 rewrote the function around it. A
-- secret documented on BOTH an internal and an ordinary asset stays visible:
-- the ordinary one is a legitimate reason for the client to know it exists.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name, is_internal_only)
VALUES ('1d000000-0000-0000-0000-0000000000f5', :t1, :t1_acme, 'credential', 'zz second ref', false);
INSERT INTO credential (id, tenant_id, username, secret_id)
VALUES ('1d000000-0000-0000-0000-0000000000f5', :t1, 'zz', :s_dom_adm);
UPDATE asset_node SET is_internal_only = true WHERE id = :n_cred;

SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('two references, one of them not internal: still visible',
  helm.secret_node_visible(:s_dom_adm));

SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = true WHERE id = '1d000000-0000-0000-0000-0000000000f5';
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('...and invisible once EVERY reference is internal',
  NOT helm.secret_node_visible(:s_dom_adm));
ROLLBACK;

\echo '-- a new reference path cannot be added without teaching the function --'
-- The guard that matters. This exact bug arrived twice by somebody adding a
-- foreign key into `secret` that helm.secret_node_visible() never learned
-- about. 0460 reads the catalogue at migration time; this asserts the reading
-- is still correct.
SELECT helm_test.check('every table referencing secret is named in the function',
  NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    JOIN pg_class t ON t.oid = c.conrelid
    WHERE c.contype = 'f' AND c.confrelid = 'secret'::regclass
      AND t.relname NOT IN ('secret_version', 'unifi_site_mapping')
      AND position(t.relname IN (
        SELECT pg_get_functiondef(p.oid) FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'helm' AND p.proname = 'secret_node_visible')) = 0));

-- It must see the truth to report on it: under the caller's own RLS an internal
-- node is invisible, the join inside would find nothing, and the function would
-- report "visible" for exactly the credential it exists to hide.
SELECT helm_test.check('secret_node_visible is SECURITY DEFINER',
  (SELECT prosecdef FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.proname = 'secret_node_visible'));

-- The rung is FIRST in the ladder. Not cosmetic: the audit row records the
-- reason, and "we refused because your rank is too low" is a different fact
-- from "we refused because you may not see this at all" — the second is the
-- one an MSP needs when a client asks why.
SELECT helm_test.check('the reveal ladder tests visibility before permission',
  (SELECT position('secret_node_visible' in pg_get_functiondef(p.oid))
     FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.proname = 'reveal_secret')
  < (SELECT position('has_permission(''secret:reveal'')' in pg_get_functiondef(p.oid))
       FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'helm' AND p.proname = 'reveal_secret'));

\echo ''
\echo '== 34. Nothing writes an internal row into a client''s reach =='
-- The flag constrains WRITES as well as reads. Without it on the write side a
-- client actor could not see an internal row but could still UPDATE one blind,
-- or create a row marked internal that they would then be unable to see.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET is_internal_only = true WHERE id = :n_fw;

SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check_raises('a client role cannot create an internal-only asset',
  format($$INSERT INTO asset_node (tenant_id, organization_id, node_type, name, is_internal_only)
           VALUES (%L, %L, 'device', 'smuggled', true)$$, :t1, :t1_acme));
WITH touched AS (
  UPDATE asset_node SET name = 'renamed by the client' WHERE id = :n_fw RETURNING id
)
SELECT helm_test.check('a client role''s UPDATE cannot reach an internal row',
  (SELECT count(*) FROM touched) = 0);
ROLLBACK;

-- Structural, so a future table carrying the flag is not quietly exempt.
SELECT helm_test.check('every policy on a flagged table names the flag',
  NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename IN ('asset_node', 'attachment', 'note', 'search_document',
                        -- 0560. Added here rather than asserted separately, so
                        -- the next flagged table is caught by the list somebody
                        -- already has to extend.
                        'document_folder')
      AND coalesce(qual, '') || coalesce(with_check, '') NOT LIKE '%internal_visible%'));
-- A credential is hidden by reaching its node, whose policy carries the flag.
-- The reach is what must not be simplified away.
SELECT helm_test.check('...and credential still reaches its node to decide',
  NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'credential' AND cmd IN ('SELECT', 'UPDATE')
      AND coalesce(qual, '') NOT LIKE '%internal_visible%'));
SELECT helm_test.check('...and secret consults the node its credential documents',
  NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE tablename = 'secret' AND cmd = 'SELECT'
      AND coalesce(qual, '') NOT LIKE '%secret_node_visible%'));
SELECT helm_test.check('...and expiration and audit_log name the node check',
  NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE (tablename = 'expiration' OR tablename LIKE 'audit_log%')
      AND cmd = 'SELECT'
      AND coalesce(qual, '') NOT LIKE '%node_visible%'));

\echo ''
\echo '== 35. Credential export: one authorised person, and a trail =='
-- A DELIBERATE CHANGE OF POSTURE made in 0400, not a bug fix. Two-person
-- approval used to park a secret-bearing export until somebody else agreed. It
-- does not any more.
--
-- These assertions exist to stop the change being quietly REVERSED and, just as
-- importantly, from being quietly WIDENED. "Remove the second approver" must
-- not become "remove the controls that were near the second approver", so each
-- removal below is paired with something that must still be there.

\echo '-- the gate is gone --'
SELECT helm_test.check('the approval constraint no longer exists',
  NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'export_job'::regclass
      AND conname = 'export_job_secrets_need_approval'));
SELECT helm_test.check('helm.approve_export no longer exists',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.proname = 'approve_export'));
-- The worker's own reveal gate was ALSO approval-shaped. Left alone it would
-- have refused every credential and produced handover packs containing none,
-- silently.
SELECT helm_test.check('the render worker is no longer gated on approval',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.proname = 'is_in_approved_export'));
SELECT helm_test.check('...and its replacement still requires a LIVE job asking for secrets',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'is_in_live_secret_export')
  LIKE '%include_secrets%');
SELECT helm_test.check('...and still stops yielding material once revoked',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'is_in_live_secret_export')
  LIKE '%revoked_at IS NULL%');

\echo '-- everything else is still standing --'
SELECT helm_test.check('secret:export still exists and is MSP-only',
  EXISTS (SELECT 1 FROM permission WHERE key = 'secret:export' AND msp_only));
SELECT helm_test.check('no client-side role may export secret material',
  NOT EXISTS (
    SELECT 1 FROM role_permission rp JOIN app_role r ON r.key = rp.role_key
    WHERE rp.permission_key = 'secret:export' AND NOT r.is_tenant_wide));
SELECT helm_test.check('the reveal ladder still gates the export purpose on secret:export',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'reveal_secret')
  LIKE '%export_not_permitted%');
SELECT helm_test.check('...and still applies min_role_rank per secret',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'reveal_secret')
  LIKE '%min_role_rank%');
SELECT helm_test.check('a written reason is still required',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'export_job'::regclass AND conname = 'export_job_reason_present'));
SELECT helm_test.check('a completed secret-bearing bundle must still be encrypted',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'export_job'::regclass
            AND conname = 'export_job_secrets_need_encryption'));

\echo '-- revocation did not go with it --'
-- export:approve was RENAMED, not deleted. helm.revoke_export() gated on it
-- too, so deleting it would have narrowed revocation to the requester alone —
-- taking the brakes off along with the gate.
SELECT helm_test.check('export:approve is gone',
  NOT EXISTS (SELECT 1 FROM permission WHERE key = 'export:approve'));
SELECT helm_test.check('...replaced by a permission that says what it does',
  EXISTS (SELECT 1 FROM permission WHERE key = 'export:revoke_any'));
SELECT helm_test.check('...held by the same senior roles',
  (SELECT count(*) FROM role_permission WHERE permission_key = 'export:revoke_any') >= 2);
SELECT helm_test.check('...and revoke_export still lets them pull back somebody else''s export',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'revoke_export')
  LIKE '%export:revoke_any%');

\echo '-- the audit trail is now the primary safeguard --'
-- It replaced one row saying somebody agreed with a record of what actually
-- happened. Asserted end to end: request, per-credential reveal, render.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
CREATE TEMP TABLE export_probe ON COMMIT DROP AS
  SELECT * FROM helm.request_export(
    :t1_acme, 'client_offboarding'::export_kind, 'zip',
    'contractual handover of all documentation for the audit trail check',
    true, '{}'::jsonb, 72);

-- Stated as the conditions helm.export_backlog() now requires, rather than by
-- calling it: the backlog is granted to helm_worker alone and this suite runs
-- as helm_app. That boundary is deliberate, so the test bends and not the
-- grant. §15 proves the same property the other way round, by actually
-- starting the render.
SELECT helm_test.check('the request is renderable straight away, with no approver',
  EXISTS (
    SELECT 1 FROM export_job j
    WHERE j.id = (SELECT export_job_id FROM export_probe)
      AND j.status = 'queued'
      AND j.approved_by IS NULL
      AND j.revoked_at IS NULL
      AND j.expires_at > now()));
SELECT helm_test.check('...and is recorded with who asked and why',
  EXISTS (
    SELECT 1 FROM audit_log
    WHERE action = 'export.requested'
      AND entity_id = (SELECT export_job_id FROM export_probe)
      AND actor_id = :u_admin1
      AND reason LIKE '%contractual handover%'));
SELECT helm_test.check('...naming that it carries credentials',
  (SELECT metadata ->> 'include_secrets' FROM audit_log
    WHERE action = 'export.requested'
      AND entity_id = (SELECT export_job_id FROM export_probe)) = 'true');
ROLLBACK;

-- The per-credential record is what makes "who exported WHAT" answerable, and
-- it comes from the reveal ladder rather than from the export engine.
SELECT helm_test.check('a reveal for export writes one audit row per secret',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'reveal_secret')
  LIKE '%secret.revealed%');
SELECT helm_test.check('and the audit log is still append-only',
  EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relname = 'audit_log' AND NOT t.tgisinternal));

\echo ''
\echo '== 36. A generic OIDC provider is a pre-authentication secret =='
-- 0410 added a fourth sign-in door. The client secret is presented to an
-- identity provider BEFORE anybody is signed in, so it sits behind helm_auth
-- exactly as radius_config and local_credential.password_phc do — and this
-- section asserts that boundary the same way §22 asserts the RADIUS one.
--
-- Written as catalogue checks rather than behavioural ones because the property
-- is a GRANT: there is no query helm_app could run to demonstrate it, which is
-- the whole point.

\echo '-- the client secret is not reachable from the application role --'
SELECT helm_test.check('helm_app cannot read oidc_provider, by any column',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns c
    WHERE c.table_name = 'oidc_provider'
      AND has_column_privilege('helm_app', 'oidc_provider', c.column_name, 'SELECT')));
-- helm_worker is a MEMBER of helm_app, so a REVOKE naming it is a no-op and it
-- has to be checked in its own right. This has caught a real regression before.
SELECT helm_test.check('nor helm_worker, which inherits helm_app',
  NOT has_table_privilege('helm_worker', 'oidc_provider', 'SELECT'));
SELECT helm_test.check('nor the auditor',
  NOT has_table_privilege('helm_auditor', 'oidc_provider', 'SELECT'));
SELECT helm_test.check('nor the key administrator',
  NOT has_table_privilege('helm_key_admin', 'oidc_provider', 'SELECT'));
SELECT helm_test.check('helm_auth can, because pre-authentication is its job',
  has_table_privilege('helm_auth', 'oidc_provider', 'SELECT'));

SELECT helm_test.check('the secret-bearing lookups are helm_auth only',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm'
      AND p.proname IN ('oidc_provider_by_slug', 'oidc_provider_for_tenant')
      AND has_function_privilege('helm_app', p.oid, 'EXECUTE')));

\echo '-- ...but the application can still configure one --'
-- Write without read. A settings page that cannot save is as broken as one
-- that leaks, and this is the shape that gives neither.
SELECT helm_test.check('helm_app may write the provider and its sealed secret',
  has_function_privilege('helm_app',
    'helm.set_oidc_provider(boolean, text, text, text, text, text[], boolean, boolean, text, text, bytea, bytea, bytea, bytea, text)',
    'EXECUTE'));
SELECT helm_test.check('helm_app may read the settings WITHOUT the envelope',
  has_function_privilege('helm_app', 'helm.oidc_settings()', 'EXECUTE'));
SELECT helm_test.check('...and that function''s result type has no secret in it',
  (SELECT pg_get_function_result(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'oidc_settings')
  NOT LIKE '%ciphertext%');

\echo '-- helm_app still cannot reach auth_session --'
-- §21 of the security model. The session-stamping function added by 0410 writes
-- to auth_session, so granting it to helm_app would erase that boundary by a
-- side door.
SELECT helm_test.check('the session stamp is not executable by helm_app',
  NOT has_function_privilege('helm_app',
    'helm.stamp_session_method(text, auth_method, inet, text)', 'EXECUTE'));
SELECT helm_test.check('...and helm_app still cannot read auth_session at all',
  NOT has_table_privilege('helm_app', 'auth_session', 'SELECT'));

\echo '-- configuring a door is tenant:write, not integration:manage --'
-- Changing how an entire MSP authenticates is a larger act than configuring an
-- integration, and integration:manage reaches down to tier3.
SELECT helm_test.check('tenant:write exists and is MSP-only',
  EXISTS (SELECT 1 FROM permission WHERE key = 'tenant:write' AND msp_only));
SELECT helm_test.check('tier3 does not hold it, though it holds nearly everything',
  NOT EXISTS (SELECT 1 FROM role_permission
              WHERE role_key = 'tier3' AND permission_key = 'tenant:write'));
SELECT helm_test.check('super_admin does',
  EXISTS (SELECT 1 FROM role_permission
          WHERE role_key = 'super_admin' AND permission_key = 'tenant:write'));

\echo '-- the stored shape cannot be a plaintext or unsigned configuration --'
SELECT helm_test.check('an https issuer is required',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'oidc_provider'::regclass AND conname = 'oidc_issuer_https'));
SELECT helm_test.check('openid is required among the scopes',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'oidc_provider'::regclass AND conname = 'oidc_scopes_openid'));
SELECT helm_test.check('a slug cannot shadow a built-in provider id',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'oidc_provider'::regclass AND conname = 'oidc_slug_not_reserved'));
SELECT helm_test.check('the nonce is a GCM nonce',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'oidc_provider'::regclass AND conname = 'oidc_nonce_len'));
SELECT helm_test.check('a slug is unique across the deployment, since the callback path has no tenant',
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'oidc_provider'::regclass AND contype = 'u'
      AND pg_get_constraintdef(oid) LIKE '%(slug)%'));

\echo ''
\echo '== 37. A notification leaves the building =='
-- 0420 turned webhook_endpoint/webhook_delivery from 0110 scaffolding into a
-- live path that POSTs to chat platforms. Two boundaries matter, and they are
-- different in kind.

\echo '-- the destination URL is a credential --'
-- For Discord and Teams the URL IS the authentication: whoever holds it can
-- post as Helm. 0110 stored it in plaintext in a table any tenant-wide role of
-- rank 60 or more could read.
SELECT helm_test.check('helm_app cannot read webhook_endpoint, by any column',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns c
    WHERE c.table_name = 'webhook_endpoint'
      AND has_column_privilege('helm_app', 'webhook_endpoint', c.column_name, 'SELECT')));
SELECT helm_test.check('nor the auditor',
  NOT has_table_privilege('helm_auditor', 'webhook_endpoint', 'SELECT'));
SELECT helm_test.check('nor the key administrator',
  NOT has_table_privilege('helm_key_admin', 'webhook_endpoint', 'SELECT'));
-- helm_worker CAN, because delivering is its job. This is the one boundary in
-- the schema where the reading role is the worker rather than helm_auth.
SELECT helm_test.check('helm_worker can, because delivery is a background job',
  has_table_privilege('helm_worker', 'webhook_endpoint', 'SELECT'));
SELECT helm_test.check('the plaintext url column is gone',
  NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.webhook_endpoint'::regclass AND attname = 'url'
      AND attnum > 0 AND NOT attisdropped));
SELECT helm_test.check('...and so is the vault reference that signing used to go through',
  NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid = 'public.webhook_endpoint'::regclass AND attname = 'signing_secret_id'
      AND attnum > 0 AND NOT attisdropped));
SELECT helm_test.check('the envelope is all-or-nothing',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'webhook_endpoint'::regclass
            AND conname = 'webhook_envelope_complete'));

\echo '-- ...but the application can still configure one --'
-- Named by its FULL signature, which 0690 lengthened by two parameters
-- (p_transport, p_email_address). Worth saying that this assertion is what
-- caught the change: has_function_privilege raises on a signature that does
-- not exist rather than returning false, so a reissued function cannot quietly
-- leave this grant behind.
SELECT helm_test.check('helm_app may write a destination and its sealed URL',
  has_function_privilege('helm_app',
    'helm.set_webhook_endpoint(uuid, text, webhook_format, boolean, uuid, text[], text, text, boolean, smallint, integer, text, text, bytea, bytea, bytea, bytea, text, notification_transport, text)',
    'EXECUTE'));
SELECT helm_test.check('...and read back everything EXCEPT the envelope',
  (SELECT pg_get_function_result(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'webhook_endpoints')
  NOT LIKE '%ciphertext%');

\echo '-- what reaches a payload is an ALLOW-LIST, not a denylist --'
-- The load-bearing control. An audit action that grows a new metadata field
-- does not start appearing in notifications; somebody has to name it.
SELECT helm_test.check('helm_app cannot insert a delivery directly',
  NOT has_table_privilege('helm_app', 'webhook_delivery', 'INSERT'));
SELECT helm_test.check('...nor update one',
  NOT has_table_privilege('helm_app', 'webhook_delivery', 'UPDATE'));
SELECT helm_test.check('it may READ them, for the settings page',
  has_table_privilege('helm_app', 'webhook_delivery', 'SELECT'));
SELECT helm_test.check('an export payload carries only the four named keys',
  helm.notification_payload('export.requested',
    '{"kind":"x","format":"zip","include_secrets":true,"expires_in_hours":72,
      "scope":{"nodeIds":["a"]},"something_new":"leaked"}'::jsonb)
  = '{"kind":"x","format":"zip","include_secrets":true,"expires_in_hours":72}'::jsonb);
SELECT helm_test.check('a reveal payload drops data_key_id, which nobody listed',
  NOT (helm.notification_payload('secret.revealed',
    '{"label":"ACME Domain Admin","purpose":"export","data_key_id":"abc"}'::jsonb) ? 'data_key_id'));
SELECT helm_test.check('an unknown event yields an empty payload, never a passthrough',
  helm.notification_payload('not.an.event', '{"password":"hunter2"}'::jsonb) = '{}'::jsonb);

\echo '-- and the trigger behind it walks nested objects --'
-- 0110's version tested TOP-LEVEL KEYS ONLY, so {"detail":{"password":...}}
-- passed. Survivable while nothing wrote to the table; not survivable now that
-- these rows are POSTed to a chat platform.
SELECT helm_test.check('the no-secrets trigger is attached',
  EXISTS (
    SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE c.relname = 'webhook_delivery' AND t.tgname = 'webhook_delivery_no_secrets'
      AND NOT t.tgisinternal));
SELECT helm_test.check('...and it really recurses',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'reject_secret_bearing_payload')
  LIKE '%$.**%');

\echo '-- the event vocabulary is closed --'
-- A typo in a subscription is otherwise a channel that is simply never written
-- to, with nothing anywhere to say why.
SELECT helm_test.check('a destination cannot subscribe to an event Helm cannot raise',
  NOT helm.notification_events_known(ARRAY['export.requestd']));
SELECT helm_test.check('...and the real ones are accepted',
  helm.notification_events_known(ARRAY['export.requested', 'access.denied']));
SELECT helm_test.check('a CHECK enforces it on the table',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'webhook_endpoint'::regclass AND conname = 'webhook_events_known'));
SELECT helm_test.check('every audit action that maps to an event maps to a known one',
  NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY[
      'export.requested', 'export.rendered', 'export.downloaded', 'export.revoked',
      'secret.revealed', 'secret.reveal_denied', 'secret.write_denied',
      'export.download_denied', 'key.rotation_started'
    ]) AS action
    WHERE helm.notification_event_for(action, 'success') IS NOT NULL
      AND NOT helm.notification_events_known(
        ARRAY[helm.notification_event_for(action, 'success')])));

\echo '-- an ordinary audit action queues nothing --'
-- The common case, and what keeps the fan-out cheap: a tenant doing ordinary
-- work produces hundreds of audit rows an hour and none of them are events.
SELECT helm_test.check('an organisation edit is not a notification',
  helm.notification_event_for('organization.updated', 'success') IS NULL);
SELECT helm_test.check('a successful sync is not a notification',
  helm.notification_event_for('integration.sync_finished', 'success') IS NULL);
SELECT helm_test.check('...but a failed one is',
  helm.notification_event_for('integration.sync_finished', 'error') = 'integration.failed');

\echo ''
\echo '== 38. A network controller is an integration, not a second vault =='
-- 0430 gave Helm its first integration that both HOLDS a credential and WRITES
-- tenant data on a schedule with no human present. Three things could go wrong
-- quietly, and each has an assertion here rather than a comment somewhere:
--
--   * the controller's API key becomes a bespoke encrypted column, sitting
--     outside the reveal ladder and outside the audit trail;
--   * the permission to configure one drags tenant-wide authority along with
--     it, so "let this technician manage the client's APs" also hands over the
--     tenant's authentication settings;
--   * the poller, which runs cross-tenant by construction, becomes reachable
--     from the request path.

\echo '-- the API key lives in the vault, like every other credential --'
-- ONE NAMED EXCEPTION, and it is worth spelling out because this assertion
-- caught it rather than waving it through.
--
-- 0450 added webhook_secret_ciphertext, the INBOUND signing secret. That one is
-- a column deliberately: the receiver is unauthenticated, so verifying the
-- signature is what establishes whose request it is — there is no actor for
-- reveal_secret() to attribute a read to and no tenant context to open one
-- under, and a reveal per inbound event would write an audit row per inbound
-- event. 0420 reached the same conclusion for the outbound signing secret.
--
-- The rule it does NOT get an exception from is the one that matters: the
-- controller's API key, which a person can ask to see and which unlocks the
-- whole inventory, is still a reference into `secret`. So the check is narrowed
-- to its actual intent and the exception is named, rather than the pattern
-- being loosened until it stops meaning anything.
SELECT helm_test.check('the mapping has no bespoke credential column but the named one',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'unifi_site_mapping'
      AND column_name ~ '(api_key|credential|secret|token|password)s?_(enc|ciphertext|plain)$'
      AND column_name <> 'webhook_secret_ciphertext'));
SELECT helm_test.check('...and the exception is exactly the inbound signing envelope',
  (SELECT count(*) FROM information_schema.columns
    WHERE table_name = 'unifi_site_mapping'
      AND column_name ~ '(api_key|credential|secret|token|password)s?_(enc|ciphertext|plain)$') = 1);
SELECT helm_test.check('the API KEY in particular is still a reference, not a column',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'unifi_site_mapping' AND column_name ~ '^api_key_(enc|ciphertext)'));
SELECT helm_test.check('it references secret instead',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'unifi_site_mapping'::regclass AND conname = 'unifi_mapping_secret_fk'));
-- Composite, so a mapping cannot be pointed at a secret belonging to another
-- tenant: the FK itself refuses it, without depending on RLS being switched on.
SELECT helm_test.check('...and the reference carries the tenant, so it cannot cross one',
  (SELECT pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid = 'unifi_site_mapping'::regclass AND conname = 'unifi_mapping_secret_fk')
  LIKE '%(api_key_secret_id, tenant_id)%');
-- RESTRICT rather than SET NULL: deleting the credential out from under a live
-- mapping would leave a controller configured, active, and unpollable, with
-- nothing to say why.
SELECT helm_test.check('deleting the secret out from under a mapping is refused',
  (SELECT pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid = 'unifi_site_mapping'::regclass AND conname = 'unifi_mapping_secret_fk')
  LIKE '%ON DELETE RESTRICT%');
-- Without this the sync is refused 'not_an_integration_credential' on every
-- poll — and the failure would be a stuck integration, not an insecure one,
-- which is why it needs asserting rather than trusting to the first test run.
SELECT helm_test.check('the reveal ladder recognises a UniFi key as an integration credential',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'is_integration_credential')
  LIKE '%unifi_site_mapping%');

\echo '-- managing a controller is its own grant --'
-- The brief's central ask: grantable to a trusted technician WITHOUT handing
-- over the tenant. tier3 holding it while not holding tenant:write is the whole
-- proof, and it is the assertion that fails the day someone "simplifies" this
-- back into tenant:write or a shared integration:manage.
SELECT helm_test.check('the permission exists',
  EXISTS (SELECT 1 FROM permission WHERE key = 'integration:network:manage'));
SELECT helm_test.check('tier3 holds it',
  EXISTS (SELECT 1 FROM role_permission
          WHERE role_key = 'tier3' AND permission_key = 'integration:network:manage'));
SELECT helm_test.check('...without holding tenant:write',
  NOT EXISTS (SELECT 1 FROM role_permission
              WHERE role_key = 'tier3' AND permission_key = 'tenant:write'));
SELECT helm_test.check('...which is what makes it delegable at all',
  EXISTS (SELECT 1 FROM role_permission WHERE permission_key = 'tenant:write'));
SELECT helm_test.check('no client-facing role holds it',
  NOT EXISTS (
    SELECT 1 FROM role_permission
    WHERE permission_key = 'integration:network:manage'
      AND role_key IN ('client_admin', 'client_read_only', 'tier1', 'tier2', 'api_service')));
-- The worker polls controllers; it does not configure them. Granting it this
-- for convenience would let a stolen sync token repoint a mapping at a
-- collector the attacker owns.
SELECT helm_test.check('the sync service account cannot configure a controller either',
  NOT EXISTS (SELECT 1 FROM role_permission
              WHERE role_key = 'system_sync' AND permission_key = 'integration:network:manage'));

\echo '-- the cross-tenant poller is the worker''s alone --'
-- helm.unifi_poll_backlog returns rows for every tenant by construction: it is
-- what the scheduler reads before any tenant context exists. Reachable from the
-- request path it would be a complete enumeration of every MSP client's
-- network gear.
SELECT helm_test.check('helm_app cannot enumerate every tenant''s controllers',
  NOT has_function_privilege('helm_app', 'helm.unifi_poll_backlog(integer)', 'EXECUTE'));
-- Checked in its own right because helm_worker is a MEMBER of helm_app: a
-- REVOKE naming helm_worker is a no-op, and membership only runs one way.
SELECT helm_test.check('nor the auditor',
  NOT has_function_privilege('helm_auditor', 'helm.unifi_poll_backlog(integer)', 'EXECUTE'));
SELECT helm_test.check('nor the key administrator',
  NOT has_function_privilege('helm_key_admin', 'helm.unifi_poll_backlog(integer)', 'EXECUTE'));
SELECT helm_test.check('the worker can, because that is its job',
  has_function_privilege('helm_worker', 'helm.unifi_poll_backlog(integer)', 'EXECUTE'));
SELECT helm_test.check('the asset upsert is the worker''s too',
  NOT has_function_privilege('helm_app',
    'helm.upsert_network_asset(uuid, uuid, uuid, network_asset_type, bytea, uuid, bytea, bytea, bytea, bytea, text, text, text, bigint, smallint, integer, bytea, integer, text, boolean, timestamptz)',
    'EXECUTE'));

\echo '-- only what identifies a machine is encrypted --'
-- Stated as an assertion because the tempting shortcut is to seal the whole
-- telemetry payload, which protects nothing and makes "which APs are on old
-- firmware" unanswerable in SQL. A change of mind here should have to delete a
-- test that says why.
SELECT helm_test.check('MAC, IP, hostname and serial are ciphertext',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'network_assets'
      AND column_name IN ('mac_address_enc', 'ip_address_enc', 'hostname_enc', 'serial_enc')
      AND data_type <> 'bytea'));
SELECT helm_test.check('...and the telemetry beside them is still queryable',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'network_assets'
      AND column_name IN ('model', 'firmware_version', 'device_state', 'ssid')
      AND data_type = 'bytea'));
SELECT helm_test.check('the blind index is the identity, and is mandatory',
  EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'network_assets'
      AND column_name = 'mac_blind_index' AND is_nullable = 'NO'));
SELECT helm_test.check('...and is unique within a tenant, so a poll cannot duplicate a device',
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'network_assets'::regclass AND contype IN ('u', 'p')
      AND pg_get_constraintdef(oid) LIKE '%(tenant_id, mac_blind_index)%'));
SELECT helm_test.check('an IP history row is indexed blind as well',
  EXISTS (
    SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE i.indrelid = 'asset_ip_history'::regclass
      AND pg_get_indexdef(i.indexrelid) LIKE '%ip_blind_index%'));

\echo '-- a poll cannot overwrite what a person wrote --'
-- Read out of the function definition rather than demonstrated, because the
-- failure mode is an ADDED line in the UPDATE branch on a tired afternoon, and
-- a behavioural test only catches the columns it happens to name.
SELECT helm_test.check('the upsert names no user-owned column in its UPDATE branch',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'upsert_network_asset')
  !~ '(custom_name_enc|asset_tag|department|notes|maintenance_status)\s*=\s*EXCLUDED');
-- Every encrypted column is sealed against an AAD naming the row's id, so the
-- id must exist before the ciphertext does. Letting the default mint it wrote
-- rows whose every field was permanently unreadable, and the insert looked
-- perfectly clean because nothing decrypted it.
SELECT helm_test.check('the upsert inserts the id its ciphertext is bound to',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'upsert_network_asset')
  ~ 'VALUES\s*\(\s*p_asset_id');

\echo '-- TLS verification cannot be switched off, only narrowed --'
-- A self-hosted controller on a private IP genuinely does present a self-signed
-- certificate, so a flat refusal would just push operators to a global disable
-- flag. The exception is per mapping, must name a specific fingerprint, and
-- must record who accepted it.
SELECT helm_test.check('verification off with nothing pinned is unrepresentable',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'unifi_site_mapping'::regclass
            AND conname = 'unifi_mapping_no_blanket_disable'));
SELECT helm_test.check('a pin without an acknowledgment is unrepresentable',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'unifi_site_mapping'::regclass
            AND conname = 'unifi_mapping_pin_acknowledged'));
SELECT helm_test.check('and the acknowledgment names a person and a time',
  (SELECT count(*) FROM information_schema.columns
    WHERE table_name = 'unifi_site_mapping'
      AND column_name IN ('tls_exception_ack_by', 'tls_exception_ack_at')) = 2);

\echo '-- and the inventory is tenant data like any other --'
SELECT helm_test.check('every UniFi table carries RLS, forced',
  NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('unifi_site_mapping', 'network_assets', 'asset_ip_history')
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity)));

-- Behavioural, because the catalogue check above proves the switch is on and
-- says nothing about the policy being right. One tenant writes an asset; the
-- other cannot see it, count it, or take it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO network_assets (
  tenant_id, organization_id, asset_type, mac_blind_index, data_key_id,
  mac_address_enc, hostname_enc, model, firmware_version)
VALUES (
  :t1, :t1_acme, 'unifi_device',
  decode(repeat('ab', 32), 'hex'),
  (SELECT id FROM tenant_data_key WHERE tenant_id = :t1 AND status = 'active' LIMIT 1),
  decode(repeat('cd', 40), 'hex'), decode(repeat('ef', 40), 'hex'),
  'U6-Pro', '6.6.65');
SELECT helm_test.check('the writing tenant sees its own asset',
  (SELECT count(*) FROM network_assets WHERE model = 'U6-Pro') = 1);

SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('the other tenant cannot see it',
  NOT EXISTS (SELECT 1 FROM network_assets WHERE model = 'U6-Pro'));
SELECT helm_test.check('...nor count it',
  (SELECT count(*) FROM network_assets) = 0);
-- The MAC is the join key across the whole integration, so a lookup by blind
-- index is the query an attacker would actually write.
SELECT helm_test.check('...nor find it by its blind index, which is the real lookup',
  NOT EXISTS (
    SELECT 1 FROM network_assets WHERE mac_blind_index = decode(repeat('ab', 32), 'hex')));
-- An UPDATE that matches no row succeeds having done nothing, which is the
-- correct RLS outcome and is worth pinning: a policy that let it through would
-- move another tenant's device into this one.
-- A DO block rather than a CTE: a data-modifying WITH is only legal at the top
-- level, and this needs the row count as a value. No psql variables inside, so
-- the dollar-quoting is safe.
DO $steal$
DECLARE v_rows integer;
BEGIN
  UPDATE network_assets SET organization_id = organization_id WHERE model = 'U6-Pro';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  PERFORM helm_test.check('...and cannot take it by UPDATE', v_rows = 0);
END;
$steal$;
ROLLBACK;

\echo ''
\echo '== 41. Permanent deletion is archive-first, and never touches the audit trail =='
-- The first hard delete in the product. Everything else archives or soft
-- deletes, which is why two latent schema defects only surfaced when this was
-- written: thirty composite ON DELETE SET NULL keys that nulled tenant_id along
-- with the reference (0510), and secret_version being append-only with no way
-- for a purge to remove it (0520).

-- (a) THE RAIL. A live client cannot be deleted at all, whoever is asking.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('a LIVE client cannot be deleted',
  format($$SELECT helm.delete_organization(%L)$$, :t1_acme));
SELECT helm_test.check_raises('a LIVE credential cannot be deleted',
  format($$SELECT helm.delete_credential(%L)$$, :n_cred));
ROLLBACK;

-- (b) THE PERMISSION, which is strictly above the one archiving needs.
--     Archiving goes through asset:write, which client_admin holds; deleting a
--     client needs organization:delete, which only super_admin does.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE organization SET archived_at = now() WHERE id = :t1_acme;
SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check_raises('an archived client still needs organization:delete',
  format($$SELECT helm.delete_organization(%L)$$, :t1_acme));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET archived_at = now() WHERE id = :n_cred;
SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check_raises('an archived credential still needs secret:delete',
  format($$SELECT helm.delete_credential(%L)$$, :n_cred));
ROLLBACK;

-- (c) THE CASCADE. One operation, everything under the client, nothing beside it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE organization SET archived_at = now() WHERE id = :t1_acme;
SELECT helm.delete_organization(:t1_acme) AS destroyed \gset
SELECT helm_test.check('the client is gone',
  NOT EXISTS (SELECT 1 FROM organization WHERE id = :t1_acme));
SELECT helm_test.check('...and every asset under it',
  NOT EXISTS (SELECT 1 FROM asset_node WHERE organization_id = :t1_acme));
SELECT helm_test.check('...and every secret, which is ON DELETE RESTRICT and had to be explicit',
  NOT EXISTS (SELECT 1 FROM secret WHERE organization_id = :t1_acme));
SELECT helm_test.check('...and its sites and contacts',
  NOT EXISTS (SELECT 1 FROM site WHERE organization_id = :t1_acme)
  AND NOT EXISTS (SELECT 1 FROM contact WHERE organization_id = :t1_acme));
SELECT helm_test.check('...and its search documents',
  NOT EXISTS (SELECT 1 FROM search_document WHERE organization_id = :t1_acme));
-- The assertion the whole feature rests on.
SELECT helm_test.check('the AUDIT TRAIL about it survives the client',
  EXISTS (SELECT 1 FROM audit_log WHERE organization_id = :t1_acme));
SELECT helm_test.check('...and the other clients are untouched',
  (SELECT count(*) FROM organization WHERE tenant_id = :t1) = 2);
ROLLBACK;

-- (d) A CREDENTIAL IS ONE ITEM, not a cascade.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE asset_node SET archived_at = now() WHERE id = :n_cred;
SELECT helm.delete_credential(:n_cred) AS result \gset
SELECT helm_test.check('the credential node is gone',
  NOT EXISTS (SELECT 1 FROM asset_node WHERE id = :n_cred));
SELECT helm_test.check('...and the material nothing else documented',
  NOT EXISTS (SELECT 1 FROM secret WHERE id = :s_dom_adm));
SELECT helm_test.check('...and the client it belonged to is still there',
  EXISTS (SELECT 1 FROM organization WHERE id = :t1_acme));
SELECT helm_test.check('...along with its other assets',
  (SELECT count(*) FROM asset_node WHERE organization_id = :t1_acme) = 6);
ROLLBACK;

-- (e) SHARED MATERIAL IS NOT TAKEN FROM THE OTHER HOLDER. A secret referenced
--     by two credentials survives the deletion of one of them — the same
--     many-to-one that helm.secret_node_visible() resolves with bool_or.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name, archived_at)
VALUES ('1d000000-0000-0000-0000-0000000000e1', :t1, :t1_acme, 'credential', 'zz second holder', now());
INSERT INTO credential (id, tenant_id, credential_type, username, secret_id)
VALUES ('1d000000-0000-0000-0000-0000000000e1', :t1, 'standard_user', 'zz', :s_dom_adm);

SELECT helm.delete_credential('1d000000-0000-0000-0000-0000000000e1') AS r \gset
SELECT helm_test.check('deleting one holder leaves shared material alone',
  EXISTS (SELECT 1 FROM secret WHERE id = :s_dom_adm));
SELECT helm_test.check('...and the credential that still documents it',
  EXISTS (SELECT 1 FROM asset_node WHERE id = :n_cred));
ROLLBACK;

-- (f) THE APPEND-ONLY EXEMPTION IS NARROW. Ordinary code cannot remove
--     credential history by raising the flag itself, and audit_log keeps the
--     trigger function that has no exemption at all.
SELECT helm_test.check('audit_log still uses the unexempted deny_mutation()',
  NOT EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
               WHERE NOT t.tgisinternal AND c.relname LIKE 'audit_log%'
                 AND t.tgname = 'audit_log_immutable'
                 AND t.tgfoid <> 'helm.deny_mutation()'::regprocedure));
-- Two tables carry it as of 0640, and the second one is sop_version: F1 gave
-- the application a way to publish a procedure, and a client with one could no
-- longer be deleted. A THIRD table joining this list is a decision rather than
-- a detail, so it fails here until somebody writes the migration that says why.
SELECT helm_test.check('the purge exemption exists on exactly secret_version and sop_version',
  (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
    WHERE NOT t.tgisinternal
      AND t.tgfoid = 'helm.deny_mutation_unless_purging()'::regprocedure
      AND c.relname NOT IN ('secret_version', 'sop_version')) = 0);
SELECT helm_test.check('...and sop_version is one of them',
  EXISTS (SELECT 1 FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
           WHERE NOT t.tgisinternal AND c.relname = 'sop_version'
             AND t.tgfoid = 'helm.deny_mutation_unless_purging()'::regprocedure));
SELECT helm_test.check_raises('helm_app cannot purge credential history itself',
  $$DELETE FROM secret_version WHERE secret_id = '1e000000-0000-0000-0000-000000000002'$$);

-- (g) AND SET NULL NO LONGER NULLS THE TENANT. The defect that made every hard
--     delete in this schema impossible.
--
--     THIS ASSERTION WAS BLIND UNTIL 0650. Postgres reports confdelsetcols as
--     NULL — not '{}' — for a constraint declared without a column list, so
--     `c.confdelsetcols = '{}'::int2[]` evaluated to NULL, the EXISTS came back
--     false, and the check reported ok with exactly the defect it exists to
--     catch sitting in the catalogue. Found by deliberately writing a bare
--     composite ON DELETE SET NULL while adding the assignee key in 0650:
--     removing a membership then failed with "null value in column tenant_id
--     violates not-null constraint", and this line said nothing.
--
--     `coalesce(confdelsetcols, '{}')` restores the intent. Both forms are kept
--     in the predicate because an empty array is what a future Postgres might
--     report, and the point is to catch the shape rather than the encoding.
SELECT helm_test.check('no composite SET NULL key nulls a NOT NULL column',
  NOT EXISTS (
    SELECT 1 FROM pg_constraint c
    WHERE c.contype = 'f' AND c.confdeltype = 'n' AND array_length(c.conkey, 1) > 1
      AND EXISTS (
        SELECT 1 FROM unnest(c.conkey) k
        JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k
        WHERE a.attnotnull
          AND (coalesce(c.confdelsetcols, '{}'::int2[]) = '{}'::int2[]
               OR k = ANY (c.confdelsetcols)))));
SELECT helm_test.check('...and the check can actually see a bare column list',
  -- The assertion above is a NOT EXISTS, which passes both when the schema is
  -- clean and when the predicate is broken. This proves the predicate still
  -- distinguishes the two, against a constraint built for the purpose.
  (SELECT count(*) FROM (
     SELECT coalesce(c.confdelsetcols, '{}'::int2[]) = '{}'::int2[] AS bare
     FROM pg_constraint c
     WHERE c.conname = 'sop_run_step_assignee_fk'
   ) probe WHERE NOT probe.bare) = 1);

-- (h) A CLIENT WITH A PUBLISHED CHECKLIST CAN STILL BE DELETED (0640), AND
--     NOTHING ELSE ABOUT sop_version MOVED.
--
--     F1 is the first thing in the product that writes sop_version, and the
--     cascade asset_node → sop → sop_version ran straight into the append-only
--     trigger: publish one checklist for a client and that client could never
--     be deleted. 0640 points that trigger at 0520's exempting function and
--     reissues helm.delete_organization to remove the client's runs, then their
--     versions inside the purge window, then their nodes.
--
--     The rows are created here rather than in the fixture so no other
--     assertion's counts move, and because two of the five cases below need a
--     procedure that has no run.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name) VALUES
  ('1d000000-0000-0000-0000-0000000000f1', :t1, :t1_acme, 'sop', 'zz purge with a run'),
  ('1d000000-0000-0000-0000-0000000000f2', :t1, :t1_acme, 'sop', 'zz purge no run');
INSERT INTO sop (id, tenant_id, node_type, current_version) VALUES
  ('1d000000-0000-0000-0000-0000000000f1', :t1, 'sop', 1),
  ('1d000000-0000-0000-0000-0000000000f2', :t1, 'sop', 1);
INSERT INTO sop_version (id, tenant_id, sop_id, version, snapshot, snapshot_sha256) VALUES
  ('1f000000-0000-0000-0000-0000000000f1', :t1, '1d000000-0000-0000-0000-0000000000f1', 1,
   '{"format": 1, "steps": [{"position": 1, "title": "zz step"}]}'::jsonb,
   digest('{"format": 1, "steps": [{"position": 1, "title": "zz step"}]}', 'sha256')),
  ('1f000000-0000-0000-0000-0000000000f2', :t1, '1d000000-0000-0000-0000-0000000000f2', 1,
   '{"format": 1, "steps": [{"position": 1, "title": "zz step"}]}'::jsonb,
   digest('{"format": 1, "steps": [{"position": 1, "title": "zz step"}]}', 'sha256'));
INSERT INTO sop_run (tenant_id, organization_id, sop_id, sop_version_id, title, status,
                     started_at, started_by)
VALUES (:t1, :t1_acme, '1d000000-0000-0000-0000-0000000000f1',
        '1f000000-0000-0000-0000-0000000000f1', 'zz run', 'in_progress', now(), :u_admin1);

-- 1. ORDINARY CODE STILL CANNOT TOUCH IT, by three layers and in that order.
--    The OUTERMOST is a grant: helm_app holds INSERT and SELECT on sop_version
--    and nothing else, so a direct DELETE is refused before the trigger is
--    even consulted — which is what the rejection text below says, and worth
--    knowing when reading it, because it is NOT the exemption being tested.
--    Raising the purge flag changes nothing for the same reason: helm_app may
--    call set_config (nothing stops it) and still has no DELETE privilege.
--
--    The trigger is the layer that matters for a CASCADE, which is
--    system-initiated and sidesteps the grant entirely — that is case 2 below,
--    and the rejection there is the trigger's own message. The ownership lock
--    is exercised positively by case 3: the purge succeeds only because
--    helm.delete_organization is SECURITY DEFINER owned by the role that owns
--    the table.
SELECT helm_test.check_raises('a published version cannot be deleted by the request role',
  $$DELETE FROM sop_version WHERE id = '1f000000-0000-0000-0000-0000000000f2'$$);
SELECT set_config('helm.purging', 'on', true);
SELECT helm_test.check_raises('...nor by the request role raising the purge flag itself',
  $$DELETE FROM sop_version WHERE id = '1f000000-0000-0000-0000-0000000000f2'$$);
SELECT helm_test.check_raises('...and a published version cannot be REWRITTEN even then',
  $$UPDATE sop_version SET change_note = 'rewritten' WHERE id = '1f000000-0000-0000-0000-0000000000f2'$$);
SELECT set_config('helm.purging', 'off', true);

-- 2. ONE PROCEDURE IS STILL UNDELETABLE, which is deliberate and unchanged.
--    The exemption fires inside a client purge and nowhere else, so archiving
--    remains the only way to retire a procedure that has ever been published.
--    Asserted on the one with no run, so this is the trigger refusing rather
--    than sop_run's ON DELETE RESTRICT.
SELECT helm_test.check_raises('a single published procedure still cannot be deleted',
  $$DELETE FROM asset_node WHERE id = '1d000000-0000-0000-0000-0000000000f2'$$);

-- 3. AND THE PURGE WORKS, runs and all.
UPDATE organization SET archived_at = now() WHERE id = :t1_acme;
SELECT helm.delete_organization(:t1_acme) AS destroyed \gset
SELECT helm_test.check('a client with published checklists can be deleted',
  NOT EXISTS (SELECT 1 FROM organization WHERE id = :t1_acme));
SELECT helm_test.check('...and its published versions went with it',
  NOT EXISTS (SELECT 1 FROM sop_version
               WHERE sop_id IN ('1d000000-0000-0000-0000-0000000000f1',
                                '1d000000-0000-0000-0000-0000000000f2')));
SELECT helm_test.check('...and its runs, which are ON DELETE RESTRICT against sop',
  NOT EXISTS (SELECT 1 FROM sop_run WHERE organization_id = :t1_acme));
SELECT helm_test.check('...and the count it quoted back named them',
  (:'destroyed'::jsonb ->> 'checklist_runs')::int = 1);
SELECT helm_test.check('...and the purge window was lowered again',
  current_setting('helm.purging', true) IS DISTINCT FROM 'on');
SELECT helm_test.check('...and the audit trail about the client survived it',
  EXISTS (SELECT 1 FROM audit_log WHERE organization_id = :t1_acme));
ROLLBACK;

\echo ''
\echo '== 40. A per-user permission grant is not a way round the role catalogue =='
-- membership_permission is the per-person override set_session_context() unions
-- into a role's permissions. It had a SELECT policy and an INSERT policy and
-- nothing else, and no trigger — so it was three separate holes at once. All
-- three were measured on a live cluster before 0480 was written.

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

-- (a) A GRANT CANNOT EXCEED THE GRANTER. The same rule 0350 enforces for roles,
--     which membership_permission escaped entirely. tier3 holds user:write and
--     rank 80 and does NOT hold tenant:write; it could write itself that grant
--     here and the next session handed it over. tenant:write is the gate on
--     editing the tenant.
--
--     Claiming a permission list is what a compromised request role would try;
--     since 1570 only helm_test.forge_context() can, so that is how it is
--     tested.
--     The membership id is resolved BEFORE the permission list is narrowed.
--     Narrowing it first also closes membership's own SELECT policy, so an
--     INSERT ... SELECT would match zero rows, insert nothing, and "pass" this
--     assertion without the trigger ever running.
SELECT id AS mid_tech FROM membership
 WHERE user_id = :u_tech1 AND tenant_id = :t1 \gset
SELECT helm_test.forge_context('permissions', '{user:write,tenant:write,secret:read}');
SELECT helm_test.check_raises('nobody grants a permission they do not hold',
  format($$INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
           VALUES (%L, 'key:rotate', true, 'escalation attempt')$$,
         :'mid_tech'));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- (b) MSP-ONLY STAYS MSP-ONLY. permission.msp_only marks what no co-managed
--     customer may hold, and 0020 enforces it on role_permission. The per-user
--     table had no equivalent, so secret:export — the permission that turns an
--     export request into a file of credentials — could be pinned straight onto
--     a client_admin and was honoured in full.
SELECT helm_test.check_raises('an MSP-only permission cannot be pinned to a client-side user',
  format($$INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
           SELECT m.id, 'secret:export', true, 'co-managed handover'
           FROM membership m WHERE m.user_id = %L AND m.tenant_id = %L$$,
         :u_acme, :t1));

-- ...and the same permission to an MSP-side member is fine, so the rule is
-- about who receives it rather than refusing everything.
INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
SELECT m.id, 'secret:export', true, 'covering the Q3 offboarding backlog'
FROM membership m WHERE m.user_id = :u_tech1 AND m.tenant_id = :t1;
SELECT helm_test.check('...but an MSP-side member may hold it',
  EXISTS (SELECT 1 FROM membership_permission
           WHERE permission_key = 'secret:export' AND granted));

-- ...and a DENY of an MSP-only permission is allowed, because a deny only ever
-- subtracts. Refusing it would mean an administrator could not withdraw a
-- permission they may not hand out.
INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
SELECT m.id, 'secret:delete', false, 'not while they are on the service desk'
FROM membership m WHERE m.user_id = :u_acme AND m.tenant_id = :t1;
SELECT helm_test.check('a DENY is never an escalation, so it is never refused',
  EXISTS (SELECT 1 FROM membership_permission
           WHERE permission_key = 'secret:delete' AND NOT granted));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- (c) A GRANT CAN BE TAKEN BACK. There were no UPDATE or DELETE policies, so
--     both affected zero rows and reported success — a revoke button over that
--     would have said "done" and changed nothing, which is the worst possible
--     outcome for a control whose job is removing access.
INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
SELECT m.id, 'secret:reveal', true, 'temporary access for the migration weekend'
FROM membership m WHERE m.user_id = :u_acme AND m.tenant_id = :t1;

UPDATE membership_permission SET granted = false
WHERE permission_key = 'secret:reveal';
SELECT helm_test.check('a grant can be flipped to a deny',
  (SELECT NOT granted FROM membership_permission WHERE permission_key = 'secret:reveal'));

DELETE FROM membership_permission WHERE permission_key = 'secret:reveal';
SELECT helm_test.check('...and removed outright',
  NOT EXISTS (SELECT 1 FROM membership_permission WHERE permission_key = 'secret:reveal'));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- (d) AND THE GATE IS tenant:write, NOT user:write. Raised deliberately in
--     0480: writing a per-user override changes what the role catalogue MEANS
--     for one person, which is a change to the authority model rather than to
--     somebody's job.
SELECT id AS mid_tech2 FROM membership
 WHERE user_id = :u_tech1 AND tenant_id = :t1 \gset
SELECT helm_test.forge_context('permissions', '{user:write,secret:reveal}');
SELECT helm_test.check_raises('user:write alone no longer opens this table',
  format($$INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
           VALUES (%L, 'secret:reveal', true, 'holding user:write only')$$,
         :'mid_tech2'));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- (e) A grant belongs to one tenant. Both new policies carry the tenant test,
--     so the second MSP cannot reach into the first one's overrides — and
--     adding UPDATE and DELETE must not have added a way across the boundary
--     that INSERT never had.
INSERT INTO membership_permission (membership_id, permission_key, granted, reason)
SELECT m.id, 'secret:reveal', true, 'scoped to this tenant'
FROM membership m WHERE m.user_id = :u_acme AND m.tenant_id = :t1;

SELECT helm_test.ctx(:t2, :u_admin2);
UPDATE membership_permission SET granted = false WHERE permission_key = 'secret:reveal';
DELETE FROM membership_permission WHERE permission_key = 'secret:reveal';

SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('another tenant can neither edit nor remove this grant',
  (SELECT granted FROM membership_permission WHERE permission_key = 'secret:reveal'));
ROLLBACK;

-- (f) The rules live beside the data, not in a route. Asserted structurally so
--     that deleting the trigger fails the suite rather than quietly widening
--     every writer's authority.
SELECT helm_test.check('the per-user grant guard is installed on INSERT and UPDATE',
  EXISTS (SELECT 1 FROM pg_trigger
           WHERE tgrelid = 'membership_permission'::regclass
             AND tgname = 'membership_permission_authority'
             AND NOT tgisinternal
             AND (tgtype & 4) <> 0 AND (tgtype & 16) <> 0 AND (tgtype & 2) <> 0));

SELECT helm_test.check('membership_permission has a policy for all four commands',
  (SELECT count(DISTINCT polcmd) FROM pg_policy
    WHERE polrelid = 'membership_permission'::regclass) = 4);

\echo ''
\echo '== 39. A webhook receiver is a door, and it is only ever a shortcut =='
-- 0450 gave Helm its first UNAUTHENTICATED endpoint that writes tenant data.
-- Three things had to be true for that to be acceptable, and each is asserted
-- here rather than trusted to the route:
--
--   * the only lookup that crosses a tenant boundary is by primary key and
--     hands back no credential the request path could misuse;
--   * the fast path obeys every rule the poll obeys, because two write paths
--     into one table is how a rule ends up enforced on only one of them;
--   * nothing the poll does depends on any of it. Webhook support is not
--     guaranteed on a UniFi console, so an integration that needed it would be
--     broken on an unknown fraction of deployments with no way to tell which.

\echo '-- the signing secret is not reachable, and not reported --'
-- It is a column here rather than a vault secret because the receiver is
-- unauthenticated: there is no actor for reveal_secret() to attribute a read
-- to, and an audit row per inbound event would bury the threat records this
-- exists to produce. 0420 made the same call for the outbound secret. What
-- follows is the boundary that buys back.
SELECT helm_test.check('the settings function reports only WHETHER a secret is set',
  (SELECT pg_get_function_result(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'unifi_mappings')
  !~* '(ciphertext|wrapped_dek|secret_nonce|secret_tag|secret_aad)');
SELECT helm_test.check('...and it does report that much, so the page can say so',
  (SELECT pg_get_function_result(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'unifi_mappings')
  LIKE '%webhook_secret_set%');
SELECT helm_test.check('the envelope is all-or-nothing',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'unifi_site_mapping'::regclass
            AND conname = 'unifi_webhook_envelope_complete'));
-- A mapping cannot claim to be listening with nothing to verify against;
-- otherwise the receiver would be deciding what to do with an unverifiable
-- request rather than refusing it outright.
SELECT helm_test.check('a mapping cannot listen without a secret',
  EXISTS (SELECT 1 FROM pg_constraint
          WHERE conrelid = 'unifi_site_mapping'::regclass
            AND conname = 'unifi_webhook_listening_needs_secret'));

\echo '-- the one cross-tenant lookup, and its limits --'
SELECT helm_test.check('it takes a primary key, so it cannot enumerate',
  (SELECT count(*) FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'unifi_webhook_target'
     AND p.pronargs = 1 AND p.proargtypes[0] = 'uuid'::regtype) = 1);
SELECT helm_test.check('it hands back no controller API key',
  (SELECT pg_get_function_result(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'unifi_webhook_target') !~* 'api_key');
-- The real enumerator is still the worker's alone. 0430's guard said so for the
-- poll; adding a request-path receiver must not have quietly changed it.
SELECT helm_test.check('helm_app still cannot enumerate every tenant''s controllers',
  NOT has_function_privilege('helm_app', 'helm.unifi_poll_backlog(integer)', 'EXECUTE'));

\echo '-- the fast path obeys the slow path''s rules --'
SELECT helm_test.check('the webhook telemetry update names no user-owned column',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'apply_webhook_telemetry')
  !~ '(custom_name_enc|asset_tag|department|notes|maintenance_status|organization_id)\s*=');
-- The poll enumerates a site with the controller's own authority; an event
-- arrives over a path whose only check is a shared secret. Only one of those
-- should be able to put a new device into a client's documentation.
SELECT helm_test.check('...and it cannot create an asset at all',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'apply_webhook_telemetry')
  !~* 'INSERT\s+INTO\s+network_assets');

\echo '-- configuring the receiver is the same grant as the rest of the mapping --'
SELECT helm_test.check('setting the signing secret demands integration:network:manage',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'set_unifi_webhook_secret')
  LIKE '%integration:network:manage%');
SELECT helm_test.check('...and so does changing its state',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'set_unifi_webhook_state')
  LIKE '%integration:network:manage%');

\echo '-- a threat record keeps its addresses out of the audit log --'
-- audit_log.metadata is documented and trigger-enforced as non-sensitive, and
-- an IDS alert is nothing but sensitive: source address, destination address,
-- often a MAC. The audit row carries a DIGEST of the ciphertext instead, so the
-- hash chain commits to the detail without the audit log ever holding it.
SELECT helm_test.check('the threat recorder puts a digest in the audit metadata',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'record_network_threat')
  LIKE '%detail_sha256%');
SELECT helm_test.check('...and no address of any kind',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'record_network_threat')
  !~ 'jsonb_build_object\([^)]*(source_ip|dest_ip|p_source_ip_enc|mac)');
SELECT helm_test.check('the detail itself is NOT NULL, so a threat cannot be recorded empty',
  EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_name = 'network_threat_event' AND column_name = 'detail_enc'
            AND is_nullable = 'NO'));
-- Severity and rule name stay queryable on purpose: they are how an operator
-- finds the event and they identify neither a person nor a machine.
SELECT helm_test.check('severity stays queryable',
  EXISTS (SELECT 1 FROM information_schema.columns
          WHERE table_name = 'network_threat_event' AND column_name = 'severity'
            AND data_type <> 'bytea'));
SELECT helm_test.check('a replayed alert cannot be recorded twice',
  EXISTS (SELECT 1 FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
          WHERE i.indrelid = 'network_threat_event'::regclass AND i.indisunique
            AND pg_get_indexdef(i.indexrelid) LIKE '%external_event_id%'));

\echo '-- and the poll owes the receiver nothing --'
-- The property the whole design rests on. A poll that consulted webhook state
-- would make an optional, unguaranteed transport load-bearing.
SELECT helm_test.check('no polling function mentions webhooks',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm'
      AND p.proname IN ('unifi_poll_backlog', 'claim_unifi_poll', 'finish_unifi_poll',
                        'upsert_network_asset', 'record_asset_ip')
      AND pg_get_functiondef(p.oid) ~* 'webhook'));

\echo '-- threat detail is tenant data like anything else --'
SELECT helm_test.check('network_threat_event carries RLS, forced',
  NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'network_threat_event'
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity)));

-- Behavioural, because the catalogue check proves the switch is on and says
-- nothing about the policy being right.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO network_threat_event (
  tenant_id, organization_id, audit_event_uid, severity, signature,
  data_key_id, detail_enc)
VALUES (
  :t1, :t1_acme, gen_random_uuid(), 'critical', 'ET MALWARE probe',
  (SELECT id FROM tenant_data_key WHERE tenant_id = :t1 AND status = 'active' LIMIT 1),
  decode(repeat('ab', 40), 'hex'));
SELECT helm_test.check('the writing tenant sees its own threat record',
  (SELECT count(*) FROM network_threat_event WHERE signature = 'ET MALWARE probe') = 1);

SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('the other tenant cannot see it',
  NOT EXISTS (SELECT 1 FROM network_threat_event WHERE signature = 'ET MALWARE probe'));
SELECT helm_test.check('...nor count it',
  (SELECT count(*) FROM network_threat_event) = 0);
ROLLBACK;

\echo ''
\echo '== 42. The catalogue cannot forget a table =='
-- 0200 ends with a DO block asserting that nothing carrying tenant_id has RLS
-- switched off. It was true when 0200 ran, and false from 0360 onwards: a
-- one-time check cannot see a table a later migration creates, which is the
-- only case it was written for. radius_config (0360), oidc_provider (0410) and
-- notification_cursor (0420) each walked past it.
--
-- This is the same query against the FINAL schema, on every CI run. The block
-- stays in 0200 because an applied migration is immutable; it is harmless
-- there, and it is not the backstop. helm_test.rls_catalogue_gaps() is, and
-- db/tests/tamper.sql proves it catches a table by creating one.
SELECT helm_test.check_rls_catalogue();

\echo '-- 0550: the three that had slipped past it --'
SELECT helm_test.check('all three now enforce RLS',
  (SELECT count(*) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relname IN ('oidc_provider', 'radius_config', 'notification_cursor')
     AND c.relrowsecurity AND c.relforcerowsecurity) = 3);

SELECT helm_test.check('...with the full set of four policies each',
  (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
   JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
     AND c.relname IN ('oidc_provider', 'radius_config', 'notification_cursor')) = 12);

-- MSP-only, not organisation-scoped. None of the three has an organization_id
-- and none should: an identity provider, a RADIUS server and a fan-out cursor
-- are tenant-wide facts. apply_tenant_rls takes org-scoping as a parameter, so
-- the wrong argument widens the policy silently rather than failing.
SELECT helm_test.check('every one of the twelve policies is MSP-only',
  NOT EXISTS (
    SELECT 1 FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('oidc_provider', 'radius_config', 'notification_cursor')
      AND pg_get_expr(coalesce(p.polqual, p.polwithcheck), p.polrelid) NOT LIKE '%is_tenant_wide%'));

SELECT helm_test.check('...and none of them is organisation-scoped',
  NOT EXISTS (
    SELECT 1 FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('oidc_provider', 'radius_config', 'notification_cursor')
      -- org_visible() is org_in_scope() as a policy writes it since 1570.
      AND pg_get_expr(coalesce(p.polqual, p.polwithcheck), p.polrelid) ~ 'org_in_scope|org_visible'));

-- The write floor matches what the functions already demand. set_oidc_provider,
-- update_oidc_settings, forget_oidc_provider and the RADIUS three all begin
-- with helm.has_permission('tenant:write'), which super_admin alone holds, and
-- super_admin is rank 100. A policy admitting rank 80 would say something the
-- product does not mean.
SELECT helm_test.check('configuring authentication is a rank-100 write in the policy too',
  (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
   WHERE c.relname IN ('oidc_provider', 'radius_config')
     AND p.polcmd IN ('a', 'w', 'd')
     AND pg_get_expr(coalesce(p.polwithcheck, p.polqual), p.polrelid)
         -- Read once per query since 1570: ( SELECT helm.current_role_rank() ...) >= 100
         ~ 'current_role_rank\(\)( AS current_role_rank\))? >= 100') = 6);

SELECT helm_test.check('the fan-out cursor is worker state, at rank 80',
  (SELECT count(*) FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid
   WHERE c.relname = 'notification_cursor'
     AND p.polcmd IN ('a', 'w', 'd')
     AND pg_get_expr(coalesce(p.polwithcheck, p.polqual), p.polrelid)
         ~ 'current_role_rank\(\)( AS current_role_rank\))? >= 80') = 3);

\echo '-- RLS was ADDED to the grants, not traded for them --'
-- The grants are the first layer and remain the narrow one. A migration that
-- quietly swapped one for the other would be worse than the gap it closed:
-- the whole argument for adding RLS is that a single future GRANT should not
-- be enough to expose every tenant's row.
SELECT helm_test.check('helm_app still holds nothing on any of the three',
  NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['oidc_provider', 'radius_config', 'notification_cursor']) t,
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) priv
    WHERE has_table_privilege('helm_app', t, priv)));
SELECT helm_test.check('nor does the auditor or the key admin',
  NOT EXISTS (
    SELECT 1 FROM unnest(ARRAY['oidc_provider', 'radius_config', 'notification_cursor']) t,
                unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE']) priv,
                unnest(ARRAY['helm_auditor', 'helm_key_admin']) r
    WHERE has_table_privilege(r, t, priv)));
SELECT helm_test.check('helm_auth keeps the grant the sign-in path needs',
  has_table_privilege('helm_auth', 'oidc_provider', 'SELECT')
  AND has_table_privilege('helm_auth', 'radius_config', 'SELECT'));
SELECT helm_test.check('...and the worker keeps its cursor',
  has_table_privilege('helm_worker', 'notification_cursor', 'SELECT'));

\echo '-- ...and that is why enabling it changed nothing at runtime --'
-- Every reader and writer of the three is SECURITY DEFINER owned by a
-- superuser, and a superuser bypasses row security outright, FORCE included.
-- That is the reason these policies cannot break the sign-in path — so it is
-- asserted rather than believed. If one of these were ever redefined as
-- SECURITY INVOKER, this fails here instead of at 3am on a sign-in.
SELECT helm_test.check('all sixteen readers and writers are SECURITY DEFINER, superuser-owned',
  (SELECT count(*) FROM pg_proc p
   JOIN pg_namespace n ON n.oid = p.pronamespace
   JOIN pg_roles o ON o.oid = p.proowner
   WHERE n.nspname = 'helm'
     AND p.proname IN ('fan_out_notifications', 'forget_oidc_provider', 'forget_radius_config',
                       'oidc_provider_by_slug', 'oidc_provider_for_tenant', 'oidc_settings',
                       'oidc_signin_options', 'radius_config_for_email', 'radius_config_for_tenant',
                       'radius_settings', 'record_oidc_test', 'record_radius_test',
                       'set_oidc_provider', 'set_radius_config', 'update_oidc_settings',
                       'update_radius_settings')
     AND p.prosecdef AND o.rolsuper) = 16);

-- Behavioural, because the catalogue says the switch is on and nothing about
-- the door still opening. Both of these read a table helm_app cannot touch.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('helm_app can still ask for the RADIUS settings',
  (SELECT count(*) FROM helm.radius_settings()) = 0);
SELECT helm_test.check('...and for the OIDC settings',
  (SELECT count(*) FROM helm.oidc_settings()) = 0);
SELECT helm_test.check_raises('...but still cannot read the table itself',
  $$SELECT count(*) FROM radius_config$$);
ROLLBACK;

\echo ''
\echo '== 43. Client documents: a folder tree over the attachments that exist =='
--
-- Documents ARE attachments — is_document, in a document_folder — so they
-- inherit attachment's policies, which have carried helm.internal_visible()
-- since 0390. That reuse is the point: the flag whose enforcement gaps this
-- project has had to close twice does not get a second table to be forgotten
-- on. What 0560 adds is the tree, and the tree's own rules are what this
-- section is about.

\echo '-- the permission ladder, read out of the catalogue rather than assumed --'
-- 0500 established the shape: archiving needs asset:write, destroying needs
-- something strictly above it. Documents use the same two, so the property
-- worth asserting is that they still ARE a ladder.
SELECT helm_test.check('every role that can delete an asset can also write one',
  NOT EXISTS (
    SELECT 1 FROM role_permission d
    WHERE d.permission_key = 'asset:delete'
      AND NOT EXISTS (SELECT 1 FROM role_permission w
                      WHERE w.role_key = d.role_key AND w.permission_key = 'asset:write')));
SELECT helm_test.check('...and at least one role can write without being able to delete',
  EXISTS (
    SELECT 1 FROM role_permission w
    WHERE w.permission_key = 'asset:write'
      AND NOT EXISTS (SELECT 1 FROM role_permission d
                      WHERE d.role_key = w.role_key AND d.permission_key = 'asset:delete')));
SELECT helm_test.check('no client-side role can destroy a document',
  NOT EXISTS (
    SELECT 1 FROM role_permission rp JOIN app_role r ON r.key = rp.role_key
    WHERE rp.permission_key = 'asset:delete' AND NOT r.is_tenant_wide));

\echo '-- the tree refuses to become something other than a tree --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO document_folder (tenant_id, organization_id, name)
VALUES (:t1, :t1_acme, 'Contracts') RETURNING id AS f_contracts \gset
INSERT INTO document_folder (tenant_id, organization_id, parent_id, name)
VALUES (:t1, :t1_acme, :'f_contracts', '2026') RETURNING id AS f_2026 \gset

SELECT helm_test.check('a folder knows its own path',
  helm.document_folder_path(:'f_2026') = ARRAY['Contracts', '2026']);

SELECT helm_test.check_raises('a second folder cannot take a sibling''s name',
  format($$INSERT INTO document_folder (tenant_id, organization_id, name)
           VALUES (%L, %L, 'contracts')$$, :t1, :t1_acme));
-- The same name under a DIFFERENT parent is fine: the index is per sibling
-- group, not per client.
INSERT INTO document_folder (tenant_id, organization_id, parent_id, name)
VALUES (:t1, :t1_acme, :'f_2026', 'Contracts') RETURNING id AS f_nested \gset
SELECT helm_test.check('...and the same name under a different parent is fine',
  helm.document_folder_path(:'f_nested') = ARRAY['Contracts', '2026', 'Contracts']);

SELECT helm_test.check_raises('a folder cannot be moved inside itself',
  format('UPDATE document_folder SET parent_id = %L WHERE id = %L', :'f_contracts', :'f_contracts'));
SELECT helm_test.check_raises('...nor inside its own descendant',
  format('UPDATE document_folder SET parent_id = %L WHERE id = %L', :'f_2026', :'f_contracts'));
ROLLBACK;

\echo '-- internal-only is INHERITED, which is what keeps every path a column test --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO document_folder (tenant_id, organization_id, name, is_internal_only)
VALUES (:t1, :t1_acme, 'Margins', true) RETURNING id AS f_margins \gset

-- Asked for false; the trigger says otherwise, because a folder the client
-- cannot see must not contain one they can.
INSERT INTO document_folder (tenant_id, organization_id, parent_id, name, is_internal_only)
VALUES (:t1, :t1_acme, :'f_margins', 'Q1', false) RETURNING id AS f_q1 \gset
SELECT helm_test.check('a folder created under an internal parent is internal',
  (SELECT is_internal_only FROM document_folder WHERE id = :'f_q1'));

INSERT INTO attachment (tenant_id, organization_id, is_document, folder_id, filename,
                        content_type, byte_size, storage_key, content_sha256, is_internal_only)
VALUES (:t1, :t1_acme, true, :'f_q1', 'margin-analysis.xlsx',
        'application/vnd.ms-excel', 4096, 'sec/43/a', decode(repeat('a1',32),'hex'), false)
RETURNING id AS d_margin \gset
SELECT helm_test.check('...and so is a document dropped into it',
  (SELECT is_internal_only FROM attachment WHERE id = :'d_margin'));

-- A client-visible tree beside it, so every "the client sees nothing"
-- assertion below is quantifying over something.
INSERT INTO document_folder (tenant_id, organization_id, name)
VALUES (:t1, :t1_acme, 'Shared') RETURNING id AS f_shared \gset
INSERT INTO attachment (tenant_id, organization_id, is_document, folder_id, filename,
                        content_type, byte_size, storage_key, content_sha256)
VALUES (:t1, :t1_acme, true, :'f_shared', 'runbook.pdf', 'application/pdf', 2048,
        'sec/43/b', decode(repeat('b2',32),'hex')) RETURNING id AS d_runbook \gset

\echo '-- ...and marking an existing folder internal reaches everything beneath it --'
INSERT INTO document_folder (tenant_id, organization_id, name)
VALUES (:t1, :t1_acme, 'Onboarding') RETURNING id AS f_onb \gset
INSERT INTO document_folder (tenant_id, organization_id, parent_id, name)
VALUES (:t1, :t1_acme, :'f_onb', 'Notes') RETURNING id AS f_notes \gset
INSERT INTO attachment (tenant_id, organization_id, is_document, folder_id, filename,
                        content_type, byte_size, storage_key, content_sha256)
VALUES (:t1, :t1_acme, true, :'f_notes', 'handover.docx', 'application/msword', 900,
        'sec/43/c', decode(repeat('c3',32),'hex')) RETURNING id AS d_handover \gset

UPDATE document_folder SET is_internal_only = true WHERE id = :'f_onb';
SELECT helm_test.check('the subfolder went internal with its parent',
  (SELECT is_internal_only FROM document_folder WHERE id = :'f_notes'));
SELECT helm_test.check('...and so did the document two levels down',
  (SELECT is_internal_only FROM attachment WHERE id = :'d_handover'));
SELECT helm_test.check('...and the search index agrees',
  NOT EXISTS (SELECT 1 FROM search_document
              WHERE entity_id = :'d_handover' AND client_visible));

\echo '-- search carries the folder path, because nobody remembers the filename --'
SELECT helm_test.check('a document is indexed under its path',
  (SELECT subtitle FROM search_document WHERE entity_id = :'d_runbook') = 'Shared');
UPDATE document_folder SET name = 'Handover' WHERE id = :'f_shared';
SELECT helm_test.check('...and renaming the folder re-indexes what is beneath it',
  (SELECT subtitle FROM search_document WHERE entity_id = :'d_runbook') = 'Handover');

UPDATE attachment SET folder_id = NULL WHERE id = :'d_runbook';
SELECT helm_test.check('a top-level document still says where it is',
  (SELECT subtitle FROM search_document WHERE entity_id = :'d_runbook') = 'Documents');
UPDATE attachment SET folder_id = :'f_shared' WHERE id = :'d_runbook';

\echo '-- the co-managed client, through every path that reaches a document --'
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client sees only the folders that are not internal',
  (SELECT count(*) FROM document_folder) = 1);
SELECT helm_test.check('...and only the documents that are not internal',
  (SELECT count(*) FROM attachment WHERE is_document) = 1);
SELECT helm_test.check('...through the search index',
  NOT EXISTS (SELECT 1 FROM search_document
              WHERE entity_type = 'attachment' AND title = 'margin-analysis.xlsx'));
SELECT helm_test.check('...and through helm.search(), which is a different code path',
  (SELECT count(*) FROM helm.search('margin-analysis', NULL, NULL, 20, 0)) = 0);
SELECT helm_test.check('...while the shared one IS findable, so the query works at all',
  (SELECT count(*) FROM helm.search('runbook', NULL, NULL, 20, 0)) = 1);
SELECT helm_test.check('...and the folder path is searchable too',
  (SELECT count(*) FROM helm.search('Handover', NULL, NULL, 20, 0)) >= 1);

-- A refusal is RETURNED, not raised, so the audit row survives it. That is the
-- shape helm.reveal_secret() has had since 0210 and the reason a denied
-- attempt on a client's files leaves a trace at all.
SELECT helm_test.check('a client cannot open an internal document',
  NOT (SELECT ok FROM helm.open_document(:'d_margin')));
SELECT helm_test.check('...and the refusal is on the record',
  EXISTS (SELECT 1 FROM audit_log
          WHERE action = 'document.download_denied' AND entity_id = :'d_margin'
            AND outcome = 'denied'));
SELECT helm_test.check('...and it hands back no storage key to try anyway',
  (SELECT storage_key FROM helm.open_document(:'d_margin')) IS NULL);
SELECT helm_test.check('...but the one meant for them opens',
  (SELECT ok FROM helm.open_document(:'d_runbook')));
SELECT helm_test.check('...and that is audited too',
  EXISTS (SELECT 1 FROM audit_log
          WHERE action = 'document.downloaded' AND entity_id = :'d_runbook'));

SELECT helm_test.check_raises('a client cannot create an internal-only folder',
  format($$INSERT INTO document_folder (tenant_id, organization_id, name, is_internal_only)
           VALUES (%L, %L, 'smuggled', true)$$, :t1, :t1_acme));
SELECT helm_test.check_raises('...nor an internal-only document',
  format($$INSERT INTO attachment (tenant_id, organization_id, is_document, filename,
                                   content_type, byte_size, storage_key, content_sha256,
                                   is_internal_only)
           VALUES (%L, %L, true, 'smuggled.pdf', 'application/pdf', 1, 'sec/43/x',
                   decode(repeat('ff',32),'hex'), true)$$, :t1, :t1_acme));
WITH touched AS (
  UPDATE document_folder SET name = 'renamed by the client' WHERE id = :'f_margins' RETURNING id
)
SELECT helm_test.check('...and cannot reach an internal folder with an UPDATE',
  (SELECT count(*) FROM touched) = 0);

\echo '-- the OTHER tenant, which shares none of this --'
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('a second tenant sees no folders at all',
  (SELECT count(*) FROM document_folder) = 0);
SELECT helm_test.check('...and no documents',
  (SELECT count(*) FROM attachment WHERE is_document) = 0);
ROLLBACK;

\echo '-- destroying a document: archived first, and above the rank that archives --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO attachment (tenant_id, organization_id, is_document, filename,
                        content_type, byte_size, storage_key, content_sha256)
VALUES (:t1, :t1_acme, true, 'to-delete.pdf', 'application/pdf', 10,
        'sec/43/d', decode(repeat('d4',32),'hex')) RETURNING id AS d_doomed \gset

SELECT helm_test.check('a live document cannot be deleted',
  (SELECT helm.delete_document(:'d_doomed') ->> 'reason') = 'not_archived');

UPDATE attachment SET archived_at = now() WHERE id = :'d_doomed';
SELECT helm_test.check('archiving takes it out of the search index',
  NOT EXISTS (SELECT 1 FROM search_document WHERE entity_id = :'d_doomed'));

-- tier1 holds asset:write, so it archived above; it does not hold asset:delete.
SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check('a rank that can archive cannot destroy',
  (SELECT helm.delete_document(:'d_doomed') ->> 'reason') = 'forbidden');
SELECT helm_test.check('...and the refusal is on the record, because it was returned not raised',
  EXISTS (SELECT 1 FROM audit_log
          WHERE action = 'document.delete_denied' AND entity_id = :'d_doomed'
            AND outcome = 'denied'));
SELECT helm_test.check('...and the document is still there',
  EXISTS (SELECT 1 FROM attachment WHERE id = :'d_doomed'));

SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('archived, a document can be destroyed',
  (SELECT helm.delete_document(:'d_doomed') ->> 'deleted') = 'true');
SELECT helm_test.check('...and the row is gone',
  NOT EXISTS (SELECT 1 FROM attachment WHERE id = :'d_doomed'));
SELECT helm_test.check('...while the record of its destruction is not',
  EXISTS (SELECT 1 FROM audit_log
          WHERE action = 'document.deleted' AND entity_id = :'d_doomed'
            AND metadata ->> 'filename' = 'to-delete.pdf'));
ROLLBACK;

\echo '-- deleting a folder: it must be empty, archived contents included --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO document_folder (tenant_id, organization_id, name)
VALUES (:t1, :t1_acme, 'Doomed') RETURNING id AS f_doomed \gset
INSERT INTO document_folder (tenant_id, organization_id, parent_id, name)
VALUES (:t1, :t1_acme, :'f_doomed', 'Inner') RETURNING id AS f_inner \gset

SELECT helm_test.check_raises('a folder with a subfolder cannot be deleted',
  format('DELETE FROM document_folder WHERE id = %L', :'f_doomed'));

INSERT INTO attachment (tenant_id, organization_id, is_document, folder_id, filename,
                        content_type, byte_size, storage_key, content_sha256, archived_at)
VALUES (:t1, :t1_acme, true, :'f_inner', 'old.pdf', 'application/pdf', 5,
        'sec/43/e', decode(repeat('e5',32),'hex'), now()) RETURNING id AS d_old \gset
SELECT helm_test.check_raises('...and an ARCHIVED document still holds its folder open',
  format('DELETE FROM document_folder WHERE id = %L', :'f_inner'));

SELECT helm.delete_document(:'d_old');
WITH gone AS (DELETE FROM document_folder WHERE id = :'f_inner' RETURNING 1)
SELECT helm_test.check('emptied, the inner folder goes', (SELECT count(*) FROM gone) = 1);
WITH gone AS (DELETE FROM document_folder WHERE id = :'f_doomed' RETURNING 1)
SELECT helm_test.check('...and so does its parent', (SELECT count(*) FROM gone) = 1);
SELECT helm_test.check('...and both deletions are on the record',
  (SELECT count(*) FROM audit_log
   WHERE action = 'document_folder.deleted'
     AND entity_id IN (:'f_inner', :'f_doomed')) = 2);
ROLLBACK;

\echo '-- a document is never also an asset attachment --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('a document cannot hang off an asset as well',
  format($$INSERT INTO attachment (tenant_id, organization_id, is_document, node_id, filename,
                                   content_type, byte_size, storage_key, content_sha256)
           VALUES (%L, %L, true, %L, 'both.pdf', 'application/pdf', 1, 'sec/43/f',
                   decode(repeat('0f',32),'hex'))$$, :t1, :t1_acme, :n_fw));
SELECT helm_test.check_raises('...and an asset attachment cannot sit in a folder',
  format($$INSERT INTO attachment (tenant_id, organization_id, is_document, folder_id, filename,
                                   content_type, byte_size, storage_key, content_sha256)
           VALUES (%L, %L, false, gen_random_uuid(), 'neither.pdf', 'application/pdf', 1,
                   'sec/43/g', decode(repeat('1f',32),'hex'))$$, :t1, :t1_acme));

-- Two documents may not share a name in one folder. No versioning: the second
-- upload is refused rather than silently replacing bytes somebody still needs.
INSERT INTO attachment (tenant_id, organization_id, is_document, filename,
                        content_type, byte_size, storage_key, content_sha256)
VALUES (:t1, :t1_acme, true, 'same.pdf', 'application/pdf', 1, 'sec/43/h',
        decode(repeat('2f',32),'hex'));
SELECT helm_test.check_raises('a second document cannot take the same name in a folder',
  format($$INSERT INTO attachment (tenant_id, organization_id, is_document, filename,
                                   content_type, byte_size, storage_key, content_sha256)
           VALUES (%L, %L, true, 'SAME.pdf', 'application/pdf', 1, 'sec/43/i',
                   decode(repeat('3f',32),'hex'))$$, :t1, :t1_acme));
ROLLBACK;

\echo ''
\echo '== 44. Site topology: a drawing is client data, and only a person draws it =='
--
-- 0570 shipped these tables with UniFi auto-population and a good deal of
-- machinery to stop a poll undoing somebody's work. 0580 removed the
-- integration, so the assertions that machinery earned are gone with it. What
-- replaces them is the statement that it is GONE rather than dormant: a
-- half-removed integration, where the columns survive and something starts
-- writing to them again, is the failure this section now guards.

\echo '-- both tables are wired up, and for every command --'
SELECT helm_test.check('topology_node and topology_link both force RLS',
  NOT EXISTS (
    SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public'
      AND c.relname IN ('topology_node', 'topology_link')
      AND NOT (c.relrowsecurity AND c.relforcerowsecurity)));

-- A missing DELETE policy reads as working right up until somebody tries to
-- remove a box, so the count is per command rather than "has policies".
SELECT helm_test.check('...with a policy for each of the four commands',
  NOT EXISTS (
    SELECT 1 FROM (
      SELECT tablename, count(DISTINCT cmd) AS cmds FROM pg_policies
      WHERE schemaname = 'public' AND tablename IN ('topology_node', 'topology_link')
      GROUP BY tablename) t
    WHERE t.cmds <> 4));

-- Topology is not the dependency graph. A dependency says "this relies on
-- that"; a topology link says "these two are cabled together". The schemas must
-- not quietly converge into one table, because then one of the two features has
-- stopped meaning what it says.
SELECT helm_test.check('topology_link and asset_link are still two different things',
  (SELECT count(*) FROM pg_class WHERE relname IN ('topology_link', 'asset_link')) = 2);

\echo '-- the integration is removed, not merely unused --'
SELECT helm_test.check('no sync bookkeeping survives on either table',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public'
      AND ((table_name = 'topology_node'
            AND column_name IN ('mac_blind_index', 'source', 'label_customised',
                                'device_type_customised', 'ip_address_customised',
                                'subnet_customised'))
        OR (table_name = 'topology_link' AND column_name = 'source'))));

SELECT helm_test.check('a controller mapping no longer names a site',
  NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'unifi_site_mapping'
      AND column_name = 'site_id'));

SELECT helm_test.check('and the seeding functions are gone',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm'
      AND p.proname IN ('upsert_topology_node', 'upsert_topology_link',
                        'unifi_mapping_site_guard')));

\echo '-- a drawing is a diagram of one client''s (0880) --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name)
VALUES ('1e900000-0000-0000-0000-0000000000a1', :t1, :t1_acme,   'network', 'Acme LAN (topology)'),
       ('1e900000-0000-0000-0000-0000000000a2', :t1, :t1_globex, 'network', 'Globex LAN (topology)');
INSERT INTO network (id, tenant_id, kind)
VALUES ('1e900000-0000-0000-0000-0000000000a1', :t1, 'subnet'), ('1e900000-0000-0000-0000-0000000000a2', :t1, 'subnet');

INSERT INTO network_diagram (id, tenant_id, organization_id, network_id, name)
VALUES ('1e910000-0000-0000-0000-0000000000a1', :t1, :t1_acme, '1e900000-0000-0000-0000-0000000000a1', 'Acme office'),
       ('1e910000-0000-0000-0000-0000000000a2', :t1, :t1_globex, NULL, 'Globex office');

INSERT INTO topology_node (tenant_id, diagram_id, label)
VALUES (:t1, '1e910000-0000-0000-0000-0000000000a1', 'Acme core switch'),
       (:t1, '1e910000-0000-0000-0000-0000000000a1', 'Acme firewall'),
       (:t1, '1e910000-0000-0000-0000-0000000000a2', 'Globex switch');

SELECT helm_test.check('the MSP sees every client''s diagram',
  (SELECT count(*) FROM network_diagram) = 2 AND (SELECT count(*) FROM topology_node) = 3);

SELECT helm_test.check_raises('a line cannot join two different diagrams',
  format($$INSERT INTO topology_link (tenant_id, diagram_id, from_node_id, to_node_id)
           SELECT %L, '1e910000-0000-0000-0000-0000000000a1',
                  (SELECT id FROM topology_node WHERE label = 'Acme core switch'),
                  (SELECT id FROM topology_node WHERE label = 'Globex switch')$$, :t1));

SELECT helm_test.check_raises('a diagram is about a network entry, not about any entry',
  format($$INSERT INTO network_diagram (tenant_id, organization_id, network_id, name)
           VALUES (%L, %L, %L, 'Of a firewall')$$, :t1, :t1_acme, :n_fw));

SELECT helm_test.check_raises('...and not about another client''s network',
  format($$INSERT INTO network_diagram (tenant_id, organization_id, network_id, name)
           VALUES (%L, %L, '1e900000-0000-0000-0000-0000000000a2', 'Borrowed')$$, :t1, :t1_acme));

SELECT helm_test.check_raises('a box cannot stand for another client''s entry',
  format($$INSERT INTO topology_node (tenant_id, diagram_id, asset_node_id, label)
           VALUES (%L, '1e910000-0000-0000-0000-0000000000a1', %L, 'Globex box')$$, :t1, :n_gx_srv));

-- Null means "never placed", and the layout puts it somewhere. Half a
-- coordinate would mean neither.
SELECT helm_test.check_raises('a node cannot have one coordinate',
  format($$INSERT INTO topology_node (tenant_id, diagram_id, label, pos_x)
           VALUES (%L, '1e910000-0000-0000-0000-0000000000a1', 'Halfway', 40)$$, :t1));

INSERT INTO topology_link (tenant_id, diagram_id, from_node_id, to_node_id)
SELECT :t1, '1e910000-0000-0000-0000-0000000000a1',
       (SELECT id FROM topology_node WHERE label = 'Acme core switch'),
       (SELECT id FROM topology_node WHERE label = 'Acme firewall');

SELECT helm_test.check_raises('the same pair drawn the other way round is the same cable',
  format($$INSERT INTO topology_link (tenant_id, diagram_id, from_node_id, to_node_id)
           SELECT %L, '1e910000-0000-0000-0000-0000000000a1',
                  (SELECT id FROM topology_node WHERE label = 'Acme firewall'),
                  (SELECT id FROM topology_node WHERE label = 'Acme core switch')$$, :t1));

-- The network it is about goes; the diagram stays, about no network.
DELETE FROM asset_node WHERE id = '1e900000-0000-0000-0000-0000000000a1';
SELECT helm_test.check('a diagram outlives the network it was about',
  (SELECT network_id IS NULL AND tenant_id = :t1 FROM network_diagram
    WHERE id = '1e910000-0000-0000-0000-0000000000a1')
  AND (SELECT count(*) FROM topology_node
        WHERE diagram_id = '1e910000-0000-0000-0000-0000000000a1') = 2);

\echo '-- the co-managed client sees their own diagrams and only their own --'
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client administrator sees only their own diagram',
  (SELECT count(*) FROM network_diagram) = 1 AND (SELECT count(*) FROM topology_node) = 2);
SELECT helm_test.check('...and none of the other client''s lines',
  (SELECT count(*) FROM topology_link
    WHERE diagram_id = '1e910000-0000-0000-0000-0000000000a2') = 0);

-- Rank 30 against a rank-40 write policy. The client roles hold asset:write, so
-- the route would let this through; the database is the gate that closes.
SELECT helm_test.check_raises('a client administrator cannot draw',
  format($$INSERT INTO topology_node (tenant_id, diagram_id, label)
           VALUES (%L, '1e910000-0000-0000-0000-0000000000a1', 'Client drawn')$$, :t1));
SELECT helm_test.check_raises('...nor start a diagram',
  format($$INSERT INTO network_diagram (tenant_id, organization_id, name)
           VALUES (%L, %L, 'Client diagram')$$, :t1, :t1_acme));

SELECT helm_test.ctx(:t1, :u_ro);
SELECT helm_test.check_raises('...nor can a read-only client user',
  format($$INSERT INTO topology_node (tenant_id, diagram_id, label)
           VALUES (%L, '1e910000-0000-0000-0000-0000000000a1', 'Viewer drawn')$$, :t1));

\echo '-- an internal-only diagram is not the client''s to see --'
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE network_diagram SET is_internal_only = true WHERE id = '1e910000-0000-0000-0000-0000000000a1';
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client user sees neither the diagram nor its boxes',
  (SELECT count(*) FROM network_diagram) = 0 AND (SELECT count(*) FROM topology_node) = 0);

\echo '-- and the other tenant shares none of it --'
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('the other tenant sees no diagrams',
  (SELECT count(*) FROM network_diagram) = 0);
SELECT helm_test.check('the other tenant sees no nodes',
  (SELECT count(*) FROM topology_node) = 0);
SELECT helm_test.check('the other tenant sees no lines',
  (SELECT count(*) FROM topology_link) = 0);
ROLLBACK;

\echo ''
\echo '== 45. A credential''s second factor is a secret like any other =='
--
-- The TOTP slot on `credential` is not a column holding a seed — it is a
-- reference into `secret`, carrying a generated discriminator whose only job is
-- to hold a composite FK that refuses anything but kind 'totp_seed'. That makes
-- "the seed is stored the way every other credential is stored" a property of
-- the schema rather than a convention the application is trusted to follow, and
-- it is what this section checks.

\echo '-- the slot cannot hold anything but a seed --'
SELECT helm_test.check('the TOTP slot is pinned by a composite FK, not by convention',
  EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'credential'::regclass
      AND conname = 'credential_totp_kind_fk'
      AND contype = 'f'));

-- Generated, so nothing can write a discriminator that disagrees with the
-- reference beside it.
SELECT helm_test.check('...off a generated column nobody can set by hand',
  (SELECT is_generated FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'credential'
      AND column_name = 'totp_secret_kind') = 'ALWAYS');

BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

/*
 * A password is not a seed, and the slot says so — AT COMMIT.
 *
 * credential_totp_kind_fk is DEFERRABLE INITIALLY DEFERRED and has to be: no
 * referential action is possible on an FK containing a generated column, so when
 * credential_totp_secret_fk nulls totp_secret_id the discriminator regenerates
 * to NULL and this constraint has to be satisfied by the time it is looked at
 * (0070 says so where it is declared).
 *
 * Which means the UPDATE itself is accepted and the refusal lands later. Forcing
 * the check is what proves the constraint is real rather than decorative — and
 * the deferral is worth asserting in its own right, because a future edit making
 * it IMMEDIATE would break deletion rather than this.
 */
UPDATE credential SET totp_secret_id = (
  SELECT id FROM secret WHERE tenant_id = :t1 AND kind = 'password' LIMIT 1)
WHERE id = :n_cred;
SELECT helm_test.check_raises('a non-seed secret cannot fill the TOTP slot',
  'SET CONSTRAINTS ALL IMMEDIATE');
ROLLBACK;

SELECT helm_test.check('...and that constraint is deferred, which deletion depends on',
  (SELECT condeferrable AND condeferred FROM pg_constraint
    WHERE conrelid = 'credential'::regclass AND conname = 'credential_totp_kind_fk'));

\echo '-- a seed is never readable as metadata, only as ciphertext --'
-- The same rule 0140 applies to every other kind of key material: an audit row
-- may say a seed was revealed, never what it was.
SELECT helm_test.check('totp_seed is on the audit metadata blocklist',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'reject_secret_bearing_metadata')
  LIKE '%''totp_seed''%');

-- And the trigger is actually attached, since the blocklist is a function body
-- that would pass this check while enforcing nothing.
SELECT helm_test.check('...by a trigger that is attached to audit_log',
  EXISTS (
    SELECT 1 FROM pg_trigger t
    WHERE t.tgrelid = 'audit_log'::regclass
      AND t.tgname = 'audit_log_no_secrets'
      AND NOT t.tgisinternal));

\echo '-- the parameters the code is computed from are bounded --'
-- A period outside this range is not a TOTP window any authenticator would
-- agree with, and digits outside 6-8 is not a code any vendor accepts.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('a TOTP period below 15 seconds is refused',
  format('UPDATE credential SET totp_period_seconds = 5 WHERE id = %L', :n_cred));
SELECT helm_test.check_raises('...and above 120',
  format('UPDATE credential SET totp_period_seconds = 300 WHERE id = %L', :n_cred));
SELECT helm_test.check_raises('a digit count outside 6-8 is refused',
  format('UPDATE credential SET totp_digits = 9 WHERE id = %L', :n_cred));
SELECT helm_test.check_raises('an algorithm no authenticator implements is refused',
  format('UPDATE credential SET totp_algorithm = %L WHERE id = %L', 'MD5', :n_cred));
ROLLBACK;

\echo '-- a seed inherits the visibility of the credential it belongs to --'
-- 0390 and 0460 both had to be told about this column. The check is that they
-- still are: a seed reachable when the credential holding it is internal-only
-- would be a way round the flag this project has had to close twice.
SELECT helm_test.check('secret_node_visible resolves a seed through its credential',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'secret_node_visible')
  LIKE '%totp_secret_id%');

-- Permanent deletion has to take the seed with the credential; a seed left
-- behind is live key material nothing references and nothing lists.
SELECT helm_test.check('permanent deletion covers the TOTP slot',
  (SELECT pg_get_functiondef(p.oid) FROM pg_proc p
    JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'helm' AND p.proname = 'delete_credential')
  LIKE '%totp_secret_id%');

\echo ''
\echo '== 46. A seed comes out for a named reason, and the log says which =='

/*
 * THE DEFECT 0590 FIXED, asserted at the layer that now owns the rule.
 *
 * The route refused a seed AFTER reveal_secret had granted it and written
 * secret.revealed / success, so a blocked attempt to walk off with a permanent
 * code-generating key and a technician glancing at a code produced the same
 * audit row. The refusal worked; the record of it did not, and the record is the
 * entire point of gating reveal.
 */
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

CREATE TEMP TABLE seed_view AS
  SELECT * FROM helm.reveal_secret(:s_seed, NULL, 'view');
SELECT helm_test.check('a seed is not readable for viewing',
  (SELECT NOT granted FROM seed_view));
SELECT helm_test.check('...and the refusal names the seed rule, not a rank or a permission',
  (SELECT denial_reason FROM seed_view) = 'seed_not_directly_revealable');

-- The same actor CAN read the password on the same credential, so the refusal
-- above is about the kind and not about this actor's authority.
SELECT helm_test.check('...while the password beside it is still readable',
  (SELECT granted FROM helm.reveal_secret(:s_wifi, NULL, 'view')));

CREATE TEMP TABLE seed_copy AS
  SELECT * FROM helm.reveal_secret(:s_seed, NULL, 'copy');
SELECT helm_test.check('nor for copying, which is the same act through a different button',
  (SELECT denial_reason FROM seed_copy) = 'seed_not_directly_revealable');

SELECT helm_test.check('a seed IS readable for computing the current code',
  (SELECT granted FROM helm.reveal_secret(:s_seed, NULL, 'totp')));
SELECT helm_test.check('...and for re-wrapping it under a new key, or KEK rotation stops',
  (SELECT granted FROM helm.reveal_secret(:s_seed, NULL, 'rotation')));

/*
 * The export exception is still a GATE. A client taking their accounts back
 * needs the seed to re-enrol, so 'export' is allowed through the seed rung — and
 * then has to clear the rung it always had: membership of a live export job.
 * There is no export job in these fixtures, so this must refuse.
 */
CREATE TEMP TABLE seed_export AS
  SELECT * FROM helm.reveal_secret(:s_seed, NULL, 'export');
SELECT helm_test.check('the export purpose did not become a way round the seed rule',
  (SELECT denial_reason FROM seed_export) = 'not_in_a_live_export');

-- The inverse rung: without it, 'totp' would be a label any caller could attach
-- to a password reveal, and reading a domain admin password would leave a row
-- that reads like somebody checking a code.
CREATE TEMP TABLE not_seed AS
  SELECT * FROM helm.reveal_secret(:s_wifi, NULL, 'totp');
SELECT helm_test.check('the totp purpose is refused on anything that is not a seed',
  (SELECT denial_reason FROM not_seed) = 'not_a_totp_seed');

-- An unknown purpose is still a programming error rather than a silent deny.
SELECT helm_test.check_raises('an unknown purpose is rejected outright',
  $$SELECT * FROM helm.reveal_secret('1e000000-0000-0000-0000-00000000000a', NULL, 'totpp')$$);
ROLLBACK;

\echo '-- the audit row for a refused seed read is a REFUSAL --'
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

CREATE TEMP TABLE before_counts AS
  SELECT count(*) FILTER (WHERE action = 'secret.revealed')      AS revealed,
         count(*) FILTER (WHERE action = 'secret.reveal_denied') AS denied
  FROM audit_log WHERE entity_id = :s_seed;

CREATE TEMP TABLE attempt AS SELECT * FROM helm.reveal_secret(:s_seed, NULL, 'view');

SELECT helm_test.check('a refused seed read writes a reveal_denied row',
  (SELECT count(*) FROM audit_log
    WHERE entity_id = :s_seed AND action = 'secret.reveal_denied')
  = (SELECT denied + 1 FROM before_counts));

-- The half that was wrong before 0590: it also wrote a success row.
SELECT helm_test.check('...and no secret.revealed row at all',
  (SELECT count(*) FROM audit_log
    WHERE entity_id = :s_seed AND action = 'secret.revealed')
  = (SELECT revealed FROM before_counts));

SELECT helm_test.check('the denial is the row the caller was handed back',
  (SELECT outcome = 'denied' AND metadata->>'cause' = 'seed_not_directly_revealable'
     FROM audit_log WHERE event_uid = (SELECT audit_event_uid FROM attempt)));

-- And the legitimate read is separable from it by the one field that differs.
CREATE TEMP TABLE allowed AS SELECT * FROM helm.reveal_secret(:s_seed, NULL, 'totp');
SELECT helm_test.check('an authorised code generation is a success row saying so',
  (SELECT action = 'secret.revealed' AND outcome = 'success'
          AND metadata->>'purpose' = 'totp'
     FROM audit_log WHERE event_uid = (SELECT audit_event_uid FROM allowed)));
ROLLBACK;

\echo '-- a machine identity can be pinned to the new purpose --'
-- Without this the constraint would refuse the very value reveal_secret now
-- requires, and an automation needing codes would be unconfigurable.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('service_account accepts totp in allowed_reveal_purposes',
  (SELECT pg_get_constraintdef(oid) FROM pg_constraint
    WHERE conrelid = 'service_account'::regclass
      AND conname = 'service_account_purposes_known') LIKE '%totp%');
ROLLBACK;

\echo ''
\echo ''
\echo '== 47. A task can only be given to somebody who can see it =='
-- 0650 added an assignee and a due date to runs and their steps. The assignee
-- is the first person column in this schema that is a claim about the FUTURE
-- rather than a record of who did something, and that difference is the whole
-- design: every other one (sop.owner_user_id, completed_by, created_by)
-- references app_user(id), because the actor was by definition present. An
-- assignee who is not a member of this tenant creates work that nobody will
-- ever see, because My Tasks reads through RLS and RLS starts from the tenant.
--
-- So the constraint is composite against membership (tenant_id, user_id), and
-- these assertions are what makes that claim true rather than stated.

-- (a) THE TENANT BOUNDARY, as a foreign key. Not a route check — the rival
--     tenant's administrator is a real user with a real id, and the row simply
--     cannot exist.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name)
VALUES ('1d000000-0000-0000-0000-0000000000a1', :t1, :t1_acme, 'sop', 'zz assignable');
INSERT INTO sop (id, tenant_id, node_type, current_version)
VALUES ('1d000000-0000-0000-0000-0000000000a1', :t1, 'sop', 1);
INSERT INTO sop_version (id, tenant_id, sop_id, version, snapshot, snapshot_sha256)
VALUES ('1f000000-0000-0000-0000-0000000000a1', :t1, '1d000000-0000-0000-0000-0000000000a1', 1,
        '{"format": 1, "steps": [{"position": 1, "title": "zz"}]}'::jsonb, digest('zz', 'sha256'));
INSERT INTO sop_run (id, tenant_id, organization_id, sop_id, sop_version_id, title, status,
                     started_at, started_by)
VALUES ('af000000-0000-0000-0000-0000000000a1', :t1, :t1_acme,
        '1d000000-0000-0000-0000-0000000000a1', '1f000000-0000-0000-0000-0000000000a1',
        'zz run', 'in_progress', now(), :u_admin1);
INSERT INTO sop_run_step (id, tenant_id, run_id, position, title, kind, assigned_to, due_at)
VALUES ('b0000000-0000-0000-0000-0000000000a1', :t1, 'af000000-0000-0000-0000-0000000000a1',
        1, 'zz step', 'manual', :u_tech1, now() + interval '1 day');

SELECT helm_test.check('a step can be assigned to a member of this tenant',
  EXISTS (SELECT 1 FROM sop_run_step
           WHERE id = 'b0000000-0000-0000-0000-0000000000a1' AND assigned_to = :u_tech1));
SELECT helm_test.check_raises('...and NOT to somebody with no membership here',
  format($$UPDATE sop_run_step SET assigned_to = %L
            WHERE id = 'b0000000-0000-0000-0000-0000000000a1'$$, :u_admin2));
SELECT helm_test.check_raises('...nor can a run be',
  format($$UPDATE sop_run SET assigned_to = %L
            WHERE id = 'af000000-0000-0000-0000-0000000000a1'$$, :u_admin2));

-- (b) AND WHEN A COLLEAGUE LEAVES, the work stays and loses its owner. The
--     column list on ON DELETE SET NULL is what makes this possible: the bare
--     form would null tenant_id with the assignee, on a NOT NULL column, which
--     is 0510's defect in a constraint written five hundred migrations later.
DELETE FROM membership WHERE tenant_id = :t1 AND user_id = :u_tech1;
SELECT helm_test.check('a departed colleague"s step survives them',
  EXISTS (SELECT 1 FROM sop_run_step WHERE id = 'b0000000-0000-0000-0000-0000000000a1'));
SELECT helm_test.check('...unassigned',
  (SELECT assigned_to IS NULL FROM sop_run_step
    WHERE id = 'b0000000-0000-0000-0000-0000000000a1'));
SELECT helm_test.check('...with its due date and its tenant intact',
  (SELECT due_at IS NOT NULL AND tenant_id = :t1 FROM sop_run_step
    WHERE id = 'b0000000-0000-0000-0000-0000000000a1'));
ROLLBACK;

-- (c) A DRAWING OUTLIVES THE ASSET IT POINTED AT (0660). The same column-list
--     defect, in topology_node from 0570 — which arrived after 0510's sweep
--     and was invisible because the assertion in §41(g) was comparing
--     confdelsetcols to '{}' when Postgres reports NULL. Deleting a device
--     that appeared on a drawing failed outright, which also meant a
--     client with a drawing could not be purged.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
-- Its own diagram: a drawing belongs to one (0880).
INSERT INTO network_diagram (id, tenant_id, organization_id, name)
VALUES ('a1000000-0000-0000-0000-0000000000a1', :t1, :t1_acme, 'zz drawing');
INSERT INTO topology_node (id, tenant_id, diagram_id, asset_node_id, label, device_type, pos_x, pos_y)
VALUES ('b1000000-0000-0000-0000-0000000000a1', :t1, 'a1000000-0000-0000-0000-0000000000a1',
        :n_fw, 'zz drawn firewall', 'firewall', 40, 60);
DELETE FROM asset_node WHERE id = :n_fw;
SELECT helm_test.check('the drawing survives the asset it pointed at',
  EXISTS (SELECT 1 FROM topology_node WHERE id = 'b1000000-0000-0000-0000-0000000000a1'));
SELECT helm_test.check('...having let go of the asset',
  (SELECT asset_node_id IS NULL FROM topology_node
    WHERE id = 'b1000000-0000-0000-0000-0000000000a1'));
SELECT helm_test.check('...and kept its tenant, its label and where it was drawn',
  (SELECT tenant_id = :t1 AND label = 'zz drawn firewall' AND pos_x = 40 AND pos_y = 60
     FROM topology_node WHERE id = 'b1000000-0000-0000-0000-0000000000a1'));
ROLLBACK;

-- (d) ANOTHER TENANT SEES NO TASKS. The assignment columns do not widen what
--     RLS shows: sop_run_step is reachable only through a run this actor's
--     organisation scope reaches, and that is unchanged by somebody's name
--     being on it.
BEGIN;
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('the rival tenant sees no assigned steps at all',
  NOT EXISTS (SELECT 1 FROM sop_run_step WHERE assigned_to IS NOT NULL));
ROLLBACK;

\echo '== 48. Outbound checking is off, gated, and cannot write across a tenant =='
-- 0670 added the only feature in Helm that makes a client's domain names leave
-- the building, so the question "who may turn this on" is the whole section.
-- The migration's guards assert the SHAPE — four policies, RLS forced, the
-- grants asymmetric. These assert what that shape does.

-- (a) READ-OPEN, WRITE-GATED, which is the split 0620 chose for the tenant
--     sidebar default and matters more here. A gated read would leave a client
--     user unable to tell "switched off" from "the registry will not answer",
--     which is the distinction the domain page is built around; an ungated
--     write would let anybody start outbound traffic.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO external_check_setting (tenant_id, domains_enabled, interval_hours)
VALUES (:t1, true, 24);
SELECT helm_test.check('an administrator holding tenant:write can turn it on',
  (SELECT domains_enabled FROM external_check_setting WHERE tenant_id = :t1));

SELECT helm_test.ctx(:t1, :u_ro);
SELECT helm_test.check('a client read-only user can SEE whether it is on',
  EXISTS (SELECT 1 FROM external_check_setting WHERE tenant_id = :t1));
SELECT helm_test.check_raises('...and cannot change it',
  $$UPDATE external_check_setting SET domains_enabled = false WHERE tenant_id = '11111111-1111-1111-1111-111111111111'$$);

SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check('a technician can see it too',
  EXISTS (SELECT 1 FROM external_check_setting WHERE tenant_id = :t1));
SELECT helm_test.check_raises('...and a technician cannot turn it off either',
  $$UPDATE external_check_setting SET domains_enabled = false WHERE tenant_id = '11111111-1111-1111-1111-111111111111'$$);
ROLLBACK;

-- (b) THE ENDPOINT MUST BE https, IN THE DATABASE. The route refuses an http
--     URL too, and that is the error message a person sees — but a route is
--     one caller. The CHECK is what makes it true of the column.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('an http RDAP endpoint is refused by the column itself',
  $$INSERT INTO external_check_setting (tenant_id, rdap_base_url)
    VALUES ('11111111-1111-1111-1111-111111111111', 'http://rdap.example.test')$$);
SELECT helm_test.check_raises('...as is something that is not a URL at all',
  $$INSERT INTO external_check_setting (tenant_id, rdap_base_url)
    VALUES ('11111111-1111-1111-1111-111111111111', 'rdap.example.test')$$);
ROLLBACK;

-- (c) AND THE INTERVAL HAS BOUNDS AT BOTH ENDS. Zero would be a probe per
--     tick against somebody else's registry, which is how an MSP's IP gets
--     rate-limited for every client at once.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('an interval of zero hours is refused',
  $$INSERT INTO external_check_setting (tenant_id, interval_hours)
    VALUES ('11111111-1111-1111-1111-111111111111', 0)$$);
SELECT helm_test.check_raises('...and so is one of a century',
  $$INSERT INTO external_check_setting (tenant_id, interval_hours)
    VALUES ('11111111-1111-1111-1111-111111111111', 876000)$$);
INSERT INTO external_check_setting (tenant_id, interval_hours) VALUES (:t1, 1);
SELECT helm_test.check('hourly is allowed, so the floor is a bound and not an off-by-one',
  (SELECT interval_hours = 1 FROM external_check_setting WHERE tenant_id = :t1));
ROLLBACK;

-- (d) ONE ROW PER TENANT, and not the other tenant's.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO external_check_setting (tenant_id, domains_enabled) VALUES (:t1, true);
SELECT helm_test.check_raises('a tenant cannot hold two settings that disagree',
  $$INSERT INTO external_check_setting (tenant_id, domains_enabled)
    VALUES ('11111111-1111-1111-1111-111111111111', false)$$);
SELECT helm_test.check_raises('...nor write one for somebody else',
  $$INSERT INTO external_check_setting (tenant_id, domains_enabled)
    VALUES ('22222222-2222-2222-2222-222222222222', true)$$);

SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('the rival tenant sees no setting of ours',
  NOT EXISTS (SELECT 1 FROM external_check_setting));
ROLLBACK;

-- (e) THE TRAP THE WORKER FELL INTO, asserted where the next person writing a
--     job will read it.
--
--     The first version of externalChecksJob() enumerated due rows through the
--     SECURITY DEFINER backlog — which crosses tenants by design — and then
--     wrote them back with `UPDATE domain SET ... WHERE id = $1` and no tenant
--     context. helm_worker is subject to RLS exactly as helm_app is (it is a
--     MEMBER of helm_app and inherits its policies), so every one of those
--     writes matched nothing. Not an error. Not a refusal. Zero rows and a
--     clean return, which the job logged as a recorded failure.
--
--     This runs as helm_app because the suite does, and that is the point: the
--     policy being demonstrated is the same one, and the lesson is about the
--     absence of a context rather than about which role is missing it.
--     The context is transaction-local (since 1570 it is a sealed row that
--     counts only for the transaction that wrote it), so a transaction that
--     simply never establishes one is in exactly the state the job was in.
--     Nothing has to be unset.
BEGIN;
SELECT helm_test.check('a transaction that set no context genuinely has none',
  helm.current_tenant_id() IS NULL AND helm.current_actor_id() IS NULL);
-- A DO block because the row count is the assertion, and reaching the
-- assertion at all is half of it: if the UPDATE raised, this block would
-- abort here instead of reporting zero. It does not raise. That is the trap.
DO $no_context$
DECLARE
  v_rows integer;
BEGIN
  UPDATE domain SET last_check_status = 'ok'
  WHERE id = '1d000000-0000-0000-0000-000000000006';
  GET DIAGNOSTICS v_rows = ROW_COUNT;
  PERFORM helm_test.check(
    'with no tenant context, an UPDATE to a probe column matches NOTHING and does not raise',
    v_rows = 0);
END
$no_context$;
ROLLBACK;

-- (f) INSIDE A CONTEXT, the same write lands — so (e) is about the context and
--     not about a column nobody can write.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE domain SET last_check_status = 'ok', registry_expires_at = now() + interval '40 days'
WHERE id = :n_dom;
SELECT helm_test.check('inside a tenant context the probe columns are writable',
  (SELECT last_check_status = 'ok' AND registry_expires_at IS NOT NULL
     FROM domain WHERE id = :n_dom));
-- And beside, not over: the recorded expiry is untouched by the write above.
SELECT helm_test.check('...with the hand-recorded expiry left exactly as it was',
  (SELECT expires_at = current_date + 20 FROM domain WHERE id = :n_dom));
ROLLBACK;

\echo '== 49. Health is a measure of revision, and a view must not disturb it =='
-- 0680. The guards in that migration assert the SHAPE — no view-tracking column
-- on asset_node, the trigger still present, the request role unable to write
-- node_view_stat. These assert what that shape DOES, on rows.

-- (a) THE DEFECT THIS MIGRATION TURNED ON, reproduced from the other side.
--     asset_node_touch sets updated_at := now() on ANY update of the row, so a
--     last_viewed_at column on asset_node made every page view a revision — a
--     400-day-old record measured as 0 days old immediately after being read.
--     This is the behaviour that makes that fatal, asserted so nobody
--     reintroduces the column believing the trigger is harmless.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name,
                        created_at, updated_at)
VALUES ('1d000000-0000-0000-0000-0000000000b1', :t1, :t1_acme, 'device', 'zz ancient',
        now() - interval '400 days', now() - interval '400 days');
SELECT helm_test.check('a backdated node really is 400 days old',
  (SELECT updated_at < now() - interval '399 days' FROM asset_node
    WHERE id = '1d000000-0000-0000-0000-0000000000b1'));

-- Any update at all, even one that changes nothing a person would notice.
UPDATE asset_node SET notes = coalesce(notes, '')
WHERE id = '1d000000-0000-0000-0000-0000000000b1';
SELECT helm_test.check('...and ANY update to the row makes it young again',
  (SELECT updated_at > now() - interval '1 minute' FROM asset_node
    WHERE id = '1d000000-0000-0000-0000-0000000000b1'));
ROLLBACK;

-- (b) SO RECORDING A VIEW LEAVES updated_at ALONE. The same node, opened
--     through the path a page uses.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO asset_node (id, tenant_id, organization_id, node_type, name,
                        created_at, updated_at)
VALUES ('1d000000-0000-0000-0000-0000000000b2', :t1, :t1_acme, 'device', 'zz read me',
        now() - interval '400 days', now() - interval '400 days');
SELECT helm.record_view(NULL, '1d000000-0000-0000-0000-0000000000b2');
SELECT helm_test.check('opening a record does not make it look revised',
  (SELECT updated_at < now() - interval '399 days' FROM asset_node
    WHERE id = '1d000000-0000-0000-0000-0000000000b2'));
SELECT helm_test.check('...and the view was still recorded',
  EXISTS (SELECT 1 FROM node_view_stat
           WHERE node_id = '1d000000-0000-0000-0000-0000000000b2'));
ROLLBACK;

-- (c) A CLIENT READ-ONLY USER CAN CAUSE THE WRITE AND CANNOT MAKE IT DIRECTLY.
--     The carve-out from both ends: helm_app holds no INSERT on node_view_stat,
--     so helm.touch_node_view() is the only way in — and it has to work for the
--     role that holds no asset:write, or the measure is only ever about what
--     administrators read.
SELECT helm_test.check('helm_app cannot insert view stats directly',
  NOT has_table_privilege('helm_app', 'node_view_stat', 'INSERT'));
SELECT helm_test.check('...nor update them',
  NOT has_table_privilege('helm_app', 'node_view_stat', 'UPDATE'));
SELECT helm_test.check('...but it can read them, for the ring',
  has_table_privilege('helm_app', 'node_view_stat', 'SELECT'));

BEGIN;
SELECT helm_test.ctx(:t1, :u_ro);
SELECT helm_test.check('a client read-only user holds no asset:write',
  NOT helm.has_permission('asset:write'));
SELECT helm_test.check_raises('...and cannot write node_view_stat itself',
  $$INSERT INTO node_view_stat (node_id, tenant_id)
    VALUES ('1d000000-0000-0000-0000-000000000001',
            '11111111-1111-1111-1111-111111111111')$$);
SELECT helm.record_view(NULL, :n_fw);
SELECT helm_test.check('...yet opening a record it can see DOES record the view',
  EXISTS (SELECT 1 FROM node_view_stat WHERE node_id = :n_fw));
ROLLBACK;

-- (d) AND THE DEFINER RIGHTS CANNOT BE AIMED ELSEWHERE. touch_node_view takes
--     the tenant from the session and the node id from its caller, so a foreign
--     id must write nothing. Called directly, because record_view() is stopped
--     earlier by user_recent_view's own foreign key — a welcome second layer
--     that would hide this one if the test went through it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm.touch_node_view('2d000000-0000-0000-0000-000000000001');
SELECT helm_test.check('a definer function wrote nothing outside its session tenant',
  NOT EXISTS (SELECT 1 FROM node_view_stat
               WHERE node_id = '2d000000-0000-0000-0000-000000000001'));
ROLLBACK;

-- (e) THE RING ITSELF IS TENANT- AND SCOPE-BOUND, through security_invoker.
--     v_client_health shipped without that once and a client administrator
--     could list every client in every tenant; §27 asserts no public view omits
--     it, and this is the behavioural half for the new one.
BEGIN;
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('another tenant sees none of our clients" health',
  NOT EXISTS (SELECT 1 FROM v_documentation_health
               WHERE organization_id = '1a000000-0000-0000-0000-000000000002'));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client administrator sees their own organisation"s health',
  EXISTS (SELECT 1 FROM v_documentation_health WHERE organization_id = :t1_acme));
SELECT helm_test.check('...and not another client"s',
  NOT EXISTS (SELECT 1 FROM v_documentation_health WHERE organization_id = :t1_globex));
ROLLBACK;

-- (f) THE WINDOW IS READ-OPEN AND WRITE-GATED, the split 0620 and 0670 chose.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO documentation_health_setting (tenant_id, stale_after_days) VALUES (:t1, 90);
SELECT helm_test.ctx(:t1, :u_ro);
SELECT helm_test.check('a client user can see the window, so a count has its units',
  EXISTS (SELECT 1 FROM documentation_health_setting WHERE tenant_id = :t1));

--     AND THE REFUSAL IS A ZERO-ROW UPDATE, NOT AN EXCEPTION, which is worth
--     saying because this project has now been caught by it twice. An UPDATE
--     whose RLS USING clause excludes every row matches nothing and returns
--     cleanly — only a WITH CHECK violation on a row that WAS matched raises.
--     H's refresh worker shipped a write that matched zero rows and reported
--     success for exactly this reason, so here the assertion reads the value
--     back rather than waiting for an error that never comes.
UPDATE documentation_health_setting SET stale_after_days = 1
WHERE tenant_id = '11111111-1111-1111-1111-111111111111';
SELECT helm_test.check('...and a client user cannot move it',
  (SELECT stale_after_days = 90 FROM documentation_health_setting WHERE tenant_id = :t1));

SELECT helm_test.ctx(:t1, :u_tech1);
UPDATE documentation_health_setting SET stale_after_days = 2
WHERE tenant_id = '11111111-1111-1111-1111-111111111111';
SELECT helm_test.check('nor can a technician',
  (SELECT stale_after_days = 90 FROM documentation_health_setting WHERE tenant_id = :t1));

--     The one that DOES raise, for contrast: an INSERT is checked against
--     WITH CHECK before it lands, so the refusal is an error rather than
--     silence. Both halves asserted so the difference is on the record.
SELECT helm_test.check_raises('...and an INSERT by a technician is refused outright',
  $$INSERT INTO documentation_health_setting (tenant_id, stale_after_days)
    VALUES ('22222222-2222-2222-2222-222222222222', 5)$$);
ROLLBACK;

-- (g) A LOGO IS NOT A DOCUMENT, AND IT IS NOT AN SVG.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('an SVG logo is refused by the column itself',
  $$INSERT INTO organization_logo (organization_id, tenant_id, content_type,
                                   byte_size, storage_key, content_sha256)
    VALUES ('1a000000-0000-0000-0000-000000000002',
            '11111111-1111-1111-1111-111111111111', 'image/svg+xml', 10,
            'zz-svg', decode(repeat('ab', 32), 'hex'))$$);
INSERT INTO organization_logo (organization_id, tenant_id, content_type, byte_size,
                               storage_key, content_sha256)
VALUES (:t1_acme, :t1, 'image/png', 10, 'zz-png', decode(repeat('ab', 32), 'hex'));
SELECT helm_test.check('a PNG logo is accepted',
  EXISTS (SELECT 1 FROM organization_logo WHERE organization_id = :t1_acme));
SELECT helm_test.check_raises('...and a second logo for the same client is not',
  $$INSERT INTO organization_logo (organization_id, tenant_id, content_type,
                                   byte_size, storage_key, content_sha256)
    VALUES ('1a000000-0000-0000-0000-000000000002',
            '11111111-1111-1111-1111-111111111111', 'image/png', 10,
            'zz-png-2', decode(repeat('ab', 32), 'hex'))$$);

-- A client administrator may see their own logo and may not change it:
-- organization:write is the permission, and in the shipped catalogue they do
-- not hold it.
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client administrator can see their own logo',
  EXISTS (SELECT 1 FROM organization_logo WHERE organization_id = :t1_acme));
-- Same shape as (f): the UPDATE matches no rows rather than raising, so the
-- assertion reads the value back.
UPDATE organization_logo SET content_type = 'image/gif'
WHERE organization_id = '1a000000-0000-0000-0000-000000000002';
SELECT helm_test.check('...and cannot replace it',
  (SELECT content_type = 'image/png' FROM organization_logo
    WHERE organization_id = :t1_acme));
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('another tenant sees no logo of ours',
  NOT EXISTS (SELECT 1 FROM organization_logo));
ROLLBACK;

\echo '== 50. The mail relay, and what a notification destination may be =='
-- 0690. The guards in that migration assert the SHAPE — helm_app holds no
-- privilege on the envelope columns and cannot write smtp_setting or
-- task_reminder at all, the transport and envelope CHECKs are conditional, the
-- preference policy names the current actor. These assert what that shape DOES,
-- from the seat the request path actually runs in: this file runs as helm_app.

-- (a) THE RELAY PASSWORD IS UNREACHABLE FROM HERE, by any path this role has.
--     The row is written through the definer function, because helm_app has no
--     INSERT on the table — which is itself the first assertion.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('helm_app cannot insert a relay by hand',
  $$INSERT INTO smtp_setting (tenant_id, host, port, security, from_address)
    VALUES ('11111111-1111-1111-1111-111111111111', 'mail.test', 587,
            'starttls', 'helm@northwind.test')$$);
SELECT helm.set_smtp_setting(
  true, 'mail.northwind.test', 587, 'starttls', true, NULL, 'helm',
  'helm@northwind.test', 'Helm', ARRAY['northwind.test'],
  'test-kek', 'kek-1', '\x00'::bytea, '\x01'::bytea,
  decode(repeat('00', 12), 'hex'), decode(repeat('00', 16), 'hex'), 'aad');
SELECT helm_test.check('the relay is stored and readable through its function',
  (SELECT host = 'mail.northwind.test' FROM helm.smtp_settings()));
SELECT helm_test.check('...reporting that a password is set, as a boolean',
  (SELECT password_set FROM helm.smtp_settings()));
SELECT helm_test.check_raises('...while the ciphertext column itself is refused',
  $$SELECT secret_ciphertext FROM smtp_setting$$);
SELECT helm_test.check_raises('...and so is the wrapped key',
  $$SELECT wrapped_dek FROM smtp_setting$$);
SELECT helm_test.check_raises('...and the row cannot be updated by hand either',
  $$UPDATE smtp_setting SET host = 'elsewhere.test'$$);
-- SELECT * is the one somebody writes without thinking, and it has to fail for
-- the same reason: the envelope columns are in the table whether or not they
-- were named.
SELECT helm_test.check_raises('...nor read with a wildcard',
  $$SELECT * FROM smtp_setting$$);
ROLLBACK;

-- (b) AND CONFIGURING IT NEEDS tenant:write, CHECKED BY THE FUNCTION. The
--     route's gate produces a tidy 403; this is what happens to a caller that
--     never passed one.
BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check_raises('a client administrator cannot configure the relay',
  format($$SELECT helm.set_smtp_setting(
    true, 'mail.evil.test', 25, 'plaintext', false, NULL, NULL,
    'helm@northwind.test', NULL, ARRAY[]::text[],
    NULL, NULL, NULL, NULL, NULL, NULL, NULL)$$));
ROLLBACK;

-- (c) THE RECIPIENT GATE IS A DISCLOSURE BOUNDARY, so both answers matter.
--     Empty means the sending domain and nothing else, which is the useful
--     default rather than "anywhere".
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm.set_smtp_setting(
  true, 'mail.northwind.test', 587, 'starttls', true, NULL, NULL,
  'helm@northwind.test', NULL, ARRAY[]::text[],
  NULL, NULL, NULL, NULL, NULL, NULL, NULL);
SELECT helm_test.check('an empty domain list allows the sending domain',
  helm.email_recipient_allowed(:t1, 'someone@northwind.test'));
SELECT helm_test.check('...and nothing else',
  NOT helm.email_recipient_allowed(:t1, 'someone@elsewhere.test'));
-- Case is not a way round it: the column is normalised on the way in and the
-- comparison lowercases the address.
SELECT helm_test.check('...however the address is capitalised',
  helm.email_recipient_allowed(:t1, 'Someone@NORTHWIND.test'));
SELECT helm.set_smtp_setting(
  true, 'mail.northwind.test', 587, 'starttls', true, NULL, NULL,
  'helm@northwind.test', NULL, ARRAY['Partner.Example'],
  NULL, NULL, NULL, NULL, NULL, NULL, NULL);
SELECT helm_test.check('a named domain is allowed, folded to lower case',
  helm.email_recipient_allowed(:t1, 'ops@partner.example'));
SELECT helm_test.check('...and naming one replaces the sending-domain default',
  NOT helm.email_recipient_allowed(:t1, 'someone@northwind.test'));
-- A tenant with no relay at all sends nowhere, which is the air-gapped default
-- rather than "no list, no restriction".
SELECT helm_test.check('a tenant with no relay allows no recipient at all',
  NOT helm.email_recipient_allowed(:t2, 'admin@northwind.test'));
ROLLBACK;

-- (d) AN EMAIL DESTINATION IS GATED ON THE RELAY AND ON THE DOMAIN LIST, at the
--     moment somebody types the address rather than only at send time.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('an email destination needs a relay first',
  $$SELECT helm.set_webhook_endpoint(
      NULL, 'zz mailbox', 'generic', true, NULL, ARRAY['export.requested'],
      NULL, NULL, false, 3::smallint, 2000,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      'email', 'oncall@northwind.test')$$);
SELECT helm.set_smtp_setting(
  true, 'mail.northwind.test', 587, 'starttls', true, NULL, NULL,
  'helm@northwind.test', NULL, ARRAY['northwind.test'],
  NULL, NULL, NULL, NULL, NULL, NULL, NULL);
SELECT helm_test.check_raises('...and an address inside the allowed domains',
  $$SELECT helm.set_webhook_endpoint(
      NULL, 'zz mailbox', 'generic', true, NULL, ARRAY['export.requested'],
      NULL, NULL, false, 3::smallint, 2000,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      'email', 'oncall@elsewhere.test')$$);
SELECT helm.set_webhook_endpoint(
  NULL, 'zz mailbox', 'discord', true, NULL, ARRAY['export.requested'],
  NULL, NULL, true, 3::smallint, 2000,
  NULL, NULL, NULL, NULL, NULL, NULL, NULL,
  'email', 'OnCall@Northwind.test');
-- The address is readable in full, unlike the URL beside it, because for
-- Discord and Teams the URL IS the credential and an address is a destination.
SELECT helm_test.check('an email destination stores its address, folded, and no URL',
  (SELECT email_address = 'oncall@northwind.test' AND url_host IS NULL
     FROM helm.webhook_endpoints() WHERE name = 'zz mailbox'));
-- 'discord' and a signing secret were both asked for above and both dropped:
-- a payload shape and an HMAC belong to a POST, not to a mailbox.
SELECT helm_test.check('...with the webhook-only fields normalised away',
  (SELECT format = 'generic' AND NOT signing_secret_set
     FROM helm.webhook_endpoints() WHERE name = 'zz mailbox'));
ROLLBACK;

-- (e) A PREFERENCE IS PRIVATE, and the policy IS the authorisation — there is
--     no permission gating this route, so this is the whole of the control.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
INSERT INTO user_notification_preference (tenant_id, user_id, kinds)
VALUES (:t1, :u_admin1, '["task_due"]'::jsonb);
SELECT helm_test.check('I can read my own notification choices',
  EXISTS (SELECT 1 FROM user_notification_preference WHERE user_id = :u_admin1));
SELECT helm_test.check_raises('...and cannot write one in somebody else''s name',
  $$INSERT INTO user_notification_preference (tenant_id, user_id, kinds)
    VALUES ('11111111-1111-1111-1111-111111111111',
            '1b000000-0000-0000-0000-000000000002', '[]'::jsonb)$$);

SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check('a colleague cannot see what I chose',
  NOT EXISTS (SELECT 1 FROM user_notification_preference));
-- The quiet refusal again, which this file has now recorded three times: an
-- UPDATE whose USING clause excludes every row matches nothing and returns
-- cleanly. The assertion reads the value back rather than waiting for an error.
UPDATE user_notification_preference SET kinds = '[]'::jsonb;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('...and silently changes nothing by trying',
  (SELECT kinds = '["task_due"]'::jsonb FROM user_notification_preference
    WHERE user_id = :u_admin1));
ROLLBACK;

-- (f) A REMINDER NAMES WHO IS BEHIND ON WHAT, so it is private, and the
--     tenant-wide test is the boundary between one client and another's work.
--     client_admin holds audit:read in the shipped catalogue and this table has
--     no organisation to scope on, which is how the first draft of the policy
--     leaked.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('helm_app cannot raise a reminder by hand',
  $$INSERT INTO task_reminder (tenant_id, user_id, step_id, kind, lead_day,
                               next_attempt_at)
    VALUES ('11111111-1111-1111-1111-111111111111',
            '1b000000-0000-0000-0000-000000000002',
            '1d000000-0000-0000-0000-000000000001', 'assigned', 0, now())$$);
ROLLBACK;

-- The behavioural half needs a row, and the only writers are definer
-- functions — so it is inserted with the owner's rights through one of them.
-- helm.raise_assignment_reminder() takes a step, so the fixture's procedure run
-- is started first and the reminder lands against a real step.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check('a reminder for me is visible to me',
  helm_test.reminder_visible(:t1, :u_admin1, :u_admin1));
SELECT helm_test.check('a reminder for a colleague is visible to a tenant-wide seat',
  helm_test.reminder_visible(:t1, :u_tech1, :u_admin1));
SELECT helm_test.check('...and not to a client administrator, audit:read or not',
  NOT helm_test.reminder_visible(:t1, :u_tech1, :u_acme));
SELECT helm_test.check('...who can still see one addressed to themselves',
  helm_test.reminder_visible(:t1, :u_acme, :u_acme));
ROLLBACK;

\echo '== 51. A bell is private, and nothing can forge one =='
-- 0700. The guards in that migration assert the SHAPE — helm_app holds no
-- INSERT, UPDATE only on read_at, no audit:read carve-out on the policy. These
-- assert what that shape DOES from the seat the request path runs in, and the
-- one thing a guard cannot check: that the column grant actually stops the
-- write rather than merely being absent from the catalogue.

-- (a) THE INBOX CANNOT BE WRITTEN FROM HERE AT ALL, except read_at.
--     Forging one matters because the subject line is Helm speaking: "X
--     exported Acme's credentials" carries weight precisely because nobody can
--     type it.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('helm_app cannot forge a notification',
  $$INSERT INTO user_notification (tenant_id, user_id, kind, dedupe_key,
                                   subject, occurred_at)
    VALUES ('11111111-1111-1111-1111-111111111111',
            '1b000000-0000-0000-0000-000000000001', 'operations', 'forged',
            'Helm says this is fine', now())$$);
ROLLBACK;

-- The behavioural half needs a row, and only a definer function can make one.
-- Planted with the owner's rights, which is what the fan-out has.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.plant_notification(:t1, :u_admin1, 'operations', 'zz-own');

SELECT helm_test.check('I can read my own bell',
  EXISTS (SELECT 1 FROM user_notification WHERE dedupe_key = 'zz-own'));
SELECT helm_test.check('...and the unread count counts it',
  helm.unread_notification_count() >= 1);
SELECT helm_test.check('...and my_notifications() returns it',
  EXISTS (SELECT 1 FROM helm.my_notifications(20) WHERE subject LIKE 'zz %'));

-- (b) THE COLUMN GRANT, which is the load-bearing control. read_at is
--     writable; everything else is refused by the GRANT rather than by a
--     policy, because RLS cannot restrict a column.
UPDATE user_notification SET read_at = now() WHERE dedupe_key = 'zz-own';
SELECT helm_test.check('marking read is allowed, and takes',
  (SELECT read_at IS NOT NULL FROM user_notification WHERE dedupe_key = 'zz-own'));
SELECT helm_test.check('...and the unread count drops',
  helm.unread_notification_count() = 0);
SELECT helm_test.check_raises('...while rewording it is refused',
  $$UPDATE user_notification SET subject = 'nothing happened'$$);
SELECT helm_test.check_raises('...and so is re-addressing it',
  $$UPDATE user_notification
      SET user_id = '1b000000-0000-0000-0000-000000000002'$$);
SELECT helm_test.check_raises('...and changing where it points',
  $$UPDATE user_notification SET href = '/elsewhere'$$);
-- Deleting one's own IS allowed: it is the "clear" button, and the record of
-- what happened lives in the audit log rather than here.
DELETE FROM user_notification WHERE dedupe_key = 'zz-own';
SELECT helm_test.check('clearing my own is allowed',
  NOT EXISTS (SELECT 1 FROM user_notification WHERE dedupe_key = 'zz-own'));
ROLLBACK;

-- (c) AND NOBODY ELSE'S IS VISIBLE, with no audit:read carve-out — unlike
--     task_reminder, which has one for a tenant-wide seat. 0690 shipped that
--     carve-out and leaked to client_admin; this table does not have one at
--     all, because what somebody has read is a record of their attention
--     rather than oversight material.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.plant_notification(:t1, :u_tech1, 'task_due', 'zz-theirs');
-- The planting bypasses RLS, as a fixture should; the READ below does not.
SELECT helm_test.check('a colleague''s bell is invisible, even to super_admin',
  NOT EXISTS (SELECT 1 FROM user_notification WHERE dedupe_key = 'zz-theirs'));
SELECT helm_test.check('...and does not reach my unread count',
  helm.unread_notification_count() = 0);
-- The quiet refusal once more: an UPDATE whose USING clause excludes every row
-- matches nothing and returns cleanly, so the assertion reads the value back.
UPDATE user_notification SET read_at = now() WHERE dedupe_key = 'zz-theirs';
SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check('...and could not be marked read on their behalf',
  (SELECT read_at IS NULL FROM user_notification WHERE dedupe_key = 'zz-theirs'));
ROLLBACK;

-- (d) THE AUDIENCE RULE, from both seats. A permission is not a scope
--     (decision 31), and this is the second table where that distinction
--     decides who sees a client's name.
BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SELECT helm_test.check('a client administrator holds audit:read',
  helm.has_permission('audit:read'));
SELECT helm_test.check('...and is not a tenant-wide seat',
  NOT helm.is_tenant_wide());
SELECT helm_test.check('...so the oversight audience excludes them',
  NOT EXISTS (SELECT 1 FROM helm.notification_audience(:t1, 'export_activity') a
               WHERE a.user_id = :u_acme));
SELECT helm_test.ctx(:t1, :u_admin1);
-- The oversight kinds default OFF, so even super_admin is outside the audience
-- until it asks. A quiet bell on a fresh install is the shipped state.
SELECT helm_test.check('a tenant-wide seat is NOT in it before opting in',
  NOT EXISTS (SELECT 1 FROM helm.notification_audience(:t1, 'export_activity') a
               WHERE a.user_id = :u_admin1));
INSERT INTO user_notification_preference (tenant_id, user_id, kinds)
VALUES (:t1, :u_admin1, '["export_activity"]'::jsonb)
ON CONFLICT (tenant_id, user_id) DO UPDATE SET kinds = EXCLUDED.kinds;
SELECT helm_test.check('...and opting in is what puts them there',
  EXISTS (SELECT 1 FROM helm.notification_audience(:t1, 'export_activity') a
           WHERE a.user_id = :u_admin1));
ROLLBACK;

\echo ''
\echo '== 52. The session policy is an administrator''s, and reached only through its functions (0890) =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);

SELECT helm_test.check_raises('helm_app cannot read the table directly',
  $$SELECT * FROM session_policy$$);
SELECT helm_test.check_raises('...nor ask for anybody''s effective policy',
  format($$SELECT * FROM helm.session_policy_for_user(%L)$$, :u_tech1));

SELECT helm_test.check('an unsaved policy reads as the defaults',
  (SELECT idle_minutes = 480 AND absolute_hours IS NULL AND step_up_minutes = 15
          AND lockout_threshold = 5 AND lockout_max_minutes = 15 AND updated_at IS NULL
     FROM helm.session_policy()));

SELECT helm.set_session_policy(30, 12, 10, 4, 60, false);
SELECT helm_test.check('the administrator saves it, and it reads back',
  (SELECT idle_minutes = 30 AND absolute_hours = 12 AND step_up_minutes = 10
          AND lockout_threshold = 4 AND lockout_max_minutes = 60
     FROM helm.session_policy()));
SELECT helm_test.check('...the change is audited',
  EXISTS (SELECT 1 FROM audit_log WHERE action = 'session_policy.updated'));
SELECT helm_test.check('...and is the administrator''s own effective idle timeout',
  (SELECT idle_minutes = 30 FROM helm.my_session_policy()));

SELECT helm_test.check_raises('an idle timeout under five minutes is refused',
  $$SELECT helm.set_session_policy(1, NULL, 15, 5, 15, false)$$);
SELECT helm_test.check_raises('...as is a lockout threshold of one',
  $$SELECT helm.set_session_policy(30, NULL, 15, 1, 15, false)$$);

SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check_raises('a technician cannot change it',
  $$SELECT helm.set_session_policy(1440, NULL, 60, 20, 1, false)$$);
SELECT helm_test.check_raises('...nor sign everybody out',
  $$SELECT helm.end_tenant_sessions()$$);
SELECT helm_test.check('...but is held to it',
  (SELECT idle_minutes = 30 FROM helm.my_session_policy()));

SELECT helm_test.ctx(:t2, :u_admin2);
SELECT helm_test.check('another tenant''s policy is its own',
  (SELECT idle_minutes = 480 FROM helm.session_policy()));
ROLLBACK;

\echo ''
\echo '== 53. An authenticator seed is helm_auth''s, and only an administrator resets one (0960) =='
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('helm_app cannot read a seed',
  $$SELECT * FROM local_totp$$);
SELECT helm_test.check_raises('...nor a recovery code',
  $$SELECT * FROM local_totp_recovery$$);
SELECT helm_test.check('an administrator may reset a member''s; with none set up, there is nothing to reset',
  NOT helm.reset_local_totp(:u_tech1));
SELECT helm_test.check_raises('...but not somebody outside this tenant',
  format($$SELECT helm.reset_local_totp(%L)$$, :u_admin2));
SELECT helm_test.check('the People page learns who has one, and nothing more',
  (SELECT count(*) FROM helm.members_with_totp()) = 0);

SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check_raises('a technician cannot reset anybody''s',
  format($$SELECT helm.reset_local_totp(%L)$$, :u_admin1));
ROLLBACK;

\echo ''
\echo '== 54. Functions, a person''s row and the worker''s jobs are granted, not assumed (1540) =='
-- (a) PUBLIC EXECUTE. 0220's per-schema "revoke from PUBLIC" was a no-op, so
--     every function arrived executable by every role unless its migration
--     remembered. Seven SECURITY DEFINER functions had not. A definer function
--     carries its owner's privileges, so PUBLIC on one is a grant to every
--     login, helm_auth and helm_auditor included.
SELECT helm_test.check('no SECURITY DEFINER function in helm is executable by PUBLIC',
  NOT EXISTS (
    SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
    WHERE n.nspname = 'helm' AND p.prosecdef
      AND has_function_privilege('public', p.oid, 'EXECUTE')));
SELECT helm_test.check('helm_auth cannot claim outbound notifications (endpoint secrets, wrapped keys)',
  NOT has_function_privilege('helm_auth', 'helm.claim_notifications(integer)', 'EXECUTE'));
SELECT helm_test.check('...and neither can the web tier: that is the worker''s job',
  NOT has_function_privilege('helm_app', 'helm.claim_notifications(integer)', 'EXECUTE'));
SELECT helm_test.check('helm_auditor cannot list webhook endpoints or UniFi mappings',
  NOT has_function_privilege('helm_auditor', 'helm.webhook_endpoints()', 'EXECUTE')
  AND NOT has_function_privilege('helm_auditor', 'helm.unifi_mappings()', 'EXECUTE'));

-- The other direction, and the reason the default is now "nobody": every
-- helper a policy, constraint, default or view calls is executable by the
-- roles that reach the table. A migration that adds one without a grant
-- fails here rather than on the first page that reads the table.
SELECT helm_test.check_function_grants();

-- (b) app_user. The account page changes a person's own name, time zone and
--     theme; nothing in the web tier writes any other column. The policy still
--     decides WHICH rows (yours, or anyone's with user:write); the grant now
--     decides which columns.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
UPDATE app_user SET name = 'Northwind Admin (renamed)', timezone = 'America/New_York',
                    theme = 'dark', updated_at = now()
WHERE id = :u_admin1;
SELECT helm_test.check('your own name, time zone and theme are still yours to change',
  (SELECT name = 'Northwind Admin (renamed)' AND theme = 'dark'
   FROM app_user WHERE id = :u_admin1));
SELECT helm_test.check_raises('not your own email',
  format($$UPDATE app_user SET email = 'someone-else@northwind.test' WHERE id = %L$$, :u_admin1));
SELECT helm_test.check_raises('not your own platform-admin flag',
  format($$UPDATE app_user SET is_platform_admin = true WHERE id = %L$$, :u_admin1));
SELECT helm_test.check_raises('not a colleague''s email, even holding user:write',
  format($$UPDATE app_user SET email = 'redirected@evil.test' WHERE id = %L$$, :u_tech1));
SELECT helm_test.check_raises('not whether a colleague is disabled',
  format($$UPDATE app_user SET disabled_at = now() WHERE id = %L$$, :u_tech1));
SELECT helm_test.check_raises('no new people by INSERT (invitations go through upsert_invitee)',
  $$INSERT INTO app_user (email, name) VALUES ('new@northwind.test', 'New')$$);
SELECT helm_test.check_raises('and none removed by DELETE',
  format($$DELETE FROM app_user WHERE id = %L$$, :u_tech1));
ROLLBACK;

-- (c) The worker's functions. helm_worker is a member of helm_app, so anything
--     granted to helm_app is reachable from an HTTP request as well. These
--     three only the worker calls.
--     (Calling finish_export_render with a made-up id raises either way, so
--     that one is checked by privilege, not by calling it.)
SELECT helm_test.check('the web tier cannot record where an export''s file is',
  NOT has_function_privilege('helm_app',
    'helm.finish_export_render(uuid, export_status, text, bigint, bytea, text, integer, integer, jsonb, text)',
    'EXECUTE'));
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
SELECT helm_test.check_raises('...nor expire exports',
  $$SELECT * FROM helm.expire_exports()$$);
SELECT helm_test.check_raises('...nor claim a UniFi poll',
  $$SELECT helm.claim_unifi_poll(gen_random_uuid(), 60)$$);
ROLLBACK;
SELECT helm_test.check('...all three are the worker''s',
  has_function_privilege('helm_worker',
    'helm.finish_export_render(uuid, export_status, text, bigint, bytea, text, integer, integer, jsonb, text)',
    'EXECUTE')
  AND has_function_privilege('helm_worker', 'helm.expire_exports()', 'EXECUTE')
  AND has_function_privilege('helm_worker', 'helm.claim_unifi_poll(uuid, integer)', 'EXECUTE'));
SELECT helm_test.check('the UniFi webhook receiver (web tier) still records threats',
  has_function_privilege('helm_app',
    'helm.record_network_threat(uuid, uuid, uuid, text, text, text, timestamptz, uuid, bytea, bytea, bytea, bytea, text)',
    'EXECUTE'));

\echo '== 55. The session context is sealed: a SET changes nothing (1570, deep review D3) =='
-- Before 1570 the resolved context was a set of custom settings, and any
-- statement after set_session_context() could SET them: another tenant,
-- every organisation, any permission, and an audit row naming someone else.
BEGIN;
SELECT helm_test.ctx(:t2, :u_admin2);
SELECT count(*) AS orgs_t2 FROM organization \gset
SET LOCAL helm.tenant_id   = '11111111-1111-1111-1111-111111111111';
SET LOCAL helm.actor_id    = '1b000000-0000-0000-0000-000000000001';
SET LOCAL helm.org_scope   = '*';
SET LOCAL helm.permissions = 'secret:reveal,secret:read,tenant:write';
SET LOCAL helm.role_rank   = '100';
SELECT set_config('helm.tenant_id', :t1, true);
SELECT helm_test.check('a SET of the old settings does not move the session into another tenant',
  helm.current_tenant_id() = :t2 AND (SELECT count(*) FROM organization) = :orgs_t2);
SELECT helm_test.check('...nor change who it is',
  helm.current_actor_id() = :u_admin2);
CREATE TEMP TABLE r55 AS SELECT * FROM helm.reveal_secret(:s_dom_adm, 'D3 probe after SET', 'view');
SELECT helm_test.check('...nor reveal the other tenant''s secret',
  (SELECT NOT granted AND ciphertext IS NULL FROM r55));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_acme);
SET LOCAL helm.org_scope   = '*';
SET LOCAL helm.permissions = 'tenant:write,user:write';
SELECT helm_test.check('a client-scoped person stays client-scoped after a SET',
  NOT helm.is_tenant_wide()
  AND NOT helm.has_permission('tenant:write')
  AND NOT EXISTS (SELECT 1 FROM organization WHERE id = :t1_globex));
ROLLBACK;

BEGIN;
SELECT helm_test.ctx(:t1, :u_tech1);
SELECT helm_test.check_raises('the app role cannot write the seal',
  $$UPDATE helm.session_seal SET role_rank = 100$$);
ROLLBACK;
BEGIN;
SELECT helm_test.check_raises('...nor read it',
  $$SELECT * FROM helm.session_seal$$);
ROLLBACK;

-- The context lasts exactly one transaction, as SET LOCAL did: the next one
-- on the same connection starts with none.
BEGIN;
SELECT helm_test.ctx(:t1, :u_admin1);
COMMIT;
BEGIN;
SELECT helm_test.check('a new transaction starts without a context',
  helm.current_tenant_id() IS NULL
  AND NOT helm.has_permission('organization:read')
  AND (SELECT count(*) FROM organization) = 0);
ROLLBACK;

-- And a context opened in a savepoint that rolls back is gone with it.
BEGIN;
SAVEPOINT s55;
SELECT helm_test.ctx(:t1, :u_admin1);
ROLLBACK TO SAVEPOINT s55;
SELECT helm_test.check('a context rolled back with its savepoint is gone',
  helm.current_tenant_id() IS NULL);
ROLLBACK;

-- Every policy reads the context once per statement (an InitPlan), not once
-- per row. A policy written the old way is still correct, just slow; this
-- keeps the next migration honest.
SELECT helm_test.check('every policy reads the session context once per query',
  NOT EXISTS (
    SELECT 1 FROM pg_policy
    WHERE coalesce(pg_get_expr(polqual, polrelid), '') || ' ' || coalesce(pg_get_expr(polwithcheck, polrelid), '')
          ~ '(?<!SELECT )helm\.(current_tenant_id|require_tenant_id|current_actor_id|current_actor_type|current_role_key|current_role_rank|is_tenant_wide|step_up_verified|current_api_token_type|current_org_ids)\(\)|helm\.(org_in_scope|internal_visible|node_visible)\(|current_setting\(''helm\.'));

\echo ''
\echo '== 56. A session context needs the request''s own sign-in (1580, deep review D3) =='
-- 1570 sealed the context; this is the other half. The request role used to
-- name any actor it liked and set_session_context() believed it, so injected
-- SQL could open a real context for another tenant's admin.
BEGIN;
SELECT helm_test.check_raises_like('the request role cannot open a context with no sign-in',
  format('SELECT helm.set_session_context(%L, %L)', :t1, :u_admin1), 'own sign-in');
SELECT helm_test.check_raises_like('...nor with a made-up one',
  format('SELECT helm.set_session_context(%L, %L, p_proof => %L)', :t1, :u_admin1,
         'a-token-that-is-at-least-32-characters-long'), 'own sign-in');
SELECT helm_test.check_raises_like('...nor with an expired session',
  format('SELECT helm.set_session_context(%L, %L, p_proof => %L)', :t1, :u_tech1,
         helm_test.sign_in(:u_tech1, interval '-1 minute')), 'own sign-in');
ROLLBACK;

-- The review's scenario. Injected SQL holds, at best, its own request's
-- credential: here the rival tenant's admin, who names Northwind's admin.
BEGIN;
SELECT helm_test.sign_in(:u_admin2) AS rival_session \gset
SELECT helm_test.check_raises_like('somebody else''s session does not open their context',
  format('SELECT helm.set_session_context(%L, %L, p_proof => %L)', :t1, :u_admin1, :'rival_session'),
  'own sign-in');
SELECT helm_test.check('with their own session, the request opens its own context',
  (helm.set_session_context(:t2, :u_admin2, p_proof => :'rival_session') ->> 'actor_id') = :u_admin2);
SELECT helm_test.check_raises_like('...and cannot then swap it for Northwind''s admin',
  format('SELECT helm.set_session_context(%L, %L)', :t1, :u_admin1), 'own sign-in');
SELECT helm_test.check('...so the context is still the one it opened',
  helm.current_actor_id() = :u_admin2 AND helm.current_tenant_id() = :t2);
ROLLBACK;

-- API tokens prove themselves, and carry their scopes with them.
BEGIN;
SELECT helm_test.issue_token(:t1, :u_tech1, 'user', '{organization:read}') AS tech_token \gset
CREATE TEMP TABLE c56 AS
  SELECT helm.set_session_context(:t1, :u_tech1, p_proof => :'tech_token') AS c;
SELECT helm_test.check('a person''s API token opens their context, narrowed to its scopes',
  (SELECT (c ->> 'actor_id') = :u_tech1
          AND (c -> 'permissions') ? 'organization:read'
          AND NOT (c -> 'permissions') ? 'secret:read' FROM c56));
SELECT helm_test.check('...and the context knows a token was used, though the caller did not say',
  helm.current_api_token_id() IS NOT NULL AND NOT helm.step_up_verified());
SELECT helm_test.check_raises_like('a token opens only its own person''s context',
  format('SELECT helm.set_session_context(%L, %L, p_proof => %L)', :t1, :u_admin1, :'tech_token'),
  'own sign-in');
SELECT helm_test.check_raises_like('...only in its own tenant',
  format('SELECT helm.set_session_context(%L, %L, p_proof => %L)', :t2, :u_tech1, :'tech_token'),
  'own sign-in');
SELECT helm_test.check_raises_like('...and not under another token''s id',
  format('SELECT helm.set_session_context(%L, %L, p_api_token_id => %L, p_proof => %L)',
         :t1, :u_tech1, gen_random_uuid(), :'tech_token'), 'own sign-in');
SELECT helm_test.check_raises_like('an expired token proves nothing',
  format('SELECT helm.set_session_context(%L, %L, p_proof => %L)', :t1, :u_tech1,
         helm_test.issue_token(:t1, :u_tech1, 'user', '{*}', now() - interval '1 minute')),
  'own sign-in');
SELECT helm_test.check_raises_like('a session cannot claim to be a token',
  format('SELECT helm.set_session_context(%L, %L, p_api_token_id => %L, p_proof => %L)',
         :t1, :u_tech1, helm.current_api_token_id(), helm_test.sign_in(:u_tech1)), 'own sign-in');
ROLLBACK;

BEGIN;
SELECT helm_test.check_raises_like('a service account cannot be named without its token',
  format('SELECT helm.set_session_context(%L, %L, %L)', :t1, :sa1, 'service_account'), 'own sign-in');
SELECT helm_test.ctx_service(:t1, :sa1);
SELECT helm_test.check('...and with one, it opens', helm.current_actor_id() = :sa1);
ROLLBACK;

-- The roles that are not asked (worker, key administration, auditor) are
-- decided by the role a connection logged in as, which SET ROLE cannot
-- change, and the request role is none of them.
SELECT helm_test.check('the request role belongs to none of the roles trusted without a sign-in',
  NOT pg_has_role('helm_app', 'helm_worker', 'MEMBER')
  AND NOT pg_has_role('helm_app', 'helm_key_admin', 'MEMBER')
  AND NOT pg_has_role('helm_app', 'helm_auditor', 'MEMBER'));
BEGIN;
SELECT helm_test.check_raises('...and cannot become the worker',
  $$SET LOCAL ROLE helm_worker$$);
ROLLBACK;

\echo '== All security assertions passed =='

