import { expect, test } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";

import { materialise } from "./tree.ts";
import { root } from "./workflow.ts";

/** What refreshes the built files, which is all a failure here has to say. */
const REFRESH = "run `bun run build` and commit dist/";

async function written(folder: string): Promise<ReadonlyMap<string, string>> {
  const names = await readdir(folder);
  return new Map(
    await Promise.all(
      names.map(async (name) => [name, await Bun.file(join(folder, name)).text()] as const),
    ),
  );
}

/**
 * The migrator's built files are a second copy of its source, committed because
 * a program installs this repo without building it. A test holds the two
 * together, so it runs wherever the suite does.
 */
test("dist holds what a fresh build writes", async () => {
  const fresh = join(await materialise({}), "dist");
  const build = Bun.spawn([join(root, "node_modules", ".bin", "tsdown"), "--out-dir", fresh], {
    cwd: root,
    stdout: "ignore",
    stderr: "pipe",
  });
  const said = await new Response(build.stderr).text();
  expect(await build.exited, said).toBe(0);
  const [built, committed] = await Promise.all([written(fresh), written(join(root, "dist"))]);
  expect([...committed.keys()].toSorted(), REFRESH).toEqual([...built.keys()].toSorted());
  for (const [name, contents] of built) {
    expect(committed.get(name) === contents, `dist/${name}: ${REFRESH}`).toBe(true);
  }
}, 120_000);
