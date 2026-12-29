# dev-config-db

The MySQL-family extension of
[`@gokayo43/dev-config`](https://github.com/gokayo43/dev-config). It gives two
things:

- **One reusable workflow.** A consuming repo calls it instead of dev-config's
  `check.yml` and gets that gate unchanged, plus the database job a MariaDB or
  MySQL 8 repo needs.
- **[The migrator](docs/migrator.md)**, for a program on MySQL 8. It runs the
  program's migration files, knows after a crash which statement happened, and
  goes on by itself where it can prove that. It is imported as
  `dev-config-db/migrator`. The upgrade gate asks it which change to a landed
  migration it can take.

The static half is a call into dev-config, pinned by commit SHA, so a gate lands
here when the pin moves and never because a fork drifted. The one exception is
the gate library under `.github/actions/`: an action cannot import the
dev-config this repo installs, so the files whose headers say so are copies of
dev-config's code at the pinned SHA, carried across by hand.

## Scope

Two repos, both older than the fleet's Postgres decision: `nfp-elysia` and
`wmstcs`. dev-config's database job replays migrations onto Postgres, and it
stays Postgres — a base that grew a second dialect would carry the choice into
every repo that has none. This workflow is where the second dialect lives
instead, and `database: external` is dev-config's own value for saying so. A new
project consumes dev-config directly; nothing else is a reason to call this one.

The database job serves **both** products of that dialect, because the two
consumers run two: `nfp-elysia` is MariaDB 11.4 and `wmstcs` is MySQL 8.0.32. A
consumer says which by pinning `database-image`; nothing here infers a product
from a reference, and every gate that meets a difference asks the image or the
server rather than guessing. Both are certified by this repo's own suite, which
runs every server-touching case of a gate against a real MariaDB and a real
MySQL 8 in one run.

The migrator serves MySQL alone, from 8.0.32 on, and refuses MariaDB. What it
says about a statement that was cut off rests on how MySQL's own InnoDB keeps
table definitions, and its suite runs against a real MySQL 8.0.32.

## Where it runs

Every job that runs on a runner of its own, `refusals` and `database` in
`.github/workflows/check.yml` and every job of dev-config's `check.yml`, which
`static` calls, runs where the caller's `runner` input says, read the way
dev-config's jobs read it. `database-runner` puts the `database` job alone on
another machine: it waits for one program at a time, so a caller that pays by the
processor asks for a smaller one. A caller that passes no `runner` runs on the
fleet's own runners, the two labels `self-hosted` and `linux`. This repo's own
`ci.yml` names GitHub's. **A consumer needs a runner carrying what it asked for.**
Without one its jobs queue and GitHub cancels them 24 hours later, so what a
consumer sees is a run that never started rather than one that failed naming the
reason. dev-config's README,
[Where it runs](https://github.com/gokayo43/dev-config#where-it-runs), is the
contract of `runner`, `setup-command` and `seal-setup`: what a named runner
must be, what the two setups may do and when each is refused, and what a fresh
machine per job gives up.

`setup-command` runs in dev-config's static job only. This workflow's `refusals`
and `database` jobs do not run it: the one caller that needs it, `nfp-elysia`,
had its database job run green on a fresh managed machine without its suite's
machine packages (2026-12-09), and running the command in a second job would add
its install time to every run. **A caller whose migrator or app boot needs a
machine package is the trigger to run it in the database job too.** That a
workspace and the runner's caches outlive the run holds on the fleet's runners
only: on a fresh machine per job the database job's install and build start as
cold as the static job's, which dev-config's README describes.

What the runner has to provide, beyond its label:

- **A docker daemon it can reach.** The server the database job grades is a
  container this workflow starts, and Redis is a service container beside it.
- **Memory for the server's data directory**, which is in memory for an image
  that keeps it at `/var/lib/mysql`, as both certified images do: about 200 MB
  fresh and at most 2 GB, for each database job running at once and each
  container a killed run left behind until the next run reclaims it.
  [docs/gates/db-server.md](docs/gates/db-server.md), "Where its data lives", is
  the measurement and the cap.
- **bubblewrap, allowed to create a user namespace**, for dev-config's
  test-suite gate inside the `static` job. Their
  [docs/gates/test-suite.md](https://github.com/gokayo43/dev-config/blob/main/docs/gates/test-suite.md)
  says what the gate uses it for, what a runner without it gets, and what a
  machine that restricts user namespaces needs. Running the seal needs no
  sudoers line. On a machine of the caller's own with passwordless sudo and
  apt, `seal-setup: true` installs bubblewrap and writes over and loads the
  AppArmor profile `/etc/apparmor.d/bwrap`, for every user of that machine, in
  the `static` job before its install step.

Three things follow from the fleet's machines being shared and persistent, and
the database job keeps all three on any runner, since a runner the caller names
may be shared too. Two of its jobs overlapping on one docker daemon is the
ordinary case there, not the corner one, and nothing in the database job may
assume otherwise:

- **Nothing publishes on a fixed host port, and nothing publishes on
  `0.0.0.0`.** Redis is `ports: ["127.0.0.1::6379"]` with the assignment read
  back out of the `job` context; the server is `docker run --publish
  127.0.0.1::3306` with the assignment read back and answered as the server
  step's `database-url` output, so `DATABASE_URL` names the port docker assigned
  and never `3306`. Why those two forms and not the obvious ones is
  [docs/gates/db-server.md](docs/gates/db-server.md), "Why the port is the
  daemon's".
- **The app the serving gate boots gets an allocated port too.** The job binds a
  free port immediately before the gate runs and passes it to the app as `PORT`;
  `3000` is the framework default and therefore the port something else on a
  shared box already holds. `PORT` is the platform convention, so an app that
  honours it needs no further wiring. `health-url` takes the same port through
  the placeholder `${PORT}`, which the job replaces with it wherever it appears:
  the default is `http://localhost:${PORT}/api/health`, and an app whose health
  route is elsewhere writes `health-url: http://localhost:${PORT}/api/v1/health`
  and names no port at all. Nothing else in the value is expanded — `$PORT`
  stays five characters. **A `health-url` without the placeholder names a port
  the allocation cannot reach, so the caller owes that port to its app as
  well** — in `start-command`, e.g. `env PORT=8080 bun run start` — and two
  overlapping runs of that caller collide on it. The boot gate refuses a
  `health-url` something already answers rather than grading whatever that is.
- **The job takes its server container down when it ends**, with its volumes,
  on every run including the failed and the cancelled ones. A composite action
  has no `post:` of its own, so without that step a persistent runner keeps one
  database server per consumer workspace resident between runs.

## Calling it

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

permissions:
  contents: read

concurrency:
  group: ci-${{ github.ref }}-${{ github.event_name }}
  cancel-in-progress: true

jobs:
  check:
    uses: gokayo43/dev-config-db/.github/workflows/check.yml@<commit sha> # <release tag>
    with:
      build: true
      database: external
      contract-exemptions: ci-call
```

This repo has cut no release yet. Until it does, pin a commit on `main` and
write `# main` as the comment; once releases exist, pin a release's commit and
name its tag.

`external` is dev-config's own value for this arrangement: their database job is
Postgres, and it says a workflow wrapping theirs runs the database gates in that
job's place. It is handed straight on, so one input decides both — and
`database: postgres` fails the run: the `refusals` job refuses it, while the
call into dev-config still hands it on, which starts their Postgres database
job. A repo whose database is Postgres calls dev-config directly.

A repo whose server is MySQL 8 adds one line, pinned by digest the way it pins
everything else:

```yaml
database-image: mysql:8.0.42@sha256:… # renovate keeps this current
```

`database-image` defaults to the MariaDB build this repo certifies, so a MariaDB
consumer writes nothing. The pin is the consumer's own discipline and the whole
contract: an image pinned by tag can be repointed by its publisher, and a gate
whose server changed under it grades a different thing every week. This repo
holds its own default to a digest in `tests/wrapper-inputs.test.ts`, since
dev-config's pin gate cannot see it —
[docs/gates/db-server.md](docs/gates/db-server.md) is why the server is a step
rather than a service container.

`ci-call` is part of the call rather than a shortcut: dev-config's repo contract
asks a repo to call **dev-config's** `check.yml` at a pinned SHA, and a repo
pointing at this workflow has that call one level down where the contract cannot
read it. [dev-config#65](https://github.com/gokayo43/dev-config/issues/65) asked
for the contract to see this workflow and was closed as not planned, so
`ci-call` stays part of the call.

`ci-call` waives two rules of theirs, not one: that the CI workflow calls their
`check.yml`, and that a repo declaring `lifecycle: "live"` asks its call for
`upgrade-gate: true`. The second is a rule this workflow now keeps rather than
skips — **a live consumer that owns migrations should pass `upgrade-gate: true`
here**, where it runs against the server that consumer pinned.
[docs/gates/db-upgrade.md](docs/gates/db-upgrade.md) is what it does.

| Input                        | Type      |
| ---------------------------- | --------- |
| `build`                      | `boolean` |
| `build-cache`                | `string`  |
| `affected`                   | `boolean` |
| `nightly`                    | `boolean` |
| `static-timeout-minutes`     | `number`  |
| `runner`                     | `string`  |
| `setup-command`              | `string`  |
| `seal-setup`                 | `boolean` |
| `compose`                    | `boolean` |
| `mutation-lane`              | `boolean` |
| `mutation-floor`             | `string`  |
| `mutation-tests`             | `string`  |
| `mutation-case-timeout`      | `string`  |
| `duplicate-code`             | `boolean` |
| `contract-exemptions`        | `string`  |
| `stack-allowlist`            | `string`  |
| `data-jobs-external`         | `string`  |
| `operations-timed-otherwise` | `string`  |
| `test-network`               | `string`  |
| `test-suite-evidence`        | `string`  |
| `suite-images-from`          | `string`  |
| `database`                   | `string`  |
| `database-image`             | `string`  |
| `database-runner`            | `string`  |
| `upgrade-gate`               | `boolean` |
| `db-gate-evidence`           | `string`  |
| `start-command`              | `string`  |
| `health-url`                 | `string`  |
| `probe-command`              | `string`  |
| `probe-timeout`              | `string`  |
| `datetime-allowlist`         | `string`  |

Every input above `database` is handed to dev-config's `check.yml` unchanged, so
[its README](https://github.com/gokayo43/dev-config#ci) is the reference for
what one does and for the conditions under which it refuses one. The inputs
here carry no description of their own for that reason — a second copy of that
prose is a copy that drifts — and the three exceptions say what dev-config
cannot: that a consumer of this workflow owes `ci-call`, that `runner` is also
the runner of this workflow's own jobs but for `database-runner`, and that `setup-command` is not run by
them.

`database` and every input below it drive this workflow's own job and reach
dev-config's `check.yml` under no name at all — `database` is the exception
among them, since it decides a job here AND is handed on. Seven are spelled the
way dev-config spells the same seven, and mean here what they mean there
against another server: `database` adds the database job below, `upgrade-gate`
adds its upgrade step, `db-gate-evidence` names the artifact it leaves behind,
and the four after them aim its boot and probe steps —
[docs/gates/db-serving.md](docs/gates/db-serving.md) is what each one does. A
consumer that moves between the two workflows writes one call either way, with
one exception: `health-url` here also takes the `${PORT}` placeholder, and
dev-config's job does not replace it — there a URL carrying it is malformed,
`curl` exits 3 on it, and the boot step polls it until its 60 s bound runs out.
A call that writes the placeholder is a call to this workflow until dev-config
adopts the same rule, which
[dev-config#99](https://github.com/gokayo43/dev-config/issues/99) proposes.

Three are names dev-config has no use for. `datetime-allowlist` is the type this
family gets wrong where Postgres gets it right: their `timestamp-allowlist`
stays refused below rather than standing in for it, and
[docs/gates/db-datetime.md](docs/gates/db-datetime.md) is what it waives.
`database-image` is the server itself, which dev-config's Postgres job has no
question to ask — [docs/gates/db-server.md](docs/gates/db-server.md) is what is
done with it. `database-runner` is the machine the `database` job runs on.

### A private git dependency

One value a consumer passes is not an input at all. **`git-ssh-key`** is an
optional secret, declared here because dev-config declares one: it is a deploy
key that may read a private git repository the consumer's manifest names as a
dependency. Both installs in this workflow take it — theirs in the `static` job
and this workflow's own database job, which installs through the same action of
theirs — and nothing here reads it or writes it anywhere. A consumer with no
private dependency passes none, which is also every fork pull request, since a
fork carries no secrets: both jobs then install exactly as they would have
before it existed. What the key is for, and what the action does with it, is
[dev-config's README, "A private git dependency"](https://github.com/gokayo43/dev-config#a-private-git-dependency).

```yaml
jobs:
  check:
    uses: gokayo43/dev-config-db/.github/workflows/check.yml@<commit sha> # <release tag>
    with:
      database: external
    secrets:
      git-ssh-key: ${{ secrets.MY_DEPLOY_KEY }}
```

**Mapped explicitly, because `secrets: inherit` cannot carry this one.** A
stored secret's name may hold only letters, digits and underscores, so no
repository or organization secret can be called `git-ssh-key` at all — and
`inherit` passes what the caller has stored, under the names it is stored
under. A call that inherits gets an empty key in both jobs, which is the state
of a repo with no private dependency: nothing fails, and the install that needed
the key does not have it. The name is dev-config's, which is why it is spelled
that way on this side of the mapping.

`tests/wrapper-inputs.test.ts` is what keeps every list on this page honest: it
reads the dev-config this repo installs — the same commit the workflows call —
and fails on a type or default of this wrapper's own, on an input declared that
nothing reads, on a secret forwarded that they do not declare, and on a name
this page has stopped accounting for.

Every other input dev-config's `check.yml` declares is refused here rather than
forwarded: `semantic-fixtures`, `timestamp-allowlist`, `backfill-seed`,
`backfill-command`, `fuzz-seed`, `route-retire`, `route-allowlist`,
`postgres-major` and `build-boot`. Each is aimed at the Postgres database job
this workflow leaves off — theirs refuses all nine on a call passing
`database: external`, so forwarding one would be this workflow sending a
consumer a refusal from a job they never asked for — and the planned steps
below are where this family answers the ones it needs.

`upgrade-gate` was on that list until dev-config stopped demanding its own
upgrade gate of a caller passing `database: external`: the duty came here with
the value, and [docs/gates/db-upgrade.md](docs/gates/db-upgrade.md) is this
workflow's answer to it for both products.

Passing any input aimed at this repo's own database job without asking for that
job is refused rather than ignored, which is what the `refusals` job is for. It
runs only on a call that leaves the database job off, since that is the only
call such an input can be misplaced on. A job that starts straight after
another on the same runner waits about a minute for it (measured on both
consumers, 2026-11-15), so a job beyond a consumer's number of runners costs its
run about that. One rule is not about the job: a
`probe-timeout` with no `probe-command` is refused by the `refusals` job when
the database job is off, and by the database job's first step when it is on,
before anything is checked out, in the same words. An
input that defaults to empty is refused when it is non-empty, since a
`workflow_call` input cannot be asked whether the caller passed it. Two here
carry a value instead — `database-image`, so that a consumer running the server
this repo certifies writes nothing, and `upgrade-gate`, which is a boolean —
and those are compared with their declared defaults, which leaves exactly one
caller invisible: the one who passes the default itself.
`docs/gates/db-serving.md` names that hole rather than implying it is closed.
`start-command` and `health-url` are not in it: both default to empty and take
their real default in the database job, which is also the only place
`health-url`'s could live, since its `${PORT}` is a port that job allocates while
it runs.

`db-gate-evidence` is asked the same question this workflow's own job can ask:
passing it with `database: none` fails the run rather than being ignored, since
it names an artifact nothing would have uploaded. Its default is a constant, and
an artifact name may be claimed once per run — so a caller running this workflow
as a **matrix** gives each leg its own, and keeps it distinct from
`test-suite-evidence`, exactly as dev-config's README describes for its own two.

## The jobs

| Job or step         | What it runs                                                                                                                                                                                                                                                                                                                                                                                                  | Status                                                             |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `refusals`          | on a call that leaves the database job off, the refusals this workflow adds rather than delegates: an input aimed at the database job, `database: postgres`, and a `probe-timeout` with no `probe-command`                                                                                                                                                                                                    | shipped                                                            |
| `static`            | dev-config's `check.yml` with the caller's `database` handed on: the secret scan, the repo contract, the stack denylist, the workflow lint, suppression hygiene, shell scripts, `format:check` / `lint` / `typecheck` / `knip`, the test suite, and — each where the caller asks for it — the compose lint, the duplicate-code gate and the mutation lane                                                     | shipped                                                            |
| `database`          | the server the consumer pinned, started and answering — [docs/gates/db-server.md](docs/gates/db-server.md) — then the repo's `db:migrate` onto an empty database on it, twice, compared as normalized schema dumps — [docs/gates/db-replay.md](docs/gates/db-replay.md) — and then, against that database, the app booted and the repo's own probe run — [docs/gates/db-serving.md](docs/gates/db-serving.md) | shipped                                                            |
| upgrade path        | a step of `database` where the caller asks for it: a migration the base ref has is unchanged, or repaired the way this repo's migrator can take, the base ref's migrations are replayed into a database of the gate's own, this branch's applied on top, and the schema compared with the fresh replay's — [docs/gates/db-upgrade.md](docs/gates/db-upgrade.md)                                               | shipped                                                            |
| backfill            | a step of `database`: a backfill run twice, and the rows a deployed database already has graded against this branch's contract                                                                                                                                                                                                                                                                                | planned ([#4](https://github.com/gokayo43/dev-config-db/issues/4)) |
| DATETIME wall clock | a step of `database`, after the migrations have built the schema: every `DATETIME` column in the database they built carries a reasoned allowlist entry, this family's half of the ambiguous-instant class — [docs/gates/db-datetime.md](docs/gates/db-datetime.md)                                                                                                                                           | shipped                                                            |
| integration lane    | a step of `database`: the repo's DB-touching suite against a real server and Redis, with the junit report read afterwards                                                                                                                                                                                                                                                                                     | planned ([#6](https://github.com/gokayo43/dev-config-db/issues/6)) |

## Gating this repo

`.github/workflows/ci.yml` calls dev-config's `check.yml` directly rather than
the workflow beside it: a commit cannot pin its own SHA, so the wrapper would
gate every review against the dev-config of one commit ago. Both files call
dev-config's `check.yml` at one commit, and the suite fails when they stop
agreeing.

```sh
bun install
bun run check   # format:check + lint + typecheck + knip
bun run build   # after a change under migrator/: writes dist/, which is committed
bun test        # needs Docker: the suites drive real servers
```

The suite starts three containers per worktree and takes them down again: a
MariaDB and a MySQL 8, since every server-touching case of a gate runs against
both, and the MySQL 8.0.32 the migrator's cases run against. So `bun test` needs
a Docker daemon it can reach. It also starts a real app on a real port, which is
what the boot and probe gates are graded against. It is not sealed the way every other repo's suite is: dev-config's
test-suite gate runs `bun test` in a network namespace holding nothing but its
own loopback, and a container's published port is on the runner's.
`test-network` in `ci.yml` is the reason for that, written where it is read in
review.

## Pins

The call is pinned by commit SHA with the release as a trailing comment, in both
workflows. `renovate.json` extends dev-config's preset, which reads a job-level
`uses:` like any other dependency and holds dev-config's own pins back from
automerge — a bump here is a gate landing in two repos, and it is read before it
is merged.
