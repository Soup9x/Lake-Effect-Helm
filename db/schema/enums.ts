/**
 * Enum types.
 *
 * These mirror the `CREATE TYPE ... AS ENUM` statements in db/sql. `pnpm
 * db:drift` compares the two; a mismatch here is a type lie, not a cosmetic
 * difference — Drizzle will happily let you write a value the database rejects.
 */
import { pgEnum } from 'drizzle-orm/pg-core';

export const tenantStatus = pgEnum('tenant_status', ['active', 'suspended', 'archived']);

export const organizationStatus = pgEnum('organization_status', [
  'prospect', 'onboarding', 'active', 'co_managed', 'offboarding', 'former',
]);

/**
 * What an organisation IS to the MSP, as distinct from where it is in its
 * lifecycle — see 0600. 'prospect' appears here and in organizationStatus on
 * purpose: relationship 'prospect' with status 'former' is a prospect that
 * went cold, and no single column can say that.
 */
export const organizationRelationship = pgEnum('organization_relationship', [
  'client', 'prospect', 'vendor', 'competitor', 'internal', 'other',
]);

export const actorType = pgEnum('actor_type', ['user', 'service_account', 'system', 'integration']);

export const membershipStatus = pgEnum('membership_status', ['invited', 'active', 'suspended', 'revoked']);

export const apiTokenType = pgEnum('api_token_type', ['service_account', 'user_pat', 'browser_extension']);

export const dataKeyStatus = pgEnum('data_key_status', ['pending', 'active', 'retiring', 'retired', 'destroyed']);

export const secretKind = pgEnum('secret_kind', [
  'password', 'api_key', 'private_key', 'certificate', 'totp_seed',
  'connection_string', 'ssh_key', 'recovery_code', 'license_key', 'generic',
]);

export const secretSensitivity = pgEnum('secret_sensitivity', ['standard', 'elevated', 'critical']);

export const nodeType = pgEnum('node_type', [
  'device', 'network', 'ip_address', 'domain', 'ssl_certificate',
  'application', 'directory_service', 'contract', 'license',
  'isp_circuit', 'credential', 'sop', 'flexible_asset', 'vendor',
]);

export const nodeStatus = pgEnum('node_status', ['planned', 'active', 'maintenance', 'retired', 'decommissioned']);

export const linkRelation = pgEnum('link_relation', [
  'depends_on', 'supports',
  'hosted_on', 'hosts',
  'connects_to',
  'member_of', 'contains',
  'secures', 'secured_by',
  'resolves_to', 'resolved_by',
  'authenticates_to', 'authenticates',
  'backs_up', 'backed_up_by',
  'licenses', 'licensed_by',
  'documents', 'documented_by',
  'replaces', 'replaced_by',
  'related_to',
]);

export const linkOrigin = pgEnum('link_origin', ['manual', 'intrinsic', 'discovered', 'imported']);

export const deviceType = pgEnum('device_type', [
  'server', 'workstation', 'laptop', 'virtual_machine', 'hypervisor',
  'firewall', 'router', 'switch', 'access_point', 'nas', 'san',
  'printer', 'ups', 'camera', 'phone_system', 'iot', 'other',
]);

export const networkKind = pgEnum('network_kind', ['vlan', 'subnet', 'wan', 'vpn', 'wifi', 'management']);

export const ipAssignment = pgEnum('ip_assignment', ['static', 'dhcp', 'dhcp_reservation', 'virtual', 'floating']);

export const directoryKind = pgEnum('directory_kind', [
  'active_directory', 'entra_id', 'hybrid', 'ldap', 'google_workspace', 'okta',
]);

export const certificateIssuance = pgEnum('certificate_issuance', ['public_ca', 'internal_ca', 'self_signed', 'acme']);

export const credentialType = pgEnum('credential_type', [
  'local_admin', 'domain_admin', 'service_account', 'standard_user',
  'api', 'database', 'wifi', 'vpn', 'root', 'recovery', 'shared_mailbox', 'other',
]);

export const domainMatchType = pgEnum('domain_match_type', ['exact_host', 'registrable_domain', 'subdomain_of']);

export const schemaVersionStatus = pgEnum('schema_version_status', ['draft', 'published', 'deprecated']);

export const sopStepKind = pgEnum('sop_step_kind', [
  'manual', 'verification', 'command', 'link', 'approval', 'decision',
]);

export const sopRunStatus = pgEnum('sop_run_status', [
  'not_started', 'in_progress', 'blocked', 'completed', 'abandoned',
]);

export const sopStepStatus = pgEnum('sop_step_status', [
  'pending', 'in_progress', 'done', 'skipped', 'blocked', 'failed', 'not_applicable',
]);

export const expirationKind = pgEnum('expiration_kind', [
  'ssl_certificate', 'domain_registration', 'device_warranty', 'device_eol',
  'license', 'contract', 'isp_contract', 'credential_rotation',
  'api_token', 'sop_review', 'data_key_rotation',
]);

export const alertSeverity = pgEnum('alert_severity', ['info', 'notice', 'warning', 'critical', 'expired']);

export const integrationProvider = pgEnum('integration_provider', [
  'ninja_one', 'n_able_ncentral', 'n_able_rmm', 'datto_rmm',
  'connectwise_manage', 'connectwise_automate', 'halo_psa', 'autotask',
  'microsoft_graph', 'custom', 'proxmox', 'action1', 'sentinelone', 'netbox',
]);

export const integrationStatus = pgEnum('integration_status', ['configured', 'active', 'degraded', 'error', 'disabled']);

export const syncDirection = pgEnum('sync_direction', ['inbound', 'outbound', 'bidirectional']);

export const syncRunStatus = pgEnum('sync_run_status', ['queued', 'running', 'success', 'partial', 'failed', 'cancelled']);

export const webhookDeliveryStatus = pgEnum('webhook_delivery_status', ['pending', 'delivered', 'failed', 'dead']);

// The payload shape a destination wants (0420). Slack and the legacy Teams
// connector accept a bare `text`; Discord refuses one with a 400, which is why
// this is a column rather than an assumption.
export const webhookFormat = pgEnum('webhook_format', ['generic', 'slack', 'discord', 'teams']);

export const attachmentScanStatus = pgEnum('attachment_scan_status', ['pending', 'clean', 'infected', 'failed', 'skipped']);

export const exportKind = pgEnum('export_kind', [
  'client_offboarding', 'compliance_audit', 'disaster_recovery', 'asset_inventory', 'ad_hoc',
]);

export const exportStatus = pgEnum('export_status', ['queued', 'running', 'completed', 'failed', 'expired', 'revoked']);

export const auditOutcome = pgEnum('audit_outcome', ['success', 'denied', 'error']);

// 'oidc' was added by 0405, in a file of its own: a new enum value cannot be
// used in the transaction that adds it, and db/migrate.ts runs one per file.
export const authMethod = pgEnum('auth_method', ['sso', 'password', 'radius', 'oidc']);

// UniFi Network inventory (0430). A controller-managed device or a client seen
// on the network; and the lifecycle a technician sets on it by hand.
/**
 * The outcome of an outbound RDAP or TLS probe (0670).
 *
 * 'unsupported' is its own answer and not a failure: a TLD that publishes no
 * expiry event never will, and showing that in red beside a real outage trains
 * people to ignore both.
 */
export const externalCheckStatus = pgEnum('external_check_status', ['ok', 'failed', 'unsupported']);
export const networkAssetType = pgEnum('network_asset_type', ['unifi_device', 'client_device']);
export const networkAssetStatus = pgEnum('network_asset_status', ['active', 'maintenance', 'decommissioned']);

// Site topology (0570). Which icon to draw a box with. The companion
// `topology_source` enum was dropped by 0580 along with the UniFi seeding it
// described — every node is drawn by a person now.
export const topologyDeviceType = pgEnum('topology_device_type', [
  'switch', 'router', 'firewall', 'server', 'access_point', 'generic',
]);

/** 0690 — the mail relay's transport security. */
export const smtpSecurity = pgEnum('smtp_security', ['starttls', 'tls', 'plaintext']);
/** 1010 — how mail leaves: the relay, or the MSP's own Microsoft 365. */
export const emailDelivery = pgEnum('email_delivery', ['smtp', 'microsoft_graph']);

/**
 * 0690 — how a notification destination is reached.
 *
 * Email is a transport on the destinations that already exist rather than a
 * second system; see §1 of docs/architecture/10-notifications.md.
 */
export const notificationTransport = pgEnum('notification_transport', ['webhook', 'email']);

/** 0690 — why somebody is being reminded about a checklist step. */
export const taskReminderKind = pgEnum('task_reminder_kind', ['assigned', 'due']);
