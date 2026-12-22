import { join } from "node:path";

import { isForeign, isList } from "../_lib/foreign.ts";

import { type BaseLineage, JOURNAL_FILE } from "./base-lineage.ts";
import { git } from "./repo.ts";

/**
 * Whether this branch left alone every migration the base ref already had.
 *
 * A migration on the base ref is taken as run: a deployed database holds what
 * it did and never reads its file again, so any change to it is a change only
 * a fresh database gets. The schema comparison in `upgrade.ts` meets a change
 * that reaches the schema. It cannot meet one that moves rows alone, so the
 * files and their journal entries are compared here, before the replay.
 *
 * Its own module because `base-lineage.ts` is a copy of dev-config's and the
 * original has no such check. Nothing here is about MySQL, so it belongs there
 * too: dev-config#262.
 */

/**
 * What a journal says of a migration, as far as it decides what runs: which
 * file, and the clock a migrator records for it. The entries' order decides too,
 * since a fresh database runs them in it. Nothing in drizzle's migrator reads
 * `idx`, `version` or `breakpoints`, and a branch renumbers `idx` when its own
 * migration is listed before one that landed first.
 */
interface Entry {
  readonly tag: string;
  readonly when: number;
}

/**
 * The entries of a journal, or `undefined` for text that is not one. Strict,
 * because an entry this could not read would be a migration nobody compared.
 */
function entriesOf(journal: string): Entry[] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(journal);
  } catch {
    return undefined;
  }
  const listed = isForeign(parsed) ? parsed["entries"] : undefined;
  if (!isList(listed)) return undefined;
  const entries: Entry[] = [];
  for (const whole of listed) {
    if (!isForeign(whole)) return undefined;
    const { tag, when } = whole;
    if (typeof tag !== "string" || typeof when !== "number") return undefined;
    entries.push({ tag, when });
  }
  return entries;
}

/**
 * The files under `dirs` that differ from `rev` in the checkout, which is what
 * the migrator runs, and whether each is gone. A rename is a file that is gone
 * and a file that is new.
 */
async function changedSince(
  root: string,
  rev: string,
  dirs: readonly string[],
): Promise<Map<string, "changed" | "gone">> {
  // A folder is a name here and never a pattern: git reads a leading `:` as one.
  const args = ["--literal-pathspecs", "diff", "--name-status", "--no-renames", "--relative", "-z"];
  args.push(rev, "--", ...dirs);
  const ran = await git(root, args);
  if (!ran.ok) {
    throw new Error(
      `could not read what this branch changed in ${dirs.join(", ")}: \`git ${args.join(" ")}\` failed in ${root}`,
    );
  }
  // `-z` writes the status and the path as two fields in turn.
  const fields = ran.stdout.split("\0");
  const changed = new Map<string, "changed" | "gone">();
  for (let at = 0; at + 1 < fields.length; at += 2) {
    changed.set(fields[at + 1] ?? "", fields[at] === "D" ? "gone" : "changed");
  }
  return changed;
}

function unreadable(path: string, whose: string): string {
  return `${path} on ${whose} is not a migration journal: it has to be JSON whose \`entries\` each hold a text \`tag\` and a number \`when\` — without it there is no telling which migrations have run`;
}

/** A lineage the base ref carried, as its journal reads there and on this branch. */
interface Journals {
  readonly dir: string;
  readonly base: readonly Entry[];
  readonly branch: readonly Entry[];
}

/** What this branch did to the migrations the base ref has in one lineage, each by name. */
function rewrittenIn(
  { dir, base, branch }: Journals,
  changed: ReadonlyMap<string, "changed" | "gone">,
): string[] {
  const now = new Map(branch.map(({ tag, when }) => [tag, when]));
  const faults = base.flatMap(({ tag, when }) => {
    const file = changed.get(`${dir}/${tag}.sql`);
    const clock = now.get(tag);
    return [
      ...(file === undefined ? [] : [`${tag}.sql is ${file}`]),
      ...(clock === undefined ? [`the journal no longer names ${tag}`] : []),
      ...(clock === undefined || clock === when
        ? []
        : [`the journal gives ${tag} another \`when\``]),
    ];
  });

  const had = new Set(base.map(({ tag }) => tag));
  const order = branch.filter(({ tag }) => had.has(tag));
  const moved = base.find(({ tag }, at) => order[at]?.tag !== tag);
  if (order.length === base.length && moved !== undefined) {
    faults.push(`the journal lists them in another order, from ${moved.tag} on`);
  }
  return faults;
}

/**
 * The clocks each lineage's journal names at the base ref, or the problems: one
 * per journal that cannot be read, and one per lineage whose migrations this
 * branch rewrote, naming each of them.
 */
export async function appliedMigrations(
  root: string,
  rev: string,
  lineages: readonly BaseLineage[],
): Promise<{ named: { dir: string; clocks: number[] }[]; problems: string[] }> {
  const from = rev.slice(0, 7);
  const problems: string[] = [];
  const journals: Journals[] = [];
  for (const { dir, files } of lineages) {
    const path = `${dir}/${JOURNAL_FILE}`;
    const base = entriesOf(files.find((file) => file.path === JOURNAL_FILE)?.text ?? "");
    const branch = entriesOf(await Bun.file(join(root, path)).text());
    if (base === undefined) problems.push(unreadable(path, from));
    if (branch === undefined) problems.push(unreadable(path, "this branch"));
    if (base !== undefined && branch !== undefined) journals.push({ dir, base, branch });
  }

  const changed = await changedSince(
    root,
    rev,
    lineages.map(({ dir }) => dir),
  );
  for (const lineage of journals) {
    const faults = rewrittenIn(lineage, changed);
    if (faults.length > 0) {
      problems.push(
        `this branch rewrites migrations ${from} already has in ${lineage.dir}: ${faults.join("; ")}. A database that has run a migration never runs it again, so the change reaches fresh databases alone. Put each back as ${from} has it, comments included, and make the change in a new migration.`,
      );
    }
  }
  const named = journals.map(({ dir, base }) => ({ dir, clocks: base.map(({ when }) => when) }));
  return { named, problems };
}
