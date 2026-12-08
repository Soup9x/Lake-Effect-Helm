/**
 * A SentinelOne agent, as Helm records it.
 *
 * Pure, so every rule is a unit test rather than a sync run: which type an
 * agent becomes, how its memory (megabytes) becomes gigabytes, which address
 * is primary, what the "From SentinelOne" card shows.
 */
import { createHash } from 'node:crypto';
import type { DEVICE_TYPES } from '@/lib/assets/detail-fields';
import { PLACEHOLDER_SERIAL, primaryIpFor, primaryMacFor } from '@/lib/ninja/devices';
import type { SentinelOneAgent, SentinelOneThreat } from './client';

export type DeviceType = (typeof DEVICE_TYPES)[number];

export interface MappedAgent {
  externalId: string;
  siteId: string | null;
  /** Used once, when the configuration is created. Never updated after. */
  name: string;
  /** Likewise: a person may reclassify a machine, and a sync must not undo it. */
  deviceType: DeviceType;
  /** Device columns SentinelOne reported. Absent means "not reported", never "clear it". */
  values: Record<string, string | number>;
  /** Of `values` without the last-active time, so an unchanged machine costs no writes. */
  sha256: Buffer;
}

function text(value: unknown, max = 500): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed === '' ? null : trimmed.slice(0, max);
}

function count(value: unknown): number | null {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
}

const bool = (value: unknown): boolean | null => (typeof value === 'boolean' ? value : null);

/** An ISO time, or null for anything else (and for the epoch, which means "never"). */
export function s1Time(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T/.test(value.trim())) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) || ms <= 0 ? null : new Date(ms).toISOString();
}

/** totalMemory is in megabytes: 16384 → 16. */
export function memoryGbFromMb(value: unknown): number | null {
  const mb = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN;
  if (!Number.isFinite(mb) || mb <= 0) return null;
  const gb = Math.round((mb / 1024) * 100) / 100;
  return gb > 0 && gb < 1_000_000 ? gb : null;
}

/**
 * modelName is often "Maker - Model" ("Dell Inc. - Latitude 5420"). Only that
 * shape gives a maker; anything else is a model alone.
 */
export function splitModel(value: unknown): { maker: string | null; model: string | null } {
  const raw = text(value, 300);
  if (!raw) return { maker: null, model: null };
  const at = raw.indexOf(' - ');
  if (at > 0) return { maker: raw.slice(0, at).trim() || null, model: raw.slice(at + 3).trim() || null };
  return { maker: null, model: raw };
}

/** Makers whose name says the machine is a guest, whatever runs in it. */
const VIRTUAL = /vmware|qemu|xen|innotek|virtualbox|parallels|proxmox|nutanix|bochs|amazon ec2|google compute|microsoft corporation - virtual machine|hyper-v|kvm/i;

/**
 * SentinelOne's machineType says desktop, laptop, server or kubernetes node.
 * A virtual maker wins over all of it. It is only the starting point: a person
 * retypes a machine and the sync never undoes it.
 */
export function deviceTypeFor(agent: Pick<SentinelOneAgent, 'machineType' | 'modelName' | 'osName'>): DeviceType {
  if (VIRTUAL.test(agent.modelName ?? '')) return 'virtual_machine';
  const type = (agent.machineType ?? '').toLowerCase();
  if (type === 'server' || type.includes('kubernetes')) return 'server';
  if (type === 'laptop') return 'laptop';
  if (/server/i.test(agent.osName ?? '')) return 'server';
  return 'workstation';
}

export function serialFor(agent: Pick<SentinelOneAgent, 'serialNumber'>): string | null {
  const value = text(agent.serialNumber, 200);
  return value && !PLACEHOLDER_SERIAL.test(value) ? value : null;
}

export function mapAgent(agent: SentinelOneAgent): MappedAgent {
  const values: Record<string, string | number> = {};
  const put = (key: string, value: string | number | null) => {
    if (value !== null) values[key] = value;
  };
  const interfaces = Array.isArray(agent.networkInterfaces) ? agent.networkInterfaces : [];

  put('hostname', text(agent.computerName, 253));
  put('operating_system', text(agent.osName, 200));
  put('os_version', text(agent.osRevision, 100));
  put('manufacturer', splitModel(agent.modelName).maker);
  put('serial_number', serialFor(agent));
  put('cpu', text(agent.cpuId, 200));
  put('memory_gb', memoryGbFromMb(agent.totalMemory));
  // The address it reached the console from, else the first usable one it has.
  put('primary_ip', primaryIpFor([agent.lastIpToMgmt, ...interfaces.flatMap((i) => i?.inet ?? [])]));
  put('primary_mac', primaryMacFor(interfaces.map((i) => i?.physical)));

  // The hash leaves the last-active time out, so it is computed before adding it.
  const sha256 = createHash('sha256')
    .update(JSON.stringify(Object.keys(values).sort().map((k) => [k, values[k]])))
    .digest();

  put('last_seen_at', s1Time(agent.lastActiveDate));

  return {
    externalId: String(agent.id),
    siteId: text(agent.siteId, 100),
    name: text(agent.computerName, 200) ?? `SentinelOne agent ${agent.id}`,
    deviceType: deviceTypeFor(agent),
    values,
    sha256,
  };
}

/**
 * What SentinelOne says about a machine beyond the device's own columns,
 * shown on it as a read-only "From SentinelOne" card and rewritten every run.
 * Every field is optional, so the card can tell "no" from "not known".
 */
export interface SentinelOneProfile {
  /** For the link back to the console. */
  agentId?: string;
  siteName?: string;
  accountName?: string;
  groupName?: string;
  agentVersion?: string;
  agentUpToDate?: boolean;
  /** Whether the agent is talking to the console now. */
  online?: boolean;
  lastActiveAt?: string;
  /** When this agent was installed: how a reinstall is told apart (1500). */
  registeredAt?: string;
  /**
   * The Helm client the agent's SentinelOne site maps to, written by the sync
   * (1500). Differs from the device's own client when the site was mapped
   * elsewhere after the device was made, which the device page points out.
   */
  helmClientId?: string;
  /**
   * Set by helm.mark_agent_retired() when the console reports the agent
   * decommissioned or uninstalled (1500). Never written by mapProfile.
   */
  retiredAt?: string;
  infected?: boolean;
  activeThreats?: number;
  /** connected, disconnected (isolated by SentinelOne), connecting, disconnecting. */
  networkStatus?: string;
  /** protect or detect. */
  mitigationMode?: string;
  /** na, disabled_by_user, auto_fully_disabled… "na" (enabled) is left out. */
  operationalState?: string;
  rebootRequired?: boolean;
  pendingUninstall?: boolean;
  userActionsNeeded?: string[];
  lastLoggedInUser?: string;
  machineType?: string;
  model?: string;
  domain?: string;
  publicIp?: string;
  scanStatus?: string;
  lastScanAt?: string;
  /** up_to_date, patch_required, not_applicable. */
  appsVulnerabilityStatus?: string;
  firewallEnabled?: boolean;
  diskEncrypted?: boolean;
  osArch?: string;
  /**
   * The machine's network cards: name, IPv4 addresses, MAC and default
   * gateway. What the site network sketch (src/lib/network-sketch) is built
   * from. At most 8, IPv4 only, loopback and link-local left out.
   */
  interfaces?: ProfileInterface[];
}

export interface ProfileInterface {
  name?: string;
  ips: string[];
  mac?: string;
  gateway?: string;
  gatewayMac?: string;
}

const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** A dotted IPv4 address that is not loopback, link-local or unset, else null. */
export function usableIpv4(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const ip = value.trim().replace(/\/\d{1,2}$/, '');
  const m = IPV4.exec(ip);
  if (!m || m.slice(1).some((o) => Number(o) > 255)) return null;
  if (ip.startsWith('127.') || ip.startsWith('169.254.') || ip === '0.0.0.0' || ip === '255.255.255.255') return null;
  return m.slice(1).map(Number).join('.');
}

export function mapInterfaces(raw: unknown): ProfileInterface[] {
  if (!Array.isArray(raw)) return [];
  const out: ProfileInterface[] = [];
  for (const i of raw) {
    if (!i || typeof i !== 'object') continue;
    const r = i as Record<string, unknown>;
    const ips = (Array.isArray(r.inet) ? r.inet : [])
      .map(usableIpv4)
      .filter((a): a is string => a !== null)
      .slice(0, 8);
    if (ips.length === 0) continue;
    const entry: ProfileInterface = { ips };
    const name = text(r.name, 100);
    if (name) entry.name = name;
    const mac = primaryMacFor([r.physical]);
    if (mac) entry.mac = mac;
    const gateway = usableIpv4(r.gatewayIp);
    if (gateway) entry.gateway = gateway;
    const gatewayMac = primaryMacFor([r.gatewayMacAddress]);
    if (gatewayMac) entry.gatewayMac = gatewayMac;
    out.push(entry);
    if (out.length === 8) break;
  }
  return out;
}

export function mapProfile(agent: SentinelOneAgent): SentinelOneProfile {
  const profile: SentinelOneProfile = {};
  const set = <K extends keyof SentinelOneProfile>(key: K, value: SentinelOneProfile[K] | null | undefined) => {
    if (value !== null && value !== undefined) profile[key] = value;
  };

  set('agentId', text(agent.id, 100));
  set('siteName', text(agent.siteName, 200));
  set('accountName', text(agent.accountName, 200));
  set('groupName', text(agent.groupName, 200));
  set('agentVersion', text(agent.agentVersion, 40));
  set('agentUpToDate', bool(agent.isUpToDate));
  set('online', bool(agent.isActive));
  set('lastActiveAt', s1Time(agent.lastActiveDate));
  set('registeredAt', s1Time(agent.registeredAt));
  set('infected', bool(agent.infected));
  set('activeThreats', count(agent.activeThreats));
  set('networkStatus', text(agent.networkStatus, 30)?.toLowerCase());
  set('mitigationMode', text(agent.mitigationMode, 30)?.toLowerCase());
  const state = text(agent.operationalState, 40)?.toLowerCase();
  if (state && state !== 'na') profile.operationalState = state;
  set('rebootRequired', bool(agent.threatRebootRequired));
  if (agent.isPendingUninstall === true) profile.pendingUninstall = true;
  const actions = Array.isArray(agent.userActionsNeeded)
    ? agent.userActionsNeeded.map((a) => text(a, 60)).filter((a): a is string => a !== null).slice(0, 10)
    : [];
  if (actions.length > 0) profile.userActionsNeeded = actions;
  set('lastLoggedInUser', text(agent.lastLoggedInUserName, 200));
  set('machineType', text(agent.machineType, 40));
  set('model', text(agent.modelName, 300));
  set('domain', text(agent.domain, 200));
  set('publicIp', primaryIpFor([agent.externalIp]));
  set('scanStatus', text(agent.scanStatus, 30)?.toLowerCase());
  set('lastScanAt', s1Time(agent.lastSuccessfulScanDate));
  set('appsVulnerabilityStatus', text(agent.appsVulnerabilityStatus, 40)?.toLowerCase());
  set('firewallEnabled', bool(agent.firewallEnabled));
  set('diskEncrypted', bool(agent.encryptedApplications));
  set('osArch', text(agent.osArch, 40));
  const interfaces = mapInterfaces(agent.networkInterfaces);
  if (interfaces.length > 0) profile.interfaces = interfaces;

  return profile;
}

/** Agents SentinelOne no longer protects: not imported, and not counted as seen machines. */
export function isRetired(agent: Pick<SentinelOneAgent, 'isDecommissioned' | 'isUninstalled'>): boolean {
  return agent.isDecommissioned === true || agent.isUninstalled === true;
}

/** A threat, flattened for helm.record_sentinelone_threats() (1360). */
export interface ThreatRecord {
  id: string;
  siteId: string | null;
  agentId: string | null;
  computerName: string | null;
  threatName: string | null;
  classification: string | null;
  confidenceLevel: string | null;
  mitigationStatus: string | null;
  incidentStatus: string | null;
  analystVerdict: string | null;
  filePath: string | null;
  identifiedAt: string | null;
}

export function mapThreat(threat: SentinelOneThreat): ThreatRecord {
  const info = threat.threatInfo ?? {};
  const agent = threat.agentRealtimeInfo ?? {};
  return {
    id: String(threat.id),
    siteId: text(agent.siteId, 100) ?? text(threat.agentDetectionInfo?.siteId, 100),
    agentId: text(agent.agentId, 100),
    computerName: text(agent.agentComputerName, 253),
    threatName: text(info.threatName, 300),
    classification: text(info.classification, 60),
    confidenceLevel: text(info.confidenceLevel, 30)?.toLowerCase() ?? null,
    mitigationStatus: text(info.mitigationStatus, 40)?.toLowerCase() ?? null,
    incidentStatus: text(info.incidentStatus, 30)?.toLowerCase() ?? null,
    analystVerdict: text(info.analystVerdict, 30)?.toLowerCase() ?? null,
    filePath: text(info.filePath, 1000),
    identifiedAt: s1Time(info.identifiedAt) ?? s1Time(info.createdAt),
  };
}
