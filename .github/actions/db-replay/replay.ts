import { RECORD } from "../../../migrator/record.ts";
import type { Verdict } from "../_lib/annotations.ts";
import { mapAt, textAt } from "../_lib/foreign.ts";
import {
  databaseIn,
  dumpClientIn,
  dumpOf,
  JOURNAL,
  migrate,
  objectsIn,
  SCRIPT,
} from "./database.ts";
import { compare, type Dump, DUMP, schemaFrom } from "./schema.ts";

/**
 * What a repo's migration history is asked to prove here, and it is one
 * question asked twice.
 *
 * **From empty.** An empty database is the state no developer machine is ever
 * in and the state every new box and every restore drill starts from. A
 * migration written against a database that already had the table it alters
 * succeeds where its author ran it and aborts the first time the history runs
 * onto nothing — a database that cannot be rebuilt, found at the worst possible
 * moment. Replaying from empty on every push is what turns that into a red
 * build.
 *
 * **And again.** The verdict is not the second run's exit code. An exit code
 * says only that nothing errored, and a runner with no journal, or one syncing
 * a schema rather than applying a history, exits 0 having changed the database
 * — a second unnamed `ADD CHECK`, a second index under a generated name. So the
 * schema is read back either side and has to come out identical: with a
 * journalled migrator that proves the journal is honest, and with anything that
 * re-executes SQL it proves the SQL is re-runnable.
 *
 * Both are decided by `compare` in schema.ts, over the same normalised dump —
 * which is also where the lines a dump carries that are not schema are named
 * and taken out.
 */

/** The schema as the server's own client renders it, with what is not schema taken out. */
async function schemaOf(url: string, image: string, client: string, of: string): Promise<Dump> {
  return schemaFrom(of, await dumpOf(url, image, client, DUMP));
}

/** Where the gate replays, what it replays with, and where the evidence goes. */
export interface Replay {
  /** The project the calling job declared: where `bun run db:migrate` runs. */
  readonly root: string;
  /** The database that job declared. Empty when the gate starts, and migrated when it ends. */
  readonly url: string;
  /** The image the job runs the server from, which is where the dump's client comes from. */
  readonly image: string;
  /** Where the schema built from empty is left. */
  readonly fromEmpty: string;
  /** Where the schema after the second replay is left. */
  readonly replayed: string;
}

/** Whether the project declares the one script this gate runs. */
async function declaresMigrator(root: string): Promise<boolean> {
  const manifest = Bun.file(`${root}/package.json`);
  if (!(await manifest.exists())) return false;
  return textAt(mapAt(await manifest.json(), "scripts"), SCRIPT) !== undefined;
}

/** The first few of a list, for a diagnostic that has to show what it found without printing a catalogue. */
function some(names: readonly string[]): string {
  const shown = names.slice(0, 3);
  return `${shown.join(", ")}${names.length > shown.length ? ", …" : ""}`;
}

const REPLAYED =
  "replay: the migrations rebuild the schema from empty, and replaying them leaves it identical";

export async function replayGate({
  root,
  url,
  image,
  fromEmpty,
  replayed,
}: Replay): Promise<Verdict> {
  const database = databaseIn(url);

  // A composite action maps a missing input to the empty string, so `required:
  // true` in action.yml is a promise nothing enforces at runtime. Without this
  // the gate replays the history twice and then dies on `docker run ""`, having
  // spent the job's budget to report a wiring fault the first line could have
  // named. check.yml always passes it; a caller running the action directly is
  // who this is for.
  if (image.trim() === "") {
    return {
      problems: [
        "the database-image input is empty, and it names the image this gate takes its dump client from — the calling job has to pass the same image it started the server from, pinned by digest.",
      ],
    };
  }

  // Answerable from the filesystem alone, and ahead of everything below because
  // everything below costs a migrator run against a real server. A repo with no
  // migrator is not a repo whose history rebuilds: it is a call that asked for
  // this gate and gave it nothing to run, and passing would be certifying that.
  if (!(await declaresMigrator(root))) {
    return {
      problems: [
        `${root}/package.json declares no ${SCRIPT} script, and this gate has nothing to replay — a migration history it was never shown is one it cannot say anything about. Declare the script, or drop database: true from the call.`,
      ],
    };
  }

  // Which client renders the schema is the image's answer rather than this
  // gate's: the two products name their dump client differently and no image
  // ships both. Asked here, where the answer costs one container and the run
  // has not started, rather than after two replays — and asked once, because
  // both dumps below are the same image's.
  const client = await dumpClientIn(image);
  if (client === undefined) {
    return {
      problems: [
        `${image} ships neither of the dump clients a MySQL-family server image has, so there is nothing here to render ${database}'s schema with. Pin an image that carries the server's own client — this gate takes the dump from the same build the server runs.`,
      ],
    };
  }

  // The claim is that these migrations built this schema. Against a database
  // something else has already been in, that claim is about the two of them
  // together and nobody can tell which built what — so the state the whole gate
  // rests on is established rather than assumed.
  const before = await objectsIn(url);
  if (before.length > 0) {
    return {
      problems: [
        `${database} already holds ${before.length} object${before.length === 1 ? "" : "s"} (${some(before)}) before a migration has run. This gate replays a history onto an empty database and reports what that history built; give the job a database nothing else writes to.`,
      ],
    };
  }

  await migrate(
    root,
    url,
    `bun run ${SCRIPT} failed building ${database} from empty — the migrator's own output above names the statement. A statement that needs a table an earlier migration has already dropped applies where it was written and aborts here, which is the whole reason this replay exists.`,
  );

  // An exit code of 0 over a lineage nobody pointed the migrator at looks
  // exactly like a clean rebuild. A migrator's own table, drizzle's or
  // this repo's, is left out of the count on purpose: one that recorded having
  // applied nothing leaves that table and nothing else, which is the shape this
  // refuses.
  const built = (await objectsIn(url)).filter((name) => name !== JOURNAL && name !== RECORD);
  if (built.length === 0) {
    return {
      problems: [
        `bun run ${SCRIPT} succeeded and left ${database} with no schema in it. This gate's verdict is what the migrations built, so an empty answer certifies nothing at all; point the migrator at the lineage, or drop database: true from the call.`,
      ],
    };
  }

  // Each schema is written out as it is taken rather than after a comparison
  // that may never happen: the dump a run never got to compare is exactly the
  // evidence somebody wants, and reproducing it by re-running with more
  // printing is the shape of debugging every diagnostic here exists to avoid.
  const fresh = await schemaOf(url, image, client, "the schema built from empty");
  await Bun.write(fromEmpty, `${fresh.units.join("\n")}\n`);

  await migrate(
    root,
    url,
    `bun run ${SCRIPT} failed on its second run over ${database}, having just succeeded on its first — the migrator's own output above names the statement. It met a database that already carries its effects, so either the runner is re-executing what it has applied or that statement cannot be applied twice.`,
  );
  const again = await schemaOf(url, image, client, "the schema after a second replay");
  await Bun.write(replayed, `${again.units.join("\n")}\n`);

  const changed = compare(fresh, again);
  if (changed === undefined) return { note: REPLAYED, problems: [] };
  return {
    log: changed.lines.join("\n"),
    problems: [
      `replaying the migrations a second time changed ${database}'s schema — ${changed.headline}. What a database holds must not depend on how many times it was migrated: have the runner skip what it has already applied, or make the statements that ran again re-runnable.`,
    ],
  };
}
