import type { FastifyReply } from 'fastify';

export type Column<T> = [header: string, value: (row: T) => unknown];

function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = String(value);
  // Stop spreadsheet apps from executing user-entered text as a formula.
  if (typeof value === 'string' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function toCsv<T>(columns: Column<T>[], rows: T[]): string {
  return [columns.map(([h]) => cell(h)).join(','), ...rows.map((row) => columns.map(([, get]) => cell(get(row))).join(','))].join('\r\n');
}

export function sendCsv<T>(reply: FastifyReply, filename: string, columns: Column<T>[], rows: T[]) {
  return reply
    .header('content-type', 'text/csv; charset=utf-8')
    .header('content-disposition', `attachment; filename="${filename}.csv"`)
    .send(`\uFEFF${toCsv(columns, rows)}`);
}

export function currencyDigits(currency: string): number {
  return new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2;
}

/** Minor units -> plain decimal number for spreadsheets. */
export const major = (minor: number | null | undefined, currency: string) => (minor == null ? '' : Number((minor / 10 ** currencyDigits(currency)).toFixed(currencyDigits(currency))));
