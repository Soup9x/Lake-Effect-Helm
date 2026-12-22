import { describe, expect, it } from 'vitest';
import { leavesPage } from '../../src/lib/ui/navigation-progress';

describe('leavesPage', () => {
  const here = 'https://helm.test/organizations/1/contacts?view=shared#top';

  it.each([
    ['/organizations/1/passwords', true],
    ['/organizations/1/contacts?view=internal', true],
    ['?view=internal', true],
    // The page already open: its address never changes, so a bar would hang.
    ['/organizations/1/contacts?view=shared', false],
    ['https://helm.test/organizations/1/contacts?view=shared', false],
    ['#bottom', false],
  ])('%s -> %s', (url, expected) => {
    expect(leavesPage(url, here)).toBe(expected);
  });
});
