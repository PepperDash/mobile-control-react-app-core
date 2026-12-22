/**
 * A top-level property sent as null clears that value, as Essentials does on purpose (e.g.
 * `currentSource` when a room turns off). Only nulls nested inside objects mean "no change".
 */
export function applyTopLevelNulls(target: object, content: unknown): void {
  if (!content || typeof content !== 'object') return;
  for (const [prop, value] of Object.entries(content)) {
    if (value === null) {
      (target as Record<string, unknown>)[prop] = null;
    }
  }
}
