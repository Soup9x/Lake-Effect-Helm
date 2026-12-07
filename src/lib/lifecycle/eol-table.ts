/**
 * When each operating system stops getting security updates.
 *
 * THIS IS THE FILE TO EDIT when a vendor announces a date. Nothing else in
 * Helm holds one. Dates are the LAST DAY of support (Microsoft's "Patch
 * Tuesday" end dates), as YYYY-MM-DD. Checked against the vendors' own pages
 * on 2026-12-07:
 *
 *   Windows 11 Home/Pro    learn.microsoft.com/lifecycle/products/windows-11-home-and-pro
 *   Windows 11 Ent/Edu     learn.microsoft.com/lifecycle/products/windows-11-enterprise-and-education
 *   Windows 10, Server     learn.microsoft.com/lifecycle/products/
 *   macOS                  Apple publishes no dates. Apple patches the newest
 *                          three releases; when a new one ships (September),
 *                          the oldest stops. `estimated: true` marks those.
 *   Ubuntu, Debian         wiki.ubuntu.com/Releases, wiki.debian.org/LTS
 *   Proxmox VE             pve.proxmox.com/wiki/FAQ (support lifecycle)
 *
 * Windows 10 ESU (paid Extended Security Updates) is NOT counted as support:
 * a machine on ESU still has to move, and Helm cannot see who bought it. The
 * page says so beside every Windows 10 device.
 *
 * When Microsoft publishes a new Windows 11 version, add a line to
 * WINDOWS_11 (and its build number to WINDOWS_11_BUILDS if known). A version
 * Helm does not know is shown as "version not recognised", never as supported.
 */

export interface EolEntry {
  /** What people call it: "Windows 11 23H2 (Home/Pro)". */
  label: string;
  /** Last day of security updates, YYYY-MM-DD. */
  endsOn: string;
  /** The vendor published no date; this is when it in practice stopped. */
  estimated?: boolean;
  /** One line of advice shown beside it. */
  note?: string;
}

/** Windows 11 by version: [Home/Pro end, Enterprise/Education end]. */
export const WINDOWS_11: Record<string, { homePro: string; enterprise: string }> = {
  '21H2': { homePro: '2023-10-10', enterprise: '2024-10-08' },
  '22H2': { homePro: '2024-10-08', enterprise: '2025-10-14' },
  '23H2': { homePro: '2025-11-11', enterprise: '2026-11-10' },
  '24H2': { homePro: '2026-10-13', enterprise: '2027-10-12' },
  '25H2': { homePro: '2027-10-12', enterprise: '2028-10-10' },
  '26H1': { homePro: '2028-03-14', enterprise: '2029-03-13' },
  '26H2': { homePro: '2028-10-09', enterprise: '2029-10-09' },
};

/** Build number → Windows 11 version, for integrations that report only the build. */
export const WINDOWS_11_BUILDS: Record<string, string> = {
  '22000': '21H2',
  '22621': '22H2',
  '22631': '23H2',
  '26100': '24H2',
  '26200': '25H2',
  '28000': '26H1',
};

/** Windows 10 by version. Everything before 21H2 ended earlier still. */
export const WINDOWS_10: Record<string, { homePro: string; enterprise: string }> = {
  '21H2': { homePro: '2023-06-13', enterprise: '2024-06-11' },
  '22H2': { homePro: '2025-10-14', enterprise: '2025-10-14' },
};

export const WINDOWS_10_BUILDS: Record<string, string> = {
  '19044': '21H2',
  '19045': '22H2',
};

/** Windows 10 Long-Term Servicing editions run much longer. Keyed by the build they ship as. */
export const WINDOWS_10_LTSC: Record<string, EolEntry> = {
  '14393': { label: 'Windows 10 LTSB 2016', endsOn: '2026-10-13' },
  '17763': { label: 'Windows 10 LTSC 2019', endsOn: '2029-01-09' },
  '19044': { label: 'Windows 10 LTSC 2021', endsOn: '2027-01-12', note: 'IoT Enterprise LTSC 2021 runs to 2032-01-13.' },
};

/** Old Windows client releases, all long past. */
export const WINDOWS_LEGACY: { pattern: RegExp; entry: EolEntry }[] = [
  { pattern: /\bwindows\s+xp\b/i, entry: { label: 'Windows XP', endsOn: '2014-04-08' } },
  { pattern: /\bwindows\s+vista\b/i, entry: { label: 'Windows Vista', endsOn: '2017-04-11' } },
  { pattern: /\bwindows\s+7\b/i, entry: { label: 'Windows 7', endsOn: '2020-01-14' } },
  { pattern: /\bwindows\s+8\.1\b/i, entry: { label: 'Windows 8.1', endsOn: '2023-01-10' } },
  { pattern: /\bwindows\s+8\b/i, entry: { label: 'Windows 8', endsOn: '2016-01-12' } },
];

/** Windows Server by release, newest first so "2012 R2" is matched before "2012". */
export const WINDOWS_SERVER: { pattern: RegExp; entry: EolEntry }[] = [
  { pattern: /\b2025\b/, entry: { label: 'Windows Server 2025', endsOn: '2034-10-10' } },
  { pattern: /\b2022\b/, entry: { label: 'Windows Server 2022', endsOn: '2031-10-14' } },
  { pattern: /\b2019\b/, entry: { label: 'Windows Server 2019', endsOn: '2029-01-09' } },
  { pattern: /\b2016\b/, entry: { label: 'Windows Server 2016', endsOn: '2027-01-12' } },
  { pattern: /\b2012\s*r2\b/i, entry: { label: 'Windows Server 2012 R2', endsOn: '2023-10-10' } },
  { pattern: /\b2012\b/, entry: { label: 'Windows Server 2012', endsOn: '2023-10-10' } },
  { pattern: /\b2008\s*r2\b/i, entry: { label: 'Windows Server 2008 R2', endsOn: '2020-01-14' } },
  { pattern: /\b2008\b/, entry: { label: 'Windows Server 2008', endsOn: '2020-01-14' } },
  { pattern: /\b2003\b/, entry: { label: 'Windows Server 2003', endsOn: '2015-07-14' } },
];

/** Windows Server by build, for agents that say only "Windows Server" and a build. */
export const WINDOWS_SERVER_BUILDS: Record<string, string> = {
  '14393': '2016',
  '17763': '2019',
  '20348': '2022',
  '26100': '2025',
};

/**
 * macOS by major version. Apple announces nothing; these are the dates the
 * release stopped appearing in Apple's security updates (the day the next-
 * but-two release shipped). macOS 27 shipped 2026-09-14 with updates for 26
 * and 15 only, which is why 14 Sonoma ends there.
 */
export const MACOS: Record<string, EolEntry> = {
  '10.13': { label: 'macOS 10.13 High Sierra', endsOn: '2020-12-01', estimated: true },
  '10.14': { label: 'macOS 10.14 Mojave', endsOn: '2021-10-25', estimated: true },
  '10.15': { label: 'macOS 10.15 Catalina', endsOn: '2022-09-12', estimated: true },
  '11': { label: 'macOS 11 Big Sur', endsOn: '2023-09-26', estimated: true },
  '12': { label: 'macOS 12 Monterey', endsOn: '2024-09-16', estimated: true },
  '13': { label: 'macOS 13 Ventura', endsOn: '2025-09-15', estimated: true },
  '14': { label: 'macOS 14 Sonoma', endsOn: '2026-09-14', estimated: true },
  '15': { label: 'macOS 15 Sequoia', endsOn: '2027-09-13', estimated: true },
  '26': { label: 'macOS 26 Tahoe', endsOn: '2028-09-11', estimated: true },
  '27': { label: 'macOS 27 Golden Gate', endsOn: '2029-09-10', estimated: true },
};

/** Ubuntu LTS standard support (Ubuntu Pro/ESM extends it, paid). */
export const UBUNTU: Record<string, EolEntry> = {
  '14.04': { label: 'Ubuntu 14.04 LTS', endsOn: '2019-04-30' },
  '16.04': { label: 'Ubuntu 16.04 LTS', endsOn: '2021-04-30' },
  '18.04': { label: 'Ubuntu 18.04 LTS', endsOn: '2023-05-31' },
  '20.04': { label: 'Ubuntu 20.04 LTS', endsOn: '2025-05-31' },
  '22.04': { label: 'Ubuntu 22.04 LTS', endsOn: '2027-06-01' },
  '24.04': { label: 'Ubuntu 24.04 LTS', endsOn: '2029-05-31' },
  '26.04': { label: 'Ubuntu 26.04 LTS', endsOn: '2031-05-31' },
};

/** Debian including its LTS period. */
export const DEBIAN: Record<string, EolEntry> = {
  '9': { label: 'Debian 9 Stretch', endsOn: '2022-06-30' },
  '10': { label: 'Debian 10 Buster', endsOn: '2024-06-30' },
  '11': { label: 'Debian 11 Bullseye', endsOn: '2026-08-31' },
  '12': { label: 'Debian 12 Bookworm', endsOn: '2028-06-30' },
  '13': { label: 'Debian 13 Trixie', endsOn: '2030-06-30' },
};

/** Proxmox VE by major version. */
export const PROXMOX: Record<string, EolEntry> = {
  '6': { label: 'Proxmox VE 6', endsOn: '2022-07-31' },
  '7': { label: 'Proxmox VE 7', endsOn: '2024-07-31' },
  '8': { label: 'Proxmox VE 8', endsOn: '2026-08-31' },
  '9': { label: 'Proxmox VE 9', endsOn: '2028-08-31', estimated: true },
};

/**
 * Hardware rules. Ages are in years from purchase (or, where nothing records
 * a purchase, from the warranty start an integration reported).
 */
export const HARDWARE = {
  /** Flag "aging" at this age, "old" at the next. */
  agingYears: 4,
  oldYears: 5,
  /** How far ahead an ending OS or warranty is "soon". */
  soonDays: 180,
  warrantySoonDays: 90,
} as const;
