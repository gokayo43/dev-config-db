# The migrator

A program on MySQL 8 changes its database through SQL files, and the migrator
runs them. MySQL cannot undo a structure change such as `ALTER TABLE`. When a
runner dies during one, the statement either happened or it did not, and an
ordinary runner cannot say which. The migrator can, for every statement `check`
accepts, and goes on by itself at the next start. Where it cannot, it stops and
says what a person has to look at.

It needs MySQL 8.0.32 or newer, and every table InnoDB. It refuses MariaDB.

## What it promises

- **A runner that dies at any moment leaves a database the next run finishes**,
  with the same structure and rows as a run nobody cut off, or one it asks a
  person about. The ids that `AUTO_INCREMENT` hands out are the exception: MySQL
  does not give a number again after a rollback, so rows inserted after a
  cut-off can have higher ids.
- **A statement that changes rows happens once.** It commits together with its
  own line in the record.
- **One runner works at a time.** A second one waits for the first. When the
  first one's machine or network vanishes, MySQL ends its session after 30
  seconds of silence, and the second goes on.
- **A busy table ends the run instead of the site.** A statement waits at most
  ten seconds for its table, because every query on that table queues behind it.
  Then the runner pauses 20, 40, 80, 160 and 300 seconds between tries, and
  after 15 minutes it gives up. What ran stays on record, and the next run goes
  on at that statement.
- **A statement whose connection is lost three times is not tried again**, since
  it may be what brings the server down.
- **An older version of the program finds a newer database up to date.** The
  runner looks at the files it is given and leaves the lines of others alone.

**One state stays open.** The runner dies on a structure change, and before the
next run somebody changes by hand the very table, column, index or key that
statement names, to something else than the statement does. The runner then takes
that change for its own. A change by hand anywhere else in the tables'
definitions is noticed after such a death, and ends in a question.

## How it knows

The runner keeps a table of its own, `migration_statement`, with a line for each
statement. It writes the line before the statement and marks it finished after.
A statement that changes rows is one transaction with its line, so an unfinished
line means that it did not happen.

A structure change cannot share a transaction with anything. So the line also
holds how the tables were before the statement, as `SHOW CREATE TABLE` prints
them. After a cut-off the runner reads them again:

- Nothing differs: the statement did not happen, and it runs again.
- What the statement says is there to see, and nothing else changed: it
  happened, and the run goes on after it.
- Anything else: the runner cannot tell, and asks a person.

A file that is done is never looked at again. A tool that makes a database look
like a schema file has to leave `migration_statement` alone.

## Calling it

Install the repo as the archive of a commit. `npm` builds a `github:` dependency
on install, with this repo's own development packages, and the archive needs no
build:

```sh
npm install https://codeload.github.com/gokayo43/dev-config-db/tar.gz/<commit sha>
```

`mysql2` 3.22.2 or newer is the program's own dependency. An older one does not
say of an error that the connection is gone, so the runner would throw where it
now connects again. The migrator runs under Node 22 or newer and under Bun.

```ts
import { migrate, migrationFile } from "dev-config-db/migrator";
import { createConnection } from "mysql2/promise";

const stop = new AbortController();
process.once("SIGTERM", () => stop.abort());

const outcome = await migrate({
  connect: () =>
    createConnection({
      uri: process.env.DATABASE_URL,
      enableKeepAlive: true,
      keepAliveInitialDelay: 10_000,
    }),
  lockName: "shop migrations",
  files: [
    migrationFile("0001_customers.sql", customersSql),
    migrationFile("0002_orders.sql", ordersSql),
  ],
  unchecked: [],
  earlier: async () => ({ finished: [], unfinished: [] }),
  tell: (event) => console.log(JSON.stringify(event)),
  signal: stop.signal,
});
if (outcome.kind !== "up-to-date") {
  if ("text" in outcome) console.error(outcome.text);
  process.exit(1);
}
```

- **`connect`** makes a new connection each time it is called. Without
  `enableKeepAlive` and a `keepAliveInitialDelay` of 1 to 30 seconds `migrate`
  throws: a runner whose server vanished during a statement would wait two hours
  before it noticed.
- **`lockName`** counts for the whole server. Two programs on one server need
  two names.
- **`files`** are given in the order they run. `migrationFile` throws on a file
  it cannot read.
- **`unchecked`** names the files that were written before the program had
  `check`. The runner trusts less in them: when it dies during a structure
  change in one of them and no table differs, it asks a person. The list may
  only get shorter. A statement in one of them can need the session it was
  written for. After a stop or a cut-off the runner has a new session, so it asks
  a person before a statement that comes after a variable, a temporary table or
  another such setting, one inside a `LOCK TABLES` block included, and before one
  that reads `LAST_INSERT_ID()` for a row inserted earlier in the file. A
  statement that reads `ROW_COUNT()` or `FOUND_ROWS()` always needs a person, also
  in `check`, because the runner's own statements stand between it and the one it
  asks about. The runner sees what a statement says itself, and not what a
  procedure it calls reads.
- **`earlier`** says which files an earlier way of working finished in this
  database, and which it started and did not finish. It gets a connection to
  read that from. The runner takes the answer over in its own record once, and
  never asks again. An unfinished file ends the run. The names must be equal to
  those of `files` to the letter, the ending included: the runner knows a file by
  its name alone, and one it does not know as finished runs again. When not one
  of the finished names is the name of a file, `migrate` and `status` throw
  before anything is written.
- **`tell`** hears what the runner is waiting for, which statement it runs and
  which file it finished. `running` is told before every try, so also after each
  wait and each lost connection: once it is told, the statement may be at work
  until the next event. A `waiting` for a busy table carries `holders`, so
  whoever watches can act before the 15 minutes are over. They are the sessions
  that had the table open before the statement began to wait, and not those that
  queued behind it. Two of those can be among them all the same: one that asked
  for the table while the statement still copied it, and one that has run ten
  statements since, which is as far back as MySQL remembers. A session that
  locked the whole server with `FLUSH TABLES WITH READ LOCK`, as a backup may, is
  named with `every table`. Reading them takes `SELECT` on `performance_schema`; a
  database user without that gets `null`.
- **`signal`** ends a run between two statements and in every wait, never during
  a statement.
- **`waitSeconds`** and **`idleSeconds`** are for a test of the program, and are
  left out everywhere else. `waitSeconds` is how long a statement waits for a
  table or a row, a whole number from 1 to 10, and 10 where it is left out.
  `idleSeconds` is how long MySQL keeps the runner's silent session, and with it
  the lock, from 1 to 30, and 30 where it is left out. While it pauses the runner
  says something at least every half of that, and at least every ten seconds.
  `migrate` throws on any other value before it connects. `check`, `status` and
  `recorded` take neither.

`migrate` answers with one of these:

| `kind`         | What it means                                                                          |
| -------------- | -------------------------------------------------------------------------------------- |
| `up-to-date`   | Every file is done.                                                                    |
| `busy`         | Other sessions kept a table busy for 15 minutes. It names them where the user may see. |
| `refused`      | MySQL refused a statement. It carries MySQL's error.                                   |
| `needs-person` | The runner cannot go on by itself.                                                     |
| `stopped`      | `signal` ended it.                                                                     |

`busy`, `refused` and `needs-person` carry the file, the statement's number and a
`text` that says what to do. A wrong password, a server that does not answer for
15 minutes, a MySQL that is too old and a table that is not InnoDB throw.

`status({ connect, lockName, files, earlier })` says where a database stands. It
only reads and waits for nobody: `up-to-date`, `behind` with the files still to
run, `running` while a runner holds the lock, or `cut-off` with the statement a
runner died in.

`recorded({ connect })` says which files the record of a database holds, also
those the program does not have, as an older version on a newer database. It
answers `finished`, the files that are done, and `unfinished`, every other file
with a line. Both are empty where the runner has not worked yet. It only reads
and waits for nobody.

`repairRefused(name, was, now)` says why a file that has landed may not change
from the text `was` to the text `now`, or answers `null` where it may. It reads
no database. [The upgrade gate](gates/db-upgrade.md) of this repo asks it, and a
program with a gate of its own can. Its rule is under
[When MySQL refuses a statement](#when-mysql-refuses-a-statement).

The migrator itself needs no journal. The upgrade gate does: it finds the files
that have landed by a `meta/_journal.json` beside them, and
[its page](gates/db-upgrade.md#the-journal-it-reads)
shows one.

### The file

A file is SQL statements with `;` between them, or with the line
`--> statement-breakpoint` between them. In a file with that line each piece
holds one statement. Comments are left out of what is sent and compared. To the
runner a comment on a line of its own, or with white space beside it, may change,
come and go at any time. A comment that is all there is between two words or
signs counts as a space, so taking it out changes the statement.

Every file starts with the same session: UTC, MySQL's own strict `sql_mode` and
`foreign_key_checks` on. A file may set `time_zone` and `foreign_key_checks` for
itself. When a run goes on in the middle of the file, those lines run again
first, and the next file starts with the fixed values. A byte order mark at the
start of a file is left out.

## When it needs a person

The `text` says what the runner knows, what to look at and which SQL line to run
afterwards. That line goes into `migration_statement` and is ready to paste.

| What happened                                                                                                  | What to do                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| It cannot tell whether a statement happened, or the connection died three times                                | Compare the tables it names with what the statement does. Run the line that says it happened, or the line that says it did not.                                                                                                                                                                                                                                                  |
| A `LOCK TABLES` block stopped halfway                                                                          | Undo by hand what ran and run the line that says it did not happen. Where MySQL refused one of its statements, the block also needs a repair, as below. Or finish the block by hand and run the line that says it did.                                                                                                                                                           |
| A setting of the session is gone, such as a variable                                                           | Run the rest of the file by hand, together with what sets the session, and run the line that says the file is done.                                                                                                                                                                                                                                                              |
| A statement reads `LAST_INSERT_ID()` of a session that is gone                                                 | Run the rest of the file by hand with that row's id written in its place, and run the line that says the file is done.                                                                                                                                                                                                                                                           |
| A statement reads `ROW_COUNT()` or `FOUND_ROWS()`                                                              | Run the rest of the file by hand with the number written in its place, and run the line that says the file is done.                                                                                                                                                                                                                                                              |
| A statement that has run has another text in the file now, because a database refused a statement in that file | Leave the file as it is, since putting it back stops that database. Finish the file here by hand, so that this database is what the file makes now, and run the line that says the file is done.                                                                                                                                                                                 |
| A statement that has run has another text in the file now, for any other reason                                | Put it in the file back as it was. What has to change goes into a new file. The database needs nothing.                                                                                                                                                                                                                                                                          |
| The runner died in a statement that the file has no longer, or has with another text                           | Find out whether it happened. If it did not, run the line that says so, and the runner goes on with the file as it is now. If it did, and a database refused a statement in that file, finish the file here by hand and run the line that says the file is done. If the file changed for any other reason, put the statement back as it was, and the runner finds out by itself. |
| The earlier way of working left a file unfinished                                                              | Settle it in that way's own record, so that it says finished or does not name the file. Write nothing into `migration_statement`.                                                                                                                                                                                                                                                |

Then start the runner again. It goes on where it stood.

## When MySQL refuses a statement

After `refused` the statements before it are on record. A statement that changes
rows, tables or indexes has changed nothing. One of another kind, which only a
file in `unchecked` can hold, may have done a part of its work: a procedure keeps
the rows it changed before it failed. The `text` says so where it can be.

Repair the statement in its own file, or the data it stumbles over, and start the
runner again. It goes on at that statement. The statements before it have run, so
they stay as they are. Where the file needs the session that is gone, the runner
cannot go on there, and the `text` says how to finish the file by hand.

A file that has landed says in its first line that it changed, from which
statement on and why:

```sql
-- changed from statement 3: two rows have one code
```

The `text` has that line written out for the statement, with the reason left
open. The runner does not read it. It is for whoever judges the change, and
`repairRefused` accepts it where all of this holds:

- The first line is that one, with a number from 1 and a reason in the place of
  `<why>`. A byte order mark may stand in front of it.
- It is not the first line the file landed with. A second repair writes a line
  of its own.
- The migrator can read the file, both as it landed and as it is now.
- The statement it names is the first one that changed, and is one that landed. A
  database that was refused a statement meets it again, so an edit that leaves it
  as it was repairs nothing. A statement that is gone has changed, a `SET` line
  counts like any other, and a `LOCK TABLES` block counts as one, by the number of
  its first statement.

Every statement before that one is then as it landed. From there on the file may
say anything, in any number of statements. A statement added after everything
that landed is no repair and goes into a new file.

What the next deploy does with the repaired file differs by database:

| The database                                       | What happens                                                                                                                                                                                       |
| -------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| was refused that statement                         | The runner goes on there with the new text, unless the file needs its old session or the statement stands in a `LOCK TABLES` block, as above.                                                      |
| had stopped before it                              | The runner goes on where it was and meets the new text.                                                                                                                                            |
| had finished the file, as a second server can have | Nothing. A file that is done is not read again, so this database keeps the rows and the structure of the old text.                                                                                 |
| had run that statement and stopped further on      | The runner asks a person, since the text of a statement that ran is another one now. A `SET` line has no line in the record: a new one runs, and nobody is asked about what ran under the old one. |
| had a runner die during that statement             | The runner asks a person, since it cannot look for a statement whose text is gone.                                                                                                                 |

So a repair ends in the same structure as the file did as it landed. What has to
be different goes into a new file, which runs on all of them.

## Check

`check({ connect, files, unchecked, afterEach })` runs every file on an empty
MySQL and says which statements the runner could not settle after a cut-off. Run
it on every change, before a file reaches a database that matters. It throws when
the database is not empty, and then a view, a routine or a leftover
`migration_statement` counts as much as a table.

Each entry of `refusals` has the file, the statement's number, its line and a
text that says what to write instead. It refuses:

| What                                                                                                         | Why                                                                                                               |
| ------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| A structure change that leaves every table's definition as it was                                            | A cut-off run would take it for not done and run it twice. Two columns that swap names would swap back.           |
| A structure change that is not about a column, index, constraint or table by name, such as a table's comment | The runner has nothing in it to look for afterwards, so it could not tell whether it happened.                    |
| `LOCK TABLES`                                                                                                | A block that stops halfway needs a person.                                                                        |
| Every statement but the ones that change rows, tables or indexes, and any variable of the session            | It cannot be told afterwards whether it happened, or it leaves something in the session that a cut-off run loses. |
| `SET` of anything but `time_zone` and `foreign_key_checks`, and either to `DEFAULT` or `SYSTEM`              | The value would come from the server, and another server may have another one.                                    |
| `IF EXISTS` and `IF NOT EXISTS`                                                                              | They hide that a database differs from what the file expects.                                                     |
| An engine other than InnoDB                                                                                  | It does not undo a statement that is cut off.                                                                     |
| The name of its own database in front of a table, and in a structure change that of any database             | The runner knows only the database of its connection.                                                             |
| An index, unique key, foreign key or `CHECK` without a name                                                  | MySQL makes a name up that no later file can count on.                                                            |
| A statement MySQL refuses                                                                                    | It would be refused on every database. The check ends there.                                                      |
| A table that changed though no statement since it was last read names it                                     | Only a fault of the migrator's reader does that. The refusal names the stretch a cut-off run would ask about.     |
| The runner's own table `migration_statement`, in any statement                                               | Only the runner writes it and changes it. A file that does takes away what a cut-off run goes on from.            |
| What `afterEach` answers with a text                                                                         | It is the program's own question about the database, asked after every statement of a file not in `unchecked`.    |

Files in `unchecked` run and are refused nothing.

`copies` is a notice and no refusal. It names each `ALTER TABLE` and
`CREATE INDEX` that MySQL cannot do while others write to the table. Every write
to that table waits until the statement is done, which on a large table takes
long. A statement that demands `ALGORITHM=COPY`, `LOCK=SHARED` or
`LOCK=EXCLUSIVE` itself is named too.
