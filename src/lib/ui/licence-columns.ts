import type { ExtraColumn } from '@/components/shell/category-grid';

/**
 * A licence's seat counts, as columns of the client's Licences list and of the
 * global Assets list narrowed to Licences.
 *
 * Here rather than in category-grid.tsx because that file is a client module:
 * a server page importing a plain array from it gets a client reference, not
 * the array. The cells come from license.seats_used / seats_purchased, which
 * the Microsoft 365 sync fills for synced subscriptions (0990) and the Details
 * card edits for the rest.
 */
export const LICENCE_SEAT_COLUMNS: readonly ExtraColumn[] = [
  { key: 'seatsUsed', header: 'Seats used' },
  { key: 'seatsPurchased', header: 'Seats purchased' },
];
