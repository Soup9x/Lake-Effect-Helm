/**
 * The dashboard's widget catalogue.
 *
 * WIDGET_KEYS must match helm.dashboard_layout_valid(), last redefined in
 * db/sql/1510_host_disk.sql. Two copies of one list is a cost paid
 * deliberately: the database refuses an unknown key so a malformed layout is
 * never stored, and the interface needs the titles anyway. The test in
 * tests/integration/workspace.test.ts asserts the two lists agree, so adding a
 * widget here without a migration fails there rather than at somebody's desk.
 */
export const WIDGET_KEYS = [
  'favorites',
  'recently_viewed',
  'expirations',
  'audit_activity',
  'client_health',
  'quick_actions',
  'usage_summary',
  'sync_status',
  'integration_health',
  'device_attention',
  'expiring_domains',
  'expiring_warranties',
  'notifications',
  'my_tasks',
  'sentinelone_threats',
  'device_lifecycle',
  'network_map',
  'host_disk',
] as const;

/** The most widgets a layout may hold; the same ceiling the database enforces. */
export const LAYOUT_MAX = 20;

export type WidgetKey = (typeof WIDGET_KEYS)[number];

export interface WidgetMeta {
  key: WidgetKey;
  title: string;
  description: string;
}

export const WIDGETS: Record<WidgetKey, WidgetMeta> = {
  favorites: {
    key: 'favorites',
    title: 'Pinned clients',
    description: 'The clients you starred, so the four you actually work on are one click away.',
  },
  recently_viewed: {
    key: 'recently_viewed',
    title: 'Recently viewed',
    description: 'What you opened last, newest first — how you get back to yesterday’s ticket.',
  },
  expirations: {
    key: 'expirations',
    title: 'Upcoming expirations',
    description: 'Certificates, warranties and licences approaching their date.',
  },
  audit_activity: {
    key: 'audit_activity',
    title: 'Recent activity',
    description: 'The last things anybody did in this tenant.',
  },
  client_health: {
    key: 'client_health',
    title: 'Client health',
    description: 'Red, amber and green across every client you can see.',
  },
  quick_actions: {
    key: 'quick_actions',
    title: 'Quick actions',
    description: 'Start a client, a credential, a site or an asset without navigating to one first.',
  },
  usage_summary: {
    key: 'usage_summary',
    title: 'What is documented',
    description: 'Totals across everything you can see — clients, credentials, assets, sites.',
  },
  sync_status: {
    key: 'sync_status',
    title: 'Network sync',
    description: 'Each UniFi controller Helm polls, and when it last answered.',
  },
  integration_health: {
    key: 'integration_health',
    title: 'Integration health',
    description: 'NinjaOne, Action1, SentinelOne, Microsoft 365, Proxmox and NetBox: when each last synced, and what failed.',
  },
  device_attention: {
    key: 'device_attention',
    title: 'Devices needing attention',
    description: 'Synced devices that are offline, low on disk, behind on critical patches or waiting on a reboot.',
  },
  expiring_domains: {
    key: 'expiring_domains',
    title: 'Expiring domains',
    description: 'Domain registrations running out in the next 90 days.',
  },
  expiring_warranties: {
    key: 'expiring_warranties',
    title: 'Expiring warranties',
    description: 'Device warranties ending in the next 90 days.',
  },
  notifications: {
    key: 'notifications',
    title: 'Notifications',
    description: 'Your unread notifications, without opening the bell.',
  },
  my_tasks: {
    key: 'my_tasks',
    title: 'My tasks',
    description: 'Procedure steps assigned to you, most overdue first.',
  },
  sentinelone_threats: {
    key: 'sentinelone_threats',
    title: 'SentinelOne threats',
    description: 'Unresolved threats, infected and isolated machines, and unhealthy agents, client by client.',
  },
  device_lifecycle: {
    key: 'device_lifecycle',
    title: 'Device lifecycle',
    description: 'Out-of-support operating systems, Windows 10 machines to upgrade or replace, old hardware and warranties, client by client.',
  },
  network_map: {
    key: 'network_map',
    title: 'Network hive',
    description: 'A living honeycomb of every client and site: cells glow with health, devices drift over them. Click to fly in.',
  },
  host_disk: {
    key: 'host_disk',
    title: 'Server disk space',
    description: 'How much room is left on the server Helm runs on, with a warning when it runs low. Administrators only.',
  },
};

/**
 * Widgets that span the whole row unless somebody narrows them. Tables with
 * five columns, and the quick-action panel, are unreadable in half the width.
 */
export const DEFAULT_WIDE: readonly WidgetKey[] = [
  'expirations', 'quick_actions', 'device_attention', 'sentinelone_threats', 'device_lifecycle', 'network_map',
];

/**
 * Where a widget sits (1420).
 *
 * `left` and `right` are the two columns of a band; each column stacks its own
 * widgets top to bottom, so a tall widget on one side can sit beside several
 * short ones instead of beside one short one and a gap. `full` spans the row
 * and ends the band above it.
 */
export const COLUMNS = ['left', 'right', 'full'] as const;
export type WidgetColumn = (typeof COLUMNS)[number];

/**
 * How tall a widget may grow before it scrolls inside itself (1420). `auto`
 * fits its content, as every widget did before 1420.
 */
export const HEIGHTS = ['auto', 'small', 'medium', 'large'] as const;
export type WidgetHeight = (typeof HEIGHTS)[number];

/** The most a widget of each height may take, in rem. */
export const HEIGHT_REM: Record<Exclude<WidgetHeight, 'auto'>, number> = {
  small: 16,
  medium: 26,
  large: 40,
};

export const HEIGHT_LABEL: Record<WidgetHeight, string> = {
  auto: 'Fit',
  small: 'S',
  medium: 'M',
  large: 'L',
};

export interface WidgetPlacement {
  col: WidgetColumn;
  height: WidgetHeight;
}

export type Placement = Partial<Record<WidgetKey, WidgetPlacement>>;

export interface DashboardLayout {
  widgets: WidgetKey[];
  /**
   * The widgets on this layout that span the whole row. Since 1420 this is
   * derived from `placement` (every widget whose column is `full`) and kept
   * only so a layout saved before 1420, and an older client, still read the
   * same.
   */
  wide: WidgetKey[];
  /** Column and height of every widget on the layout (1420). */
  placement: Placement;
}

/**
 * Which of `widgets` are full width. A stored `wide` of NULL means "never
 * chosen", which is each widget's own default; an array is a choice, and an
 * empty one means every widget is half width.
 */
export function readWide(stored: unknown, widgets: readonly WidgetKey[]): WidgetKey[] {
  const chosen = stored === null || stored === undefined
    ? new Set<WidgetKey>(DEFAULT_WIDE)
    : new Set<WidgetKey>(readLayout(stored));
  return widgets.filter((key) => chosen.has(key));
}

/**
 * What a first-time user gets.
 *
 * Deliberately not every widget. A dashboard that opens with five panels is one
 * somebody has to dismantle before it is useful; these four answer "what needs
 * me today" and "where was I", which is what somebody opens Helm for. The fifth
 * is one click away in the customise control.
 */
export const DEFAULT_LAYOUT: WidgetKey[] = [
  'favorites',
  'recently_viewed',
  'expirations',
  'client_health',
];

/** The built-in starting point, before any administrator has set one. */
export function builtInLayout(): DashboardLayout {
  const widgets = [...DEFAULT_LAYOUT];
  const wide = readWide(null, widgets);
  return { widgets, wide, placement: readPlacement(null, widgets, wide) };
}

function isPlacement(value: unknown): value is WidgetPlacement {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (COLUMNS as readonly unknown[]).includes(v.col)
    && (HEIGHTS as readonly unknown[]).includes(v.height);
}

/**
 * Every widget's column and height, tolerating anything stored.
 *
 * A layout saved before 1420 has no placement, only `wide`. Its widgets are
 * placed the way the old two-column grid showed them: full-width ones span the
 * row, and the half-width ones between them alternate left, right, left, so
 * nobody's dashboard rearranges itself on the day this ships. A widget the
 * stored placement does not mention (one added by an older client) gets the
 * same treatment.
 */
export function readPlacement(
  stored: unknown,
  widgets: readonly WidgetKey[],
  wide: readonly WidgetKey[],
): Record<WidgetKey, WidgetPlacement> {
  const saved = stored && typeof stored === 'object' && !Array.isArray(stored)
    ? stored as Record<string, unknown>
    : {};
  const out = {} as Record<WidgetKey, WidgetPlacement>;
  let half = 0;
  for (const key of widgets) {
    const value = saved[key];
    if (isPlacement(value)) {
      out[key] = { col: value.col, height: value.height };
      half = value.col === 'full' ? 0 : half + 1;
      continue;
    }
    if (wide.includes(key)) {
      out[key] = { col: 'full', height: 'auto' };
      half = 0;
    } else {
      out[key] = { col: half % 2 === 0 ? 'left' : 'right', height: 'auto' };
      half += 1;
    }
  }
  return out;
}

/** The full-width widgets of a placement, in layout order. */
export function wideOf(
  widgets: readonly WidgetKey[],
  placement: Placement,
): WidgetKey[] {
  return widgets.filter((key) => placement[key]?.col === 'full');
}

export type Band =
  | { kind: 'full'; key: WidgetKey }
  | { kind: 'columns'; left: WidgetKey[]; right: WidgetKey[] };

/**
 * The layout as it is drawn: full-width rows, and between them bands of two
 * independent columns. Consecutive left/right widgets share one band, so a
 * tall widget on the left sits beside every right-hand widget that follows it
 * until the next full-width one.
 */
export function toBands(widgets: readonly WidgetKey[], placement: Placement): Band[] {
  const bands: Band[] = [];
  let current: Extract<Band, { kind: 'columns' }> | null = null;
  for (const key of widgets) {
    const col = placement[key]?.col ?? 'left';
    if (col === 'full') {
      bands.push({ kind: 'full', key });
      current = null;
      continue;
    }
    if (!current) {
      current = { kind: 'columns', left: [], right: [] };
      bands.push(current);
    }
    current[col].push(key);
  }
  return bands;
}

/**
 * Move `key` to sit just before `before` (or at the end of `afterBandOf`'s
 * band when `before` is null) and into `col`. The one operation behind drag
 * and drop; the arrows and column buttons are simpler cases of it.
 */
export function moveWidget(
  layout: { widgets: WidgetKey[]; placement: Placement },
  key: WidgetKey,
  col: WidgetColumn,
  target: { before: WidgetKey } | { endOfBandWith: WidgetKey | null },
): { widgets: WidgetKey[]; placement: Record<WidgetKey, WidgetPlacement> } {
  const placement = { ...layout.placement } as Record<WidgetKey, WidgetPlacement>;
  placement[key] = { col, height: placement[key]?.height ?? 'auto' };
  const rest = layout.widgets.filter((k) => k !== key);
  let index = rest.length;
  if ('before' in target) {
    const at = rest.indexOf(target.before);
    if (at !== -1) index = at;
  } else if (target.endOfBandWith) {
    // After the last widget of the band holding endOfBandWith.
    const bands = toBands(rest, placement);
    const band = bands.find((b) => b.kind === 'columns'
      && (b.left.includes(target.endOfBandWith!) || b.right.includes(target.endOfBandWith!)));
    if (band && band.kind === 'columns') {
      const members = new Set([...band.left, ...band.right]);
      let last = -1;
      rest.forEach((k, i) => { if (members.has(k)) last = i; });
      if (last !== -1) index = last + 1;
    }
  }
  rest.splice(index, 0, key);
  return { widgets: rest, placement };
}

const KNOWN = new Set<string>(WIDGET_KEYS);

function isWidgetKey(value: unknown): value is WidgetKey {
  return typeof value === 'string' && KNOWN.has(value);
}

/**
 * Read a layout out of the database, tolerating anything.
 *
 * The CHECK constraint means a stored layout is already valid, so this exists
 * for the row that predates a widget being RETIRED: a key removed from the
 * catalogue is still in somebody's saved layout, and the dashboard must drop it
 * rather than render a hole or throw. Dropping is safe — the customise control
 * writes the layout back the next time they touch it.
 */
export function readLayout(stored: unknown): WidgetKey[] {
  if (!Array.isArray(stored)) return [...DEFAULT_LAYOUT];
  const seen = new Set<WidgetKey>();
  for (const value of stored) if (isWidgetKey(value)) seen.add(value);
  return [...seen];
}

/**
 * Move the widget at `from` so it sits at `to`.
 *
 * ONE definition, used by both the drag handler and the arrow buttons. They are
 * two affordances over the same operation, and the bug they would otherwise
 * develop is subtle: an arrow that splices before removing, or a drop that
 * computes its target index against the pre-removal array, moves the item one
 * place too far in one direction only. Writing it once means the arrows are a
 * keyboard interface to exactly what dragging does.
 *
 * Out-of-range indices return the list unchanged rather than throwing. A drag
 * that ends outside the list and an arrow pressed at the end are both ordinary
 * events, not errors.
 */
export function reorder<T>(list: readonly T[], from: number, to: number): T[] {
  if (from === to) return [...list];
  if (from < 0 || from >= list.length) return [...list];
  if (to < 0 || to >= list.length) return [...list];

  const next = [...list];
  const [moved] = next.splice(from, 1);
  next.splice(to, 0, moved!);
  return next;
}
