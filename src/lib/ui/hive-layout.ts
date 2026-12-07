/**
 * Honeycomb layout for the network map widget (1450).
 *
 * Every cell sits on ONE pointy-top hex grid, in axial coordinates (q, r).
 * A client is a comb: a compact spiral of cells, one per site. Combs are
 * packed outward from the middle, biggest (or most troubled) first, and never
 * touch: at least one empty "wax" cell separates two combs, so each reads as
 * its own shape while the whole still looks like one hive.
 *
 * Pure and deterministic: the same clients give the same hive on every load,
 * so the map does not rearrange itself under somebody's eyes on refresh.
 */

export interface Axial {
  q: number;
  r: number;
}

const DIRECTIONS: readonly Axial[] = [
  { q: 1, r: 0 }, { q: 1, r: -1 }, { q: 0, r: -1 },
  { q: -1, r: 0 }, { q: -1, r: 1 }, { q: 0, r: 1 },
];

export const SQRT3 = Math.sqrt(3);

export function key(a: Axial): string {
  return `${a.q},${a.r}`;
}

export function neighbours(a: Axial): Axial[] {
  return DIRECTIONS.map((d) => ({ q: a.q + d.q, r: a.r + d.r }));
}

export function distance(a: Axial, b: Axial = { q: 0, r: 0 }): number {
  return (Math.abs(a.q - b.q) + Math.abs(a.r - b.r) + Math.abs(a.q + a.r - b.q - b.r)) / 2;
}

/** The first `count` cells of a spiral around `centre`: the centre, then ring 1, ring 2, … */
export function spiral(count: number, centre: Axial = { q: 0, r: 0 }): Axial[] {
  const out: Axial[] = [];
  if (count <= 0) return out;
  out.push(centre);
  for (let ring = 1; out.length < count; ring++) {
    // Start at the cell `ring` steps in direction 4, then walk each side.
    let cell = { q: centre.q + DIRECTIONS[4]!.q * ring, r: centre.r + DIRECTIONS[4]!.r * ring };
    for (let side = 0; side < 6 && out.length < count; side++) {
      for (let step = 0; step < ring && out.length < count; step++) {
        out.push(cell);
        const d = DIRECTIONS[side]!;
        cell = { q: cell.q + d.q, r: cell.r + d.r };
      }
    }
  }
  return out;
}

/** Centre of a cell of size 1 (centre to corner), pointy-top. */
export function toPixel(a: Axial): { x: number; y: number } {
  return { x: SQRT3 * (a.q + a.r / 2), y: 1.5 * a.r };
}

/** The cell under a point, for a grid of size 1. */
export function fromPixel(x: number, y: number): Axial {
  const q = (SQRT3 / 3) * x - y / 3;
  const r = (2 / 3) * y;
  // Cube rounding.
  let rx = Math.round(q);
  let rz = Math.round(r);
  const ry = Math.round(-q - r);
  const dx = Math.abs(rx - q);
  const dy = Math.abs(ry + q + r);
  const dz = Math.abs(rz - r);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (!(dy > dz)) rz = -rx - ry;
  return { q: rx + 0, r: rz + 0 };
}

export interface CombInput {
  id: string;
  /** How many cells the comb needs (its sites, at least 1). */
  cells: number;
  /** Placed first, at the very middle (the MSP's own organisation). */
  core?: boolean;
  /** Higher is placed nearer the middle, before size is considered. */
  weight?: number;
}

export interface PlacedComb {
  id: string;
  cells: Axial[];
  /** Centre of mass, in pixels of a size-1 grid. */
  centre: { x: number; y: number };
}

export interface HiveLayout {
  combs: PlacedComb[];
  /** Empty cells around and between the combs, drawn as bare wax. */
  wax: Axial[];
}

/**
 * Pack combs outward from the middle.
 *
 * Each comb tries centres in spiral order from the origin and takes the first
 * where none of its cells, nor any neighbour of them, belongs to another comb.
 * A few hundred candidates at most for a few dozen clients, so it is cheap
 * enough to run on every render that changes the order.
 */
export function layoutHive(input: readonly CombInput[]): HiveLayout {
  const owner = new Map<string, string>();
  const combs: PlacedComb[] = [];
  const ordered = [...input].sort((a, b) =>
    Number(Boolean(b.core)) - Number(Boolean(a.core))
    || (b.weight ?? 0) - (a.weight ?? 0)
    || b.cells - a.cells
    || a.id.localeCompare(b.id));

  // Enough candidates for any realistic hive; the loop stops at the first fit.
  const totalCells = ordered.reduce((sum, c) => sum + Math.max(1, c.cells), 0);
  const candidates = spiral(Math.max(200, totalCells * 12));

  for (const comb of ordered) {
    const count = Math.max(1, comb.cells);
    let placed: Axial[] | null = null;
    for (const centre of candidates) {
      const cells = spiral(count, centre);
      const fits = cells.every((cell) =>
        !owner.has(key(cell)) && neighbours(cell).every((n) => {
          const other = owner.get(key(n));
          return other === undefined || other === comb.id;
        }));
      if (fits) {
        placed = cells;
        break;
      }
    }
    // Unreachable for sane input; a comb that cannot be placed is skipped
    // rather than drawn on top of another.
    if (!placed) continue;
    for (const cell of placed) owner.set(key(cell), comb.id);
    const px = placed.map(toPixel);
    combs.push({
      id: comb.id,
      cells: placed,
      centre: {
        x: px.reduce((s, p) => s + p.x, 0) / px.length,
        y: px.reduce((s, p) => s + p.y, 0) / px.length,
      },
    });
  }

  // Wax: every free cell within two steps of a comb.
  const wax = new Map<string, Axial>();
  for (const id of owner.keys()) {
    const [q, r] = id.split(',').map(Number) as [number, number];
    for (const n of neighbours({ q, r })) {
      for (const m of [n, ...neighbours(n)]) {
        const k = key(m);
        if (!owner.has(k) && !wax.has(k)) wax.set(k, m);
      }
    }
  }

  return { combs, wax: [...wax.values()] };
}

/** A stable 32-bit hash of a string (FNV-1a), for per-device positions. */
export function hash(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}
