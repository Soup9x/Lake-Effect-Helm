/**
 * Dashboard columns and heights (1420): how a layout becomes bands of two
 * stacking columns, how a layout saved before 1420 is placed, and the move
 * behind drag and drop.
 */
import { describe, expect, it } from 'vitest';
import {
  moveWidget, readPlacement, toBands, wideOf, type WidgetKey, type WidgetPlacement,
} from '../../src/lib/workspace/widgets';

const p = (col: WidgetPlacement['col'], height: WidgetPlacement['height'] = 'auto') => ({ col, height });

describe('placing a layout saved before 1420', () => {
  it('keeps full-width widgets full and alternates the half-width ones, as the old grid showed them', () => {
    const widgets: WidgetKey[] = ['favorites', 'recently_viewed', 'expirations', 'client_health', 'my_tasks', 'notifications'];
    const placement = readPlacement(null, widgets, ['expirations']);
    expect(placement).toEqual({
      favorites: p('left'),
      recently_viewed: p('right'),
      expirations: p('full'),
      client_health: p('left'),
      my_tasks: p('right'),
      notifications: p('left'),
    });
    expect(wideOf(widgets, placement)).toEqual(['expirations']);
  });

  it('keeps a saved placement and ignores junk in it', () => {
    const widgets: WidgetKey[] = ['sentinelone_threats', 'device_attention'];
    const placement = readPlacement(
      { sentinelone_threats: p('left', 'large'), device_attention: { col: 'sideways' } },
      widgets, [],
    );
    expect(placement.sentinelone_threats).toEqual(p('left', 'large'));
    expect(placement.device_attention).toEqual(p('right'));
  });
});

describe('bands', () => {
  it('stacks every left and right widget between two full-width ones into one band', () => {
    const widgets: WidgetKey[] = ['favorites', 'sentinelone_threats', 'device_attention', 'my_tasks', 'notifications', 'expirations'];
    const bands = toBands(widgets, {
      favorites: p('full'),
      sentinelone_threats: p('left', 'large'),
      device_attention: p('right'),
      my_tasks: p('right'),
      notifications: p('right'),
      expirations: p('full'),
    });
    expect(bands).toEqual([
      { kind: 'full', key: 'favorites' },
      { kind: 'columns', left: ['sentinelone_threats'], right: ['device_attention', 'my_tasks', 'notifications'] },
      { kind: 'full', key: 'expirations' },
    ]);
  });
});

describe('moving a widget', () => {
  const layout = {
    widgets: ['sentinelone_threats', 'device_attention', 'expirations', 'my_tasks'] as WidgetKey[],
    placement: {
      sentinelone_threats: p('left', 'large'),
      device_attention: p('right', 'small'),
      expirations: p('full'),
      my_tasks: p('left'),
    },
  };

  it('to the end of another widget’s band, keeping its height', () => {
    const moved = moveWidget(layout, 'my_tasks', 'right', { endOfBandWith: 'sentinelone_threats' });
    expect(moved.widgets).toEqual(['sentinelone_threats', 'device_attention', 'my_tasks', 'expirations']);
    expect(toBands(moved.widgets, moved.placement)[0]).toEqual({
      kind: 'columns', left: ['sentinelone_threats'], right: ['device_attention', 'my_tasks'],
    });
  });

  it('before another widget', () => {
    const moved = moveWidget(layout, 'expirations', 'full', { before: 'sentinelone_threats' });
    expect(moved.widgets[0]).toBe('expirations');
    expect(moved.placement.expirations).toEqual(p('full'));
  });

  it('to the very end', () => {
    const moved = moveWidget(layout, 'device_attention', 'full', { endOfBandWith: null });
    expect(moved.widgets.at(-1)).toBe('device_attention');
    expect(moved.placement.device_attention).toEqual(p('full', 'small'));
  });
});
