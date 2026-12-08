'use client';

/**
 * A card whose body folds away behind its header, for pages that stack many
 * big cards (Administration → Integrations). Folded, the header still says
 * what matters: the title, a status badge, and a one-line summary such as how
 * many devices are linked and when it last synced.
 *
 * Folded by default. Each card remembers whether it was left open, per
 * browser, under `helm.fold.<id>`. A link to `#<id>` opens that card (the
 * dashboard's SentinelOne widget links to #sentinelone), and a FoldAllButtons
 * on the same page opens or folds every card at once.
 */
import { useEffect, useState, type ReactNode } from 'react';
import { ChevronDown, ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { Button } from './ui/button';
import { Card, CardContent, CardHeader } from './ui/card';
import { cn } from '@/lib/ui/cn';

const FOLD_ALL = 'helm:fold-all';
const storageKey = (id: string) => `helm.fold.${id}`;

export function FoldCard({
  id, title, badge, summary, action, children, contentClassName,
}: {
  /** Stable, used for the anchor and the remembered state. */
  id: string;
  title: ReactNode;
  badge?: ReactNode;
  /** Shown under the title whether open or folded. */
  summary?: ReactNode;
  /** A button beside the header, outside the fold toggle, shown open or folded. */
  action?: ReactNode;
  children: ReactNode;
  contentClassName?: string;
}) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    // Read after mount so the server render (always folded) and the first
    // client render agree.
    const fromHash = typeof window !== 'undefined' && window.location.hash === `#${id}`;
    let remembered = false;
    try {
      remembered = window.localStorage.getItem(storageKey(id)) === 'open';
    } catch {
      // Storage refused (private mode, policy): folded is a fine default.
    }
    if (fromHash || remembered) setOpen(true);

    const onHash = () => { if (window.location.hash === `#${id}`) setOpen(true); };
    const onAll = (event: Event) => setOpen(Boolean((event as CustomEvent<boolean>).detail));
    window.addEventListener('hashchange', onHash);
    window.addEventListener(FOLD_ALL, onAll);
    return () => {
      window.removeEventListener('hashchange', onHash);
      window.removeEventListener(FOLD_ALL, onAll);
    };
  }, [id]);

  function toggle() {
    const next = !open;
    setOpen(next);
    try {
      if (next) window.localStorage.setItem(storageKey(id), 'open');
      else window.localStorage.removeItem(storageKey(id));
    } catch {
      // Not remembered; it still opened.
    }
  }

  const bodyId = `${id}-body`;
  return (
    <Card id={id} className="scroll-mt-20">
      <CardHeader className={cn('flex-row items-center gap-2 p-0', action && 'pr-4', !open && 'border-b-0')}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          aria-controls={bodyId}
          className="flex w-full items-start gap-3 rounded-[--radius-card] px-5 py-4 text-left hover:bg-surface-sunken/60 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-brand"
        >
          <span className="min-w-0 flex-1 space-y-1">
            <span className="flex flex-wrap items-center gap-2 text-sm font-semibold tracking-tight text-ink">
              {title}
              {badge}
            </span>
            {summary && <span className="block text-xs text-ink-faint">{summary}</span>}
          </span>
          <ChevronDown
            className={cn('mt-0.5 size-4 shrink-0 text-ink-faint transition-transform', open && 'rotate-180')}
            aria-hidden
          />
          <span className="sr-only">{open ? 'Fold' : 'Open'}</span>
        </button>
        {action && <div className="shrink-0">{action}</div>}
      </CardHeader>
      <CardContent id={bodyId} hidden={!open} className={contentClassName}>
        {children}
      </CardContent>
    </Card>
  );
}

/** "Open all" and "Fold all" for every FoldCard on the page. */
export function FoldAllButtons({ ids }: { ids: string[] }) {
  function all(open: boolean) {
    for (const id of ids) {
      try {
        if (open) window.localStorage.setItem(storageKey(id), 'open');
        else window.localStorage.removeItem(storageKey(id));
      } catch {
        // Not remembered.
      }
    }
    window.dispatchEvent(new CustomEvent(FOLD_ALL, { detail: open }));
  }
  return (
    <div className="flex justify-end gap-1">
      <Button variant="ghost" size="sm" onClick={() => all(true)}>
        <ChevronsUpDown className="size-4" aria-hidden /> Open all
      </Button>
      <Button variant="ghost" size="sm" onClick={() => all(false)}>
        <ChevronsDownUp className="size-4" aria-hidden /> Fold all
      </Button>
    </div>
  );
}
