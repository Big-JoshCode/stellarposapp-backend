/** Minimal RFC 4180 CSV writer used by the streaming report endpoint. */

/**
 * Escapes one cell. String cells beginning with a spreadsheet formula trigger
 * (=, +, -, @, a leading tab/CR, a `0x` hex marker, or an apostrophe that
 * would otherwise be mistaken for our own escape) are prefixed with an
 * apostrophe so a merchant name cannot turn into a formula when the export
 * is opened in Excel or Sheets. A value that already starts with `'` gets a
 * second one, so the escape itself can't be stripped back down to a single
 * leading apostrophe by round-tripping through a spreadsheet.
 */
export function csvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  if (typeof value === 'string' && /^(=|\+|-|@|\t|\r|0x|')/i.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** One CRLF-terminated CSV record. */
export function csvLine(cells: unknown[]): string {
  return `${cells.map(csvCell).join(',')}\r\n`;
}
