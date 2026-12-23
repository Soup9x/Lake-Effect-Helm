'use client';

/**
 * Export, beside Import on My passwords: the person's own vault as a file.
 *
 * ASKS WHO YOU ARE EVERY TIME (password or sign-in provider, and the
 * authenticator code when there is one): the file is every password they keep.
 *
 * It is plain text, because that is what other password managers import. The
 * dialog says so before the download and again after it, as Import does.
 */
import { useState } from 'react';
import { Check, Download, FileDown, Loader2, TriangleAlert } from 'lucide-react';
import { ReauthFields, reauthCredentials, ticketSurvives, useReauthOptions } from './sso-confirm';
import { Button } from './ui/button';
import { Modal } from './ui/modal';
import { NETWORK_FAILURE, toApiResult } from '@/lib/ui/api';

type Format = 'json' | 'csv';

const FORMATS: { value: Format; label: string; hint: string }[] = [
  {
    value: 'json',
    label: 'Bitwarden JSON',
    hint: 'Keeps everything, including several websites per login. Bitwarden and Helm can import it, and so can many other password managers.',
  },
  {
    value: 'csv',
    label: 'CSV',
    hint: 'For browsers and spreadsheets. Only the first website of each login is included.',
  },
];

export function ExportVaultButton({ total, withCode }: { total: number; withCode: number }) {
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<Format>('json');
  const [includeTotp, setIncludeTotp] = useState(true);
  const [password, setPassword] = useState('');
  const [ticket, setTicket] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [wantsCode, setWantsCode] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const options = useReauthOptions(open);
  const askCode = wantsCode || Boolean(ticket && options?.totp);

  /** Also on every close, so a typed password does not stay in the tab. */
  function reset() {
    setFormat('json'); setIncludeTotp(true); setPassword(''); setTicket(null);
    setCode(''); setWantsCode(false); setError(null); setSaved(null);
  }

  function close() {
    setOpen(false);
    reset();
  }

  async function download() {
    setBusy(true);
    setError(null);
    try {
      // Raw fetch rather than apiFetch: the success body is the file itself,
      // and only a refusal comes back as the JSON envelope.
      const response = await fetch('/api/personal/vault/export', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...reauthCredentials({ password, ticket, code, askCode }), format, includeTotp }),
      });
      if (!response.ok) {
        const refusal = toApiResult(false, response.status, await response.json().catch(() => null));
        if (refusal.ok) return;
        if (ticket && !ticketSurvives(refusal.details)) setTicket(null);
        if (refusal.details?.secondFactor === 'totp') {
          setWantsCode(true);
          setError(wantsCode ? refusal.message : 'Enter the code from your authenticator app as well.');
          return;
        }
        setError(refusal.message);
        return;
      }
      const filename = /filename="([^"]+)"/.exec(response.headers.get('content-disposition') ?? '')?.[1]
        ?? `helm-my-passwords.${format}`;
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      anchor.click();
      URL.revokeObjectURL(url);
      setPassword(''); setTicket(null); setCode('');
      setSaved(filename);
    } catch {
      setError(NETWORK_FAILURE);
    } finally {
      setBusy(false);
    }
  }

  const confirmed = ticket ? !askCode || code.trim() !== '' : password.length > 0;

  return (
    <>
      <Button
        variant="secondary"
        size="sm"
        disabled={total === 0}
        title={total === 0 ? 'There is nothing to export yet' : undefined}
        onClick={() => { reset(); setOpen(true); }}
      >
        <FileDown aria-hidden />
        Export
      </Button>
      <Modal
        open={open}
        onOpenChange={(next) => { if (!next && !busy) close(); }}
        title="Export my passwords"
        icon={Download}
        description={`Downloads ${total === 1 ? 'your 1 login' : `all ${total} of your logins`} as one file. Nothing is removed from Helm.`}
        size="lg"
      >
        {saved ? (
          <div className="space-y-4">
            <div className="flex items-start gap-2 rounded-md border border-ok/30 bg-ok/5 px-3 py-2.5 text-sm">
              <Check className="mt-0.5 size-4 shrink-0 text-ok" aria-hidden />
              <span role="status" className="text-ink">
                Downloaded {saved}. Delete it as soon as you have used it, and empty the trash: it holds every password
                in plain text.
              </span>
            </div>
            <div className="flex justify-end border-t border-border pt-3">
              <Button variant="ghost" size="sm" onClick={close}>Close</Button>
            </div>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); void download(); }}>
            <p className="flex items-start gap-2 rounded-md border border-sev-warning/30 bg-sev-warning/5 px-3 py-2.5 text-sm text-ink">
              <TriangleAlert className="mt-0.5 size-4 shrink-0 text-sev-warning" aria-hidden />
              The file is not encrypted. Anybody who opens it can read every password in it, so do not email it or
              leave it in a shared or synced folder.
            </p>

            <fieldset className="space-y-2" disabled={busy}>
              <legend className="text-sm font-medium text-ink">File format</legend>
              {FORMATS.map((f) => (
                <label key={f.value} className="flex items-start gap-2 text-sm text-ink">
                  <input type="radio" name="vault-export-format" className="mt-0.5"
                         checked={format === f.value} onChange={() => setFormat(f.value)} />
                  <span>
                    {f.label}
                    <span className="block text-xs text-ink-muted">{f.hint}</span>
                  </span>
                </label>
              ))}
            </fieldset>

            {withCode > 0 && (
              <label className="flex items-start gap-2 text-sm text-ink">
                <input type="checkbox" className="mt-0.5" checked={includeTotp} disabled={busy}
                       onChange={(e) => setIncludeTotp(e.target.checked)} />
                <span>
                  Include one-time code setup keys ({withCode})
                  <span className="block text-xs text-ink-muted">
                    Needed for codes to work in another app. Whoever has the file can then make the codes too.
                  </span>
                </span>
              </label>
            )}

            <ReauthFields
              idPrefix="vault-export"
              options={options}
              password={password}
              onPassword={setPassword}
              ticket={ticket}
              onTicket={setTicket}
              askCode={askCode}
              code={code}
              onCode={setCode}
              onError={setError}
              passwordLabel="Your Helm password"
              passwordHint="Asked every time you export."
              autoFocus
              disabled={busy}
            />

            {error && <p role="alert" className="text-sm text-danger">{error}</p>}

            <div className="flex justify-end gap-2 border-t border-border pt-3">
              <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={close}>Cancel</Button>
              <Button type="submit" variant="cta" size="sm" disabled={busy || !confirmed}>
                {busy ? <Loader2 className="animate-spin" aria-hidden /> : <FileDown aria-hidden />}
                Download file
              </Button>
            </div>
          </form>
        )}
      </Modal>
    </>
  );
}
