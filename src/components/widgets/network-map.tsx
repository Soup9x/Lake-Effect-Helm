'use client';

import {
  useCallback, useEffect, useMemo, useRef, useState, type CSSProperties,
} from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import {
  ExternalLink, Focus, Hexagon, Magnet, Maximize2, Minimize2, Minus, Plus, Search, X,
} from 'lucide-react';
import { Card, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/ui/cn';
import {
  fromPixel, hash, key as cellKey, layoutHive, toPixel, type Axial,
} from '@/lib/ui/hive-layout';
import type {
  DeviceState, MapClient, MapSite, NetworkMapData, StateCounts,
} from '@/lib/workspace/network-map-data';

/**
 * The network hive (1470): a living honeycomb of every client and site.
 *
 * Each client is a comb, each site one cell of it, and each device a speck
 * drifting over its site's cell. The MSP's own organisation is the orange
 * core in the middle. Health is light:
 *
 *   red pulse        a SentinelOne threat on a device in that cell
 *   grey, dim        devices offline
 *   amber glow       devices needing attention (patches, reboot, disk, AV)
 *   green, calm      everything synced and fine
 *   flicker          a per-client integration failing (Proxmox, M365); the
 *                    sparks flying to that comb fizzle out half way
 *   label dot        the client's expirations: red, amber or green
 *
 * Hover for a summary; click a cell to fly into that client and pick the
 * site; double click (or Enter) opens it. Ctrl/⌘ + scroll or pinch zooms,
 * dragging pans. Arrow keys walk clients and sites.
 *
 * WHY CANVAS. A few hundred devices drifting at 60fps as DOM nodes is a few
 * hundred style recalculations a frame; on one canvas it is a few hundred
 * arcs. The only DOM is the hover card, the panel and the controls, and a
 * screen-reader list of the same clients and sites as plain links.
 *
 * MOTION. prefers-reduced-motion stops the breathing, drifting, sparks and
 * ripples, and the camera jumps instead of flying; the map then redraws only
 * when something changes. The loop also stops while the widget is scrolled
 * out of view or the tab is hidden.
 */

// ---------------------------------------------------------------------------
// Palette
// ---------------------------------------------------------------------------

interface Palette {
  bgInner: string;
  bgOuter: string;
  wax: string;
  waxFill: string;
  cell: string;
  cellEdge: string;
  label: string;
  labelBg: string;
  labelMuted: string;
  state: Record<DeviceState, string>;
  core: string;
  coreDeep: string;
  spark: string;
  blend: GlobalCompositeOperation;
  glow: number;
}

const BRAND = '#F26B1D';

const DARK: Palette = {
  bgInner: '#1d1510',
  bgOuter: '#0b0c0f',
  wax: 'rgba(242,107,29,0.10)',
  waxFill: 'rgba(242,107,29,0.025)',
  cell: '#22190f',
  cellEdge: 'rgba(255,190,120,0.28)',
  label: '#f4ede4',
  labelBg: 'rgba(14,12,10,0.72)',
  labelMuted: 'rgba(244,237,228,0.62)',
  state: {
    threat: '#ff4d57',
    offline: '#7b8494',
    attention: '#f7b538',
    ok: '#3fcf8e',
    unknown: '#a39484',
  },
  core: BRAND,
  coreDeep: '#7a2e05',
  spark: '#ffb36b',
  blend: 'lighter',
  glow: 1,
};

const LIGHT: Palette = {
  bgInner: '#fffaf3',
  bgOuter: '#f1e8db',
  wax: 'rgba(182,71,0,0.16)',
  waxFill: 'rgba(182,71,0,0.03)',
  cell: '#fbf1e1',
  cellEdge: 'rgba(160,90,30,0.40)',
  label: '#1f1a15',
  labelBg: 'rgba(255,252,247,0.86)',
  labelMuted: 'rgba(31,26,21,0.62)',
  state: {
    threat: '#d92332',
    offline: '#6b7280',
    attention: '#c77d00',
    ok: '#16935c',
    unknown: '#9a8a78',
  },
  core: BRAND,
  coreDeep: '#b64700',
  spark: '#e0600f',
  blend: 'source-over',
  glow: 0.55,
};

const STATE_LABEL: Record<DeviceState, string> = {
  threat: 'Threat',
  offline: 'Offline',
  attention: 'Needs attention',
  ok: 'Healthy',
  unknown: 'Not monitored',
};

const STATE_ORDER: readonly DeviceState[] = ['threat', 'offline', 'attention', 'ok', 'unknown'];

const HEALTH_COLOUR = { red: '#ef4444', amber: '#f59e0b', green: '#22c55e' } as const;

/**
 * The colour of a cell. A threat always shows; otherwise a cell goes grey or
 * amber only when a real share of its devices are offline or need attention,
 * so one laptop left off over the weekend does not grey out a whole office.
 * The individual devices still show as specks of their own colour.
 */
function cellState(counts: StateCounts): DeviceState {
  if (counts.threat > 0) return 'threat';
  const monitored = counts.offline + counts.attention + counts.ok;
  if (monitored === 0) return 'unknown';
  if (counts.offline / monitored >= 0.3) return 'offline';
  if ((counts.offline + counts.attention) / monitored >= 0.15) return 'attention';
  return 'ok';
}

function total(counts: StateCounts): number {
  return counts.threat + counts.offline + counts.attention + counts.ok + counts.unknown;
}

function troubled(client: MapClient): number {
  return client.counts.threat * 100 + client.counts.offline * 4 + client.counts.attention * 2
    + client.syncProblems.length * 20 + (client.health === 'red' ? 30 : client.health === 'amber' ? 8 : 0);
}

function withAlpha(hex: string, alpha: number): string {
  const n = Number.parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${Math.max(0, Math.min(1, alpha))})`;
}

// ---------------------------------------------------------------------------
// Scene
// ---------------------------------------------------------------------------

interface SceneCell {
  axial: Axial;
  x: number;
  y: number;
  client: MapClient;
  site: MapSite;
  state: DeviceState;
  /** Distance from the middle, for the breathing wave. */
  ring: number;
  specks: Speck[];
}

interface Speck {
  ox: number;
  oy: number;
  phase: number;
  speed: number;
  radius: number;
  state: DeviceState;
}

interface SceneComb {
  client: MapClient;
  cells: SceneCell[];
  cx: number;
  cy: number;
  top: number;
  radius: number;
}

interface Scene {
  combs: SceneComb[];
  cells: Map<string, SceneCell>;
  wax: { x: number; y: number }[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number };
  core: SceneComb | null;
}

function buildScene(data: NetworkMapData, gravity: boolean): Scene {
  const layout = layoutHive(data.clients.map((c) => ({
    id: c.id,
    cells: c.sites.length,
    core: c.internal,
    weight: gravity ? troubled(c) : 0,
  })));
  const byId = new Map(data.clients.map((c) => [c.id, c]));
  const cells = new Map<string, SceneCell>();
  const combs: SceneComb[] = [];
  let core: SceneComb | null = null;

  for (const placed of layout.combs) {
    const client = byId.get(placed.id);
    if (!client) continue;
    const sceneCells: SceneCell[] = placed.cells.map((axial, i) => {
      const site = client.sites[i]!;
      const { x, y } = toPixel(axial);
      const devices = site.devices;
      // Specks fill the cell's inscribed circle; smaller when crowded.
      const radius = Math.max(0.018, Math.min(0.06, 0.34 / Math.sqrt(Math.max(1, devices.length))));
      const specks: Speck[] = devices.map(([id, , state]) => {
        const h = hash(id);
        const angle = ((h & 0xffff) / 0xffff) * Math.PI * 2;
        const dist = Math.sqrt(((h >>> 16) & 0xffff) / 0xffff) * 0.62;
        return {
          ox: Math.cos(angle) * dist,
          oy: Math.sin(angle) * dist,
          phase: (h % 1000) / 159,
          speed: 0.35 + ((h >>> 8) % 100) / 160,
          radius: state === 'threat' ? radius * 1.6 : radius,
          state,
        };
      });
      const cell: SceneCell = {
        axial, x, y, client, site, state: cellState(site.counts),
        ring: Math.hypot(x, y), specks,
      };
      cells.set(cellKey(axial), cell);
      return cell;
    });
    const top = Math.min(...sceneCells.map((c) => c.y)) - 1;
    const radius = Math.max(1, ...sceneCells.map((c) => Math.hypot(c.x - placed.centre.x, c.y - placed.centre.y) + 1));
    const comb: SceneComb = {
      client, cells: sceneCells, cx: placed.centre.x, cy: placed.centre.y, top, radius,
    };
    combs.push(comb);
    if (client.internal && !core) core = comb;
  }

  const wax = layout.wax.map(toPixel);
  const xs = [...cells.values()].map((c) => c.x).concat(wax.map((w) => w.x));
  const ys = [...cells.values()].map((c) => c.y).concat(wax.map((w) => w.y));
  const bounds = xs.length
    ? { minX: Math.min(...xs) - 1, maxX: Math.max(...xs) + 1, minY: Math.min(...ys) - 1.6, maxY: Math.max(...ys) + 1 }
    : { minX: -2, maxX: 2, minY: -2, maxY: 2 };
  return { combs, cells, wax, bounds, core };
}

// ---------------------------------------------------------------------------
// Drawing helpers
// ---------------------------------------------------------------------------

/** The neighbour each edge of a pointy-top cell faces, edge i spanning 60i-30° to 60i+30°. */
const EDGE_NEIGHBOUR: readonly Axial[] = [
  { q: 1, r: 0 }, { q: 0, r: 1 }, { q: -1, r: 1 }, { q: -1, r: 0 }, { q: 0, r: -1 }, { q: 1, r: -1 },
];

function hexPath(ctx: CanvasRenderingContext2D, x: number, y: number, size: number) {
  ctx.beginPath();
  for (let i = 0; i < 6; i++) {
    const a = (Math.PI / 180) * (60 * i - 30);
    const px = x + size * Math.cos(a);
    const py = y + size * Math.sin(a);
    if (i === 0) ctx.moveTo(px, py);
    else ctx.lineTo(px, py);
  }
  ctx.closePath();
}

interface Camera {
  x: number;
  y: number;
  zoom: number;
}

interface Spark {
  from: { x: number; y: number };
  to: SceneComb;
  born: number;
  life: number;
  bend: number;
  fizzle: boolean;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

export function NetworkMapWidget({ data }: { data: NetworkMapData }) {
  const router = useRouter();
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [gravity, setGravity] = useState(false);
  const [problemsOnly, setProblemsOnly] = useState(false);
  const [selected, setSelected] = useState<{ clientId: string; siteKey: string | null } | null>(null);
  const [hover, setHover] = useState<{ cell: SceneCell; x: number; y: number } | null>(null);
  const [query, setQuery] = useState('');
  const [searchOpen, setSearchOpen] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [hint, setHint] = useState<string | null>(null);

  const scene = useMemo(() => buildScene(data, gravity), [data, gravity]);

  // Everything the frame loop reads lives in refs, so the loop is started once
  // and React state changes do not restart it.
  const sceneRef = useRef(scene);
  sceneRef.current = scene;
  const cam = useRef<Camera>({ x: 0, y: 0, zoom: 30 });
  const target = useRef<Camera>({ x: 0, y: 0, zoom: 30 });
  const fitted = useRef(false);
  const size = useRef({ w: 0, h: 0 });
  const dirty = useRef(true);
  const reduced = useRef(false);
  const palette = useRef<Palette>(DARK);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const hoverRef = useRef<SceneCell | null>(null);
  hoverRef.current = hover?.cell ?? null;
  const problemsRef = useRef(problemsOnly);
  problemsRef.current = problemsOnly;
  const tenantSyncProblem = data.syncProblems.length > 0;

  // Any render (selection, hover, filter, new data) means the next frame redraws.
  dirty.current = true;

  // --- camera ---------------------------------------------------------------
  const fitZoom = useCallback(() => {
    const { bounds } = sceneRef.current;
    const { w, h } = size.current;
    if (!w || !h) return 30;
    return Math.min(w / (bounds.maxX - bounds.minX), h / (bounds.maxY - bounds.minY)) * 0.92;
  }, []);

  const flyTo = useCallback((x: number, y: number, zoom: number) => {
    target.current = { x, y, zoom };
    if (reduced.current) cam.current = { ...target.current };
    dirty.current = true;
  }, []);

  const flyHome = useCallback(() => {
    const { bounds } = sceneRef.current;
    flyTo((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, fitZoom());
  }, [fitZoom, flyTo]);

  const flyToComb = useCallback((comb: SceneComb) => {
    const { w, h } = size.current;
    const zoom = Math.max(fitZoom() * 1.6, Math.min(w, h) / (comb.radius * 2 + 6));
    flyTo(comb.cx, comb.cy - 0.3, Math.min(zoom, 110));
  }, [fitZoom, flyTo]);

  const select = useCallback((clientId: string | null, siteKey: string | null = null, fly = true) => {
    if (!clientId) {
      setSelected(null);
      if (fly) flyHome();
      return;
    }
    setSelected({ clientId, siteKey });
    const comb = sceneRef.current.combs.find((c) => c.client.id === clientId);
    if (comb && fly) flyToComb(comb);
  }, [flyHome, flyToComb]);

  // Re-fit when the hive itself changes shape (gravity toggled).
  useEffect(() => {
    if (!fitted.current) return;
    const sel = selectedRef.current;
    const comb = sel && scene.combs.find((c) => c.client.id === sel.clientId);
    if (comb) flyToComb(comb);
    else flyHome();
  }, [scene, flyHome, flyToComb]);

  // --- theme and motion preferences ----------------------------------------
  useEffect(() => {
    const root = document.documentElement;
    const media = window.matchMedia('(prefers-color-scheme: dark)');
    const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
    const read = () => {
      const theme = root.getAttribute('data-theme');
      const dark = theme ? theme === 'dark' : media.matches;
      palette.current = dark ? DARK : LIGHT;
      reduced.current = motion.matches;
      dirty.current = true;
    };
    read();
    const observer = new MutationObserver(read);
    observer.observe(root, { attributes: true, attributeFilter: ['data-theme', 'class'] });
    media.addEventListener('change', read);
    motion.addEventListener('change', read);
    return () => {
      observer.disconnect();
      media.removeEventListener('change', read);
      motion.removeEventListener('change', read);
    };
  }, []);

  // --- size -----------------------------------------------------------------
  useEffect(() => {
    const wrap = wrapRef.current;
    const canvas = canvasRef.current;
    if (!wrap || !canvas) return;
    const resize = () => {
      const box = wrap.getBoundingClientRect();
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      size.current = { w: box.width, h: box.height };
      canvas.width = Math.round(box.width * dpr);
      canvas.height = Math.round(box.height * dpr);
      canvas.style.width = `${box.width}px`;
      canvas.style.height = `${box.height}px`;
      if (!fitted.current && box.width > 0) {
        fitted.current = true;
        const { bounds } = sceneRef.current;
        const zoom = fitZoom();
        const x = (bounds.minX + bounds.maxX) / 2;
        const y = (bounds.minY + bounds.maxY) / 2;
        // Open slightly zoomed out and settle in: the hive "arrives".
        cam.current = { x, y, zoom: reduced.current ? zoom : zoom * 0.55 };
        target.current = { x, y, zoom };
      } else if (!selectedRef.current) {
        flyHome();
      }
      dirty.current = true;
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(wrap);
    return () => observer.disconnect();
  }, [fitZoom, flyHome]);

  // --- the frame loop -------------------------------------------------------
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    let visible = true;
    let last = performance.now();
    let clock = 0;
    const sparks: Spark[] = [];
    let nextSpark = 0;

    const io = new IntersectionObserver(([entry]) => {
      visible = Boolean(entry?.isIntersecting);
      if (visible) {
        dirty.current = true;
        last = performance.now();
        raf = requestAnimationFrame(frame);
      }
    });
    io.observe(canvas);

    function frame(now: number) {
      if (!visible || document.hidden) {
        raf = 0;
        return;
      }
      const dt = Math.min(0.05, (now - last) / 1000);
      last = now;
      const still = reduced.current;
      if (!still) clock += dt;

      // Ease the camera toward its target.
      const c = cam.current;
      const t = target.current;
      const ease = still ? 1 : 1 - Math.exp(-dt * 5);
      const moving = Math.abs(c.x - t.x) > 0.001 || Math.abs(c.y - t.y) > 0.001
        || Math.abs(c.zoom - t.zoom) / t.zoom > 0.001;
      if (moving) {
        c.x += (t.x - c.x) * ease;
        c.y += (t.y - c.y) * ease;
        c.zoom *= (t.zoom / c.zoom) ** ease;
      }

      if (!still || moving || dirty.current) {
        draw(ctx!, clock, dt, still);
        dirty.current = false;
      }
      raf = requestAnimationFrame(frame);
    }

    const onVisibility = () => {
      if (!document.hidden && visible && !raf) {
        last = performance.now();
        raf = requestAnimationFrame(frame);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    function draw(ctx: CanvasRenderingContext2D, time: number, dt: number, still: boolean) {
      const sc = sceneRef.current;
      const p = palette.current;
      const { w, h } = size.current;
      const dpr = canvas!.width / Math.max(1, w);
      const cam0 = cam.current;
      const z = cam0.zoom;
      const sel = selectedRef.current;
      const hovered = hoverRef.current;
      const onlyProblems = problemsRef.current;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.globalCompositeOperation = 'source-over';
      const bg = ctx.createRadialGradient(w / 2, h / 2, 0, w / 2, h / 2, Math.max(w, h) * 0.75);
      bg.addColorStop(0, p.bgInner);
      bg.addColorStop(1, p.bgOuter);
      ctx.fillStyle = bg;
      ctx.fillRect(0, 0, w, h);

      // World to screen.
      const sx = (x: number) => (x - cam0.x) * z + w / 2;
      const sy = (y: number) => (y - cam0.y) * z + h / 2;
      const visibleAt = (x: number, y: number, pad: number) =>
        sx(x) > -pad && sx(x) < w + pad && sy(y) > -pad && sy(y) < h + pad;

      // The honey ripple: a ring of light leaving the core every few seconds.
      const ripple = still ? -10 : ((time * 2.2) % 26) - 2;
      const coreX = sc.core?.cx ?? 0;
      const coreY = sc.core?.cy ?? 0;

      // Wax.
      ctx.lineWidth = Math.max(0.6, z * 0.035);
      for (const cell of sc.wax) {
        if (!visibleAt(cell.x, cell.y, z)) continue;
        const breathe = still ? 0 : Math.sin(time * 0.9 - Math.hypot(cell.x, cell.y) * 0.35) * 0.02;
        hexPath(ctx, sx(cell.x), sy(cell.y), z * (0.93 + breathe));
        ctx.fillStyle = p.waxFill;
        ctx.fill();
        ctx.strokeStyle = p.wax;
        ctx.stroke();
      }

      // Cells.
      for (const comb of sc.combs) {
        const isSel = sel?.clientId === comb.client.id;
        const faded = (sel && !isSel) ? 0.32 : 1;
        const flicker = comb.client.syncProblems.length > 0 && !still
          ? (Math.sin(time * 23 + comb.cx) > 0.6 ? 0.55 : 1) : 1;
        const isCore = comb.client.internal;

        for (const cell of comb.cells) {
          if (!visibleAt(cell.x, cell.y, z * 2)) continue;
          const problem = cell.state === 'threat' || cell.state === 'offline' || cell.state === 'attention';
          const dim = onlyProblems && !problem && !isCore ? 0.25 : 1;
          const alpha = faded * dim * flicker;
          const breathe = still ? 0 : Math.sin(time * 1.1 - cell.ring * 0.45) * 0.025;
          const wave = Math.exp(-((Math.hypot(cell.x - coreX, cell.y - coreY) - ripple) ** 2) / 1.4);
          const cxp = sx(cell.x);
          const cyp = sy(cell.y);
          const r = z * (0.9 + breathe);
          const colour = isCore ? p.core : p.state[cell.state];

          // Outer glow for anything that needs eyes, and a heartbeat for threats.
          if (!isCore && (cell.state === 'threat' || cell.state === 'attention')) {
            const beat = cell.state === 'threat'
              ? (still ? 0.8 : 0.55 + 0.45 * Math.max(0, Math.sin(time * 4.2 + cell.x)) ** 3)
              : (still ? 0.5 : 0.4 + 0.15 * Math.sin(time * 1.6 + cell.y));
            const g = ctx.createRadialGradient(cxp, cyp, r * 0.3, cxp, cyp, r * (cell.state === 'threat' ? 2.3 : 1.7));
            g.addColorStop(0, withAlpha(colour, 0.5 * beat * alpha * p.glow));
            g.addColorStop(1, withAlpha(colour, 0));
            ctx.globalCompositeOperation = p.blend;
            ctx.fillStyle = g;
            ctx.fillRect(cxp - r * 2.4, cyp - r * 2.4, r * 4.8, r * 4.8);
            ctx.globalCompositeOperation = 'source-over';
          }

          // The cell: wax body with a lit centre in its state's colour.
          hexPath(ctx, cxp, cyp, r);
          const fill = ctx.createRadialGradient(cxp, cyp - r * 0.2, r * 0.05, cxp, cyp, r);
          if (isCore) {
            fill.addColorStop(0, withAlpha('#ffd2a8', alpha));
            fill.addColorStop(0.45, withAlpha(p.core, alpha));
            fill.addColorStop(1, withAlpha(p.coreDeep, alpha));
          } else {
            const strength = cell.state === 'ok' ? 0.32 : cell.state === 'unknown' ? 0.16
              : cell.state === 'offline' ? 0.3 : 0.5;
            fill.addColorStop(0, withAlpha(colour, Math.min(1, (strength + wave * 0.35) * alpha)));
            fill.addColorStop(1, withAlpha(p.cell, alpha * 0.96));
          }
          ctx.fillStyle = fill;
          ctx.fill();

          const isSelSite = isSel && sel?.siteKey === siteKeyOf(cell.site);
          const isHover = hovered === cell;
          ctx.lineWidth = isSelSite ? Math.max(2, z * 0.09) : isHover ? Math.max(1.5, z * 0.06) : Math.max(0.8, z * 0.04);
          ctx.strokeStyle = isSelSite ? BRAND
            : isHover ? withAlpha(p.label, 0.9)
            : isCore ? withAlpha('#ffd2a8', 0.6 * alpha)
            : withAlpha(colour, (0.35 + wave * 0.4) * alpha);
          ctx.stroke();

          // Devices drifting over the cell.
          if (z > 7 && cell.specks.length) {
            ctx.globalCompositeOperation = p.blend;
            for (const s of cell.specks) {
              const wob = still ? 0 : 0.16;
              const ox = s.ox + Math.sin(time * s.speed + s.phase) * wob;
              const oy = s.oy + Math.cos(time * s.speed * 0.8 + s.phase * 1.3) * wob;
              const sr = Math.max(0.9, s.radius * z);
              const sc2 = s.state === 'unknown' ? withAlpha(p.label, 0.35 * alpha) : withAlpha(p.state[s.state], 0.95 * alpha);
              ctx.fillStyle = s.state === 'ok' && isCore ? withAlpha('#fff1e0', 0.9 * alpha) : sc2;
              ctx.beginPath();
              ctx.arc(cxp + ox * z, cyp + oy * z, sr, 0, Math.PI * 2);
              ctx.fill();
            }
            ctx.globalCompositeOperation = 'source-over';
          }
        }
      }

      // Each comb's outline: the edges of its cells that face away from it,
      // so where one client ends and the next begins reads at a glance.
      ctx.lineJoin = 'round';
      for (const comb of sc.combs) {
        const isSel = sel?.clientId === comb.client.id;
        const own = new Set(comb.cells.map((c) => cellKey(c.axial)));
        ctx.beginPath();
        for (const cell of comb.cells) {
          if (!visibleAt(cell.x, cell.y, z * 2)) continue;
          for (let i = 0; i < 6; i++) {
            const d = EDGE_NEIGHBOUR[i]!;
            if (own.has(cellKey({ q: cell.axial.q + d.q, r: cell.axial.r + d.r }))) continue;
            const a0 = (Math.PI / 180) * (60 * i - 30);
            const a1 = (Math.PI / 180) * (60 * i + 30);
            const rr = z * 1.04;
            ctx.moveTo(sx(cell.x) + rr * Math.cos(a0), sy(cell.y) + rr * Math.sin(a0));
            ctx.lineTo(sx(cell.x) + rr * Math.cos(a1), sy(cell.y) + rr * Math.sin(a1));
          }
        }
        ctx.lineWidth = isSel ? Math.max(2, z * 0.07) : Math.max(1, z * 0.045);
        ctx.strokeStyle = isSel ? BRAND
          : withAlpha(comb.client.internal ? BRAND : p.label, (sel ? 0.12 : 0.28));
        ctx.stroke();
      }

      // Sparks: data flying from the core to the combs. A comb whose sync is
      // failing gets sparks that fizzle half way.
      if (!still && sc.core && sc.combs.length > 1) {
        if (time > nextSpark) {
          const others = sc.combs.filter((c) => c !== sc.core);
          const to = others[Math.floor(Math.random() * others.length)]!;
          sparks.push({
            from: { x: sc.core.cx, y: sc.core.cy },
            to,
            born: time,
            life: 1.6 + Math.random() * 1.2,
            bend: (Math.random() - 0.5) * 2.4,
            fizzle: to.client.syncProblems.length > 0 || (tenantSyncProblem && Math.random() < 0.35),
          });
          nextSpark = time + 0.18 + Math.random() * 0.35;
        }
        ctx.globalCompositeOperation = p.blend;
        for (let i = sparks.length - 1; i >= 0; i--) {
          const s = sparks[i]!;
          const k = (time - s.born) / s.life;
          if (k >= 1 || (s.fizzle && k > 0.55)) {
            sparks.splice(i, 1);
            continue;
          }
          const mx = (s.from.x + s.to.cx) / 2 + (s.to.cy - s.from.y) * s.bend * 0.15;
          const my = (s.from.y + s.to.cy) / 2 - (s.to.cx - s.from.x) * s.bend * 0.15;
          const e = k * k * (3 - 2 * k);
          const x = (1 - e) ** 2 * s.from.x + 2 * (1 - e) * e * mx + e * e * s.to.cx;
          const y = (1 - e) ** 2 * s.from.y + 2 * (1 - e) * e * my + e * e * s.to.cy;
          const fade = s.fizzle ? Math.max(0, 1 - k / 0.55) : Math.sin(Math.PI * k);
          const colour = s.fizzle ? p.state.threat : p.spark;
          const rr = Math.max(1.4, z * 0.07);
          const g = ctx.createRadialGradient(sx(x), sy(y), 0, sx(x), sy(y), rr * 4);
          g.addColorStop(0, withAlpha(colour, 0.9 * fade));
          g.addColorStop(1, withAlpha(colour, 0));
          ctx.fillStyle = g;
          ctx.fillRect(sx(x) - rr * 4, sy(y) - rr * 4, rr * 8, rr * 8);
        }
        ctx.globalCompositeOperation = 'source-over';
      } else {
        sparks.length = 0;
      }
      void dt;

      // Labels: every client's name above its comb; site names once zoomed in.
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const clientFont = Math.max(11, Math.min(15, z * 0.42));
      ctx.font = `600 ${clientFont}px ui-sans-serif, system-ui, sans-serif`;
      // Most important first (yours, the selected one, the troubled ones,
      // the big ones); a label that would overlap one already drawn waits
      // until somebody zooms in far enough for it to fit.
      const placedLabels: { x: number; y: number; w: number; h: number }[] = [];
      const labelOrder = [...sc.combs].sort((a, b) =>
        Number(b.client.id === sel?.clientId) - Number(a.client.id === sel?.clientId)
        || Number(b.client.internal) - Number(a.client.internal)
        || troubled(b.client) - troubled(a.client)
        || b.cells.length - a.cells.length);
      for (const comb of labelOrder) {
        const isSel = sel?.clientId === comb.client.id;
        if (sel && !isSel && z > fitZoom() * 2.2) continue;
        const x = sx(comb.cx);
        const y = sy(comb.top) - 4;
        if (!visibleAt(comb.cx, comb.top, 200)) continue;
        const text = comb.client.name;
        const tw = ctx.measureText(text).width;
        const padX = 8;
        const bh = clientFont + 8;
        const dot = 7;
        const bw = tw + padX * 2 + dot + 6;
        const box = { x: x - bw / 2 - 3, y: y - bh / 2 - 2, w: bw + 6, h: bh + 4 };
        if (placedLabels.some((o) => box.x < o.x + o.w && o.x < box.x + box.w && box.y < o.y + o.h && o.y < box.y + box.h)) continue;
        placedLabels.push(box);
        ctx.globalAlpha = sel && !isSel ? 0.55 : 1;
        ctx.fillStyle = p.labelBg;
        roundRect(ctx, x - bw / 2, y - bh / 2, bw, bh, bh / 2);
        ctx.fill();
        if (isSel) {
          ctx.strokeStyle = BRAND;
          ctx.lineWidth = 1.5;
          ctx.stroke();
        }
        ctx.fillStyle = comb.client.internal ? BRAND : HEALTH_COLOUR[comb.client.health];
        ctx.beginPath();
        ctx.arc(x - bw / 2 + padX + dot / 2, y, dot / 2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = p.label;
        ctx.fillText(text, x + (dot + 6) / 2, y + 0.5);
        ctx.globalAlpha = 1;
      }

      if (z > 46) {
        const siteFont = Math.max(10, Math.min(13, z * 0.17));
        ctx.font = `500 ${siteFont}px ui-sans-serif, system-ui, sans-serif`;
        for (const comb of sc.combs) {
          if (sel && sel.clientId !== comb.client.id) continue;
          for (const cell of comb.cells) {
            if (!visibleAt(cell.x, cell.y, z)) continue;
            const x = sx(cell.x);
            const y = sy(cell.y) + z * 0.52;
            const text = truncate(ctx, cell.site.name, z * 1.5);
            const tw = ctx.measureText(text).width + 10;
            ctx.fillStyle = p.labelBg;
            roundRect(ctx, x - tw / 2, y - siteFont / 2 - 3, tw, siteFont + 6, 5);
            ctx.fill();
            ctx.fillStyle = p.label;
            ctx.fillText(text, x, y);
          }
        }
      }
    }

    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      io.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [fitZoom, tenantSyncProblem]);

  // --- pointer --------------------------------------------------------------
  const toWorld = useCallback((clientX: number, clientY: number) => {
    const box = canvasRef.current!.getBoundingClientRect();
    const { w, h } = size.current;
    const c = cam.current;
    return {
      x: (clientX - box.left - w / 2) / c.zoom + c.x,
      y: (clientY - box.top - h / 2) / c.zoom + c.y,
      px: clientX - box.left,
      py: clientY - box.top,
    };
  }, []);

  const cellAt = useCallback((clientX: number, clientY: number) => {
    const p = toWorld(clientX, clientY);
    return { cell: sceneRef.current.cells.get(cellKey(fromPixel(p.x, p.y))) ?? null, ...p };
  }, [toWorld]);

  const drag = useRef<{ x: number; y: number; cx: number; cy: number; moved: boolean } | null>(null);
  // Touch pointers currently down, for a two-finger pinch. The canvas is
  // touch-none (the page must not scroll under a pan), so the browser's own
  // pinch never reaches it: this is the phone's only way to zoom.
  const touches = useRef(new Map<number, { x: number; y: number }>());
  const pinch = useRef<{ dist: number; zoom: number } | null>(null);

  const onPointerDown = (event: React.PointerEvent<HTMLCanvasElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    if (touches.current.size === 2) {
      const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      pinch.current = { dist: Math.hypot(a.x - b.x, a.y - b.y), zoom: cam.current.zoom };
      // A pinch is never also a tap.
      if (drag.current) drag.current.moved = true;
      return;
    }
    drag.current = { x: event.clientX, y: event.clientY, cx: target.current.x, cy: target.current.y, moved: false };
  };

  const onPointerMove = (event: React.PointerEvent<HTMLCanvasElement>) => {
    if (touches.current.has(event.pointerId)) {
      touches.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
    }
    const p = pinch.current;
    if (p && touches.current.size === 2) {
      const [a, b] = [...touches.current.values()] as [{ x: number; y: number }, { x: number; y: number }];
      const mid = toWorld((a.x + b.x) / 2, (a.y + b.y) / 2);
      const zoom = Math.max(fitZoom() * 0.6, Math.min(180, p.zoom * (Math.hypot(a.x - b.x, a.y - b.y) / Math.max(1, p.dist))));
      const c = cam.current;
      const k = 1 - c.zoom / zoom;
      cam.current = { x: c.x + (mid.x - c.x) * k, y: c.y + (mid.y - c.y) * k, zoom };
      target.current = { ...cam.current };
      dirty.current = true;
      setHover(null);
      return;
    }
    const d = drag.current;
    if (d) {
      const dx = event.clientX - d.x;
      const dy = event.clientY - d.y;
      if (!d.moved && Math.hypot(dx, dy) > 4) d.moved = true;
      if (d.moved) {
        const z = cam.current.zoom;
        target.current = { ...target.current, x: d.cx - dx / z, y: d.cy - dy / z };
        cam.current = { ...cam.current, x: target.current.x, y: target.current.y };
        dirty.current = true;
        setHover(null);
        return;
      }
    }
    // Touch has no hover: a tap selects, and the panel says the rest.
    if (event.pointerType === 'touch') return;
    const hit = cellAt(event.clientX, event.clientY);
    if (hit.cell) {
      if (hover?.cell !== hit.cell || Math.abs((hover?.x ?? 0) - hit.px) > 2 || Math.abs((hover?.y ?? 0) - hit.py) > 2) {
        setHover({ cell: hit.cell, x: hit.px, y: hit.py });
      }
    } else if (hover) {
      setHover(null);
    }
  };

  const onPointerUp = (event: React.PointerEvent<HTMLCanvasElement>) => {
    touches.current.delete(event.pointerId);
    if (pinch.current) {
      // Lifting one finger of a pinch ends it; the other finger lifting next
      // must not count as a tap.
      if (touches.current.size === 0) pinch.current = null;
      drag.current = null;
      return;
    }
    const d = drag.current;
    drag.current = null;
    if (d?.moved) return;
    const hit = cellAt(event.clientX, event.clientY);
    if (!hit.cell) {
      select(null);
      return;
    }
    const sameClient = selected?.clientId === hit.cell.client.id;
    select(hit.cell.client.id, siteKeyOf(hit.cell.site), !sameClient);
  };

  const open = useCallback((cell: { client: MapClient; site: MapSite | null }) => {
    if (cell.site?.id) router.push(`/locations/${cell.site.id}`);
    else router.push(`/organizations/${cell.client.id}`);
  }, [router]);

  const onDoubleClick = (event: React.MouseEvent<HTMLCanvasElement>) => {
    const hit = cellAt(event.clientX, event.clientY);
    if (hit.cell) open({ client: hit.cell.client, site: hit.cell.site });
  };

  const zoomBy = useCallback((factor: number, at?: { x: number; y: number }) => {
    const t = target.current;
    const zoom = Math.max(fitZoom() * 0.6, Math.min(180, t.zoom * factor));
    if (at) {
      // Keep the point under the cursor where it is.
      const k = 1 - t.zoom / zoom;
      flyTo(t.x + (at.x - t.x) * k, t.y + (at.y - t.y) * k, zoom);
    } else {
      flyTo(t.x, t.y, zoom);
    }
  }, [fitZoom, flyTo]);

  // Wheel: zoom only with Ctrl/⌘ (and trackpad pinch, which sends ctrlKey),
  // so scrolling the dashboard past the map still scrolls the page.
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let hintTimer: ReturnType<typeof setTimeout> | undefined;
    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey) && !document.fullscreenElement) {
        setHint('Hold Ctrl (⌘ on a Mac) and scroll to zoom');
        clearTimeout(hintTimer);
        hintTimer = setTimeout(() => setHint(null), 1400);
        return;
      }
      event.preventDefault();
      const box = canvas.getBoundingClientRect();
      const c = cam.current;
      const at = {
        x: (event.clientX - box.left - size.current.w / 2) / c.zoom + c.x,
        y: (event.clientY - box.top - size.current.h / 2) / c.zoom + c.y,
      };
      target.current = { ...cam.current };
      zoomBy(Math.exp(-event.deltaY * 0.0022), at);
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      canvas.removeEventListener('wheel', onWheel);
      clearTimeout(hintTimer);
    };
  }, [zoomBy]);

  // --- keyboard -------------------------------------------------------------
  const clientOrder = useMemo(() => scene.combs.map((c) => c.client), [scene]);
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.target !== canvasRef.current) return;
    const idx = selected ? clientOrder.findIndex((c) => c.id === selected.clientId) : -1;
    const current = idx >= 0 ? clientOrder[idx]! : null;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowLeft': {
        event.preventDefault();
        const step = event.key === 'ArrowRight' ? 1 : -1;
        const next = clientOrder[(idx + step + clientOrder.length) % clientOrder.length];
        if (next) select(next.id, siteKeyOf(next.sites[0]!));
        break;
      }
      case 'ArrowDown':
      case 'ArrowUp': {
        if (!current) break;
        event.preventDefault();
        const sites = current.sites;
        const at = sites.findIndex((s) => siteKeyOf(s) === selected?.siteKey);
        const next = sites[(at + (event.key === 'ArrowDown' ? 1 : -1) + sites.length) % sites.length]!;
        select(current.id, siteKeyOf(next), false);
        break;
      }
      case 'Enter':
        if (current) open({ client: current, site: current.sites.find((s) => siteKeyOf(s) === selected?.siteKey) ?? null });
        break;
      case 'Escape':
        select(null);
        break;
      case '+':
      case '=':
        zoomBy(1.3);
        break;
      case '-':
        zoomBy(1 / 1.3);
        break;
      default:
    }
  };

  // --- fullscreen -----------------------------------------------------------
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const onChange = () => setFullscreen(document.fullscreenElement === cardRef.current);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void cardRef.current?.requestFullscreen?.();
  };

  // --- search ---------------------------------------------------------------
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const out: { client: MapClient; site: MapSite | null; label: string; sub: string }[] = [];
    for (const client of data.clients) {
      if (client.name.toLowerCase().includes(q)) {
        out.push({ client, site: null, label: client.name, sub: `${client.sites.length} site${client.sites.length === 1 ? '' : 's'}` });
      }
      for (const site of client.sites) {
        if (site.id && site.name.toLowerCase().includes(q)) {
          out.push({ client, site, label: site.name, sub: client.name });
        }
      }
    }
    return out.slice(0, 8);
  }, [data.clients, query]);

  const pick = (m: { client: MapClient; site: MapSite | null }) => {
    select(m.client.id, m.site ? siteKeyOf(m.site) : siteKeyOf(m.client.sites[0]!));
    setQuery('');
    setSearchOpen(false);
    canvasRef.current?.focus();
  };

  // --- derived for the overlays ----------------------------------------------
  const selClient = selected ? data.clients.find((c) => c.id === selected.clientId) ?? null : null;
  const selSite = selClient?.sites.find((s) => siteKeyOf(s) === selected?.siteKey) ?? null;
  const siteCount = data.clients.reduce((n, c) => n + c.sites.filter((s) => s.id).length, 0);
  const totals = useMemo(() => {
    const t: StateCounts = { threat: 0, offline: 0, attention: 0, ok: 0, unknown: 0 };
    for (const c of data.clients) for (const s of STATE_ORDER) t[s] += c.counts[s];
    return t;
  }, [data.clients]);

  return (
    <Card ref={cardRef} className={cn('h-full overflow-hidden', fullscreen && 'rounded-none border-0')}>
      <CardHeader className="flex flex-row flex-wrap items-center justify-between gap-3 py-3">
        <CardTitle className="flex items-center gap-2">
          <Hexagon className="size-4 text-brand" aria-hidden /> Network hive
        </CardTitle>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-muted">
          <span className="tabular-nums">
            {data.clients.filter((c) => !c.internal).length} clients · {siteCount} sites · {data.totalDevices} devices
          </span>
          {totals.threat > 0 && (
            <span className="inline-flex items-center gap-1 font-medium text-sev-critical">
              <span className="size-2 animate-pulse rounded-full bg-sev-critical motion-reduce:animate-none" aria-hidden />
              {totals.threat} with threats
            </span>
          )}
          {data.syncProblems.length > 0 && (
            <span className="text-sev-warning">{data.syncProblems.join(' · ')}</span>
          )}
        </div>
      </CardHeader>

      <div
        ref={wrapRef}
        className={cn('relative h-[28rem] flex-auto shrink sm:h-[36rem]', fullscreen && 'h-[calc(100dvh-3.5rem)] sm:h-[calc(100dvh-3.5rem)]')}
      >
        <canvas
          ref={canvasRef}
          tabIndex={0}
          role="img"
          aria-label={`Network hive: ${data.clients.length} clients and ${siteCount} sites. Use the arrow keys to move between clients and sites, Enter to open one.`}
          className="absolute inset-0 cursor-pointer touch-none outline-none focus-visible:ring-2 focus-visible:ring-brand focus-visible:ring-inset"
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerLeave={() => setHover(null)}
          onPointerCancel={(event) => {
            touches.current.delete(event.pointerId);
            if (touches.current.size === 0) pinch.current = null;
            drag.current = null;
          }}
          onDoubleClick={onDoubleClick}
          onKeyDown={onKeyDown}
        />

        {/* Controls */}
        <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-wrap items-start justify-between gap-2">
          <div className="pointer-events-auto relative w-full sm:w-56">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 z-10 size-3.5 -translate-y-1/2 text-ink-faint" aria-hidden />
            <input
              type="search"
              value={query}
              onChange={(e) => { setQuery(e.target.value); setSearchOpen(true); }}
              onFocus={() => setSearchOpen(true)}
              onBlur={() => setTimeout(() => setSearchOpen(false), 120)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && matches[0]) pick(matches[0]);
                if (e.key === 'Escape') { setQuery(''); setSearchOpen(false); }
              }}
              placeholder="Fly to a client or site"
              aria-label="Fly to a client or site"
              className="h-8 w-full rounded-md border border-border bg-surface-raised/90 pr-2 pl-8 text-xs text-ink shadow-sm backdrop-blur placeholder:text-ink-faint focus:border-brand focus:outline-none"
            />
            {searchOpen && matches.length > 0 && (
              <ul className="absolute inset-x-0 top-9 z-20 overflow-hidden rounded-md border border-border bg-surface-raised text-xs shadow-lg">
                {matches.map((m) => (
                  <li key={`${m.client.id}:${m.site?.id ?? ''}`}>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => pick(m)}
                      className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-surface-sunken"
                    >
                      <span className="truncate text-ink">{m.label}</span>
                      <span className="shrink-0 truncate text-ink-faint">{m.sub}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="pointer-events-auto flex items-center gap-1">
            <ToolButton
              active={problemsOnly}
              onClick={() => setProblemsOnly((v) => !v)}
              label="Only light up problems"
            >
              <span className="text-[11px] font-medium">Problems</span>
            </ToolButton>
            <ToolButton
              active={gravity}
              onClick={() => setGravity((v) => !v)}
              label="Attention gravity: pull troubled clients to the middle"
            >
              <Magnet className="size-3.5" aria-hidden />
            </ToolButton>
            <ToolButton onClick={() => zoomBy(1 / 1.35)} label="Zoom out"><Minus className="size-3.5" aria-hidden /></ToolButton>
            <ToolButton onClick={() => zoomBy(1.35)} label="Zoom in"><Plus className="size-3.5" aria-hidden /></ToolButton>
            <ToolButton onClick={() => select(null)} label="Show the whole hive"><Focus className="size-3.5" aria-hidden /></ToolButton>
            <ToolButton onClick={toggleFullscreen} label={fullscreen ? 'Leave full screen' : 'Full screen (wall display)'}>
              {fullscreen ? <Minimize2 className="size-3.5" aria-hidden /> : <Maximize2 className="size-3.5" aria-hidden />}
            </ToolButton>
          </div>
        </div>

        {/* Selected client panel */}
        {selClient && (
          <ClientPanel
            client={selClient}
            site={selSite}
            onSite={(s) => select(selClient.id, siteKeyOf(s), false)}
            onClose={() => select(null)}
          />
        )}

        {/* Hover card */}
        {hover && !drag.current?.moved && (
          <HoverCard cell={hover.cell} x={hover.x} y={hover.y} width={size.current.w} height={size.current.h} />
        )}

        {/* Legend */}
        <div className="pointer-events-none absolute bottom-3 left-3 hidden flex-wrap items-center sm:flex gap-x-3 gap-y-1 rounded-md bg-surface-raised/80 px-2.5 py-1.5 text-[11px] text-ink-muted shadow-sm backdrop-blur">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rotate-90 bg-brand-fill [clip-path:polygon(25%_5%,75%_5%,100%_50%,75%_95%,25%_95%,0_50%)]" aria-hidden />
            Your organisation
          </span>
          {STATE_ORDER.map((s) => (
            <span key={s} className="inline-flex items-center gap-1.5">
              <span className="size-2 rounded-full" style={{ background: DARK.state[s] } as CSSProperties} aria-hidden />
              {STATE_LABEL[s]}
            </span>
          ))}
        </div>

        {hint && (
          <div className="pointer-events-none absolute bottom-12 left-1/2 -translate-x-1/2 rounded-md bg-ink/85 px-3 py-1.5 text-xs text-surface shadow">
            {hint}
          </div>
        )}

        {data.truncated > 0 && (
          <div className="pointer-events-none absolute right-3 bottom-3 rounded-md bg-surface-raised/80 px-2 py-1 text-[11px] text-ink-faint">
            Showing the {data.totalDevices - data.truncated} most urgent devices; counts include all {data.totalDevices}.
          </div>
        )}

        {/* The same map as links, for screen readers and keyboards. */}
        <nav aria-label="Clients and sites on the network hive" className="sr-only">
          <ul>
            {data.clients.map((client) => (
              <li key={client.id}>
                <Link href={`/organizations/${client.id}`}>
                  {client.name}: {describeCounts(client.counts)}
                </Link>
                <ul>
                  {client.sites.filter((s) => s.id).map((site) => (
                    <li key={site.id}>
                      <Link href={`/locations/${site.id}`}>{site.name}: {describeCounts(site.counts)}</Link>
                    </li>
                  ))}
                </ul>
              </li>
            ))}
          </ul>
        </nav>
      </div>
    </Card>
  );
}

function siteKeyOf(site: MapSite): string {
  return site.id ?? 'none';
}

function describeCounts(counts: StateCounts): string {
  const parts = STATE_ORDER.filter((s) => counts[s] > 0).map((s) => `${counts[s]} ${STATE_LABEL[s].toLowerCase()}`);
  return parts.length ? parts.join(', ') : 'no devices';
}

function roundRect(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function truncate(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t}…`;
}

function ToolButton({
  active, onClick, label, children,
}: {
  active?: boolean;
  onClick: () => void;
  label: string;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={label}
      aria-label={label}
      aria-pressed={active}
      className={cn(
        'inline-flex h-8 min-w-8 items-center justify-center rounded-md border px-2 shadow-sm backdrop-blur transition-colors',
        active
          ? 'border-brand-fill bg-brand-fill text-[#16181D]'
          : 'border-border bg-surface-raised/90 text-ink-muted hover:text-ink',
      )}
    >
      {children}
    </button>
  );
}

function CountsRow({ counts }: { counts: StateCounts }) {
  const n = total(counts);
  if (n === 0) return <p className="text-ink-faint">No devices documented here.</p>;
  return (
    <div className="space-y-1.5">
      <div className="flex h-1.5 overflow-hidden rounded-full bg-surface-sunken">
        {STATE_ORDER.map((s) => counts[s] > 0 && (
          <span key={s} style={{ width: `${(counts[s] / n) * 100}%`, background: DARK.state[s] } as CSSProperties} />
        ))}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5">
        {STATE_ORDER.filter((s) => counts[s] > 0).map((s) => (
          <span key={s} className="inline-flex items-center gap-1 tabular-nums">
            <span className="size-1.5 rounded-full" style={{ background: DARK.state[s] } as CSSProperties} aria-hidden />
            {counts[s]} {STATE_LABEL[s].toLowerCase()}
          </span>
        ))}
      </div>
    </div>
  );
}

function HoverCard({
  cell, x, y, width, height,
}: { cell: SceneCell; x: number; y: number; width: number; height: number }) {
  const left = x + 18 + 260 > width ? x - 18 - 260 : x + 18;
  const top = Math.max(8, Math.min(y - 20, height - 170));
  const { client, site } = cell;
  const threats = site.devices.filter((d) => d[2] === 'threat').slice(0, 3);
  return (
    <div
      className="pointer-events-none absolute z-10 w-[260px] space-y-2 rounded-lg border border-border bg-surface-raised/95 p-3 text-xs text-ink-muted shadow-xl backdrop-blur"
      style={{ left, top } as CSSProperties}
    >
      <div>
        <div className="text-[11px] tracking-wide text-ink-faint uppercase">{client.name}</div>
        <div className="truncate text-sm font-semibold text-ink">{site.name}</div>
      </div>
      <CountsRow counts={site.counts} />
      {threats.length > 0 && (
        <p className="text-sev-critical">Threat on {threats.map((d) => d[1]).join(', ')}</p>
      )}
      {client.syncProblems.length > 0 && <p className="text-sev-warning">{client.syncProblems.join(' · ')}</p>}
      {client.reasons.length > 0 && client.health !== 'green' && (
        <p>
          <span style={{ color: HEALTH_COLOUR[client.health] } as CSSProperties}>●</span>{' '}
          Expiring: {client.reasons.join(', ')}
        </p>
      )}
      <p className="text-ink-faint">Click to select · double click to open</p>
    </div>
  );
}

function ClientPanel({
  client, site, onSite, onClose,
}: {
  client: MapClient;
  site: MapSite | null;
  onSite: (site: MapSite) => void;
  onClose: () => void;
}) {
  return (
    <div className="absolute top-[5.25rem] left-3 z-10 flex max-h-[calc(100%-6.5rem)] sm:top-14 w-72 max-w-[calc(100%-1.5rem)] flex-col overflow-hidden rounded-lg border border-border bg-surface-raised/95 text-xs shadow-xl backdrop-blur">
      <div className="flex items-start justify-between gap-2 border-b border-border px-3 py-2.5">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            <span
              className="size-2 shrink-0 rounded-full"
              style={{ background: client.internal ? BRAND : HEALTH_COLOUR[client.health] } as CSSProperties}
              aria-hidden
            />
            <span className="truncate text-sm font-semibold text-ink">{client.name}</span>
          </div>
          <div className="mt-0.5 text-ink-faint">
            {client.sites.filter((s) => s.id).length} sites · {total(client.counts)} devices
          </div>
        </div>
        <button type="button" onClick={onClose} aria-label="Close" className="rounded p-1 text-ink-faint hover:bg-surface-sunken hover:text-ink">
          <X className="size-3.5" aria-hidden />
        </button>
      </div>
      <div className="space-y-2 px-3 py-2.5 text-ink-muted">
        <CountsRow counts={client.counts} />
        {client.syncProblems.length > 0 && <p className="text-sev-warning">{client.syncProblems.join(' · ')}</p>}
        {client.health !== 'green' && client.reasons.length > 0 && (
          <p>Expiring soon: {client.reasons.join(', ')}</p>
        )}
      </div>
      <ul className="min-h-0 flex-1 overflow-y-auto border-t border-border py-1">
        {client.sites.map((s) => {
          const active = site && siteKeyOf(site) === siteKeyOf(s);
          const state = cellState(s.counts);
          return (
            <li key={siteKeyOf(s)}>
              <button
                type="button"
                onClick={() => onSite(s)}
                className={cn(
                  'flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-sunken',
                  active && 'bg-brand-tint',
                )}
              >
                <span className="size-2 shrink-0 rounded-full" style={{ background: DARK.state[state] } as CSSProperties} aria-hidden />
                <span className="min-w-0 flex-1 truncate text-ink">{s.name}</span>
                <span className="shrink-0 tabular-nums text-ink-faint">{total(s.counts)}</span>
              </button>
            </li>
          );
        })}
      </ul>
      <div className="flex flex-wrap gap-2 border-t border-border px-3 py-2.5">
        <Link
          href={`/organizations/${client.id}`}
          className="inline-flex items-center gap-1 rounded-md bg-brand-fill px-2.5 py-1.5 font-medium text-[#16181D] hover:bg-brand-fill-hover"
        >
          Open client <ExternalLink className="size-3" aria-hidden />
        </Link>
        {site?.id && (
          <Link
            href={`/locations/${site.id}`}
            className="inline-flex items-center gap-1 rounded-md border border-border px-2.5 py-1.5 font-medium text-ink hover:bg-surface-sunken"
          >
            Open {site.name} <ExternalLink className="size-3" aria-hidden />
          </Link>
        )}
      </div>
    </div>
  );
}
