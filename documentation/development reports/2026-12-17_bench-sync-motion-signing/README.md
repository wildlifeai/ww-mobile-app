# Bench checks, a sync heal, a faster motion test and a new signing key

#### File: documentation/development reports/2026-12-17_bench-sync-motion-signing/README.md
#### Author: Claude, with Victor Anton
#### 17 to 19 December 2026

**Status:** closed, 19 December 2026

## Outcome

One working thread, run partly in the cloud and partly on the bench PC with camera WILD-RKDD,
between the Expo SDK 55 upgrade and the December 2026 field trial. It left:

- **Expo SDK 55 bench-tested** on a real camera before release. Android passed. iOS did not
  build at all from `dev` for two days without anyone seeing it, because CI builds iOS only
  weekly; fixed in [#712](https://github.com/wildlifeai/ww-mobile-app/pull/712), which also added
  the trap to the agent skill and the release step to the
  [publishing guide](../../resources/publishing_guide.md#release-process).
- **A lost camera now heals in the same sync** as its deployment
  ([#702](https://github.com/wildlifeai/ww-mobile-app/issues/702),
  [#707](https://github.com/wildlifeai/ww-mobile-app/pull/707)). How it behaves is in
  [03-DATA-AND-SYNC.md](../../onboarding/03-DATA-AND-SYNC.md).
- **Test Motion Detection is faster and ends reliably**
  ([#704](https://github.com/wildlifeai/ww-mobile-app/issues/704),
  [#705](https://github.com/wildlifeai/ww-mobile-app/issues/705),
  [#706](https://github.com/wildlifeai/ww-mobile-app/issues/706), landed in
  [#708](https://github.com/wildlifeai/ww-mobile-app/pull/708)).
- **The day/night firmware was bench-tested** on Seeed
  [PR 323](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/pull/323) (merged) and
  [PR 325](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/pull/325) (closed; the
  work continues in Seeed
  [issue 326](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/326)). The
  evidence is in comments on both PRs.
- **The leaked Android release key is retired.** EAS signs with a new upload key, Google holds a
  new app signing key, and the old key is kept registered only for Android 12 and older. How
  signing works now is in [Expo-EAS-Guide](../../resources/Expo-EAS-Guide.md#android-keystores).
- Builds for the field trial: 0.0.76 on Play internal testing (first release signed with the new
  upload key), and 0.0.77 `preview` builds for Android and iOS on the dev database.

## What was found

### Sync: a deployment refused because the server lost its camera

Cloud dev is reset whenever a ww-backend merge touches its schema or seed, which deletes the
`devices` rows. A deployment pushed afterwards was refused with a foreign-key error (23503), and
the old self-heal queued the camera's record for the *next* sync, so the deployment sat unsynced
for a whole sync interval. #707 sends the queued camera record in the same push and retries the
deployments once. Three tests cover it: same sync, camera record also refused, retried once only.

### Motion test: where the time goes

Timed on the bench with the phone's clock corrected (it ran 1.7 s ahead of the PC): about 6.7 s
from the tap to the first motion grid, about 26.6 s from the tap to the result. Bluetooth was not
the main cost, which an earlier reply in the thread wrongly said. The time is the camera's own
setup sleep and its photo burst. The website shows motion faster because it only streams the
grid and never saves photos; the app's test asks the camera to capture. Doing the same needs a
firmware change (a grid-only stream), which is why part of #706 belongs in the Seeed repository.

Found along the way and fixed in #708:

- The test could finish on a capture that was not its own. It now ends only on its own
  `Captured N`, and resends once if the camera reports a shorter capture.
- A capture dropped during the camera's own burst (`IMAGE task unhandled event 'Image Event
  Start Capture'`) is now recognised and resent after the camera sleeps.
- A Bluetooth drop mid-test left op18 at 8 (skip file creation), so the camera stopped saving
  photos (#705). op18 is now owed like op8 and op11, and paid back by the next motion test,
  device check or deployment.
- Run Again could start before the clean-up finished; the result now shows when it was tested.

### Day/night firmware (Seeed PR 323 and PR 325)

- PR 323 passed on WILD-RKDD.
- PR 325's first round passed with one finding: a stale op25 reading switched the camera on the
  first reading after wake. The fix passed.
- The closet test on PR 325 passed the full cycle: two DARK readings switched to the HM0360,
  IR-armed photos on a hand wave, a single BRIGHT blip ignored, two BRIGHT readings switched back
  to the colour sensor. With op24 at 0 there are no timer wakes, so it switches only on motion
  captures, as designed. The closet only just read as dark (63 to 65 against a cut-off of 65),
  so real dusk may switch late or flip once before settling; the weekend outdoor test checks this.
- A hand-flashed image blocks later OTA updates, so the bench camera was rolled back to the dev
  CI images afterwards, with both slots labelled and its settings restored.

### Signing key

The single key that both signed Play installs and uploaded them (alias `wildlifeProd`) had been
printed into public Actions logs by failed CI builds (fixed earlier in
[#694](https://github.com/wildlifeai/ww-mobile-app/pull/694)). Play's app signing key was
upgraded, the upload key reset to a new one (`wildlifeUpload`), and new Android OAuth clients and
Maps SHA-1s added. One correction during the work: the old SHA-1 was first listed as safe to
remove from the Maps key and the old OAuth client. It is not, because Play keeps updating phones
on Android 12 and older with the previous app signing key. Only the old keystore could go from
EAS, and the EAS credentials were checked against Play Console on 18 December.

### iOS builds from `dev` were broken

The SDK 55 upgrade moved `react-native-maps` from 1.20 to 1.27, which no longer ships the
`react-native-google-maps` pod that `ios.config.googleMapsApiKey` asks for, so CocoaPods stopped
every iOS build. Found only because an iOS `preview` build was needed for the field trial. #712
switched to the library's own config plugin; the map was checked on an iPhone before merging.

## Open items

- [#714](https://github.com/wildlifeai/ww-mobile-app/issues/714), the in-range `npm audit` fixes.
- [#715](https://github.com/wildlifeai/ww-mobile-app/issues/715), the motion test clean-up's
  misleading "put back" log line.
- Seeed [issue 327](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/327),
  apply op11 at once: the firmware half of a faster motion test (#706).
- [#713](https://github.com/wildlifeai/ww-mobile-app/issues/713), an iPhone deployment that never
  reached the server.
- [#688](https://github.com/wildlifeai/ww-mobile-app/issues/688), Focus Test from the Engineer
  Console; not reproduced on current firmware, waiting on the reporter.
- Seeed [issue 326](https://github.com/wildlifeai/Seeed_Grove_Vision_AI_Module_V2/issues/326),
  the day/night switching, and its outdoor check at real dusk and dawn.
