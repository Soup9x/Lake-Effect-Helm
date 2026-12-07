'use client';

/**
 * Administration → Updates: the GitHub repository Helm updates from (1430),
 * and Change… behind the password.
 *
 * Saving it moves the update check and the extension download links straight
 * away. The server's own checkout follows within a minute when the updater is
 * installed (it checks the new address first); without the updater, the card
 * shows the one git command to run instead.
 */
import { useState } from 'react';
import { CheckCircle2, Clock, GitBranch, Loader2, Pencil, TriangleAlert } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { FieldHint, Input, Label } from '@/components/ui/field';
import { Modal } from '@/components/ui/modal';
import { CopyValueButton } from '@/components/copy-value-button';
import { apiFetch } from '@/lib/ui/api';
import { formatDateTime } from '@/lib/ui/format';
import type { UpdateSource } from '@/lib/updates/source';
import { ReauthFields, reauthCredentials, ticketSurvives, useReauthOptions } from '@/components/sso-confirm';

export function UpdateSourceCard({
  source,
  branch,
  installDir,
  updaterInstalled,
  onChanged,
}: {
  source: UpdateSource;
  branch: string;
  installDir: string;
  updaterInstalled: boolean;
  onChanged: (source: UpdateSource) => void;
}) {
  const [open, setOpen] = useState(false);
  const [repo, setRepo] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [wantsCode, setWantsCode] = useState(false);
  const [ticket, setTicket] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const options = useReauthOptions(open);
  const askCode = wantsCode || Boolean(ticket && options?.totp);

  const start = () => {
    setRepo(source.repo);
    setPassword('');
    setCode('');
    setWantsCode(false);
    setTicket(null);
    setError(null);
    setOpen(true);
  };

  const send = async (withTicket: string | null) => {
    setError(null);
    setBusy(true);
    try {
      const result = await apiFetch<{ source: UpdateSource; renamedFrom: string | null }>('/api/tenant/updates/source', {
        method: 'PUT',
        json: { repo, ...reauthCredentials({ password, ticket: withTicket, code, askCode }) },
      });
      if (result.ok) {
        setOpen(false);
        setNotice(result.value.renamedFrom
          ? `GitHub says ${result.value.renamedFrom} is now called ${result.value.source.repo}, so that name was saved.`
          : null);
        onChanged(result.value.source);
        return;
      }
      if (withTicket && !ticketSurvives(result.details)) setTicket(null);
      if (result.details?.secondFactor === 'totp') {
        setWantsCode(true);
        setError(wantsCode ? result.message : 'Enter the code from your authenticator app as well.');
        return;
      }
      setError(result.message);
    } finally {
      setBusy(false);
    }
  };

  const url = `https://github.com/${source.repo}`;
  const commands = [`cd ${installDir}`, `git remote set-url origin ${url}.git`].join('\n');

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex flex-wrap items-center gap-2">
          <GitBranch className="size-4 text-ink-faint" aria-hidden /> Where updates come from
          <Button variant="secondary" size="sm" className="ml-auto" onClick={start}>
            <Pencil aria-hidden /> Change…
          </Button>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <dl className="grid grid-cols-[max-content_1fr] gap-x-4 gap-y-1">
          <dt className="text-ink-muted">Repository</dt>
          <dd className="flex flex-wrap items-center gap-2">
            <a href={url} target="_blank" rel="noreferrer" className="font-mono text-brand underline-offset-4 hover:underline">
              {source.repo}
            </a>
            <span className="text-ink-muted">· {branch}</span>
            {source.state === 'default' && <Badge tone="neutral">Default</Badge>}
          </dd>
          {source.setAt && (
            <>
              <dt className="text-ink-muted">Changed</dt>
              <dd suppressHydrationWarning>
                {formatDateTime(source.setAt)}{source.setBy && ` by ${source.setBy}`}
                {source.previousRepo && <span className="text-ink-muted"> · was {source.previousRepo}</span>}
              </dd>
            </>
          )}
          {source.state !== 'default' && (
            <>
              <dt className="text-ink-muted">On the server</dt>
              <dd>
                {source.state === 'applied' && (
                  <span className="inline-flex items-center gap-1.5 text-ok">
                    <CheckCircle2 className="size-3.5" aria-hidden /> Pulls from here
                    {source.checkedAt && <span className="text-ink-muted" suppressHydrationWarning>(checked {formatDateTime(source.checkedAt)})</span>}
                  </span>
                )}
                {source.state === 'pending' && (
                  <span className="inline-flex items-center gap-1.5 text-ink-muted">
                    <Clock className="size-3.5" aria-hidden />
                    {updaterInstalled
                      ? 'Waiting for the updater to check the new address and switch (within a minute).'
                      : 'Not switched yet: the updater is not running on the server.'}
                  </span>
                )}
                {source.state === 'failed' && <span className="text-danger">Not switched</span>}
              </dd>
            </>
          )}
        </dl>

        {source.state === 'failed' && source.error && (
          <p className="flex items-start gap-2 rounded-md border border-warning/40 bg-warning/10 p-2 text-warning">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>{source.error}</span>
          </p>
        )}
        {notice && <p className="text-ink-muted">{notice}</p>}

        <p className="text-ink-muted">
          Helm checks this repository for updates, installs from it, and links the browser extension download to
          its releases. Change it here after renaming or moving the repository on GitHub; Helm only accepts the
          same repository under its new name.
        </p>

        {source.state === 'pending' && !updaterInstalled && (
          <div className="space-y-2">
            <p className="text-ink-muted">To switch the server by hand, in a terminal on the Helm server:</p>
            <div className="flex items-start gap-2 rounded-md border border-border bg-surface-sunken p-3">
              <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-xs leading-relaxed text-ink">{commands}</pre>
              <CopyValueButton value={commands} label="Copy the commands" />
            </div>
          </div>
        )}
      </CardContent>

      <Modal
        open={open}
        onOpenChange={(next) => !next && !busy && setOpen(false)}
        title="Change where updates come from"
        description="For after you rename or move the repository on GitHub. Helm asks GitHub first and only accepts the same repository under its new name, never a fork or a different one, because the next update installs code from it."
        icon={GitBranch}
      >
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void send(ticket);
          }}
          className="space-y-3"
        >
          <div className="space-y-1">
            <Label htmlFor="update-source-repo">GitHub repository</Label>
            <Input
              id="update-source-repo"
              value={repo}
              onChange={(e) => setRepo(e.target.value)}
              placeholder="owner/name"
              autoComplete="off"
              spellCheck={false}
              required
              disabled={busy}
            />
            <FieldHint>owner/name, or its github.com address.</FieldHint>
          </div>
          <ReauthFields
            idPrefix="update-source"
            options={options}
            password={password}
            onPassword={setPassword}
            ticket={ticket}
            onTicket={setTicket}
            askCode={askCode}
            code={code}
            onCode={setCode}
            onError={setError}
            onSsoConfirmed={(next) => {
              if (!options?.totp) void send(next);
            }}
            passwordHint="Asked every time: this decides what code the server installs."
            disabled={busy}
          />
          {error && (
            <p className="flex items-start gap-2 text-sm text-danger">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" aria-hidden /> {error}
            </p>
          )}
          <div className="flex justify-end gap-2 pt-1">
            <Button type="button" variant="ghost" onClick={() => setOpen(false)} disabled={busy}>Cancel</Button>
            {(ticket || !options?.sso || password.length > 0) && (
              <Button
                type="submit"
                variant="primary"
                disabled={busy || repo.trim() === '' || (ticket ? askCode && code.trim() === '' : password.length === 0)}
              >
                {busy && <Loader2 className="animate-spin" aria-hidden />}
                Save
              </Button>
            )}
          </div>
        </form>
      </Modal>
    </Card>
  );
}
