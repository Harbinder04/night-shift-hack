// Match JavaScript's default string sort without locale-dependent collation.
export function compareCodeUnits(a: string, b: string): number {
  if (a === b) return 0;
  return a < b ? -1 : 1;
}
