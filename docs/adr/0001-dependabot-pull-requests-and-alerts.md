# 0001. Dependabot pull requests and alerts

- Status: accepted
- Date: 2026-12-19

## Context

Dependabot checks two ecosystems every week, as `.github/dependabot.yml`
says: the dev container features, and the GitHub Actions, which are pinned
to commits with the release named in a comment. It does not check npm, so
nothing proposes updates of the packages in `package.json` and
`pnpm-lock.yaml`. Dependabot security updates are turned off. GitHub still
raises an alert for a known vulnerability in the lockfile, and on 2026-12-19
four alerts were open, all of medium severity and all for packages that
nothing in `package.json` names: two for minimatch and two for qs.

There has been no rule for either. The three pull requests that Dependabot
has opened so far (#4, #71 and #72) were merged by the owner by hand once CI
had passed.

What the dependencies mean for users follows from three facts:

- **The package has no dependencies.** `package.json` lists
  `devDependencies` only, nothing in `src` imports a package, and the
  package ships `dist` and `NOTICE`. A user who installs `kube-client-web`
  installs none of the packages in the lockfile, and an alert for one of
  them does not reach them.
- **Some development packages still shape what users get.** tsdown and
  TypeScript build `dist`, so a new version of either can change the
  published code without any change to `src`. tsdown is below 1.0, where a
  minor version may break things and Dependabot still calls it a minor
  update.
- **Some packages move together.** vitest and the `@vitest/*` packages are
  released together, run on vite, and drive playwright for the browser
  tests; the `@stryker-mutator/*` packages are released together, and
  `@stryker-mutator/vitest-runner` runs vitest. Dependabot would propose
  them one by one.
  `@types/node` follows the major version of Node.js in `.node-version`,
  which Dependabot does not update.

The four alerts all come through `@stryker-mutator/core` 10.1.1, which only
the weekly `Mutation testing` workflow and `pnpm test:mutation` run:

- **minimatch 10.2.6.** `@stryker-mutator/core` allows `~10.2.4`. The
  advisories GHSA-g3hv-75wg-m249 and GHSA-c859-jr93-m5j4 match it; they are
  fixed in 11.0.1 and 11.0.8.
- **qs 6.15.1.** `typed-rest-client` 2.3.1 pins exactly this version, and
  `@stryker-mutator/core` allows `~2.3.0` of it. Four advisories match it,
  the latest fixed in 6.16.1.

The current release of StrykerJS, 10.2.0, still allows only those ranges,
so no update that Dependabot can propose closes them. They are not
reachable in any way that matters here: StrykerJS matches minimatch against
the globs in `stryker.config.mjs`, which this repository writes, and uses
typed-rest-client only for its dashboard reporter and `stryker init`, which
this repository does not use.

Dependabot pull requests differ from other pull requests here in four ways:

- **CI runs on them in full.** Their branches are in this repository, so
  `check` and `e2e`, which the ruleset for `main` requires, run on push. So
  do `size` and `untested-lines`. None of these needs a secret, and
  `pr-size.sh` does not count `pnpm-lock.yaml`.
- **The review by an agent does not run.** The reusable workflow of
  kkohtaka/spec-review that `Review` calls (v0.2.0) gives a Dependabot pull
  request a successful "Review result" with the description "Not reviewed:
  a pull request from Dependabot", because Dependabot's runs get no
  secrets.
- **Some packages are not exercised by any check on a pull request.**
  `Mutation testing` (StrykerJS, and vitest under it) runs weekly and by
  hand only, `Tests in real browsers` (selenium-webdriver) daily and by
  hand only.
- **They cannot contain a changeset**, which README.md asks for whenever
  users of the package get something different.

## Options

### 1. npm in Dependabot

1. **Leave npm out.** Nothing to review, but the lockfile ages, an update
   happens only when someone thinks of it, and a fix for an alert is found
   by hand.
2. **Add npm with one pull request per package.** Simple, but up to some
   twenty packages each week, and vitest or StrykerJS arrive in pieces that
   fail CI alone.
3. **Add npm weekly, with groups for the families and one group for minor
   and patch updates of the rest.** Each major update of a package outside
   a family still comes alone, so that its release notes are read on their
   own. Needs a few lines of configuration, kept as the dependencies
   change.

### 2. Merging Dependabot pull requests

1. **Merge automatically when the required checks pass.** Saves a click per
   pull request. It would take a workflow, which the GitHub App that opens
   the agents' pull requests may not write, and it would let a new version
   of a build tool change the published code without anyone looking. In
   this project the owner's merge is the approval.
2. **The owner merges by hand, under written conditions.** One click per
   pull request, as today.

### 3. Alerts

1. **Fix every alert as it comes**, with `pnpm.overrides` where the
   package that pulls in the vulnerable one has no fix. Closes the alerts,
   but forces versions that the package's own authors did not test with:
   minimatch 11 into a StrykerJS that asks for 10.2. Each override has to
   be removed again later.
2. **Leave them open until an update closes them.** No work, but the
   alerts page then shows alerts that nobody acts on, and a new one of real
   consequence is hard to spot among them.
3. **Act by reach.** An alert for a package that users get, or that builds
   what they get, is fixed. An alert for a development tool that sees no
   input from outside the repository is closed by the next update, and
   dismissed with the reason written on it when no update can close it.

Separately, Dependabot security updates can be turned on or left off. On,
Dependabot opens a pull request for an alert as soon as a fixed version can
be reached, without waiting for the weekly run; when none can, it says so
on the alert.

### 4. Changesets for dependency updates

1. **A changeset for every dependency update.** The changelog fills with
   updates that change nothing for users.
2. **No changeset for dependency updates.** True today, because users get
   no dependency. It stops being true when an update changes `dist`, or if
   the package ever gains a dependency.
3. **A changeset when users get something different**, which is the rule
   README.md already has, applied to updates. Someone has to judge each
   pull request, and add the changeset Dependabot cannot write.

## Decision

Option 3 for npm, option 2 for merging, option 3 for alerts with security
updates on, and option 3 for changesets.

### npm in Dependabot

npm is added to `.github/dependabot.yml`, weekly like the other ecosystems,
with these groups, of which the first that matches a package takes it:

| Group         | Packages                                                     | Updates                                        |
| ------------- | ------------------------------------------------------------ | ---------------------------------------------- |
| `vitest`      | `vitest`, `@vitest/*`, `vite`, `playwright`                  | all, majors included, since they move together |
| `stryker`     | `@stryker-mutator/*`                                         | all                                            |
| `development` | every other development dependency but tsdown and TypeScript | minor and patch                                |

A major update of a package outside the first two groups comes as a pull
request of its own, and so does every update of tsdown and TypeScript,
which build `dist`. Major updates of `@types/node` are ignored: it moves
with `.node-version`, in a pull request that changes both. A new version
waits seven days before Dependabot proposes it (`cooldown`), so that a
release that is withdrawn soon after publishing never reaches a pull
request. The cooldown does not delay security updates.

If the package gains a runtime dependency, its updates are not grouped
with the development ones; this record is then superseded.

### Merging Dependabot pull requests

The owner merges every Dependabot pull request by hand. Nothing is merged
automatically. Before merging:

- `check`, `e2e` and `size` have passed. The ruleset enforces the first
  two. `untested-lines` passes even when it lists lines; an update that
  changes no line of `src` gives it nothing to list.
- For a major update, and for any update of tsdown, the release notes have
  been read for anything that the checks would not see, such as a changed
  default that alters `dist`.
- For an update of the `vitest` or `stryker` group, `Mutation testing` has
  run on the branch by hand (`workflow_dispatch`) and passed; for an update
  of selenium-webdriver, `Tests in real browsers` has.
- For an update of tsdown or TypeScript, the changeset rule below has been
  applied.

A Dependabot pull request for npm or the dev container that fails is fixed
by an agent in a pull request of its own, which updates the package and
makes the change it needs. One for GitHub Actions changes workflows, which
the agents may not, so the owner fixes it. That
pull request goes through the review like any other, and Dependabot closes
its own when the update reaches `main`.

### Alerts

Dependabot security updates are turned on together with npm, so that a
reachable fix comes as a pull request without waiting for the weekly run.
Security updates come as one grouped pull request.

| Alert for                                                     | Rule                                                                                                                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A package that users get, or one that builds `dist`           | Fixed in a pull request with a changeset and a patch release, within a week if its severity is high or critical, with the next update otherwise.                                   |
| A development tool that sees only this repository's own input | Closed by the next update. If no update can close it, dismissed as "tolerable risk", with a comment that names the package that pulls it in and why it is not reached.             |
| A package with no fixed version                               | Dismissed as "tolerable risk" or "vulnerable code is not used", with the reason, when the rows above allow it; otherwise the package is replaced or the code that uses it removed. |

The four open alerts are of the second kind. They are dismissed as
"tolerable risk", with a comment that they come through
`@stryker-mutator/core`, which only the mutation tests run, against globs
that this repository writes. When a release of StrykerJS allows the fixed
versions, its update replaces the locked ones.

### Changesets for dependency updates

A Dependabot pull request needs no changeset, like a change to tests or CI,
unless users get something different. That happens in two cases:

- **An update changes `dist`.** For tsdown and TypeScript, `pnpm build` is
  run on `main` and on the branch and the two `dist` directories compared.
  If they differ in a way that users can see, a changeset says what changed
  for them.
- **An update fixes a vulnerability that users get.** Changesets has no
  kind for security, unlike the change files of kubernetesimal; the
  changeset is a `patch` whose sentence starts with "Security:" and names
  the advisory.

Dependabot cannot write the changeset, so the owner or an agent adds it to
the branch of the pull request, or makes the update in a pull request of
its own. Once someone else has pushed to its branch, Dependabot no longer
rebases that pull request.

## Consequences

- Each week brings a few more pull requests from Dependabot: the dev
  container features and the actions as before, up to three groups of npm
  updates, and one per major update outside a family.
- Changes follow from this record, each in a step of its own. The `npm`
  entry below goes into `.github/dependabot.yml` in a pull request, which
  an agent can write. Turning on Dependabot security updates in the
  repository's settings and dismissing the four alerts with the comment
  above take the owner's rights, so the owner does them.

  ```yaml
  - package-ecosystem: npm
    directory: /
    schedule:
      interval: weekly
    cooldown:
      default-days: 7
    groups:
      vitest:
        patterns: ["vitest", "@vitest/*", "vite", "playwright"]
      stryker:
        patterns: ["@stryker-mutator/*"]
      development:
        dependency-type: development
        exclude-patterns: ["tsdown", "typescript"]
        update-types: ["minor", "patch"]
      security:
        applies-to: security-updates
        patterns: ["*"]
    ignore:
      - dependency-name: "@types/node"
        update-types: ["version-update:semver-major"]
  ```

- `package.json` names pnpm 12 in `packageManager`. Whether Dependabot
  updates a lockfile of that pnpm correctly is first seen on its first
  pull request; if it cannot, the entry is removed again until it can.
- Updates of the tools that only scheduled workflows run cost a manual run
  of that workflow before merging. Without it, an update that breaks them is
  found by the next scheduled run instead: the next day for
  selenium-webdriver, the next Monday for vitest and StrykerJS.
- No agent reviews a Dependabot pull request. The conditions above, and
  the owner's reading of the release notes of a major update, take the
  review's place.
- Comparing `dist` for an update of tsdown or TypeScript is a manual step.
  If it is forgotten, a change in the published code goes out without a
  word in the changelog. A check in CI that packs the branch and `main` and
  compares them could replace the step later.
- Dismissed alerts hide nothing from users, since none of the packages
  reaches them, but they rest on a judgment written in a comment. A new
  alert in the same package is raised anew and judged again.
