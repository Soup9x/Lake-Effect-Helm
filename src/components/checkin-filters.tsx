'use client';

/** Client and "show" pickers above Device check-ins; each writes the URL. */
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { Select } from './ui/field';

export function CheckinFilters({
  clients, sections,
}: {
  clients: readonly { id: string; name: string }[];
  sections: readonly { value: string; label: string; count: number }[];
}) {
  const router = useRouter();
  const pathname = usePathname() ?? '';
  const params = useSearchParams();

  const set = (key: 'client' | 'show', next: string) => {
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
      <Select aria-label="Show" className={field} value={params?.get('show') ?? ''}
        onChange={(e) => set('show', e.target.value)}>
        <option value="">Everything to look at</option>
        {sections.map((s) => <option key={s.value} value={s.value}>{s.label} ({s.count})</option>)}
      </Select>
    </div>
  );
}
