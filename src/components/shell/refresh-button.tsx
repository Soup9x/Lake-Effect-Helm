'use client';

/**
 * Reload what the page shows without a full browser reload: the server
 * component re-runs its queries and React swaps the new rows in, keeping
 * scroll, ticked rows and the List / Pictures choice. Used on the Documents
 * directory, where someone else may have uploaded or moved things since the
 * page opened.
 */
import { useTransition } from 'react';
import { useRouter } from 'next/navigation';
import { RefreshCw } from 'lucide-react';
import { Button } from '../ui/button';
import { cn } from '@/lib/ui/cn';

export function RefreshButton({ label = 'Refresh' }: { label?: string }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  return (
    <Button
      variant="secondary"
      size="sm"
      disabled={pending}
      title="Reload this folder's list"
      aria-busy={pending}
      onClick={() => startTransition(() => router.refresh())}
    >
      <RefreshCw className={cn('size-3.5', pending && 'animate-spin')} aria-hidden />
      <span className="hidden sm:inline">{label}</span>
      <span className="sr-only sm:hidden">{label}</span>
    </Button>
  );
}
