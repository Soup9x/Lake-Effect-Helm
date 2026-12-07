'use client';

/**
 * Client and "show" pickers above the Lifecycle list. Each writes the URL, so
 * a filtered view (one client's Windows 10 machines that need replacing) is a
 * link to paste into a ticket or a quote.
 */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Select } from './ui/field';

export function LifecycleFilters({
  clients, issues,
}: {
  clients: readonly { id: string; name: string }[];
  issues: readonly { value: string; label: string; count?: number }[];
}) {
  const router = useRouter();
  const pathname = usePathname() ?? '';
  const params = useSearchParams();

  const set = (key: 'client' | 'issue', next: string) => {
    const query = new URLSearchParams(params?.toString() ?? '');
    if (next) query.set(key, next);
    else query.delete(key);
    router.replace(`${pathname}?${query.toString()}`, { scroll: false });
  };

  const field = 'h-8 w-auto min-w-[12rem] py-0 text-sm';
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Select aria-label="Client" className={field} value={params?.get('client') ?? ''}
        onChange={(e) => set('client', e.target.value)}>
        <option value="">All clients</option>
        {clients.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
      </Select>
      <Select aria-label="Show" className={field} value={params?.get('issue') ?? 'risk'}
        onChange={(e) => set('issue', e.target.value === 'risk' ? '' : e.target.value)}>
        {issues.map((i) => (
          <option key={i.value} value={i.value}>
            {i.label}{i.count !== undefined ? ` (${i.count})` : ''}
          </option>
        ))}
      </Select>
    </div>
  );
}
