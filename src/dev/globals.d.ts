// Build-time constants of esbuild's `define` (scripts/build-options.mjs, SPEC-DIST-06).

/**
 * `true` in the dev build only (`npm run build:dev`), `false` in every other build. Code behind
 * `if (__DEV__)` is removed from the release bundles by dead-code elimination; nothing dev-only
 * may be reachable without it.
 */
declare const __DEV__: boolean;

/**
 * The colour variables of the style sheets of the chat editor (`colourVariablesIn` of
 * src/dev/palette.ts, read at build time): the loud palette of the dev build is made of them.
 * Empty outside the dev build.
 */
declare const __COLOUR_VARIABLES__: readonly string[];
