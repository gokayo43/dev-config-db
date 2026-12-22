/**
 * The migrator is built, and its result committed, because a program runs it
 * from `node_modules` under Node, which strips no types there. Everything else
 * in this repo is run by Bun or read by GitHub. `tests/dist.test.ts` holds the
 * committed files equal to a fresh build.
 *
 * `neverBundle` keeps `mysql2` the caller's own in both passes: the declaration
 * names its type and does not copy it.
 */
import { defineConfig } from "tsdown";

export default defineConfig({
  entry: { migrator: "./migrator/index.ts" },
  platform: "neutral",
  dts: true,
  deps: { neverBundle: [/^[^./]/], dts: { neverBundle: true } },
});
