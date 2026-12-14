# dev-config-db

- **It only adds.** No gate here loosens one of dev-config's, and whatever is not MySQL-family-shaped is made in dev-config, or filed there, never implemented a second time here.
- The one carve-out is the gate library. Nothing under `.github/actions/` can import the dev-config this repo installs, so the files whose headers say so are checked-in copies of dev-config's code at the pinned SHA. It covers only what the runtime makes unreachable, never a forked assertion or rule. A fix on either side is carried to the other by hand, and an improvement here says so at the line it changed.
- A change to an action is released as two commits: the action, then the commit whose workflow re-pins it, since a commit cannot name its own SHA. Merge without squashing until the repo tags its releases, because a squash orphans the pinned commit and fails every consumer's database job at once.
