# Writing tooling in `scripts/`

#### File: .agents/skills/references/tooling.md
#### Author: Claude, with Victor Anton
#### 19 September 2026

These scripts run on Windows, macOS and CI. Every bug found in them so far has been at the
shell boundary, and none of them reproduced in a Linux container.

- **Merge stderr to read diagnostics, never into a payload you compare.** `java -version`
  writes to **stderr**; `adb devices` writes to stdout. A helper that captures only stdout
  reports "java not on PATH" for a perfectly good JDK, so use `cmd 2>&1` when you want a tool's
  messages. But when stdout *is* the data you parse or diff, keep stderr separate:
  `check-types-cloud.ps1` merged `supabase gen types` stderr into the "fresh types" and the npm
  banner corrupted every comparison. On Windows PowerShell also beware `Out-File` and `>`,
  which write a byte order mark and CRLF. Strip the mark and normalise line endings before
  comparing generated files, or byte-identical content reads as "out of sync". Both were fixed
  in #292.
- **Always time out external commands.** The first `adb devices` after a reboot starts a daemon
  that inherits your stdout pipe and never closes it, so an untimed `execSync` hangs forever
  even though `adb devices` itself exited. Warm it with `adb start-server` first.
- **Exit codes lie.** Check output content, not just the exit status. The Supabase CLI case is
  in [traps.md](traps.md).
- **A green check is a claim too, so confirm it actually compared something.** On 5 September
  2026 `schema:validate:live:cloud-dev` was reporting `✅ PASSED (with warnings)` while parsing
  **zero** tables out of the Supabase types, because its brace-matching regex could not cope
  with a real generated file. Every table was reported missing, as a warning, so nothing
  failed. Layer 4 of the documented anti-drift defence had been reading green while checking
  nothing. When a tool passes, read the counts it prints, such as `Found 43 tables`, not the
  tick. The same run proved the point twice over: the checker could not execute at all on
  Windows, a BOM-less `.ps1` with emoji read as ANSI by PowerShell 5.1, and its environment
  label named staging while it validated dev.
- **Ground-truth a difference before calling it a bug.** That same validator's first honest run
  reported 83 "errors". Of those, 76 were audit columns the app defines on tables that
  genuinely lack them upstream, and 3 were legacy columns already labelled `// Legacy fields`
  in `models/Deployment.ts`. Query the live database for the real column list rather than
  reasoning from the generated types, and check whether the code still uses the field, before
  proposing a fix. A difference that proves deliberate goes in a named allowlist, never a
  pattern, as in `validate-watermelon-schema.js` since #399: an entry fails the run once it
  stops matching, and `scripts/README.md` says why each one is there.
- **Absence of a tool is not proof your check works.** The JDK bug survived a container test
  because, with no JDK present, the wrong code path produced the right answer. If a check can
  only pass or fail for the same reason, it has not been tested.
- Prefer `npm run <guard>` over ad-hoc verification. `version:check` and `docs:validate` exist
  so drift fails loudly in CI.
- **A test runner that ran zero tests is not a pass.** The E2E job reported success on every
  run for months while Maestro printed a usage error and ran nothing: four of five flows
  named a package that was never installed, and run 35493842313 on 20 September 2026 shows
  an empty `~/.maestro/tests/` under a green tick. The job now writes a junit report and
  fails if it holds no `<testcase>`. Apply the same guard to any runner you add: count what
  ran, not whether the command exited. A Maestro flow names its package as `appId: ${APP_ID}`,
  never a fixed one: CI installs the release package, a local debug build the `.expo` one.
- **A CI build never gets the release keystore.** With remote credentials, `eas build --local`
  pulls the keystore and its password into its job, and a failed build prints that job into the
  public Actions log (December 2026, six runs). The `e2e` and `e2e-staging` profiles use
  `credentialsSource: local` and a per-run key from `scripts/ci-throwaway-keystore.sh`; keep any
  new CI profile the same; `tests/unit/ciSigning.test.ts` fails if one does not.
  Release builds are uploaded with a separate upload key (`wildlifeUpload`) and Play re-signs
  them; replacing it is the maintainer's job, steps in
  [Expo-EAS-Guide.md](../../../documentation/resources/Expo-EAS-Guide.md#replacing-the-upload-key).
- **PowerShell blocks `npx`** (its `npx.ps1`) under the default execution policy: run `npx.cmd`
  rather than changing the policy. Where `eas` is not on the PATH, use
  `npx eas-cli@latest <command>`.
- **A development client proves nothing in CI.** It carries no JavaScript, so without a Metro
  server every flow stops at Expo's "Development servers" launcher, and a smoke that only
  launches reads green (run 36836146016, 1 October 2026). CI builds the release-type `e2e`
  profile for the flows; a flow asserts a real first screen. Three more Maestro facts that each
  cost a run: Maestro only runs the top-level files of a directory unless `config.yaml` lists the
  subfolders; `runScript` cannot shell out (`Android.shell` is not an API, airplane mode is the
  `setAirplaneMode` command); and the npm package `maestro` is an AWS tool, not Maestro, which
  installs with `scripts/install-maestro.sh`, pinned to a version and its SHA-256 so an upstream
  release cannot change the flows without a commit. Read a failed run from the job
  log, where `scripts/ci-maestro-output.sh` prints every screen hierarchy, before touching a
  selector.
- **A required check that never triggers blocks the merge forever, and the obvious fix is a
  trap.** A workflow with `paths:` produces no check run at all for a PR it does not match, so
  a docs-only PR can never satisfy it. The tempting answer, a mirror workflow with
  `paths-ignore` and the same job names that reports success, is **wrong**: `paths` and
  `paths-ignore` are not complements. A PR touching both `src/**` and `documentation/**`
  satisfies each of them, so both workflows run and produce **two check runs under one name**.
  Proven on PR #322, where `Android EAS Local Build` appeared twice on one commit, a 2-second
  success from the mirror and the real build still in progress; a required check satisfied by
  whichever lands first is not a gate. The mirrors were removed the same day.
  The shape that works: **no path filter, every job always runs and reports**, and a first
  `changes` job diffs the PR against its base and sets an output the expensive steps guard on
  with `if:`. One check name, produced once, by the workflow that owns it.
  An advisory workflow may filter on `paths`, since nothing waits for it; the day it becomes
  required, drop the filter and use the `changes` job.
- **An advisory check is `continue-on-error` on the step, never on the job.** On the job, the
  check still shows as failed. On the step that runs the tool, a follow-up step reads
  `steps.<id>.outcome` and prints `::warning::` with the finding, so the run stays green and the
  finding is still on the pull request (Schema Mirror Drift, the website's Lighthouse).
- **A space and a hash inside a `run:` string is a YAML comment.** `echo "advisory, see #225"`
  ends at the hash and leaves the quote open, and the parser names the file, not the line. Write
  "issue 225".
- **`schedule` and `workflow_dispatch` register only from the default branch.** A new workflow
  with a cron cannot be run by hand or by its schedule until it has merged to `dev`; give it a
  `pull_request` trigger so the pull request itself exercises it, and expect the first scheduled
  run after the merge.
- **The `console.log` gate is a grep, and it reads comments.** `quality-gate-validation`
  fails on the text `console.log` anywhere in `src/` outside `__tests__/` and `logger.ts`, so a
  comment that names it fails CI exactly like a call. #337's first run failed on a comment in
  `utils/networkErrors.ts`. Describe it in other words in prose.
- **Every test runs on fake timers.** The root `beforeEach` in `tests/setup/sanitySetup.ts`
  calls `jest.useFakeTimers()`, so a test that awaits anything behind a `setTimeout` waits out
  the 15 s test limit instead. Advance them (`await jest.advanceTimersByTimeAsync(ms)`), as
  `lorawanPing.test.ts` does; a small advance that returns the result also proves the code acted
  on a message rather than a give-up (#552, 27 November 2026).
- **A real WatermelonDB under fake timers hangs on two writes at once.** The in-memory LokiJS
  database (`storedDates.test.ts`, `OutboxService.test.ts`) runs one writer at a time and starts
  the next on a `setTimeout(0)`, which the fake timers hold back, and one set during a tick lands
  1 ms later. Await writes one by one, or advance the timers 1 ms at a time until the promise
  settles, as `settle` in `ReferenceDataService.sync.test.ts` does for the six-table pull. And
  `jest.setup.js` answers every `randomUUID` with `test-uuid`, so mock `utils/uuid` in a test
  that tells two generated ids apart, such as two outbox operations (1 December 2026).
- **A bug found on the bench becomes a Jest test by replaying the bench's own messages.**
  `tests/setup/helpers/bleReplay.ts` plays a fixture back at the Bluetooth boundary
  (`writeToDevice` out, `rxRouter` in), so the queue, the registry's matchers, timeouts and
  retries, and the Sleep and Wake signals are the app's own. To add one:
  1. `node scripts/bench-log-to-replay.js <log> --from 22:19:31.8 --to 22:19:42.7 --out
     src/ble/__tests__/benchReplay/fixtures/<name>.txt`. The log is the bench folder's
     `nrf.log`, the order on the air at the camera and the only leg a release build has, or
     the phone's logcat, the order in the app, which redacts `setutc` and `setgps`. The
     fixture keeps command and line text and times only, never a key, a token or a LoRaWAN id.
  2. Fill in its `What:` line, and cut the steps another screen sent: every `>` is a write the
     flow under test must make.
  3. Beside it, `replayCamera(benchFixture(__dirname, '<name>.txt'))`, a session on
     `camera.peripheral`, `await camera.play(() => flow(session))`, then assert on the result
     and on `camera.at('> AI setdid *', 2)`. `play` advances the fake timers itself.
  4. Revert the fix and watch it fail. A wrong order can fail as a time, not a write: the
     setdid resend in `stopMonitoring.test.ts` is the same write after 8 s without PR #564.

  It fails, naming the fixture line, on a write that is not the next `>`, on a write before a
  camera line listed ahead of it, and on a `>` the flow never made. Lines that crossed on the
  air within 100 ms may be listed in either order; reorder a wider crossing by hand.
- **Since RNTL 14 (#543), `render`, `renderHook`, `fireEvent`, `act`, `rerender` and `unmount`
  return promises.** Await every one, in a helper too (`renderWithProviders` in
  `tests/setup/utils/testUtils.tsx` is async), or the assertions after it read the tree before
  React has rendered. The type check catches a dropped `render` whose result is read, but not a
  dropped `fireEvent` or `act`. An awaited `fireEvent.press` also waits for the handler's own
  promise, so a handler that waits on a reply that never comes, or on a fake timer nobody
  advances, hangs the test to the 15 s limit. To look at the state while it waits, press inside
  an act without awaiting the press, `await act(async () => { fireEvent.press(button) })`, as
  the loading tests in `Login.integration.test.tsx` and `Register.integration.test.tsx` do. A
  bare un-awaited press followed by another act overlaps the two acts: React logs "overlapping
  act() calls" and the next test in the file can fail (30 November 2026). A helper that does
  this and hands back the pending promise must wrap it, `return { started }`: an async function
  returning a promise waits for it, so the helper hangs too (`startToMap` in
  `useStartDeployment.noLocation.test.ts`, #601).
- **A restart is `jest.isolateModules`, and it brings fresh global mocks.** Requiring the module
  again inside it gives a new copy of everything it imports, the AsyncStorage mock from
  `tests/setup/sanitySetup.ts` included, whose `jest.fn()`s answer `undefined` until given an
  implementation, so a test of a setting that survives a restart reads nothing back unless it
  points that copy at the same store. Pick a value against the default, or the test passes
  with nothing stored (`offlineChoices.test.ts`, #345, 6 December 2026). The fake database is
  the exception: a `jest.mock` factory that requires `tests/setup/helpers/fakeDatabase` hands
  the restarted copy the same rows, so change the rows that must not carry over before the
  restart, or the test passes on them.
- **"Accessing the Jest environment after it has been torn down" after a button press.** The
  root `afterEach` in `tests/setup/sanitySetup.ts` switches to real timers before RNTL's
  cleanup unmounts, so the store notification RTK auto-batches for the unmounted mutation goes
  out on a real `requestAnimationFrame` and fires after teardown. The tests pass, but the line
  is noise. Unmount in the test's own `afterEach` (`await screen.unmount()`, then
  `jest.runOnlyPendingTimers()`), as `GoogleSignIn.integration.test.tsx` does (1 October 2026).
- **A render test's first render can take longer than the 15 s test limit.** React Native loads
  its components lazily, so the first render in a test file pays for loading them: 16 s for
  `SideNavigation` on a cold run, 0.2 s for the next test (#416, 8 October 2026). Render once in
  a `beforeAll` with its own limit and unmount, as `SideNavigation.signOut.test.tsx` does, rather
  than raising the test timeout.
- **The shared `react-native-paper` mock renders a `List.Item`'s title and children only.**
  The one in `tests/setup/sanitySetup.ts` drops `description`, `left` and `right`, so a switch
  or radio on the right of a row never renders. Mock paper in the test file, as
  `SettingsScreen.test.tsx` does (#573, 28 November 2026). Its `Dialog` draws its content whether
  or not it is visible, inside a View that carries its props, so read whether a popup is open with
  `expect(screen.getByTestId('dialog')).toHaveProp('visible', true)`, as
  `DeviceCheckActions.test.tsx` does: RNTL 14 renders host elements only and has no
  `UNSAFE_getByType`.
- **The shared `@react-navigation/native` mock cannot build a navigator**, and the native stack
  needs native views Jest does not have. A test of what navigation does to the stack
  `jest.unmock`s the library and drives a bare navigator on its `StackRouter`, the native
  stack's router, as `navigation/__tests__/linking.test.tsx` does for every link (#636). That
  file also mocks expo-linking's scheme check, so `parse` is the real one.
- **The coverage floor is a ratchet, not a target.** `FLOOR` in
  `.github/workflows/quality-gate-validation.yml` sets it; the value is in the
  [Testing Guide](../../../documentation/resources/Testing-Guide.md#cicd)'s CI/CD table. Raise it by
  hand when coverage has genuinely climbed; never lower it to make a PR pass.
- `scripts/check-op-indices.js` diffs `OP_PARAMETER` against the firmware enum on Seeed
  `dev`, and `scripts/check-selftest-bits.js` diffs `SelfTestBit` against `selfTest_type_t`
  there. Each runs on PRs touching its app file and on Mondays, and is advisory, because the
  firmware may legitimately lead the app by one PR. Pass either a local header path to run
  offline. What fails and what only warns is in `scripts/README.md`.
- **`process.exit()` straight after a `fetch` crashes Node on Windows.** The self-test check
  printed its result and then died on a libuv assertion (`UV_HANDLE_CLOSING`, `async.c`), exit
  code -1073740791 instead of 1, every time on Node 24 (9 October 2026). Both check scripts set
  `process.exitCode` and let the script end; do the same in any script that fetches.
