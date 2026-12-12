/**
 * The grammar of a loop run ID: `run-` followed by lowercase letters, digits,
 * and hyphens. `loop start` mints IDs in this form and the loop-lease schema
 * pins the same pattern. Every path built from a run ID checks it first: it
 * admits no dot, separator, or other character that could name the parent
 * directory or a sibling run's files.
 */
export const RUN_ID_PATTERN = /^run-[a-z0-9-]+$/u;

/**
 * The exact shape `loop start` mints (`loop-lease-start.ts`): `run-`, the
 * start time in milliseconds in base 36 (eight characters from 1972 to
 * 2059), `-`, and the first eight hex digits of a random UUID.
 */
export const MINTED_RUN_ID_PATTERN = /^run-[0-9a-z]{8}-[0-9a-f]{8}$/u;
