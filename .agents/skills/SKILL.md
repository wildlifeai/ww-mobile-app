---
name: ww-mobile-app
description: Working rules, guardrails and hardware-contract traps for the Wildlife Watcher mobile app (React Native + Expo, BLE to WW500, WatermelonDB + Supabase offline sync). Read before changing code or docs in this repo.
---

# Wildlife Watcher mobile app, working knowledge

Read [`AGENTS.md`](../../AGENTS.md) first for the quickstart. This file is the layer
underneath: the rules that apply to any change, and a map to the detail. The reference files
hold the things that have already cost someone a day, so read the one that matches your task
rather than all of them.

## Read this one next

| If you are touching | Read |
|---|---|
| Anything under `src/ble/`, or a hook or screen that talks to a device | [references/ble.md](references/ble.md) |
| An op parameter index, a command string, the file-transfer format, the schema, a self-test bit | [references/cross-repo-contracts.md](references/cross-repo-contracts.md) |
| A flow that fails in a way that looks like an app bug | [references/traps.md](references/traps.md) |
| Sync, the outbox, WatermelonDB, the schema version | [references/data-and-sync.md](references/data-and-sync.md) |
| Anything in `scripts/`, or a Jest test | [references/tooling.md](references/tooling.md) |
| Documentation, a development report, or your own commit hygiene | [references/documentation.md](references/documentation.md) |
| The developer settings screen, Dev Build Info, or the first-run tutorial | [Developer-Settings.md](../../documentation/resources/Developer-Settings.md) |

## Workflow

- **Never commit or push to a shared branch without asking the maintainer.** This is a hard
  rule in this repo, not a courtesy.
- **Check the agent layer before each commit.** Decide whether this change makes anything in
  `AGENTS.md`, this file or a reference file wrong, missing or redundant, and fix it in the
  same commit. The three questions are in
  [references/documentation.md](references/documentation.md).
- Conventional Commits, enforced by `commitlint`. Branch names use `feat/`, `fix/`, `chore/`
  and `docs/`.
- Before you claim work is done, run the gates that exist precisely because things drifted
  before: `npm run type-check`, `npm run lint`, `npm test`, `npm run version:check`,
  `npm run docs:validate`.
- Do not hand-edit generated files: `src/database/schema.ts`, from `schema:generate`, and
  `src/types/database.types.ts`, from `types:cloud-dev`.
- **Verify against the code, not the docs**, and read what a passing check actually counted.
  Both habits have a history, recorded in [references/tooling.md](references/tooling.md).
- **No em dashes** in documents or anything else destined to be pasted elsewhere. Commas, or a
  new sentence.

### PRs usually merge with a merge commit, and the branch is not deleted

The repo allows merge commits, squash and rebase, and "Automatically delete head branches" is
off, so a merged branch stays on GitHub until someone deletes it. Three consequences:

1. **A stacked PR keeps its base.** When the lower PR merges, the upper one still targets the
   lower branch, and merging it lands there, not in `dev`. On 30 September 2026 #337 merged into
   `fix/offline-connection` 21 seconds after #336, never reached `dev`, and had to be relanded as
   #338. Open the upper PR against `dev` once the lower one has merged, or retarget it first.
2. **A squashed PR rewrites the SHAs**, so a branch built on its pre-merge commits shows them
   again as new. After a squash, branch fresh from `dev` and cherry-pick the unmerged work.
3. **Pushing to a deleted branch silently recreates it.** If a push reports `[new branch]` for
   a branch you know existed, it was merged and deleted underneath you. Stop and rebuild before
   opening anything.

## The five that apply to almost any change

1. **`commandRegistry.ts` is the only place BLE commands are defined**, and the only place
   device responses are matched.
2. **Connecting writes nothing to the device.** Every write belongs to a flow the user opened.
   Two exceptions, both from the scanner only. Decided on 6 December 2026 (#601): `AI setgps`
   when an open deployment's camera, in a project that records GPS, is more than 1 m from its
   location. And op7 and op11 a photo turned off and a dropped link left owed, written back
   while the camera still reads 0 (#684, `capturePause`).
3. **The device sleeps after about a second and drops the link after about a minute.** Assume
   asleep after any disconnect.
4. **The project owns the camera's settings, the device is where they land.** A setting with no
   home in the project is a setting no deployment will ever carry.
5. **The device tells you things you did not ask for**, self-test bits after every wake and the
   light decision after every check. Look for an existing broadcast before adding a poll.
