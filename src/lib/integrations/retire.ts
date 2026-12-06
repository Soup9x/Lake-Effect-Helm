/**
 * Retiring an RMM or endpoint integration (1370): what it would do, and doing
 * it. The database does the work and the checks; this only names the shapes.
 */
export const RETIRABLE_PROVIDERS = ['ninja_one', 'action1', 'sentinelone'] as const;
export type RetirableProvider = (typeof RETIRABLE_PROVIDERS)[number];

export interface RetirePreview {
  provider: RetirableProvider;
  /** What a person types to confirm: NinjaOne, Action1, SentinelOne. */
  label: string;
  syncEnabled: boolean;
  /** A run is in progress; retiring is refused until it ends. */
  running: boolean;
  /** Devices this integration links. */
  linked: number;
  /** ...of which another integration also links: kept, fields handed over. */
  shared: number;
  /** ...of which only this one knew, and the sync created: archived. */
  toArchive: number;
  /** ...of which only this one knew, but a person documented first: kept. */
  keptDocumentedByHand: number;
  alreadyArchived: number;
  archiveSample: { name: string; client: string }[];
  sharedWith: { label: string; devices: number; lastSuccessAt: string | null }[];
  otherIntegrations: { label: string; lastSuccessAt: string | null; syncEnabled: boolean }[];
}

export interface RetireResult {
  label: string;
  linked: number;
  shared: number;
  archived: number;
  fieldsHandedOver: number;
  rmmIdsCleared: number;
}
