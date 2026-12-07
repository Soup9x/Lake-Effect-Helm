'use client';

/**
 * Watchdog (1440): tokens an outside monitor presents to GET /api/watchdog,
 * so somebody hears about it when Helm or its background worker stops.
 *
 * The token is shown once, when it is made, and only its prefix afterwards.
 */
import { useState, type FormEvent } from 'react';
import { Ban, Check, Copy, Loader2, Plus, ShieldAlert, Trash2 } from 'lucide-react';
import { Button } from './ui/button';
import { FoldCard } from './fold-card';
import { FieldHint, Input, Label } from './ui/field';
import { Badge } from './ui/badge';
import { Modal } from './ui/modal';
import { Table, TableBody, TableCell, TableEmpty, TableHead, TableHeader, TableRow } from './ui/table';
import { formatDateTime } from '@/lib/ui/format';
import { apiFetch, type Feedback } from '@/lib/ui/api';
import { copyFailureMessage, copyUnaudited } from '@/lib/ui/clipboard';
import type { WatchdogTokenRow } from '@/lib/watchdog/status';

export function WatchdogSettingsCard({ initial, canManage, origin }: {
  initial: WatchdogTokenRow[];
  canManage: boolean;
  /** Helm's address as the browser reached it, for the check address shown with a new token. */
  origin: string;
}) {
  const [tokens, setTokens] = useState(initial);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState('Cloudflare watchdog');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [made, setMade] = useState<{ token: string; name: string } | null>(null);
  const [copied, setCopied] = useState<'token' | 'url' | null>(null);
  const [notice, setNotice] = useState<Feedback>(null);
  const [rowBusy, setRowBusy] = useState<string | null>(null);

  const live = tokens.filter((t) => !t.revokedAt);
  const revokedCount = tokens.length - live.length;
  const lastUsed = live.map((t) => t.lastUsedAt).filter((v): v is string => !!v).sort().at(-1) ?? null;

  function openNew() {
    setName('Cloudflare watchdog');
    setError(null);
    setMade(null);
    setCopied(null);
    setOpen(true);
  }

  async function create(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const result = await apiFetch<{ token: string; tokens: WatchdogTokenRow[] }>('/api/integrations/watchdog', {
        method: 'POST',
        json: { name: name.trim() },
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setTokens(result.value.tokens);
      setMade({ token: result.value.token, name: name.trim() });
    } finally {
      setBusy(false);
    }
  }

  async function remove(token: WatchdogTokenRow, permanently: boolean) {
    const question = permanently
      ? `Delete ${token.name} from this list? It is already revoked; the audit log keeps a record of it.`
      : `Revoke ${token.name}? The watchdog using it stops getting answers straight away, and will alert that it cannot check Helm.`;
    if (!window.confirm(question)) return;
    setRowBusy(token.id);
    try {
      const result = await apiFetch<{ tokens: WatchdogTokenRow[] }>(
        `/api/integrations/watchdog/${token.id}${permanently ? '?permanently=1' : ''}`, { method: 'DELETE' });
      if (!result.ok) {
        setNotice({ ok: false, message: result.message });
        return;
      }
      setTokens(result.value.tokens);
      setNotice({ ok: true, message: `${token.name} ${permanently ? 'deleted' : 'revoked'}.` });
    } finally {
      setRowBusy(null);
    }
  }

  const checkUrl = `${origin.replace(/\/+$/, '')}/api/watchdog`;

  async function copy(what: 'token' | 'url', value: string) {
    const outcome = await copyUnaudited(value);
    setCopied(outcome === 'copied' ? what : null);
    setError(copyFailureMessage(outcome));
  }

  return (
    <FoldCard
      id="watchdog"
      title={<><ShieldAlert className="size-4 text-ink-faint" aria-hidden /> Watchdog</>}
      badge={live.length > 0 ? <Badge tone="ok">{live.length} live</Badge> : null}
      summary={live.length === 0
        ? 'No watchdog tokens'
        : `${live.length} live ${live.length === 1 ? 'token' : 'tokens'}${lastUsed ? ` · last check ${formatDateTime(lastUsed)}` : ' · not used yet'}`}
      contentClassName="space-y-4"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <p className="max-w-3xl text-sm text-ink-muted">
          Lets a monitor outside Helm, such as the Cloudflare Worker in Helm&rsquo;s <code>watchdog</code> folder,
          check every few minutes that Helm is up and that its background worker is still running jobs and syncs,
          and alert you when that changes. The check answers with problems in words and never names a client,
          a device or a person.
        </p>
        {canManage && (
          <Button variant="secondary" size="sm" onClick={openNew}>
            <Plus className="size-4" aria-hidden /> Make a watchdog token
          </Button>
        )}
      </div>

      {notice && (
        <p role={notice.ok ? undefined : 'alert'} className={notice.ok ? 'text-sm text-ok' : 'text-sm text-danger'}>
          {notice.message}
        </p>
      )}

      <Table>
        <TableHeader>
          <TableRow className="hover:bg-transparent">
            <TableHead>Token</TableHead>
            <TableHead>Made</TableHead>
            <TableHead>Last check</TableHead>
            {canManage && <TableHead className="sr-only">Actions</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {tokens.length === 0 && <TableEmpty colSpan={canManage ? 4 : 3}>No watchdog tokens yet.</TableEmpty>}
          {tokens.map((t) => (
            <TableRow key={t.id} className={t.revokedAt ? 'opacity-60' : undefined}>
              <TableCell>
                <span className="font-medium">{t.name}</span>
                {t.revokedAt && <Badge tone="neutral" className="ml-2">Revoked</Badge>}
                <span className="block font-mono text-xs text-ink-faint">{t.prefix}…</span>
              </TableCell>
              <TableCell className="text-ink-muted">
                {formatDateTime(t.createdAt)}
                {t.createdByName && <span className="block text-xs text-ink-faint">by {t.createdByName}</span>}
              </TableCell>
              <TableCell className="text-ink-muted">
                {t.lastUsedAt ? formatDateTime(t.lastUsedAt) : 'Not yet'}
                {t.useCount > 0 && <span className="block text-xs text-ink-faint">{t.useCount === 1 ? 'once' : `${t.useCount} checks`}</span>}
              </TableCell>
              {canManage && (
                <TableCell>
                  <div className="flex justify-end">
                    <Button variant="ghost" size="sm" onClick={() => remove(t, !!t.revokedAt)} disabled={rowBusy !== null}
                      aria-label={`${t.revokedAt ? 'Delete' : 'Revoke'} ${t.name}`}>
                      {rowBusy === t.id
                        ? <Loader2 className="size-4 animate-spin" aria-hidden />
                        : t.revokedAt ? <Trash2 className="size-4" aria-hidden /> : <Ban className="size-4" aria-hidden />}
                      {t.revokedAt ? 'Delete' : 'Revoke'}
                    </Button>
                  </div>
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>

      {!canManage && <p className="text-xs text-ink-faint">Making watchdog tokens requires tenant settings access.</p>}
      {canManage && (live.length > 0 || revokedCount > 0) && (
        <p className="text-xs text-ink-faint">
          {live.length > 0 && 'A token is only shown when it is made. If you lose one, revoke it and make another. '}
          {revokedCount > 0 && 'A revoked token no longer works; delete it to clear it from this list.'}
        </p>
      )}

      <Modal open={open} onOpenChange={setOpen} icon={ShieldAlert} size="lg"
        title={made ? `${made.name}: your token` : 'Make a watchdog token'}>
        {!made ? (
          <form onSubmit={create} className="space-y-4">
            <div>
              <Label htmlFor="watchdog-name">Name</Label>
              <Input id="watchdog-name" required maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
              <FieldHint>So you can tell tokens apart, for example where the monitor runs.</FieldHint>
            </div>
            {error && <p role="alert" className="text-sm text-danger">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setOpen(false)}>Cancel</Button>
              <Button type="submit" variant="primary" size="sm" disabled={busy}>
                {busy && <Loader2 className="size-4 animate-spin" aria-hidden />}
                Make token
              </Button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <p className="text-sm text-ink-muted">
              Copy this now. Helm keeps only a fingerprint of it, so it cannot be shown again.
            </p>
            <div>
              <Label htmlFor="watchdog-token">Token (the Worker&rsquo;s <code>HELM_WATCHDOG_TOKEN</code> secret)</Label>
              <div className="flex gap-2">
                <Input id="watchdog-token" readOnly value={made.token} className="min-w-0 flex-1 font-mono text-xs"
                  onFocus={(e) => e.currentTarget.select()} />
                <Button type="button" variant="primary" size="sm" onClick={() => copy('token', made.token)}>
                  {copied === 'token' ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
                  {copied === 'token' ? 'Copied' : 'Copy'}
                </Button>
              </div>
            </div>
            <div>
              <Label htmlFor="watchdog-url">Check address (the Worker&rsquo;s <code>HELM_URL</code>)</Label>
              <div className="flex gap-2">
                <Input id="watchdog-url" readOnly value={checkUrl} className="min-w-0 flex-1 font-mono text-xs"
                  onFocus={(e) => e.currentTarget.select()} />
                <Button type="button" variant="secondary" size="sm" onClick={() => copy('url', checkUrl)}>
                  {copied === 'url' ? <Check className="size-4" aria-hidden /> : <Copy className="size-4" aria-hidden />}
                  {copied === 'url' ? 'Copied' : 'Copy'}
                </Button>
              </div>
              <FieldHint>
                The monitor sends the token as <code>Authorization: Bearer &lt;token&gt;</code>. Add <code>?strict=1</code> for
                a monitor that only looks at the status code: a problem then answers 503.
              </FieldHint>
            </div>
            {error && <p role="alert" className="text-sm text-danger">{error}</p>}
            <div className="flex justify-end">
              <Button type="button" variant="secondary" size="sm" onClick={() => setOpen(false)}>Done</Button>
            </div>
          </div>
        )}
      </Modal>
    </FoldCard>
  );
}
