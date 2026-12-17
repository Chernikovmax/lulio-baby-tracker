/** Local wall-clock value for native date/time inputs, without a UTC offset. */
export function localDateTime(date = new Date()): string {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}
