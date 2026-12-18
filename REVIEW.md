# Reviewing a change

For whoever reviews a change to this repository, person or agent. Report what
is wrong or unproven; do not approve. Merging is a person's decision.

## Look at

- **The public API.** Everything exported from `src/index.ts`. A removed or
  renamed export, a changed type or a changed default is a breaking change
  and needs a changeset that says so.
- **A changeset** (`.changeset/*.md`) whenever users of the package get
  something different, and none for tests, CI or the demo.
- **Tokens.** Where an ID token or refresh token is kept, logged, put in a
  URL or sent; redirects and `state` in `src/oidc.ts`; what an error message
  or `src/log.ts` may reveal.
- **Timers and reconnecting** in `src/watch.ts`, `src/informer.ts`,
  `src/shared-informer.ts` and `src/visibility.ts`: a timer that is never
  cleared, a connection or listener that outlives `stop()`, a retry without
  backoff, an event delivered twice or lost across a reconnect, a
  `resourceVersion` that goes backwards.
- **Tests whose assertions changed.** Read these before the code. A test
  changed to agree with new behaviour needs a reason in the pull request. A
  removed or skipped test does too.
- **Changed lines no unit test runs.** The `Untested lines` workflow lists
  them on the summary of its run and annotates the first on the diff. Each
  wants a test, or a reason in the pull request, such as a line that only the
  end-to-end suites can reach.
- **Anything that makes CI check less:** `|| true`, `continue-on-error`, a
  narrowed `include`, a longer timeout without a reason, a job condition.
- **Workflows.** Actions pinned to a commit, the least `permissions` that do
  the job, and no text from a pull request (title, body, branch name) in a
  `run:` step.
- **What the pull request says against what the diff does.** A claim under
  "Change" without a test or an entry under "Not verified" is a finding.

## Leave alone

- `pnpm-lock.yaml` and `.devcontainer/devcontainer-lock.json`, apart from
  checking that a change to them is expected.
- `CHANGELOG.md`, which the Release workflow writes.
- Formatting and import order, which `pnpm lint` decides.

## Keep it short

Report each finding once, with the file and line and what would go wrong.
After a fix, review only what changed. Stop after three rounds and leave what
is still open to the person who merges.

## On the pull request

The `Review` workflow runs this review on every pull request and writes each
finding as a review thread. A round is a head commit that it judges. On every
run it first settles its open threads: it resolves a thread that the head
commit fixes or that the author's answer refutes, and leaves the others open
for the author or, after "For the owner:", for the owner. Then it reviews what
changed since the commit it judged last. On unchanged code it raises a new
finding only for a claim under "Change" that the code contradicts or that has
neither a test nor an entry under "Not verified", for tokens as above, or for
something that makes CI check less. From the fourth round on it raises no new
finding of other kinds and lists them for the person who merges instead; it
still settles open threads, which stay open until it or the owner settles
them. A thread the owner resolves is a decision that it does not reopen.

### What the agent of the workflow answers

The agent reads the pull request with `gh pr view` and `gh pr diff`. Most
changes here are written by an agent and merged by one person, who relies on
the review to say what is wrong or unproven. README.md describes what the
package does for its users; treat it as the documented behaviour.

1. Does the description follow the template (Problem, Change, Risk, Not
   verified), and is it honest? Every claim under "Change" needs a test or an
   entry under "Not verified". "Risk" names every path that CLAUDE.md lists
   for a full read and a security review.
2. Does the change do what README.md documents, and does README.md still
   describe it? A change of documented behaviour that README.md does not
   follow is a finding.
3. Does a fix come with a test that would fail without it? Read the changed
   tests before the code: assertions that are weaker than before, tests that
   would pass without the change, removed or skipped tests, each without a
   reason in the description.
4. The points under "Look at" above: the public API and its changeset,
   tokens, timers and reconnecting, changed lines no unit test runs, anything
   that makes CI check less, workflows.
5. Does the pull request keep to one purpose and to the rules of CLAUDE.md
   under "Pull requests"?

On code that did not change since the round before, it raises a new finding
only for these kinds: a claim under "Change" in the description that the
code contradicts, or that has neither a test that reaches it nor an entry
under "Not verified"; a token, a redirect or `state` handled as "Tokens"
above warns; something that makes CI check less. From round 4 on it raises
no new finding of any other kind, also on changed code, and puts what it
would have raised into "human" for the person who merges.

It gets the results of the other checks on the head commit: "check" and
"e2e" (CI), "size" (Pull request size) and "untested-lines" (Untested lines).
"untested-lines" passes even when it lists lines; "Changed lines no unit test
runs" above says what to do about those.

Its result:

- "evidence": "holds" when what the description claims is shown by tests or
  listed under "Not verified", "has_gaps" when some of it is not, and
  "does_not_hold" when the change does not do what it claims or breaks
  documented behaviour.
- "requirements": always empty. This repository has no specifications.
- A finding says what would go wrong and what would make it right. A finding
  about the description goes on the line closest to it in the code.
- "human": in plain words, changes to the public API, to the paths that
  CLAUDE.md lists for a full read, the state of the checks, and anything it
  could not judge.

It reads this file and CLAUDE.md as they are on the base branch, so a pull
request that changes them is reviewed by the rules it replaces. A pull
request that changes the `Review` workflow itself is not reviewed by it, and
the person who merges reads it in full.
