/**
 * The address lookup settings (1480). Absent means everything off, which is
 * what a tenant that never opened the card has.
 */
import type { HelmTx } from '../db/client';

export interface PlaceLookupSettings {
  googleEnabled: boolean;
  /** Whether a key is stored. Never the key. */
  googleKeySet: boolean;
  googleIncludeContact: boolean;
  osmEnabled: boolean;
  updatedAt: string | null;
  updatedByName: string | null;
}

export const PLACE_LOOKUP_OFF: PlaceLookupSettings = {
  googleEnabled: false,
  googleKeySet: false,
  googleIncludeContact: false,
  osmEnabled: false,
  updatedAt: null,
  updatedByName: null,
};

export async function readPlaceLookupSettings(tx: HelmTx): Promise<PlaceLookupSettings> {
  const [row] = await tx<{
    google_enabled: boolean; key_set: boolean; google_include_contact: boolean;
    osm_enabled: boolean; updated_at: Date; updated_by_name: string | null;
  }[]>`
    SELECT p.google_enabled, p.google_key_secret_id IS NOT NULL AS key_set,
           p.google_include_contact, p.osm_enabled, p.updated_at, u.name AS updated_by_name
    FROM place_lookup_setting p
    LEFT JOIN app_user u ON u.id = p.updated_by
    WHERE p.tenant_id = helm.current_tenant_id()
  `;
  if (!row) return PLACE_LOOKUP_OFF;
  return {
    googleEnabled: row.google_enabled,
    googleKeySet: row.key_set,
    googleIncludeContact: row.google_include_contact,
    osmEnabled: row.osm_enabled,
    updatedAt: row.updated_at.toISOString(),
    updatedByName: row.updated_by_name,
  };
}

/** The stored key's secret id, for the search route only. */
export async function readGoogleKeySecretId(tx: HelmTx): Promise<string | null> {
  const [row] = await tx<{ id: string | null }[]>`
    SELECT google_key_secret_id AS id FROM place_lookup_setting
    WHERE tenant_id = helm.current_tenant_id() AND google_enabled
  `;
  return row?.id ?? null;
}
