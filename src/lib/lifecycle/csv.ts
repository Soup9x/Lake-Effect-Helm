/**
 * The lifecycle list as CSV, for a client report or a quote.
 *
 * Cells that begin with = + - @ (or a tab/CR) are prefixed with an apostrophe,
 * so a hostname or an OS string an integration reported cannot run as a
 * formula when somebody opens the file in Excel.
 */
import { ISSUE_LABELS } from './classify';
import type { LifecycleDevice } from './queries';

const HEADER = [
  'Client', 'Location', 'Device', 'Type', 'Manufacturer', 'Model', 'Serial number',
  'Operating system', 'OS support', 'OS support ends', 'Windows 11 processor',
  'Age (years)', 'Age from', 'Warranty ends', 'Issues', 'Suggested action', 'Reported by',
];

export function csvCell(value: string | number | null | undefined): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

const OS_STATUS: Record<string, string> = {
  eol: 'Out of support', soon: 'Ending soon', ok: 'Supported', unknown: 'Not recognised', none: '',
};

export function lifecycleCsv(devices: readonly LifecycleDevice[]): string {
  const lines = [HEADER.map(csvCell).join(',')];
  for (const d of devices) {
    const l = d.lifecycle;
    lines.push([
      d.organizationName, d.siteName, d.name, d.deviceType.replace(/_/g, ' '), d.manufacturer, d.model,
      d.serialNumber,
      l.os.label || [d.operatingSystem, d.osVersion].filter(Boolean).join(' '),
      OS_STATUS[l.os.status], l.os.endsOn ? `${l.os.endsOn}${l.os.estimated ? ' (estimated)' : ''}` : '',
      l.win11Cpu === 'yes' ? 'Likely supported' : l.win11Cpu === 'no' ? 'Likely too old' : l.win11Cpu ? 'Unknown' : '',
      l.ageYears, l.ageFrom, l.warrantyEnds,
      l.issues.map((i) => ISSUE_LABELS[i.key]).join('; '),
      l.advice, d.sources.join('; '),
    ].map(csvCell).join(','));
  }
  // A BOM so Excel opens it as UTF-8 (client names with accents, the ’ in notes).
  return `﻿${lines.join('\r\n')}\r\n`;
}
