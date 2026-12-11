# dev-config-db

The MySQL-family extension of `gokayo43/dev-config`: the database gates that `nfp-elysia` (MariaDB) and `wmstcs` (MySQL 8) call through `.github/workflows/check.yml`.

This file holds only what reading the repo cannot tell you. How something works belongs in the code, and a rule a check can hold belongs in the check.

## Rules no check enforces

- **It only adds.** No gate here loosens one of dev-config's, and whatever is not MySQL-family-shaped is made in dev-config, or filed there, never implemented a second time here.
- The one carve-out is the gate library: nothing under `.github/actions/` can import the dev-config this repo installs, so the files whose headers say so are checked-in copies of dev-config's code at the pinned SHA. It covers only what the runtime makes unreachable, never a forked assertion or rule. A fix on either side is carried to the other by hand, and an improvement here says so at the line it changed.
- A gate step takes nothing from the repository it grades. Anything a new gate resolves by name (a binary, a config, a database URL) is read by `check.yml`'s `pinned` step and refused when empty by `_lib/gate.sh`.
- Every test case that touches a server runs against both MariaDB and MySQL 8, unless the case is about one dialect and says so.
- A change to an action is released as two commits: the action, then the commit whose workflow re-pins it, since a commit cannot name its own SHA. Merge without squashing until the repo tags its releases, because a squash orphans the pinned commit and fails every consumer's database job at once.

## Traps

- Renovate moves the dev-config pin in `package.json` by digest against dev-config's default branch and in the workflows by tag, so a bump raised while dev-config's `main` is ahead of its latest tag arrives with the four carriers of dev-config's workflow commit disagreeing and the suite fails. Point all four at the tagged commit by hand: `check.yml`'s call to dev-config's `check.yml`, `ci.yml`'s call, `package.json` and `bun.lock`. The dev-config action pins in `check.yml` (`install`, `build`) stay on dev-config's actions release.
