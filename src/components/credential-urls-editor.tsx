'use client';

/**
 * A credential's websites (1390): one row per address, each with its match
 * rule, Bitwarden-style. Used by every form that edits a credential's
 * websites — Edit details, the client credential editor, a new secret and
 * the personal vault — so they all look and behave the same.
 *
 * Controlled: the parent holds the list. Blank rows are kept while editing
 * (the person may be about to type) and dropped by the server on save.
 */
import { Plus, X } from 'lucide-react';
import { Button } from './ui/button';
import { FieldHint, Input, Select } from './ui/field';
import {
  DEFAULT_URL_MATCH, MAX_CREDENTIAL_URLS, MAX_URI_LENGTH, URL_MATCH_LABELS, URL_MATCH_MODES,
  regexProblem, type CredentialUrl, type UrlMatchMode,
} from '@/lib/credentials/urls';

export function CredentialUrlsEditor({
  value,
  onChange,
  idPrefix = 'cred-url',
  disabled = false,
}: {
  value: CredentialUrl[];
  onChange: (next: CredentialUrl[]) => void;
  idPrefix?: string;
  disabled?: boolean;
}) {
  // Always at least one row to type into.
  const rows = value.length > 0 ? value : [{ uri: '', match: DEFAULT_URL_MATCH }];

  const update = (i: number, patch: Partial<CredentialUrl>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  const remove = (i: number) => onChange(rows.filter((_, j) => j !== i));
  const add = () => onChange([...rows, { uri: '', match: DEFAULT_URL_MATCH }]);

  return (
    <div className="space-y-2" data-testid="credential-urls">
      {rows.map((row, i) => {
        const problem = row.match === 'regex' && row.uri.trim() !== '' ? regexProblem(row.uri) : null;
        return (
          <div key={i} className="space-y-1">
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <Input
                id={`${idPrefix}-${i}`}
                aria-label={`Website ${i + 1}`}
                value={row.uri}
                onChange={(e) => update(i, { uri: e.target.value })}
                placeholder={row.match === 'regex' ? '^https://portal\\.acme\\.com/' : 'https://'}
                maxLength={MAX_URI_LENGTH}
                spellCheck={false}
                autoComplete="off"
                disabled={disabled}
                className="w-full min-w-0 font-mono text-xs sm:flex-1"
              />
              <div className="flex items-center gap-2">
                <Select
                  aria-label={`Match rule for website ${i + 1}`}
                  value={row.match}
                  onChange={(e) => update(i, { match: e.target.value as UrlMatchMode })}
                  title={URL_MATCH_LABELS[row.match].hint}
                  disabled={disabled}
                  className="sm:w-52"
                >
                  {URL_MATCH_MODES.map((m) => (
                    <option key={m} value={m}>
                      {URL_MATCH_LABELS[m].label}{m === DEFAULT_URL_MATCH ? ' (default)' : ''}
                    </option>
                  ))}
                </Select>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  onClick={() => remove(i)}
                  aria-label={`Remove website ${i + 1}`}
                  title="Remove this website"
                  disabled={disabled || (rows.length === 1 && row.uri === '')}
                >
                  <X aria-hidden />
                </Button>
              </div>
            </div>
            {problem ? (
              <p className="text-xs text-danger" role="alert">Not a valid regular expression: {problem}</p>
            ) : row.match !== DEFAULT_URL_MATCH ? (
              <FieldHint className="mt-0">{URL_MATCH_LABELS[row.match].hint}</FieldHint>
            ) : null}
          </div>
        );
      })}
      <div className="flex items-center justify-between gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          onClick={add}
          disabled={disabled || rows.length >= MAX_CREDENTIAL_URLS}
        >
          <Plus className="size-3.5" aria-hidden />
          Add website
        </Button>
        <span className="text-xs text-ink-faint">
          The first one is the main website. The browser extension matches every one by its rule.
        </span>
      </div>
    </div>
  );
}

/** The list as a request body: blank rows dropped, addresses trimmed. */
export function urlsForRequest(list: CredentialUrl[]): CredentialUrl[] {
  return list.map((r) => ({ uri: r.uri.trim(), match: r.match })).filter((r) => r.uri !== '');
}

/** Whether two lists say the same thing once blanks are dropped. Order counts: the first is the main one. */
export function sameUrls(a: CredentialUrl[], b: CredentialUrl[]): boolean {
  return JSON.stringify(urlsForRequest(a)) === JSON.stringify(urlsForRequest(b));
}
