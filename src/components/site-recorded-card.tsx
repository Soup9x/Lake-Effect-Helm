'use client';

import { useState } from 'react';
import Link from 'next/link';
import { FoldCard } from './fold-card';

export interface RecordedGroup {
  key: string;
  label: string;
  items: { id: string; name: string; href: string; note?: string | undefined }[];
}

/** How many of a group show before "Show all". */
const FIRST = 10;

/**
 * "Recorded here" on a location page: what lives at this location, grouped by
 * category. A busy site can hold hundreds of configurations, so the card
 * folds (remembered per browser, like every FoldCard) and each group shows its
 * first ten until somebody asks for the rest.
 */
export function SiteRecordedCard({ groups }: { groups: RecordedGroup[] }) {
  const total = groups.reduce((n, g) => n + g.items.length, 0);
  const summary = total === 0
    ? 'Nothing recorded here yet'
    : groups.map((g) => `${g.items.length} ${g.label.toLowerCase()}`).join(' · ');
  return (
    <FoldCard id="site-recorded" title="Recorded here" summary={summary} contentClassName="space-y-4 text-sm">
      {total === 0 && <p className="text-ink-faint">Nothing is recorded at this location yet.</p>}
      {groups.map((g) => <Group key={g.key} group={g} />)}
    </FoldCard>
  );
}

function Group({ group }: { group: RecordedGroup }) {
  const [all, setAll] = useState(false);
  const shown = all ? group.items : group.items.slice(0, FIRST);
  const hidden = group.items.length - shown.length;
  return (
    <section className="space-y-1.5">
      <h3 className="text-xs font-medium uppercase tracking-wide text-ink-faint">
        {group.label} · {group.items.length}
      </h3>
      <ul className="space-y-1">
        {shown.map((a) => (
          <li key={a.id} className="flex flex-wrap items-baseline gap-2">
            <Link href={a.href} className="text-ink hover:underline">{a.name}</Link>
            {a.note && <span className="text-xs text-ink-faint">{a.note}</span>}
          </li>
        ))}
      </ul>
      {(hidden > 0 || (all && group.items.length > FIRST)) && (
        <button
          type="button"
          onClick={() => setAll((v) => !v)}
          className="text-xs font-medium text-brand hover:underline"
        >
          {all ? 'Show fewer' : `Show all ${group.items.length}`}
        </button>
      )}
    </section>
  );
}
