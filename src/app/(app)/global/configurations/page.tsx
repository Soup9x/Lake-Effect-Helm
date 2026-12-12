import { redirect } from 'next/navigation';

/**
 * Global → Configurations was Global → Assets narrowed to devices, with the
 * device columns. Nolan chose to keep one list (2026-12-12): Assets shows the
 * same columns and a device-type picker once it is narrowed to Configurations,
 * and an old link or bookmark lands there with its filters kept.
 */
export default async function GlobalConfigurationsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const params = await searchParams;
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    const v = Array.isArray(value) ? value[0] : value;
    if (!v) continue;
    // This list's Type was the device type; on Assets it is ?device=.
    if (key === 'type') query.set('device', v);
    else query.set(key, v);
  }
  query.set('type', 'device');
  redirect(`/global/assets?${query.toString()}`);
}
