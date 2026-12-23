/**
 * The Starred / Recently opened card above the clients table.
 *
 * WHY BOTH, WHEN THE TABLE ALREADY SORTS STARRED CLIENTS FIRST. They answer
 * different questions. Favourites is "the six clients I own", which is stable
 * for months. Recents is "the client I was in before lunch", which is stable
 * for an hour and is the one that actually saves a search. A technician
 * carrying four tickets does not want to read a table to resume one of them.
 *
 * RECENTS IS CLIENTS ONLY, filtered from a list that also holds assets. The
 * header dropdown (feature #1) is the place for mixed types with type icons;
 * a row of client avatars that silently included a firewall would be lying
 * about what the row is.
 *
 * Server component. It renders links and initials, so there is no reason to
 * ship it to the browser.
 */
import Link from 'next/link';
import { Clock, Star } from 'lucide-react';
import { ClientAvatar } from './client-avatar';
import type { FavoriteClient, RecentItem } from '@/lib/workspace/queries';

/** The point where a row stops being scannable. */
const RECENT_LIMIT = 6;

function Section({
  icon,
  label,
  children,
}: {
  icon: React.ReactNode;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <h2 className="flex items-center gap-1.5 text-sm font-semibold text-ink">
        {icon}
        {label}
      </h2>
      {/* Scrolls rather than wraps: a section that becomes three rows pushes
          the table off the screen, which is the thing people came for.
          The scroll bar is see-through until the row is pointed at or tabbed
          into. Its space stays reserved, so nothing jumps when it appears. */}
      <div className="flex min-w-0 gap-2 overflow-x-auto pb-1 [scrollbar-color:transparent_transparent] focus-within:[scrollbar-color:auto] hover:[scrollbar-color:auto]">
        {children}
      </div>
    </section>
  );
}

function Tile({
  href,
  name,
  logoUrl,
}: {
  href: string;
  name: string;
  logoUrl: string | null | undefined;
}) {
  return (
    <Link
      href={href}
      title={name}
      className="flex shrink-0 items-center gap-2 rounded-lg border border-border bg-surface-raised px-2.5 py-1.5 text-sm text-ink transition-colors hover:border-brand hover:text-brand"
    >
      <ClientAvatar name={name} logoUrl={logoUrl} size="sm" />
      {/* Truncated, not abbreviated: "Northwind Managed Serv…" is readable and
          an initials-only tile is a guessing game. */}
      <span className="max-w-[12rem] truncate">{name}</span>
    </Link>
  );
}

export function ClientStrip({
  recents,
  favorites,
  logos,
}: {
  recents: readonly RecentItem[];
  favorites: readonly FavoriteClient[];
  /** organizationId → logo_url, so neither query has to carry the column. */
  logos: ReadonlyMap<string, string | null>;
}) {
  // A starred client is already one click away in Starred, so Recent leaves
  // it out: the same name twice in two rows is noise, not information.
  const starred = new Set(favorites.map((f) => f.organizationId));
  const recentClients = recents
    .filter((item) => item.kind === 'client' && !starred.has(item.id))
    .slice(0, RECENT_LIMIT);

  // Nothing to show on a first visit, and an empty card with two headings is
  // worse than no card: it reserves space to say nothing.
  if (recentClients.length === 0 && favorites.length === 0) return null;

  // One card, two clearly headed sections: Starred first because it is the
  // stable list, then Recent. Side by side on wide screens, stacked on phones.
  return (
    <div
      className={`grid gap-4 rounded-lg border border-border bg-surface p-4 lg:gap-6 ${
        favorites.length > 0 && recentClients.length > 0 ? 'lg:grid-cols-2' : ''
      }`}
    >
      {favorites.length > 0 && (
        <Section icon={<Star className="size-4 text-ink-faint" aria-hidden />} label="Starred">
          {favorites.map((favorite) => (
            <Tile
              key={favorite.organizationId}
              href={`/organizations/${favorite.organizationId}`}
              name={favorite.name}
              logoUrl={logos.get(favorite.organizationId)}
            />
          ))}
        </Section>
      )}
      {recentClients.length > 0 && (
        <Section icon={<Clock className="size-4 text-ink-faint" aria-hidden />} label="Recently opened">
          {recentClients.map((item) => (
            <Tile
              key={item.id}
              href={item.href}
              name={item.name}
              logoUrl={logos.get(item.id)}
            />
          ))}
        </Section>
      )}
    </div>
  );
}
