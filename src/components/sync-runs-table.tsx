'use client';

/**
 * The "Recent runs" table every syncing integration card shows: when each run
 * started, how it ended (with the error when it did not succeed), and what it
 * counted. One copy, so NinjaOne, Action1, SentinelOne and Microsoft 365 read
 * the same way.
 */
import { Loader2 } from 'lucide-react';
import { Badge, type BadgeTone } from './ui/badge';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import { formatDateTime } from '@/lib/ui/format';

export interface SyncRunRow {
  id: string;
  status: string;
  requestedAt: string | null;
  startedAt: string | null;
  seen: number;
  created: number;
  updated: number;
  skipped: number;
  failed: number;
  error: string | null;
  /** Set where one card covers several connections (Microsoft 365: one per client). */
  clientName?: string | null;
}

export const RUN_TONE: Record<string, BadgeTone> = {
  success: 'ok', partial: 'warning', failed: 'danger', running: 'brand', queued: 'neutral', cancelled: 'neutral',
};

export function runStatusLabel(status: string): string {
  return status === 'queued' ? 'waiting to start' : status;
}

export function RecentRunsTable({ runs, showClient = false }: { runs: SyncRunRow[]; showClient?: boolean }) {
  if (runs.length === 0) return null;
  return (
    <section className="space-y-2">
      <h3 className="text-sm font-medium text-ink">Recent runs</h3>
      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Started</TableHead>
            {showClient && <TableHead>Client</TableHead>}
            <TableHead>Result</TableHead>
            <TableHead className="text-right">Seen</TableHead>
            <TableHead className="text-right">New</TableHead>
            <TableHead className="text-right">Updated</TableHead>
            <TableHead className="text-right">Not imported</TableHead>
            <TableHead className="text-right">Failed</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {runs.map((run) => (
            <TableRow key={run.id}>
              <TableCell className="text-ink-muted">
                {run.startedAt ? formatDateTime(run.startedAt)
                  : run.requestedAt ? `Asked ${formatDateTime(run.requestedAt)}` : '—'}
              </TableCell>
              {showClient && <TableCell className="font-medium">{run.clientName ?? '—'}</TableCell>}
              <TableCell>
                <Badge tone={RUN_TONE[run.status] ?? 'neutral'}>
                  {(run.status === 'queued' || run.status === 'running') && <Loader2 className="size-3 animate-spin" aria-hidden />}
                  {runStatusLabel(run.status)}
                </Badge>
                {run.error && <span className="mt-1 block max-w-md text-xs text-ink-muted">{run.error}</span>}
              </TableCell>
              <TableCell className="text-right tabular-nums">{run.seen}</TableCell>
              <TableCell className="text-right tabular-nums">{run.created}</TableCell>
              <TableCell className="text-right tabular-nums">{run.updated}</TableCell>
              <TableCell className="text-right tabular-nums">{run.skipped}</TableCell>
              <TableCell className="text-right tabular-nums">{run.failed}</TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </section>
  );
}
