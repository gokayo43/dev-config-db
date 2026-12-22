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
 * What a journal says of a migration, as far as it decides what runs. An
 * entry's `idx` and `version` decide nothing, and a branch renumbers `idx` when
 * another migration lands beside its own.
 */
interface Entry {
  readonly tag: string;
  /** The journal's clock, which is what a migrator records when it applies the entry. */
  readonly when: number;
  /** Whether the file is run statement by statement, `undefined` where the entry does not say. */
  readonly breakpoints: unknown;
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
    const { tag, when, breakpoints } = whole;
    if (typeof tag !== "string" || typeof when !== "number") return undefined;
    entries.push({ tag, when, breakpoints });
  }
  return entries;
}

/**
 * The files under `dirs` that this branch's commit holds with other content
 * than `rev`, and whether each is gone. A rename is a file that is gone and a
 * file that is new, and a file whose mode alone changed is not here.
 */
async function changedSince(
  root: string,
  rev: string,
  dirs: readonly string[],
): Promise<Map<string, "changed" | "gone">> {
  const args = [
    "diff",
    "--raw",
    "--no-abbrev",
    "--no-renames",
    "--relative",
    "-z",
    rev,
    "HEAD",
    "--",
    ...dirs,
  ];
  const ran = await git(root, args);
  if (!ran.ok) {
    throw new Error(
      `could not read what this branch changed in ${dirs.join(", ")}: \`git ${args.join(" ")}\` failed in ${root}`,
    );
  }
  // `-z` writes `:<mode> <mode> <blob> <blob> <status>` and the path as two fields in turn.
  const fields = ran.stdout.split("\0");
  const changed = new Map<string, "changed" | "gone">();
  for (let at = 0; at + 1 < fields.length; at += 2) {
    const [, , was, is, status] = (fields[at] ?? "").split(" ");
    if (was !== is) changed.set(fields[at + 1] ?? "", status === "D" ? "gone" : "changed");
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

/** What this branch did to one migration the base ref has, or nothing. */
function rewrittenBy(
  { dir, branch }: Journals,
  { tag, when, breakpoints }: Entry,
  changed: ReadonlyMap<string, "changed" | "gone">,
): string[] {
  const file = changed.get(`${dir}/${tag}.sql`);
  const entry = branch.find((now) => now.tag === tag);
  const faults = file === undefined ? [] : [`${tag}.sql is ${file}`];
  if (entry === undefined) faults.push(`the journal no longer names ${tag}`);
  else if (entry.when !== when || entry.breakpoints !== breakpoints)
    faults.push(`the journal entry of ${tag} is changed`);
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
): Promise<{ applied: { dir: string; clocks: number[] }[]; problems: string[] }> {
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
    const faults = lineage.base.flatMap((entry) => rewrittenBy(lineage, entry, changed));
    if (faults.length > 0) {
      problems.push(
        `this branch rewrites migrations ${from} already has in ${lineage.dir}: ${faults.join("; ")}. A database that has run a migration never runs it again, so the change reaches fresh databases alone. Put each back as ${from} has it, comments included, and make the change in a new migration.`,
      );
    }
  }
  const applied = journals.map(({ dir, base }) => ({ dir, clocks: base.map(({ when }) => when) }));
  return { applied, problems };
}
