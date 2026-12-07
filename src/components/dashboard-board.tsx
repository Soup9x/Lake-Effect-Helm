'use client';

import {
  createContext, useContext, useMemo, useState, useTransition, type CSSProperties, type ReactNode,
} from 'react';
import { useRouter } from 'next/navigation';
import {
  ArrowDown, ArrowUp, Check, GripVertical, LayoutDashboard, PanelLeft, PanelRight, Plus,
  RectangleHorizontal, RotateCcw, Users, X,
} from 'lucide-react';
import {
  HEIGHT_LABEL, HEIGHT_REM, HEIGHTS, WIDGETS, WIDGET_KEYS, moveWidget, readPlacement, reorder,
  toBands, wideOf, type Placement, type WidgetColumn, type WidgetHeight, type WidgetKey,
  type WidgetPlacement,
} from '@/lib/workspace/widgets';
import { cn } from '@/lib/ui/cn';
import { apiFetch } from '@/lib/ui/api';
import { Button } from './ui/button';

/**
 * The dashboard's widgets, laid out in bands of two stacking columns, and
 * arranged in place (1420).
 *
 * WHY COLUMNS RATHER THAN ROWS. The old grid placed widgets row by row, so a
 * tall widget beside a short one left a hole under the short one until the
 * next row started. Here each band has two independent columns: everything
 * placed on the right stacks under the widget above it, whatever the left is
 * doing. A full-width widget ends the band. toBands() is the one definition of
 * that, shared with nothing else so it cannot drift.
 *
 * WHY EDIT IN PLACE, NOT IN A POPOVER. A list of titles in a popover says
 * nothing about how tall each widget is, which is exactly what somebody is
 * arranging around. Editing on the dashboard itself shows the result as it
 * will be. Every control is also a button (column, height, up, down, remove),
 * so dragging is a shortcut, not the only way: the same reasoning the popover
 * gave for keeping its arrows.
 *
 * HEIGHTS cap a widget and it scrolls inside itself; "Fit" is as tall as its
 * content. The last widget in each column stretches to the bottom of the band
 * so the two columns end level instead of ragged.
 *
 * Saves on every change, as before: one click to undo is cheaper than a Save
 * button somebody forgets.
 */

interface LayoutState {
  widgets: WidgetKey[];
  placement: Record<WidgetKey, WidgetPlacement>;
}

interface TeamDefault {
  set: boolean;
}

interface Ctx {
  editing: boolean;
  setEditing: (value: boolean) => void;
  layout: LayoutState;
  source: 'personal' | 'tenant' | 'built_in';
  teamDefault: TeamDefault | null;
  save: (next: LayoutState) => void;
  reset: () => void;
  setTeam: (clear: boolean) => void;
  failed: string | null;
  notice: string | null;
}

const DashboardContext = createContext<Ctx | null>(null);

function useDashboard(): Ctx {
  const ctx = useContext(DashboardContext);
  if (!ctx) throw new Error('Dashboard controls must sit inside <DashboardLayoutProvider>');
  return ctx;
}

const fill = (widgets: WidgetKey[], placement: Placement): LayoutState => ({
  widgets,
  placement: readPlacement(placement, widgets, []),
});

export function DashboardLayoutProvider({
  layout,
  source,
  teamDefault,
  children,
}: {
  layout: { widgets: WidgetKey[]; placement: Placement };
  source: 'personal' | 'tenant' | 'built_in';
  /** Passed only to somebody who may set the team default (tenant:write). */
  teamDefault: TeamDefault | null;
  children: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const [state, setState] = useState<LayoutState>(() => fill(layout.widgets, layout.placement));
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [, startTransition] = useTransition();
  const router = useRouter();

  async function save(next: LayoutState) {
    const previous = state;
    const filled = fill(next.widgets, next.placement);
    setState(filled);
    setFailed(null);
    setNotice(null);
    const result = await apiFetch('/api/workspace/dashboard', {
      method: 'PUT',
      json: {
        widgets: filled.widgets,
        wide: wideOf(filled.widgets, filled.placement),
        placement: filled.placement,
      },
    });
    if (!result.ok) {
      setState(previous);
      setFailed('Could not save your layout. Nothing was changed — try again.');
      return;
    }
    startTransition(() => router.refresh());
  }

  async function reset() {
    setFailed(null);
    setNotice(null);
    const result = await apiFetch<{ widgets: WidgetKey[]; placement: Placement } | undefined>(
      '/api/workspace/dashboard', { method: 'DELETE' },
    );
    if (!result.ok || !result.value) {
      setFailed('Could not reset your dashboard. Nothing was changed — try again.');
      return;
    }
    setState(fill(result.value.widgets, result.value.placement));
    setNotice('Back to the team default.');
    startTransition(() => router.refresh());
  }

  async function setTeam(clear: boolean) {
    setFailed(null);
    setNotice(null);
    const result = await apiFetch('/api/tenant/dashboard-default', clear
      ? { method: 'DELETE' }
      : {
          method: 'PUT',
          json: {
            widgets: state.widgets,
            wide: wideOf(state.widgets, state.placement),
            placement: state.placement,
          },
        });
    if (!result.ok) {
      setFailed('Could not change the team default. Nothing was changed — try again.');
      return;
    }
    setNotice(clear
      ? 'Team default cleared. New colleagues get Helm’s built-in dashboard.'
      : 'Saved. Everybody who has not arranged their own dashboard now sees this one.');
    startTransition(() => router.refresh());
  }

  const value: Ctx = {
    editing, setEditing, layout: state, source, teamDefault,
    save: (next) => void save(next),
    reset: () => void reset(),
    setTeam: (clear) => void setTeam(clear),
    failed, notice,
  };
  return <DashboardContext.Provider value={value}>{children}</DashboardContext.Provider>;
}

/** The header button: Edit layout / Done. */
export function DashboardEditToggle() {
  const { editing, setEditing } = useDashboard();
  return (
    <Button
      type="button"
      variant={editing ? 'primary' : 'secondary'}
      size="sm"
      onClick={() => setEditing(!editing)}
      aria-pressed={editing}
    >
      {editing
        ? <><Check className="size-4" aria-hidden /> Done</>
        : <><LayoutDashboard className="size-4" aria-hidden /> Edit layout</>}
    </Button>
  );
}

type DropTarget =
  | { kind: 'widget'; key: WidgetKey; half: 'top' | 'bottom' }
  | { kind: 'column'; bandKey: WidgetKey; col: 'left' | 'right' };

export function DashboardBoard({ nodes }: { nodes: Partial<Record<WidgetKey, ReactNode>> }) {
  const {
    editing, layout, save, source, teamDefault, reset, setTeam, failed, notice,
  } = useDashboard();
  const { widgets, placement } = layout;
  const bands = useMemo(() => toBands(widgets, placement), [widgets, placement]);
  const [dragging, setDragging] = useState<WidgetKey | null>(null);
  const [drop, setDrop] = useState<DropTarget | null>(null);

  const available = WIDGET_KEYS.filter((key) => !widgets.includes(key));

  function setPlacement(key: WidgetKey, change: Partial<WidgetPlacement>) {
    const current = placement[key];
    if (current && Object.entries(change).every(([k, v]) => current[k as keyof WidgetPlacement] === v)) return;
    if (change.col === 'full' && current?.col !== 'full') {
      // Half to full: in place it would cut its band in two, so it moves to
      // just below the band it was in. Anything else changes in place: a
      // widget switching sides stays in its band, and a full-width one going
      // half joins the columns around it.
      const band = bands.find((x) => x.kind === 'columns'
        && (x.left.includes(key) || x.right.includes(key)));
      const members = band && band.kind === 'columns' ? new Set([...band.left, ...band.right]) : new Set();
      const after = widgets.slice(widgets.indexOf(key) + 1).find((k) => !members.has(k));
      const moved = moveWidget(layout, key, 'full', after ? { before: after } : { endOfBandWith: null });
      moved.placement[key] = { ...moved.placement[key]!, ...change };
      save(moved);
      return;
    }
    save({ widgets, placement: { ...placement, [key]: { ...current!, ...change } } });
  }

  function move(key: WidgetKey, delta: number) {
    const index = widgets.indexOf(key);
    const next = reorder(widgets, index, index + delta);
    if (next.every((k, i) => k === widgets[i])) return;
    save({ widgets: next, placement });
  }

  function remove(key: WidgetKey) {
    save({ widgets: widgets.filter((k) => k !== key), placement });
  }

  function add(key: WidgetKey) {
    save({ widgets: [...widgets, key], placement });
  }

  function commitDrop(target: DropTarget) {
    const key = dragging;
    setDragging(null);
    setDrop(null);
    if (!key) return;
    if (target.kind === 'column') {
      save(moveWidget(layout, key, target.col, { endOfBandWith: target.bandKey }));
      return;
    }
    if (target.key === key) return;
    const targetCol = placement[target.key]!.col;
    const ownCol = placement[key]!.col;
    // Onto a half-width widget: join its column. Onto a full-width one: keep
    // your own width, and land above or below it.
    const col: WidgetColumn = targetCol === 'full' ? ownCol : targetCol;
    if (target.half === 'top') {
      save(moveWidget(layout, key, col, { before: target.key }));
      return;
    }
    // Below the target: before whatever follows it in the same column, else
    // at the end of its band (or, for a full-width target, before the next
    // widget on the page).
    const rest = widgets.filter((k) => k !== key);
    const after = rest.slice(rest.indexOf(target.key) + 1);
    if (targetCol === 'full') {
      const next = after[0];
      save(moveWidget(layout, key, col, next ? { before: next } : { endOfBandWith: null }));
      return;
    }
    const band = toBands(rest, placement).find((b) =>
      b.kind === 'columns' && (b.left.includes(target.key) || b.right.includes(target.key)));
    const column = band && band.kind === 'columns' ? band[targetCol as 'left' | 'right'] : [];
    const next = column[column.indexOf(target.key) + 1];
    save(moveWidget(layout, key, col, next ? { before: next } : { endOfBandWith: target.key }));
  }

  const frame = (key: WidgetKey, last: boolean) => (
    <WidgetFrame
      key={key}
      widgetKey={key}
      placement={placement[key]!}
      stretch={last && !editing}
      editing={editing}
      first={widgets.indexOf(key) === 0}
      lastInOrder={widgets.indexOf(key) === widgets.length - 1}
      dragging={dragging === key}
      dropHint={drop?.kind === 'widget' && drop.key === key && dragging !== key ? drop.half : null}
      onPlacement={(change) => setPlacement(key, change)}
      onMove={(delta) => move(key, delta)}
      onRemove={() => remove(key)}
      onDragStart={() => setDragging(key)}
      onDragEnd={() => { setDragging(null); setDrop(null); }}
      onDragOverHalf={(half) => {
        if (!dragging) return;
        if (drop?.kind !== 'widget' || drop.key !== key || drop.half !== half) {
          setDrop({ kind: 'widget', key, half });
        }
      }}
      onDrop={() => drop && commitDrop(drop)}
    >
      {nodes[key] ?? <PendingWidget widgetKey={key} />}
    </WidgetFrame>
  );

  const columnDropZone = (bandKey: WidgetKey, col: 'left' | 'right', empty: boolean) => {
    const active = drop?.kind === 'column' && drop.bandKey === bandKey && drop.col === col;
    return (
      // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for dragging; the Left/Right buttons do the same by keyboard
      <div
        onDragOver={(event) => {
          if (!dragging) return;
          event.preventDefault();
          if (!active) setDrop({ kind: 'column', bandKey, col });
        }}
        onDrop={(event) => {
          event.preventDefault();
          commitDrop({ kind: 'column', bandKey, col });
        }}
        className={cn(
          'flex items-center justify-center rounded-[--radius-card] border-2 border-dashed px-3 text-xs text-ink-faint transition-colors',
          empty ? 'min-h-32 flex-1' : 'min-h-12',
          active ? 'border-brand bg-brand/5 text-ink' : 'border-border',
        )}
      >
        {empty ? `Drag a widget here, or use ${col === 'left' ? 'Left' : 'Right'} on one` : 'Drop here'}
      </div>
    );
  };

  return (
    <div className="space-y-4">
      {editing && (
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-[--radius-card] border border-brand/40 bg-brand/5 px-4 py-3 text-sm">
          <p className="min-w-0 flex-1 basis-72 text-ink">
            Drag a widget by its bar, or use the buttons: <strong>Left</strong>,{' '}
            <strong>Right</strong> or <strong>Full</strong> picks its column, and{' '}
            <strong>Fit / S / M / L</strong> sets how tall it gets before it scrolls.
            <span className="block text-xs text-ink-muted">
              {source === 'personal'
                ? 'Yours alone. Colleagues keep their own arrangement.'
                : source === 'tenant'
                  ? 'You are seeing your team’s default. Changing anything makes it yours.'
                  : 'Helm’s starting layout. Changing anything makes it yours.'}
            </span>
          </p>
          <div className="flex flex-wrap gap-2">
            {source === 'personal' && (
              <Button type="button" size="sm" variant="secondary" onClick={reset}>
                <RotateCcw className="size-3.5" aria-hidden /> Reset to team default
              </Button>
            )}
            {teamDefault && (
              <Button type="button" size="sm" variant="secondary" onClick={() => setTeam(false)}>
                <Users className="size-3.5" aria-hidden /> Make this the team default
              </Button>
            )}
            {teamDefault?.set && (
              <Button type="button" size="sm" variant="ghost" onClick={() => setTeam(true)}>
                <X className="size-3.5" aria-hidden /> Clear team default
              </Button>
            )}
          </div>
          {notice && <p role="status" className="basis-full text-xs text-ok">{notice}</p>}
        </div>
      )}
      {failed && (
        <p role="alert" className="rounded-[--radius-card] border border-danger/30 bg-danger/5 px-4 py-2 text-sm text-danger">
          {failed}
        </p>
      )}

      {widgets.length === 0 && !editing && (
        <p className="rounded-[--radius-card] border border-dashed border-border px-4 py-8 text-center text-sm text-ink-muted">
          No widgets on your dashboard. Edit layout adds them back.
        </p>
      )}

      {bands.map((band) => {
        if (band.kind === 'full') {
          return <div key={band.key} className="flex flex-col">{frame(band.key, false)}</div>;
        }
        const bandKey = band.left[0] ?? band.right[0]!;
        return (
          <div key={`band-${bandKey}`} className="grid items-stretch gap-4 lg:grid-cols-2">
            {(['left', 'right'] as const).map((col) => {
              const keys = band[col];
              if (keys.length === 0 && !editing) {
                // Nothing on this side: leave the space on a wide screen so
                // the other column keeps its width, and nothing on a phone.
                return <div key={col} className="hidden lg:block" aria-hidden />;
              }
              return (
                <div key={col} className="flex min-w-0 flex-col gap-4">
                  {keys.map((key, i) => frame(key, i === keys.length - 1))}
                  {editing && columnDropZone(bandKey, col, keys.length === 0)}
                </div>
              );
            })}
          </div>
        );
      })}

      {editing && available.length > 0 && (
        <section aria-labelledby="add-widget" className="rounded-[--radius-card] border border-dashed border-border p-4">
          <h2 id="add-widget" className="pb-3 text-sm font-semibold text-ink">Add a widget</h2>
          <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
            {available.map((key) => (
              <li key={key}>
                <button
                  type="button"
                  onClick={() => add(key)}
                  className="flex h-full w-full items-start gap-2 rounded-md border border-border bg-surface-raised px-3 py-2 text-left transition-colors hover:border-brand"
                >
                  <Plus className="mt-0.5 size-4 shrink-0 text-brand" aria-hidden />
                  <span>
                    <span className="block text-sm font-medium text-ink">{WIDGETS[key].title}</span>
                    <span className="block text-xs text-ink-muted">{WIDGETS[key].description}</span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}

const COLUMN_BUTTONS: { col: WidgetColumn; label: string; icon: typeof PanelLeft }[] = [
  { col: 'left', label: 'Left', icon: PanelLeft },
  { col: 'right', label: 'Right', icon: PanelRight },
  { col: 'full', label: 'Full', icon: RectangleHorizontal },
];

function WidgetFrame({
  widgetKey, placement, stretch, editing, first, lastInOrder, dragging, dropHint,
  onPlacement, onMove, onRemove, onDragStart, onDragEnd, onDragOverHalf, onDrop, children,
}: {
  widgetKey: WidgetKey;
  placement: WidgetPlacement;
  stretch: boolean;
  editing: boolean;
  first: boolean;
  lastInOrder: boolean;
  dragging: boolean;
  dropHint: 'top' | 'bottom' | null;
  onPlacement: (change: Partial<WidgetPlacement>) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOverHalf: (half: 'top' | 'bottom') => void;
  onDrop: () => void;
  children: ReactNode;
}) {
  const title = WIDGETS[widgetKey].title;
  const max = placement.height === 'auto' ? 'none' : `${HEIGHT_REM[placement.height]}rem`;
  // The last widget of a column with a height set: it is that tall at least,
  // and grows to meet the bottom of a taller column beside it (scrolling
  // inside), rather than stopping short and leaving the gap this was for.
  const fillsColumn = stretch && placement.height !== 'auto';
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: a drop target for dragging; the column and arrow buttons do the same by keyboard
    <div
      data-widget={widgetKey}
      onDragOver={(event) => {
        if (!editing) return;
        event.preventDefault();
        const box = event.currentTarget.getBoundingClientRect();
        onDragOverHalf(event.clientY < box.top + box.height / 2 ? 'top' : 'bottom');
      }}
      onDrop={(event) => {
        if (!editing) return;
        event.preventDefault();
        onDrop();
      }}
      className={cn(
        'relative flex min-w-0 flex-col',
        stretch && 'flex-1',
        editing && 'rounded-[--radius-card] ring-1 ring-border',
        dragging && 'opacity-40',
      )}
    >
      {dropHint && (
        <div
          aria-hidden
          className={cn(
            'pointer-events-none absolute inset-x-0 z-10 h-1 rounded-full bg-brand',
            dropHint === 'top' ? '-top-2.5' : '-bottom-2.5',
          )}
        />
      )}
      {editing && (
        // biome-ignore lint/a11y/noStaticElementInteractions: the drag handle; every move it makes is also a button inside it
        <div
          draggable
          onDragStart={(event) => {
            event.dataTransfer.effectAllowed = 'move';
            event.dataTransfer.setData('text/plain', widgetKey);
            onDragStart();
          }}
          onDragEnd={onDragEnd}
          className="flex cursor-grab flex-wrap items-center gap-x-2 gap-y-1 rounded-t-[--radius-card] border-b border-border bg-surface-sunken px-2 py-1.5 active:cursor-grabbing"
        >
          <GripVertical className="size-4 shrink-0 text-ink-faint" aria-hidden />
          <span className="min-w-0 flex-1 basis-[calc(100%-2rem)] truncate text-xs font-semibold text-ink sm:basis-auto">{title}</span>
          <Segmented label={`${title} column`}>
            {COLUMN_BUTTONS.map(({ col, label, icon: Icon }) => (
              <SegmentButton
                key={col}
                active={placement.col === col}
                onClick={() => onPlacement({ col })}
                title={col === 'full' ? 'Span the whole row' : `Stack in the ${label.toLowerCase()} column`}
              >
                <Icon className="size-3.5" aria-hidden />
                <span className="hidden sm:inline">{label}</span>
              </SegmentButton>
            ))}
          </Segmented>
          <Segmented label={`${title} height`}>
            {HEIGHTS.map((height: WidgetHeight) => (
              <SegmentButton
                key={height}
                active={placement.height === height}
                onClick={() => onPlacement({ height })}
                title={height === 'auto'
                  ? 'As tall as its content'
                  : `At most ${HEIGHT_REM[height]}rem tall, scrolls inside`}
              >
                {HEIGHT_LABEL[height]}
              </SegmentButton>
            ))}
          </Segmented>
          <span className="flex items-center">
            <IconButton onClick={() => onMove(-1)} disabled={first} label={`Move ${title} earlier`}>
              <ArrowUp className="size-3.5" aria-hidden />
            </IconButton>
            <IconButton onClick={() => onMove(1)} disabled={lastInOrder} label={`Move ${title} later`}>
              <ArrowDown className="size-3.5" aria-hidden />
            </IconButton>
            <IconButton onClick={onRemove} label={`Remove ${title}`} danger>
              <X className="size-3.5" aria-hidden />
            </IconButton>
          </span>
        </div>
      )}
      {/*
        The widget itself. Every widget is a Card whose last child is its
        content, so the cap goes on the Card and the content scrolls: the
        header (title, badges, "Open in…" links) stays put.
      */}
      <div
        style={{
          '--widget-max': fillsColumn ? 'none' : max,
          ...(fillsColumn ? { height: max } : {}),
        } as CSSProperties}
        className={cn(
          // flex-auto, not flex-1, when it fills the column: a 0% basis is
          // read as "as tall as the content" while the band is being sized,
          // which would undo the height somebody chose.
          'flex min-h-0 flex-col',
          fillsColumn ? 'flex-auto' : 'flex-1',
          '[&>*]:flex [&>*]:min-h-0 [&>*]:flex-1 [&>*]:flex-col [&>*]:max-h-[var(--widget-max)]',
          '[&>*>*:last-child]:min-h-0 [&>*>*:last-child]:overflow-y-auto',
          editing && '[&>*]:rounded-t-none [&>*]:border-t-0 pointer-events-none select-none',
        )}
      >
        {children}
      </div>
    </div>
  );
}

function Segmented({ label, children }: { label: string; children: ReactNode }) {
  return (
    <fieldset className="inline-flex overflow-hidden rounded-md border border-border bg-surface-raised p-0">
      <legend className="sr-only">{label}</legend>
      {children}
    </fieldset>
  );
}

function SegmentButton({
  active, onClick, title, children,
}: { active: boolean; onClick: () => void; title: string; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={title}
      aria-pressed={active}
      className={cn(
        'inline-flex items-center gap-1 px-2 py-1 text-xs font-medium transition-colors',
        'border-r border-border last:border-r-0',
        active ? 'bg-brand-fill text-on-brand' : 'text-ink-muted hover:bg-surface-sunken hover:text-ink',
      )}
    >
      {children}
    </button>
  );
}

function IconButton({
  onClick, disabled, label, danger, children,
}: { onClick: () => void; disabled?: boolean; label: string; danger?: boolean; children: ReactNode }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={label}
      className={cn(
        'rounded p-1 text-ink-faint hover:bg-surface-raised disabled:opacity-30',
        danger ? 'hover:text-danger' : 'hover:text-ink',
      )}
    >
      {children}
      <span className="sr-only">{label}</span>
    </button>
  );
}

function PendingWidget({ widgetKey }: { widgetKey: WidgetKey }) {
  return (
    <div className="rounded-[--radius-card] border border-border bg-surface-raised px-5 py-4 text-sm text-ink-faint">
      <div>
        <span className="font-semibold text-ink">{WIDGETS[widgetKey].title}</span> — loading…
      </div>
      <div />
    </div>
  );
}
