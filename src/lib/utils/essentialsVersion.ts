/**
 * True when the processor reports an Essentials 3.x version (e.g. `3.1.0` or `v3.1.0`).
 * An empty or missing version, as from processors that predate version reporting, is
 * treated as not 3.x, so callers fall back to messages every Essentials version understands.
 */
export const isEssentialsV3 = (essentialsVersion?: string | null): boolean =>
  /^v?3\./i.test(essentialsVersion?.trim() ?? '');
