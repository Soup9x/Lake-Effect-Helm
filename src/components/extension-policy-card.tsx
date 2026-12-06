'use client';

/**
 * Administration → Browser extensions: require every paired browser to lock
 * the extension with a PIN or a password (1300), and who may have Elevated
 * passwords copied and filled by it (1400).
 */
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Lock } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from './ui/card';
import { apiFetch } from '@/lib/ui/api';
import { formatDateTime } from '@/lib/ui/format';
import { Select } from './ui/field';

interface Policy {
  requireLock: boolean;
  elevatedFillMinRank: number | null;
  updatedAt: string | Date | null;
}

/** Mirrors ELEVATED_FILL_CHOICES in src/lib/extension/policy.ts (server-only module). */
const ELEVATED_CHOICES: readonly { rank: number | null; label: string }[] = [
  { rank: null, label: 'Nobody (Standard passwords only)' },
  { rank: 100, label: 'Super Administrators' },
  { rank: 80, label: 'Tier 3 Engineers and above' },
  { rank: 60, label: 'Tier 2 Technicians and above' },
];

export function ExtensionPolicyCard({ initial }: { initial: Policy }) {
  const router = useRouter();
  const [policy, setPolicy] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  async function change(json: { requireLock: boolean } | { elevatedFillMinRank: number | null }) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await apiFetch<{ policy: Policy }>('/api/tenant/extension-policy', {
        method: 'PUT',
        json,
      });
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setPolicy(result.value.policy);
      if ('requireLock' in json) {
        setNotice(
          result.value.policy.requireLock
            ? 'On. A browser without a lock is refused from its next request, and its extension says how to set one.'
            : 'Off. Locking the extension is each person’s choice again.',
        );
      } else {
        const choice = ELEVATED_CHOICES.find((c) => c.rank === result.value.policy.elevatedFillMinRank);
        setNotice(
          result.value.policy.elevatedFillMinRank === null
            ? 'Off. The extension fills Standard passwords only.'
            : `On for ${choice?.label ?? 'the chosen roles'}. Their extension can fill Elevated passwords from its next lookup.`,
        );
      }
      router.refresh();
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Lock className="size-4 text-ink-faint" aria-hidden /> Lock
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-3">
        <label className="flex items-start gap-2 text-sm text-ink">
          <input type="checkbox" checked={policy.requireLock} disabled={busy}
            onChange={(e) => void change({ requireLock: e.target.checked })}
            className="mt-0.5 size-4 rounded border-border-strong" />
          <span>
            Require a PIN or password lock on the extension
            <span className="block text-xs text-ink-muted">
              A locked extension keeps its pairing sealed, so it asks for the PIN or password after the
              browser restarts and after it sits unused. With this on, Helm refuses a paired browser
              that has no lock until its owner sets one in the extension’s settings. Extensions older
              than 0.7.0 cannot report a lock and are refused until they are updated.
            </span>
          </span>
        </label>
        <div className="space-y-1.5 border-t border-border pt-3">
          <label htmlFor="extension-elevated-fill" className="block text-sm font-medium text-ink">
            Elevated passwords in the extension
          </label>
          <Select
            id="extension-elevated-fill"
            value={policy.elevatedFillMinRank === null ? '' : String(policy.elevatedFillMinRank)}
            disabled={busy}
            onChange={(e) => void change({ elevatedFillMinRank: e.target.value === '' ? null : Number(e.target.value) })}
            className="sm:w-80"
          >
            {ELEVATED_CHOICES.map((c) => (
              <option key={c.label} value={c.rank === null ? '' : String(c.rank)}>{c.label}</option>
            ))}
          </Select>
          <span className="block text-xs text-ink-muted">
            Who may copy and fill passwords marked Elevated from the browser extension. Critical
            passwords, and any set to ask for the password again or for a reason, still stay in Helm.
            Every fill is recorded in the audit log.
          </span>
        </div>
        {error && <p role="alert" className="text-sm text-danger">{error}</p>}
        {notice && <p className="text-sm text-ok">{notice}</p>}
        {policy.updatedAt && (
          <p className="text-xs text-ink-faint">Last changed {formatDateTime(new Date(policy.updatedAt))}</p>
        )}
      </CardContent>
    </Card>
  );
}
