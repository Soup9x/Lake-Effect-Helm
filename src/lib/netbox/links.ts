/** A prefix's or VLAN's page in NetBox. */
export function netBoxObjectUrl(baseUrl: string, kind: 'prefix' | 'vlan', id: string): string | null {
  if (!/^\d+$/.test(id)) return null;
  return `${baseUrl}/ipam/${kind === 'prefix' ? 'prefixes' : 'vlans'}/${id}/`;
}
