import { describe, expect, it } from 'vitest';
import {
  distance, fromPixel, key, layoutHive, neighbours, spiral, toPixel,
} from '../../src/lib/ui/hive-layout';

describe('hive layout (network map, 1450)', () => {
  it('spirals outward ring by ring without repeating a cell', () => {
    const cells = spiral(19);
    expect(new Set(cells.map(key)).size).toBe(19);
    expect(cells[0]).toEqual({ q: 0, r: 0 });
    expect(cells.slice(1, 7).every((c) => distance(c) === 1)).toBe(true);
    expect(cells.slice(7).every((c) => distance(c) === 2)).toBe(true);
  });

  it('maps a point back to the cell it was drawn from', () => {
    for (const cell of spiral(37)) {
      const { x, y } = toPixel(cell);
      expect(fromPixel(x + 0.3, y - 0.2)).toEqual(cell);
    }
  });

  it('puts the core in the middle and never lets two combs touch', () => {
    const input = [
      { id: 'core', cells: 2, core: true },
      ...Array.from({ length: 14 }, (_, i) => ({ id: `c${i}`, cells: 1 + (i % 4) })),
    ];
    const { combs, wax } = layoutHive(input);
    expect(combs).toHaveLength(input.length);
    expect(combs[0]!.id).toBe('core');
    expect(combs[0]!.cells[0]).toEqual({ q: 0, r: 0 });

    const owner = new Map<string, string>();
    for (const comb of combs) {
      const wanted = input.find((c) => c.id === comb.id)!.cells;
      expect(comb.cells).toHaveLength(wanted);
      for (const cell of comb.cells) {
        expect(owner.has(key(cell))).toBe(false);
        owner.set(key(cell), comb.id);
      }
    }
    for (const comb of combs) {
      for (const cell of comb.cells) {
        for (const n of neighbours(cell)) {
          const other = owner.get(key(n));
          expect(other === undefined || other === comb.id).toBe(true);
        }
      }
    }
    expect(wax.every((w) => !owner.has(key(w)))).toBe(true);
  });

  it('is deterministic, and weight pulls a comb toward the middle', () => {
    const input = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, cells: 2 }));
    expect(layoutHive(input)).toEqual(layoutHive([...input].reverse()));
    const weighted = layoutHive(input.map((c) => (c.id === 'c9' ? { ...c, weight: 100 } : c)));
    expect(weighted.combs[0]!.id).toBe('c9');
  });
});
