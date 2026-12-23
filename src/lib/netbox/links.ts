const PATHS = {
  prefix: 'ipam/prefixes',
  vlan: 'ipam/vlans',
  circuit: 'circuits/circuits',
  provider: 'circuits/providers',
} as const;

/** An object's own page in NetBox. */
export function netBoxObjectUrl(baseUrl: string, kind: keyof typeof PATHS, id: string): string | null {
  return /^\d+$/.test(id) ? `${baseUrl}/${PATHS[kind]}/${id}/` : null;
}
