/**
 * Device lifecycle: is the OS still supported, is the hardware old, is the
 * warranty running out. Pure functions over what Helm already stores about a
 * device, so the page, the dashboard widget, the client card and the CSV
 * all give the same answer.
 *
 * Inputs are whatever the integrations wrote into device.operating_system and
 * device.os_version, which differ by source:
 *
 *   SentinelOne   "Windows 11 Pro" + "22631"          (build only)
 *   Action1       "Windows 11" + "24H2"
 *   NinjaOne      "Windows 10 Pro Edition" + "22H2 (19045)"
 *   Proxmox       "Proxmox VE" + "8.2.4", or a guest's "Ubuntu 22.04.4 LTS"
 *   by hand       anything at all
 *
 * so the two are read together as one string and every rule looks for the
 * version in either place. Anything the rules do not recognise is reported as
 * "not recognised", never as supported: a wrong "fine" is the expensive error.
 */
import {
  DEBIAN, HARDWARE, MACOS, PROXMOX, UBUNTU, WINDOWS_10, WINDOWS_10_BUILDS, WINDOWS_10_LTSC,
  WINDOWS_11, WINDOWS_11_BUILDS, WINDOWS_LEGACY, WINDOWS_SERVER, WINDOWS_SERVER_BUILDS,
  type EolEntry,
} from './eol-table';

export type OsStatus = 'eol' | 'soon' | 'ok' | 'unknown' | 'none';

export interface OsVerdict {
  status: OsStatus;
  /** "Windows 11 23H2 (Home/Pro)", or the raw text when not recognised. */
  label: string;
  /** Last day of security updates, YYYY-MM-DD; null when not known. */
  endsOn: string | null;
  estimated: boolean;
  note: string | null;
  /** Windows 10 (not LTSC): the one that raises "can it take Windows 11?". */
  isWindows10: boolean;
}

const DAY = 86_400_000;

/** Whole days from `today` to `date` (negative when past). Both YYYY-MM-DD or Date. */
export function daysUntil(date: string | Date, today: Date): number {
  const target = typeof date === 'string' ? Date.parse(`${date}T00:00:00Z`) : Date.UTC(
    date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  const base = Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), today.getUTCDate());
  return Math.round((target - base) / DAY);
}

function statusFor(endsOn: string, today: Date): OsStatus {
  const days = daysUntil(endsOn, today);
  if (days < 0) return 'eol';
  if (days <= HARDWARE.soonDays) return 'soon';
  return 'ok';
}

function verdict(entry: EolEntry, today: Date, extra: Partial<OsVerdict> = {}): OsVerdict {
  return {
    status: statusFor(entry.endsOn, today),
    label: entry.label,
    endsOn: entry.endsOn,
    estimated: entry.estimated ?? false,
    note: entry.note ?? null,
    isWindows10: false,
    ...extra,
  };
}

function unknown(label: string, note: string | null = null, extra: Partial<OsVerdict> = {}): OsVerdict {
  return { status: 'unknown', label, endsOn: null, estimated: false, note, isWindows10: false, ...extra };
}

/** A "24H2"-style feature version, if the text holds one. */
function featureVersion(text: string): string | null {
  return /\b(\d{2}H[12])\b/i.exec(text)?.[1]?.toUpperCase() ?? null;
}

/** A Windows build number: "22631", "10.0.26100", "19045.4291". */
function windowsBuild(text: string): string | null {
  return /(?:^|[^\d])(1[4-9]\d{3}|2[0-9]\d{3})(?:\.\d+)?(?![\d])/.exec(text)?.[1] ?? null;
}

const ESU_NOTE =
  'Paid Extended Security Updates (ESU) can cover it a while longer; Helm cannot see whether a machine is enrolled.';

function classifyWindows11(text: string, today: Date): OsVerdict {
  const enterprise = /enterprise|education|\bedu\b/i.test(text);
  const edition = enterprise ? 'Enterprise/Education' : 'Home/Pro';
  const build = windowsBuild(text);
  const version = featureVersion(text) ?? (build ? WINDOWS_11_BUILDS[build] ?? null : null);
  if (!version) {
    return unknown('Windows 11 (version not reported)',
      'Each Windows 11 version has its own end date; the integration did not say which one this is.');
  }
  const dates = WINDOWS_11[version];
  if (!dates) return unknown(`Windows 11 ${version}`, 'A version Helm’s date table does not list yet.');
  return verdict(
    { label: `Windows 11 ${version} (${edition})`, endsOn: enterprise ? dates.enterprise : dates.homePro },
    today,
  );
}

function classifyWindows10(text: string, today: Date): OsVerdict {
  const build = windowsBuild(text);
  if (/\blts[bc]\b|long.?term/i.test(text)) {
    const byYear = /\b(2016|2019|2021)\b/.exec(text)?.[1];
    const key = byYear === '2016' ? '14393' : byYear === '2019' ? '17763' : byYear === '2021' ? '19044' : build;
    const entry = key ? WINDOWS_10_LTSC[key] : undefined;
    if (entry) return verdict(entry, today);
    return unknown('Windows 10 LTSC (release not reported)');
  }
  const enterprise = /enterprise|education|\bedu\b/i.test(text);
  const version = featureVersion(text) ?? (build ? WINDOWS_10_BUILDS[build] ?? null : null);
  const dates = version ? WINDOWS_10[version] : undefined;
  // Every Windows 10 release has ended; an older or unreported one ended
  // sooner still, so the last date of all stands in for it.
  const endsOn = dates ? (enterprise ? dates.enterprise : dates.homePro) : '2025-10-14';
  return verdict(
    { label: version ? `Windows 10 ${version}` : 'Windows 10', endsOn, note: ESU_NOTE },
    today,
    { isWindows10: true },
  );
}

function classifyWindowsServer(text: string, today: Date): OsVerdict {
  for (const { pattern, entry } of WINDOWS_SERVER) {
    if (pattern.test(text)) return verdict(entry, today);
  }
  const build = windowsBuild(text);
  const year = build ? WINDOWS_SERVER_BUILDS[build] : undefined;
  const entry = year ? WINDOWS_SERVER.find((s) => s.pattern.test(year))?.entry : undefined;
  if (entry) return verdict(entry, today);
  return unknown('Windows Server (release not reported)');
}

const MAC_NAMES: Record<string, string> = {
  'high sierra': '10.13', mojave: '10.14', catalina: '10.15', 'big sur': '11', monterey: '12',
  ventura: '13', sonoma: '14', sequoia: '15', tahoe: '26', 'golden gate': '27',
};

function classifyMac(text: string, today: Date): OsVerdict {
  const lower = text.toLowerCase();
  let key: string | null = null;
  for (const [name, version] of Object.entries(MAC_NAMES)) {
    if (lower.includes(name)) key = version;
  }
  if (!key) {
    const m = /\b(10\.1[0-5]|1[1-9]|2[6-9])(?:\.\d+){0,2}\b/.exec(text);
    key = m?.[1] ?? null;
  }
  const entry = key ? MACOS[key] : undefined;
  if (entry) return verdict(entry, today);
  return unknown(key ? `macOS ${key}` : 'macOS (version not reported)');
}

function classifyUbuntu(text: string, today: Date): OsVerdict {
  const version = /\b(\d{2})\.(\d{2})/.exec(text);
  if (!version) return unknown('Ubuntu (version not reported)');
  const key = `${version[1]}.${version[2]}`;
  const entry = UBUNTU[key];
  if (entry) return verdict(entry, today);
  // An interim (non-LTS) release: nine months of support from its month.
  const year = 2000 + Number(version[1]);
  const month = Number(version[2]);
  if (month >= 1 && month <= 12) {
    const end = new Date(Date.UTC(year, month - 1 + 9, 1) - DAY).toISOString().slice(0, 10);
    return verdict({ label: `Ubuntu ${key} (interim release)`, endsOn: end, estimated: true,
      note: 'Interim releases get nine months; move to an LTS release.' }, today);
  }
  return unknown(`Ubuntu ${key}`);
}

function classifyDebian(text: string, today: Date): OsVerdict {
  const names: Record<string, string> = { stretch: '9', buster: '10', bullseye: '11', bookworm: '12', trixie: '13' };
  const lower = text.toLowerCase();
  let key = Object.entries(names).find(([name]) => lower.includes(name))?.[1] ?? null;
  key ??= /debian\D*(\d{1,2})\b/i.exec(text)?.[1] ?? /\b(\d{1,2})(?:\.\d+)?\b/.exec(text)?.[1] ?? null;
  const entry = key ? DEBIAN[key] : undefined;
  return entry ? verdict(entry, today) : unknown(key ? `Debian ${key}` : 'Debian (version not reported)');
}

function classifyProxmox(text: string, today: Date): OsVerdict {
  const major = /\b(\d{1,2})\.\d+/.exec(text)?.[1] ?? null;
  const entry = major ? PROXMOX[major] : undefined;
  return entry ? verdict(entry, today) : unknown(major ? `Proxmox VE ${major}` : 'Proxmox VE (version not reported)');
}

/**
 * The support state of what a device runs. `none` when nothing is recorded,
 * which is the common case for a switch or a printer and not a finding.
 */
export function classifyOs(
  operatingSystem: string | null | undefined,
  osVersion: string | null | undefined,
  today: Date = new Date(),
): OsVerdict {
  const text = [operatingSystem, osVersion].filter((s) => s?.trim()).join(' ').trim();
  if (!text) return { status: 'none', label: '', endsOn: null, estimated: false, note: null, isWindows10: false };

  if (/windows/i.test(text) || /\bserver\s+20\d\d\b/i.test(text)) {
    // Proxmox knows only a guest's OS family: "Windows 10 / Server 2016–2019".
    // Every member ended → ended (the latest date); otherwise not known.
    if (/\s\/\s/.test(text)) {
      const parts = text.split(/\s\/\s/).map((part) => {
        const name = /^server\b/i.test(part.trim()) ? `Windows ${part.trim()}` : part.trim();
        return /or later/i.test(name) ? unknown(name) : classifyOs(name.replace(/[–-]\d{4}\b/, ''), null, today);
      });
      if (parts.every((p) => p.status === 'eol' && p.endsOn)) {
        const latest = parts.reduce((a, b) => (a.endsOn! >= b.endsOn! ? a : b));
        return { ...latest, label: text.slice(0, 80) };
      }
      return unknown(text.slice(0, 80), 'Only the virtual machine’s OS family is known.');
    }
    if (/server/i.test(text)) return classifyWindowsServer(text, today);
    if (/windows\s*11\b/i.test(text)) return classifyWindows11(text, today);
    if (/windows\s*10\b/i.test(text)) return classifyWindows10(text, today);
    for (const { pattern, entry } of WINDOWS_LEGACY) {
      if (pattern.test(text)) return verdict(entry, today);
    }
    return unknown(text.slice(0, 80));
  }
  if (/mac\s*os|os\s*x\b|\bmac\b/i.test(text)) return classifyMac(text, today);
  if (/proxmox/i.test(text)) return classifyProxmox(text, today);
  if (/ubuntu/i.test(text)) return classifyUbuntu(text, today);
  if (/debian/i.test(text)) return classifyDebian(text, today);
  return unknown(text.slice(0, 80));
}

// ---------------------------------------------------------------------------
// Windows 11 readiness of a Windows 10 machine's CPU
// ---------------------------------------------------------------------------

export type Win11Cpu = 'yes' | 'no' | 'unknown';

/**
 * Whether the processor is one Windows 11 supports: Intel 8th generation and
 * later, AMD Ryzen 2000 and later. A rule of thumb from the model number, not
 * Microsoft's full list (a handful of 7th-generation parts are on it, and TPM
 * and Secure Boot are not visible here), which is why the page says "likely".
 */
export function windows11Cpu(cpu: string | null | undefined): Win11Cpu {
  if (!cpu) return 'unknown';
  const text = cpu.replace(/\((?:TM|R)\)/gi, ' ');
  if (/core\s*ultra/i.test(text)) return 'yes';
  if (/core\s*2\b|core\s*duo|core\s*solo|pentium\s*(?:4|d|dual|e\d|g\d{3,4}\b)|celeron\s*(?:[dem]\b|\d{3,4}\b)|athlon\s*(?:64|ii|x2)|phenom|\bamd\s+fx\b|\bfx-\d|\bA\d{1,2}-\d{4}/i.test(text)) {
    return 'no';
  }
  const intel = /\bi[3579][\s-]*(\d{4,5})[a-z]*/i.exec(text);
  if (intel?.[1]) {
    const digits = intel[1];
    // i7-10700 and i5-1135G7 are both 10th/11th generation: five digits, or
    // four starting with 1 (mobile parts), carry a two-digit generation.
    const generation = digits.length === 5 || digits[0] === '1'
      ? Number(digits.slice(0, 2))
      : Number(digits[0]);
    return generation >= 8 ? 'yes' : 'no';
  }
  // Intel's 2023 naming: "Core 5 120U", "Core 7 150U".
  if (/\bcore\s+[3579]\s+\d{3}[a-z]*/i.test(text)) return 'yes';
  const ryzen = /ryzen\s*(?:threadripper\s*)?(?:pro\s*)?(?:[3579]\s*(?:pro\s*)?)?(\d)\d{3}/i.exec(text);
  if (ryzen?.[1]) return Number(ryzen[1]) >= 2 ? 'yes' : 'no';
  if (/ryzen\s*ai/i.test(text)) return 'yes';
  return 'unknown';
}

// ---------------------------------------------------------------------------
// One device's whole lifecycle picture
// ---------------------------------------------------------------------------

/** Device types that are a piece of hardware someone bought (not a VM). */
const PHYSICAL = new Set([
  'server', 'workstation', 'laptop', 'hypervisor', 'firewall', 'router', 'switch', 'access_point',
  'nas', 'san', 'printer', 'ups', 'camera', 'phone_system', 'iot', 'other',
]);

export function isPhysical(deviceType: string): boolean {
  return PHYSICAL.has(deviceType);
}

export interface LifecycleInput {
  deviceType: string;
  operatingSystem: string | null;
  osVersion: string | null;
  cpu: string | null;
  purchasedAt: Date | string | null;
  warrantyExpiresAt: Date | string | null;
  endOfLifeAt: Date | string | null;
  /** Warranty dates an integration reported (NinjaOne), used when the device has none. */
  reportedWarrantyStart: string | null;
  reportedWarrantyEnd: string | null;
}

export type IssueKey =
  | 'os_eol' | 'os_soon' | 'win11_cpu' | 'hw_eol' | 'hw_old' | 'hw_aging'
  | 'warranty_expired' | 'warranty_soon';

export type IssueTone = 'danger' | 'warning' | 'notice';

export interface Issue {
  key: IssueKey;
  tone: IssueTone;
  text: string;
}

export interface Lifecycle {
  os: OsVerdict;
  win11Cpu: Win11Cpu | null;
  /** Age in whole years, and where it came from. */
  ageYears: number | null;
  ageFrom: 'purchase' | 'warranty start' | null;
  warrantyEnds: string | null;
  warrantyFrom: 'device' | 'integration' | null;
  warrantyDays: number | null;
  issues: Issue[];
  /** One sentence: what to do about this machine. */
  advice: string | null;
}

const isoDay = (value: Date | string | null): string | null => {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : new Date(parsed).toISOString().slice(0, 10);
};

export const ISSUE_LABELS: Record<IssueKey, string> = {
  os_eol: 'OS out of support',
  os_soon: 'OS support ending soon',
  win11_cpu: 'Can’t take Windows 11',
  hw_eol: 'Past its end-of-life date',
  hw_old: `${HARDWARE.oldYears}+ years old`,
  hw_aging: `${HARDWARE.agingYears}+ years old`,
  warranty_expired: 'Warranty expired',
  warranty_soon: `Warranty ends within ${HARDWARE.warrantySoonDays} days`,
};

export function assessDevice(device: LifecycleInput, today: Date = new Date()): Lifecycle {
  const os = classifyOs(device.operatingSystem, device.osVersion, today);
  const physical = isPhysical(device.deviceType);
  const issues: Issue[] = [];

  if (os.status === 'eol' && os.endsOn) {
    issues.push({ key: 'os_eol', tone: 'danger', text: `${os.label} support ended ${os.endsOn}` });
  } else if (os.status === 'soon' && os.endsOn) {
    issues.push({ key: 'os_soon', tone: 'warning', text: `${os.label} support ends ${os.endsOn}` });
  }

  const win11Cpu = os.isWindows10 && physical ? windows11Cpu(device.cpu) : null;
  if (win11Cpu === 'no') {
    issues.push({ key: 'win11_cpu', tone: 'warning', text: 'Processor likely too old for Windows 11' });
  }

  let ageYears: number | null = null;
  let ageFrom: Lifecycle['ageFrom'] = null;
  let warrantyEnds: string | null = null;
  let warrantyFrom: Lifecycle['warrantyFrom'] = null;
  let warrantyDays: number | null = null;

  if (physical) {
    const purchased = isoDay(device.purchasedAt);
    const started = purchased ?? isoDay(device.reportedWarrantyStart);
    if (started) {
      ageYears = Math.floor(-daysUntil(started, today) / 365.25);
      if (ageYears < 0) ageYears = 0;
      ageFrom = purchased ? 'purchase' : 'warranty start';
      if (ageYears >= HARDWARE.oldYears) {
        issues.push({ key: 'hw_old', tone: 'warning', text: `${ageYears} years old` });
      } else if (ageYears >= HARDWARE.agingYears) {
        issues.push({ key: 'hw_aging', tone: 'notice', text: `${ageYears} years old` });
      }
    }

    const eol = isoDay(device.endOfLifeAt);
    if (eol && daysUntil(eol, today) < 0) {
      issues.push({ key: 'hw_eol', tone: 'danger', text: `Past its end-of-life date (${eol})` });
    }

    const own = isoDay(device.warrantyExpiresAt);
    warrantyEnds = own ?? isoDay(device.reportedWarrantyEnd);
    warrantyFrom = own ? 'device' : warrantyEnds ? 'integration' : null;
    if (warrantyEnds) {
      warrantyDays = daysUntil(warrantyEnds, today);
      if (warrantyDays < 0) {
        issues.push({ key: 'warranty_expired', tone: 'notice', text: `Warranty ended ${warrantyEnds}` });
      } else if (warrantyDays <= HARDWARE.warrantySoonDays) {
        issues.push({ key: 'warranty_soon', tone: 'warning', text: `Warranty ends ${warrantyEnds}` });
      }
    }
  }

  return { os, win11Cpu, ageYears, ageFrom, warrantyEnds, warrantyFrom, warrantyDays, issues, advice: adviceFor(os, win11Cpu, issues) };
}

function adviceFor(os: OsVerdict, cpu: Win11Cpu | null, issues: Issue[]): string | null {
  const has = (key: IssueKey) => issues.some((i) => i.key === key);
  const old = has('hw_old') || has('hw_eol');
  if (os.isWindows10 && (os.status === 'eol' || os.status === 'soon')) {
    if (cpu === 'no') return 'Replace: the hardware is unlikely to run Windows 11.';
    if (cpu === 'yes' && old) return 'Upgrade to Windows 11 (the processor supports it), or replace: the hardware is old.';
    if (cpu === 'yes') return 'Upgrade to Windows 11; the processor supports it.';
    if (old) return 'Replace: old hardware, and unlikely to be worth upgrading.';
    return 'Upgrade to Windows 11, or replace if the hardware can’t run it.';
  }
  if (os.status === 'eol' || os.status === 'soon') {
    if (/^Windows 11/.test(os.label)) return 'Install the current Windows 11 feature update.';
    if (old) return 'Replace, or move it to a supported OS.';
    return 'Move it to a supported release.';
  }
  if (old) return 'Budget for a replacement.';
  if (has('warranty_soon')) return 'Renew the warranty or plan a replacement.';
  return null;
}

/** Worst issue tone first, for sorting. */
export function severityRank(issues: Issue[]): number {
  if (issues.some((i) => i.tone === 'danger')) return 0;
  if (issues.some((i) => i.tone === 'warning')) return 1;
  if (issues.some((i) => i.tone === 'notice')) return 2;
  return 3;
}
