# The upgrade path

`upgrade-gate: true` adds one property to the `database` job: **a database built
by upgrading equals a database built fresh.** The migrations of the base ref are
replayed into a database of this gate's own, this branch's are applied on top of
the result, and the schema that comes out has to be the schema the replay step
already built from empty. Identical, or the step fails.

It holds the files behind that property as well: **a migration the base ref has
stays as it is.** That is asked of git, before the schemas are compared, because
an edit that moves rows and not the schema leaves the two databases comparing
equal. A program on [this repo's migrator](../migrator.md) may repair a landed
file from the statement a database refused, and only from there on.

It is off by default and belongs to repos whose database is deployed somewhere.
Before the first deploy there is nothing to converge on: rewriting, squashing or
regenerating the whole lineage is free, and this gate would go red for work that
is entirely correct. From the first deploy onwards the lineage is a one-way
record, and the gate is what says so.

## Why it is here rather than upstream

dev-config's `check.yml` used to demand its own Postgres upgrade gate of any
repo with a deployed database. It stopped demanding it of a caller that passes
`database: external` — the value that says a workflow wrapping theirs runs the
database gates in that job's place — on the argument that a wrapper replacing
those gates carries the upgrade duty for its own dialects too. This is that
duty, for MariaDB and MySQL 8.

The argument below, the base-ref table and the refusals of a lineage's shape are
dev-config's, and `upgrade.ts` and `base-lineage.ts` say where each is a
checked-in copy of theirs. Three things are this repo's own: what a database says
has run in it, which is further down this page, the repair of a landed file,
whose rule is the migrator's, and the refusal of a rewritten migration in
`applied-migrations.ts`. Nothing in that last one is about MySQL, and dev-config's
Postgres gate does not have it yet ([dev-config#262](https://github.com/gokayo43/dev-config/issues/262)).

## What it catches

Every schema built by replaying a history from empty agrees with every other one
— that is what [the replay gate](db-replay.md) proves. A **deployed** database
is not built that way. It holds what the base ref's migrations put there, plus
the journal rows saying so, and the next deploy applies only what that journal
does not already name.

So an edit to a migration that has already run has two different meanings at
once: on a fresh database it is the new schema, and on every deployed one it is
nothing at all. Nothing errors. The two part company on the day of that commit
and stay parted, and the symptom arrives later as a query against a column that
exists in three environments and not in the fourth.

Two shapes reach that the same way:

- **A migration that has already been applied is edited.** Adding the column to
  the `CREATE TABLE` that made the table, rather than in a new file. The gate
  refuses the edit itself, whatever it does to the schema, but for the repair
  below.
- **A migration is inserted behind one that has already been applied.** What
  rebasing a generated migration under a colleague's produces: the file is new,
  its place in the order is not. The gate refuses it where the two schemas
  differ for it.

## What drizzle's MySQL migrator actually does

Read out of `drizzle-orm` 0.45.2's own `mysql-core/dialect.cjs` rather than
assumed, since the whole gate rests on it:

- the journal is `__drizzle_migrations`, **in the database being migrated and
  unqualified** — their Postgres migrator puts the same table in a schema of its
  own, and the two spellings are not interchangeable;
- it reads one row — `select id, hash, created_at ... order by created_at desc
  limit 1` — and executes a migration only if `created_at < folderMillis`, the
  millisecond `drizzle-kit generate` wrote it into `meta/_journal.json`;
- it records that millisecond beside the SQL's hash. The hash is written and
  never read, so editing an applied migration is a silent no-op.

The journal is a high-water mark and nothing else. What it does to a new
migration depends on every clock in it, so the gate replays the lineage to be
told. What it does to an edited one needs no replay: nothing, always.

## Which commit counts as the base

| The run                       | The base                                                 |
| ----------------------------- | -------------------------------------------------------- |
| a pull request                | `git merge-base refs/remotes/origin/<base branch> HEAD`  |
| a push                        | `github.event.before` — the tip the branch had before it |
| anything else, or no `before` | `HEAD^`                                                  |
| a first commit                | none: the step passes with a notice                      |

`github.event.before` is the honest answer for a push because it names the
commit whose schema is running somewhere — a push of five commits is one deploy,
not five.

Two ways this could pass by having been handed nothing are refused rather than
skipped: a shallow checkout, and a base branch that is not in the clone. Both
say to check out with `fetch-depth: 0`, which is what `check.yml` does for this
job — unconditionally, because an expression that has to produce `0` rides on
how GitHub casts it.

## How the replay is built

**The lineages come from the base ref, not from this branch.** The set that has
to be replayed is the set that commit carried, read out of it with `git
ls-tree`. Reading the branch's own directories instead would mean a branch that
moved its migrations elsewhere had no lineage to match, and the gate would pass
by not having looked for one.

For every lineage the base ref carried, its files are written over the
directory, the repo's own `bun run db:migrate` runs against the gate's database,
and the branch's own files go back before it runs again — including when the
replay throws. The files move rather than the checkout, because the repo's own
migrator is the only one there is and it reads the one path it was written to
read.

Between the two runs the gate reads which migrator the program has and what it
ran, and compares the landed files with the branch's own.

The database is `upgrade_path_<digest of the project directory>`, created on the
server the calling job started and dropped whichever way the comparison goes —
and dropped before it is created, so a run killed between the two ends does not
leave the next one failing over a name its author never chose. The database the
app boots against is the fresh one and is never touched by any of this.

## What it refuses

- **A migration the base ref has that this branch rewrote**: its `.sql` file
  changed, comments included, or gone; its journal entry gone or given another
  clock (`when`); or the landed entries listed in another order. A renamed
  migration is one that is gone. Every one of them is named in one run. An
  entry's `idx`, `version` and `breakpoints` may change, since nothing in the
  migrator reads them, and so may a snapshot, a test beside the migrations and a
  `.sql` file no journal names. For a program on this repo's migrator a changed
  file passes where it is
  [a repair](#when-a-landed-migration-cannot-run), and is otherwise refused with
  what is wrong with it as one. In a program with two migrators that holds for
  the files this repo's ran.
- **A repair that ends in another schema** than the file did as it landed. A
  database that had finished the file keeps the old result.
- **A program on this repo's migrator without a journal**, on the base ref and on
  this branch alike. That migrator runs without one, and the gate would have
  nothing to compare. [The journal it reads](#the-journal-it-reads) shows one.
- **A journal that cannot be read**, on either side. Without it there is no
  telling which migrations have run.
- **A lineage the base ref carried that this tree does not have** — moved or
  deleted. A deployed database's journal names the migrations that built it, and
  relocating a lineage strands every database that has one.
- **This project's directory having moved**, when git says a lineage moved into
  it with the project.
- **A lineage at the project root, or one inside another.** A lineage is
  replayed by replacing its directory, which is only a local act when that
  directory holds one lineage and nothing else.
- **A file the base tree names outside the lineage directory.** A tree entry can
  be called anything `git mktree` will write, `..` included, and one that
  escapes the directory would not be put back.
- **A lineage the base ref carried whose migrations the branch's `db:migrate` no
  longer runs.** Missing from both halves, it would compare equal — while a
  database deployed from the base ref keeps everything it built.
- **A shallow checkout**, and an image with no dump client in it.

## What has run, which is where this parts company with dev-config's

After the replay of the base ref the gate asks the database which migrations
ran. Two migrators leave a record it can read: drizzle's leaves its journal, and
[this repo's](../migrator.md) leaves `migration_statement`.

Theirs matches lineages to journal tables one for one: a Postgres repo with two
lineages has two `__drizzle_migrations` tables, in two schemas, and each vouches
for one lineage. **Neither product here has a schema layer** — the schema is the
database — so drizzle keeps one journal table per database, and two lineages
migrated into one database share one high-water mark.

So the check here asks the weaker question the dialect allows: every clock the
base ref's lineages name has to be in the one journal the replay produced. A
repo with several lineages is told the folder of each one that was not applied in
full, and not which of its migrations is missing. A repo with one — which is both
consumers — gets the same answer theirs would give.

A program on this repo's migrator hands it files by name, and there a migration
has run where a file of its name is finished on record. The gate expects the name
the journal has, its `tag`, with or without `.sql`: `0001_codes` or
`0001_codes.sql`, and never `drizzle/0001_codes.sql`. So this check also names
each migration it did not find, and the files that are on record.

Where the database has neither table, the check is skipped rather than failed:
that is a migrator that keeps no journal, the re-runnable kind, and what grades
it is the replay gate's second pass.

### The journal it reads

**The gate finds the migrations that have landed by the journal beside them**,
whichever migrator runs them. This repo's needs none to run, so a program on it
keeps one for the gate, as `meta/_journal.json` in the folder of its files:

```json
{
  "entries": [
    { "tag": "0001_customers", "when": 1 },
    { "tag": "0002_orders", "when": 2 }
  ]
}
```

It names every file without its `.sql`, in the order the program runs them. `when`
is any number that stays what it was: this repo's migrator reads no clock, and the
gate refuses one that changes. A file the journal leaves out is not held to
anything on this page.

## When a landed migration cannot run

The gate takes the base ref's migrations as run, because it cannot know what a
deployed database has. A migration that landed and then fails on a deployed
database still has to be corrected in its own file, since the migrator stops at
it and never reaches a later one.

**A program on this repo's migrator repairs the file and leaves the gate on.** Its
migrator kept the statements before the refused one on record and goes on at that
one, whatever it says by then. The changed file says in its first line from which
statement on it changed, `-- changed from statement 3: two rows have one code`.
That statement is the first one that changed, and every one before it stays as it
landed.
[When MySQL refuses a statement](../migrator.md#when-mysql-refuses-a-statement)
is the whole rule, and what each deployed database makes of such a file. The gate
knows which files this migrator ran by their names in `migration_statement`, in
the database it replayed the base ref into.

The repair has to end in the schema the file made as it landed, since a database
that had finished the file is not given the new text. So it leaves the same
tables, columns, indexes and constraints under the same names, and a new
migration in the same pull request changes what they are, which then runs on
every database.

**In every other case the pull request sets `upgrade-gate: false`**, and puts it
back as soon as it has landed. Until then no pull request is held to this page,
so nothing else should land in between. Those cases are a program on another
migrator, a lineage that is squashed, a repair that cannot end in the same
schema, and a landed file this repo's migrator cannot read.

**The pin of the workflow and the installed package are moved together.** The gate
judges a repair with the rule at the commit the workflow is pinned to, and the
program runs the file with the migrator it installed.

A migrator that keeps no journal and runs every file each time is held to the
rule too, though an edit would reach its deployed databases.

## What it cannot see

- **A migration run on a deployed database before it is on the base branch.** A
  repo that migrates first and merges after can still edit such a migration in
  its pull request, and this gate reads it as new.
- **A new migration that a deployed database skips and that moves rows alone.**
  Its clock is not later than the newest one that has run, and the two schemas
  come out equal ([#71](https://github.com/gokayo43/dev-config-db/issues/71)).
- **Rows.** `--no-data` on both dumps. What a new migration does to the data in a
  deployed database is not asked here, nor whether a repaired file leaves the rows
  that a database which had finished it has — dev-config's `semantic-fixtures` is that
  question, and this repo does not carry it yet
  ([#4](https://github.com/gokayo43/dev-config-db/issues/4)).
- **A backfill.** Same issue, same reason.
- **Anything about a database deployed from further back than the base ref.**
  One hop is what this proves.
- **A migration killed midway.** Neither product has transactional DDL, so a
  migration interrupted between two statements leaves half of itself applied,
  and nothing here exercises that. [This repo's migrator](../migrator.md) goes on
  from there by itself.
- **Whether a database did refuse the statement a repair names.** The first line
  says so, and a reviewer reads it.
- **Two deploys at once.** There is one writer.
