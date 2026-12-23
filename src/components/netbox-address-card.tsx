'use client';

/**
 * The IP addresses and ranges NetBox has in a network (1640), and how full it
 * is. Read-only: they are kept in NetBox and the sync replaces the list.
 */
import { useMemo, useState } from 'react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { Badge } from './ui/badge';
import { Input } from './ui/field';
import { Pager, usePage } from './ui/pager';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from './ui/table';
import type { Usage } from '@/lib/netbox/addresses';

export interface NetBoxAddressRow {
  id: string;
  first: string;
  last: string | null;
  status: string | null;
  role: string | null;
  dnsName: string | null;
  assignedTo: string | null;
  description: string | null;
  otherTenant: string | null;
}

const number = new Intl.NumberFormat('en-US');

export function NetBoxAddressCard({ rows, total, usage }: {
  rows: NetBoxAddressRow[];
  /** More than `rows` when the network has too many to send. */
  total: number;
  /** Null for IPv6. */
  usage: Usage | null;
}) {
  const [query, setQuery] = useState('');
  const matching = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return rows;
    return rows.filter((r) => [r.first, r.last, r.status, r.role, r.dnsName, r.assignedTo, r.description, r.otherTenant]
      .some((v) => v?.toLowerCase().includes(q)));
  }, [rows, query]);
  const page = usePage(matching, 15);
  const share = (n: number) => (usage && usage.usable > 0 ? `${(n / usage.usable) * 100}%` : '0%');

  return (
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2">
        <CardTitle>IP addresses</CardTitle>
        <span className="text-xs text-ink-faint">Kept in NetBox</span>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {usage && (
          <div className="space-y-2">
            <div className="flex h-2 overflow-hidden rounded-full bg-surface-sunken" aria-hidden>
              <span className="bg-brand-fill" style={{ width: share(usage.used) }} />
              <span className="bg-ink-faint" style={{ width: share(usage.inRanges) }} />
            </div>
            <p className="flex flex-wrap gap-x-5 gap-y-1 text-ink-muted">
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-brand-fill" aria-hidden />
                <span><span className="font-medium tabular-nums text-ink">{number.format(usage.used)}</span> used</span>
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-ink-faint" aria-hidden />
                <span><span className="font-medium tabular-nums text-ink">{number.format(usage.inRanges)}</span> more in ranges</span>
              </span>
              <span className="flex items-center gap-1.5">
                <span className="size-2 rounded-full border border-border-strong bg-surface-sunken" aria-hidden />
                <span><span className="font-medium tabular-nums text-ink">{number.format(usage.free)}</span> free of {number.format(usage.usable)}</span>
              </span>
            </p>
          </div>
        )}
        {rows.length === 0 ? (
          <p className="text-ink-faint">NetBox has no addresses or ranges in this network.</p>
        ) : (
          <>
            {rows.length > 15 && (
              <Input type="search" aria-label="Search IP addresses" placeholder="Search" className="w-64 max-w-full"
                value={query} onChange={(e) => { setQuery(e.target.value); page.setPage(0); }} />
            )}
            <Table>
              <TableHeader>
                <TableRow className="hover:bg-transparent">
                  <TableHead>Address</TableHead>
                  <TableHead>Used by</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Description</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {page.rows.map((r) => (
                  <TableRow key={`${r.last ? 'range' : 'address'}:${r.id}`}>
                    <TableCell className="whitespace-nowrap font-mono text-xs text-ink">
                      {r.first}{r.last && <> &ndash; {r.last}</>}
                    </TableCell>
                    <TableCell>
                      {r.assignedTo ?? r.dnsName ?? (r.last ? <span className="text-ink-faint">Range</span> : <span className="text-ink-faint">&mdash;</span>)}
                      {r.assignedTo && r.dnsName && <span className="block text-xs text-ink-faint">{r.dnsName}</span>}
                      {r.otherTenant && <span className="block text-xs text-ink-faint">NetBox tenant: {r.otherTenant}</span>}
                    </TableCell>
                    <TableCell className="whitespace-nowrap">
                      {r.status && <Badge tone={r.status === 'Active' ? 'ok' : 'neutral'}>{r.status}</Badge>}
                      {r.role && <span className="ml-2 text-xs text-ink-muted">{r.role}</span>}
                    </TableCell>
                    <TableCell className="text-ink-muted">{r.description}</TableCell>
                  </TableRow>
                ))}
                {matching.length === 0 && (
                  <TableRow className="hover:bg-transparent">
                    <TableCell colSpan={4} className="text-ink-faint">Nothing matches.</TableCell>
                  </TableRow>
                )}
              </TableBody>
            </Table>
            <Pager {...page} noun="entries" />
            {total > rows.length && (
              <p className="text-xs text-ink-faint">
                The first {number.format(rows.length)} of {number.format(total)}. The rest are in NetBox.
              </p>
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
