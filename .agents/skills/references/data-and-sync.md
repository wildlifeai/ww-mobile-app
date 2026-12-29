# Data and sync

#### File: .agents/skills/references/data-and-sync.md
#### Author: Claude, with Victor Anton
#### 19 September 2026

Local database, the outbox, and the rules that keep offline behaviour honest. The guided
version for humans is
[03-DATA-AND-SYNC.md](../../../documentation/onboarding/03-DATA-AND-SYNC.md).

## Rules

- **Redux holds no domain data.** Projects, deployments and devices live in WatermelonDB and
  reach the UI through `withObservables`. Redux is session and UI state only.
- **The RLS blindspot.** A local query only ever sees what the current user was allowed to
  sync. Never compute a cross-user aggregate, such as member counts or global lists, from a
  local query. Fetch it from the cloud and degrade gracefully offline. The project member list
  is the one sanctioned cache: `fetchMembersFromCloud` writes each `get_project_members` answer
  into the local `users` and `user_roles` tables, other people's rows only, and removes roles
  the server no longer lists (#307). The sync never brings those rows, since `user_roles` is
  own-row-only and `public.users` gives out no one else's profile, so do not "fix" them from
  the sync.
- **A project made on the phone makes its creator its admin on the phone too.** On the server
  the `on_project_created` trigger grants `project_admin`; offline nothing did, so every role
  check treated the creator as a stranger to their own project until a sync.
  `ProjectService.createProject` now writes that role row in the same batch as the project. It
  is never queued (the server makes its own, and `user_roles` writes from the app are refused
  by RLS), and `syncUserRoles` later updates it in place, because it matches a role by id and
  then by role and scope. Keep that matching, or the pull will duplicate the row.
- **The role pull reads all of this account's live roles on every sync (#375).** The select
  policy hides soft-deleted rows, so a role taken away, or the lower of two roles in one scope
  that ww-backend #248 soft-deleted, never shows in `updated_at > watermark`; it only shows as
  absence. So `syncUserRoles` has no watermark: it matches each server row by id, then by role
  plus scope, with a system role's NULL scope matching NULL, and removes this account's other
  local roles. The old lookup asked for `scope_id = ''` and left out the role, so every full
  pull added a copy of a system role and two roles in one scope shared a row. It keeps the
  creator's role while the project's `CREATE` is queued, keeps everything when the server lists
  no roles, and never touches another account's rows (the member cache, an earlier sign-in).
- **Server-only actions say so offline, they are not queued.** Invitations are made by
  `send_project_invitation`, so the Invite card tells the user it needs a connection instead of
  calling. Role changes and removals are the same (#335): `UserRoleService` asks
  `isKnownOffline()` before `update_project_member_role` or `remove_project_member` and sends
  nothing offline. Google sign-in too (#350): `signInWithGoogle` asks before it opens Google's
  sheet. The Members screen offline shows what the phone has (you, plus the member
  cache) and raises no Alert: the offline banner is the one offline signal. Screens that read
  `user.profile` must allow it to be undefined, since it comes from the cloud.
- **Never write `user_roles` from the app** (#335). RLS refused the insert and the update, and
  turned an unauthorised delete into "0 rows" with no error, which the app reported as a
  removal while the person kept full access. ww-backend #219 has since revoked every write
  grant on the table from `authenticated`. Members are added by invitation and changed or
  removed through the RPCs, and a reply that is not `{ success: true }` is not a change.
- **Never look an account up by email.** Invite through `send_project_invitation`
  (`InvitationService.sendInvitation`), lower-casing the address, and show the same message
  whatever the address. A `public.users` lookup tells the caller whether an account exists
  (#308), and cannot invite someone who has not signed up.
- Writes go to WatermelonDB first and the outbox syncs them. Never block the UI on network.
- **Security lives at the sync boundary, not on the client.** Role checks in the app are user
  experience; Supabase row level security is the enforcement. Never treat a local query as
  authoritative for data belonging to other users.
- **Reference sync must pull both `validated` and `deployed` models.** The backend contract, in
  ww-backend's `MOBILE_INTEGRATION_GUIDE.md`, is `status IN ('validated','deployed')`, and
  `deployed` means in use on a device, the opposite of stale. `ReferenceDataService` pulled
  `validated` alone until #290, so a project pointing at a `deployed` model started monitoring
  with no model and only the Himax console said so. Two halves keep it closed: the pull asks for
  both, and `syncAiModel` refuses a project model it cannot resolve, before the deployment is
  created or anything is written to the device.
- **`ai_models` also holds server models** (SpeciesNet, BioCLIP, DINOv3, Gemini), `deployed` with a
  `cloud://` path and no family, so no camera can load one. Keep syncing them, because a project
  may hold one and its name must show, but build every model picker with `cameraModelOptions`.
- **Offline, the user stays signed in until the server says no** (#310). The app opens from
  the session auth-js keeps on disk, and a missing session with that one still stored means the
  refresh could not get through: auth-js removes it only on a real rejection. Never read "no
  session" from `getSession()` as signed out, and never ask auth-js who the user is for a local
  read (`getStoredUserId()` instead): offline with an expired token it spends about 26 s
  retrying the refresh and then answers null. Supabase calls never carry an expired token, and
  the sync checks the user with the server before it uploads, so nothing writes offline.
- **Organisations come from the local tables first, then the cloud** (#332).
  `organisationMembership.ts` builds them from `user_roles` and `organisations`; the cloud answer
  replaces them, and an empty cloud answer is the server's truth. `organisations` is filled only
  by that cloud answer, nothing else writes it. The current organisation is remembered per user
  and reopened while the roles allow it.
- **Work queued offline uploads on reconnect.** The trigger is `connectivityWatch.ts` and
  `reconnectSync.ts`, wired in `AppSetupProvider`: 3 s of connection, a valid session, one sync.
  Online or offline is read from NetInfo through `connectivityWatch.ts`; Redux does not hold it.
- **A sync asked for while one runs is not dropped** (8 October 2026). `sync()` used to return
  and forget it, and the running sync had read the outbox before the change was queued, so a
  deployment started then waited for the next trigger. It now sets `syncAgain` and the running
  sync runs once more as it ends; `resetSyncState` does the same for a sync turned away at
  start-up by the in-progress flag of a killed run. A write the website needs while the app is
  open calls `requestSync()` (fire and forget, never throws, nothing offline), as
  `DeploymentService` does on start and end. The full list of triggers is in
  [03-DATA-AND-SYNC.md](../../../documentation/onboarding/03-DATA-AND-SYNC.md#when-the-outbox-is-pushed).
- **Offline is not an error.** The "Offline Mode" banner, rendered once by `OfflineAwareRoot`, is
  the only sign. Cloud calls that fail for network reasons log with `logCloudFailure`, not
  `logError`, and skip themselves when NetInfo reports no connection. supabase-js prints its own
  failures with `console.error`; `installNetworkErrorFilter` in `index.js` sends those to
  `console.log`.
- **Rows sync, files do not.** A model's `.TFL` and labels and a firmware image live in the
  phone's file caches (`aimodels/`, `firmware/`), filled after each sync by
  `OfflinePrefetchService` so a deployment or an update needs no signal (#333). Offline,
  `syncAiModel` stops a deployment whose model is on neither the camera nor the card and not
  in the cache, before anything is written. Ask "is it here" with
  `AiModelService.isDownloaded` or `FirmwareService.isFirmwareDownloaded`, the same checks the
  downloads make, and hold `FirmwareService.holdCache()` or `AiModelService.holdCache()` for
  the whole of anything that reads an image or a model file: since #345 each pass also
  removes what
  [Settings, Offline does not keep](../../../documentation/onboarding/03-DATA-AND-SYNC.md#what-the-phone-keeps-settings-offline),
  offline too, and a hold is the only thing that stops it. `syncAiModel` holds the model cache
  for its whole run. The two triggers, in
  `SupabaseSyncService.sync` once the pull is in and at the end of
  `ReferenceDataService.syncReferenceData`, are lazy `require`s: Jest here rejects a dynamic
  `import()` (no VM modules flag), so a trigger written that way type-checks and never runs
  under test. The site photo upload's did exactly that until #449.
- **A site photo is uploaded, then its local file goes**, or since #345 moves to
  `offline-photos/` as the copy `getDisplayUrl` shows offline, when its project is kept in
  Settings, Offline. The pre-download removes copies no longer kept; a photo not yet uploaded
  is never in that directory, so no switch can delete one. `DeploymentPhotoService` swaps each
  local path on the deployment for its bucket path after the upload, and runs one pass per
  deployment at a time, merged against the record at write time. A pull no longer puts the
  older row back over a record whose change is still in the outbox (#349), and a local path
  whose file is gone is still looked up in the bucket before it is dropped (#347). Each sync
  retries them, and the pre-download runs, after the pull and before the push error is thrown
  (#449): thrown first, one refused change stopped both on every sync.
  Only an account that may change the deployment uploads its photos (`mayChangeDeployment`,
  #467): storage lets any member upload, but the path swap is a deployment UPDATE, and refused
  it left the photo in the bucket with nothing pointing at it and the local file gone.
- **A camera has one id, the server's (#451), and one key, its Bluetooth address (#685).**
  `devices.bluetooth_id` is unique on the server and the devices insert is `ON CONFLICT (id)`
  only, so a second local id for one camera fails `23505`. `bluetooth_id` is the camera's
  address on every row, never an iPhone's own peripheral id: an iPhone works the address out
  from the DevEUI (`utils/cameraAddress.ts`) and keeps its own id in `cameraPeripheralMap.ts`.
  Never look a camera's row up by an iPhone's `peripheral.id`; use `findLocalCamera` or
  `resolveCamera` (`cameraRegistration.ts`), which asks the phone, then the server
  (`DeviceService.adoptFromServer`, by address or DevEUI). The scanner and the Dev
  Deployment Test both register through it; the Engineer Console's connect registers nothing,
  so a flow opened from the console must do it before it writes a deployment (#480). The push
  settles a `23505` on `bluetooth_id`
  (`settleTakenBluetoothId`) and a `42501` on a device the server already shows
  (`settleDeviceAlreadyOnServer`); the cases are in
  [03-DATA-AND-SYNC.md](../../../documentation/onboarding/03-DATA-AND-SYNC.md#a-camera-the-server-already-has).
  Do not queue a device `CREATE` with a deployment again: the one `createDeployment` queued
  from 5 September 2026 was refused `42501` for any camera of another organisation, and showed
  in Settings as a refused "New camera" once per deployment. A device whose `CREATE` is truly
  missing is healed by the `23503` path in the same push (#294, #702): its `CREATE` is
  queued, sent at once, and the deployments retried once, with no heal on that retry.
- **A refused table must not stop the others (#287).** `uploadOutbox` pushes each table in
  that order but never breaks the chain: a refused multi-record call is retried record by
  record, and only a deployment whose parent the server does not have waits. Every
  deployment's project is looked up, not only one that failed in this sync (#330); a device
  only when its own change failed here. Keep it that way. The old `break` also left every later
  table in `syncing`, which nothing re-read, so those changes were stranded for good; `syncing`
  at the start of a push now means "cut short" and is resumed. A push error no longer skips the
  pull.
- **A change the server refuses for good is kept, never sent again (#449).** ww-backend keeps
  failing the whole call on a refused insert (#319, not planned), so the classification
  happens where a call carries one record: the record-by-record retry, or a table with one
  record to send. There, `42501` (RLS or a trigger) and `23P01` (a second open deployment on
  one camera, ww-backend #324) mark that record's operations `refused`, with the SQLSTATE and
  message in `error_message`. So does `not_applied` on an `UPDATE` or `DELETE`, unless the
  same call carried that record's `CREATE`: the reply names rows, so the entry may be the
  CREATE's, and the change goes again alone. Everything else stays `failed` and is retried
  every sync: no code (network, gateway), any other code (`23503`, a timeout, `PGRST303`), and
  `42501` with HTTP 401, which is PostgREST's answer to a call with no signed-in user. A device
  `CREATE` refused `23505` follows the camera rule above. Where the code asks "is there work
  not yet uploaded" (the project reconcile, server deletions, the creator's role), `refused`
  counts, so nothing is destroyed; it holds no pull back. Settings
  shows the count under Data (`RefusedChangesItem`, from
  `OutboxService.observeRefusedOperations`), and a tap names each record and gives one plain
  sentence per code (`refusedChanges.ts`, #461): a new code refused for good needs its sentence
  there, or it reads as the fallback. Nothing re-queues a
  refused operation, except that a later project or deployment deletion may turn it
  `orphaned`.
- **Incremental pulls never see a row disappear (#330).** A project deleted on the website,
  wiped by a Dev reset or taken away by removing the account from it never appears in
  `updated_at > watermark`, so `reconcileProjects`, run after a `syncProjects` that completed,
  compares the phone with the full list of project ids the server gives this account. A
  project missing there, with no `CREATE` queued, in flight or refused, loses its row, its synced
  deployments and its roles. Anything not uploaded stays: a deployment with an unsynced change
  or a local photo keeps its row, and this account's queued operations become `orphaned`,
  never retried, with the project named in `error_message` (`OutboxService.getOrphanedOperations`,
  `getStatistics().orphaned`). Another account's held operations are not touched. It does
  nothing on a failed read, on a list shorter than its own count, or when it would remove every
  project on the phone. Orphaned operations go back to `pending` if the project reappears, and a
  server project the phone lacks clears the project and deployment watermarks for a full
  pull. There is still no screen for orphaned work.
- **A project edit sends only the fields it changed (#330).** The edit form passes every field,
  and a full record from a stale phone overwrote newer website values (Sinbad's model and GPS,
  29 September). `ProjectService.updateProject` diffs the record before and after and queues
  only the changed columns; `push_changes` keeps any column the payload leaves out. Deployment
  updates do the same since #411, through `prepareDeploymentUpdate`: ending a deployment or
  swapping in a photo path used to put a stale phone's location back over a website edit. Two
  updates send columns they did not change, both in
  [cross-repo-contracts.md](cross-repo-contracts.md): a location correction sends the point
  whole with `location_changed_at` (#601), and a device update carries the stored name, because
  `push_changes` writes a device's `name` every time and the column is NOT NULL (#620). A
  `CREATE` is still the whole record. The outbox never merges two changes to one row: each goes
  up as its own row, oldest first.
- **A deployment is open while it is started and has no end (#681).** Ask
  `isOpenDeployment` or `openDeploymentClauses`, and `endedDeploymentClauses` for the last
  session, all in `deploymentStatus.ts`; never `deployment_status_id` alone. Deployments ended
  between January and May 2026 kept the started status, and the server's constraint counts
  only the end. An end at or before 1 s after the epoch is no end. The module is separate from
  `DeploymentService` so a test that mocks the service still gets the real rule.
- **A deployment or device the server deletes or takes away leaves the phone (#411)**, from the
  `deleted` lists of `pull_changes` (`applyServerDeletions`), unless it holds work not yet
  uploaded: then it stays, marked `GONE_FROM_SERVER`, and nothing more is uploaded for it. A
  deployment whose device is not on the phone fetches it by id (`pullMissingDevices`). The
  rules are in [03-DATA-AND-SYNC.md](../../../documentation/onboarding/03-DATA-AND-SYNC.md#pull).
- **`push_changes` returns `conflicts` as an array of `{id, reason: 'not_applied'}`**, not a
  count. For an `UPDATE` or `DELETE` it means the change did not land (row missing, or RLS
  said no) and the operation is `refused` (#449); for a `CREATE` it means the row already
  exists, and it is marked `synced`. Never change that last part.
  Until #287 the app read `data.conflicts > 0` and `conflict_details`, neither of which exists,
  and marked refused updates `synced`.
- **One phone, several accounts (#267).** Pull watermarks are one set per phone, owned by
  `LAST_SYNC_USER_ID`, and are cleared when another account syncs so its first pull is a full
  one. The outbox is one queue: an operation whose `user_id` is another account is held, not
  pushed under this session, except a device `CREATE`. Nothing local is deleted on sign-out,
  so the previous account's rows stay on the phone; whether to clear them, and whether the next
  account may upload the previous one's held work, are open product questions.

## Schema version, only moves on a real change

`scripts/generate-watermelon-schema.js` compares the generated table definitions against the
existing file, with line endings normalised and the version line ignored, and **only increments
`version:` when the tables actually differ**. An unchanged schema is not rewritten, so
`npm run android` leaves no diff.

Until August 2026 it incremented on *every* run, making the number a build counter. It reached
402 without 402 schema changes. Hence two habits: docs point at `schema.ts` rather than quoting
a number, and any version below about 402 in an older document means nothing.

- **There are no migrations, so any version change resets the local database.** The adapter
  in `src/database/index.ts` configures none on purpose: the database is a sync cache, and
  after the reset the next sync pulls everything again, new columns included, because
  `SupabaseSyncService.resetSyncState` finds `last_pull_timestamp` gone from the database and
  clears every sync state cached in AsyncStorage. An incremental pull would not: a backend
  column added with a default does not move `updated_at`, so existing rows would keep
  WatermelonDB's 0 until something else changed them. The cost is the outbox, lost with the
  rest, so sync before installing a build that bumps it. Schema 403 to 404 (#317) and 404 to
  405 (#342), both on 1 October 2026, were two.
- **Never hand-edit the version downwards, or reuse a number.** A device whose database
  already carries that number is not reset and keeps the old table shape. If you want to
  discard a bump, make sure no device has already run that build.
- Line endings matter here: git restores `schema.ts` as CRLF on Windows while the generator
  emits LF, so any comparison against it must normalise first.

## The schema is generated, not written

`src/database/schema.ts` comes from `npm run schema:generate`, and schema changes originate in
`wildlifeai/ww-backend`. `src/types/database.types.ts` comes from `types:cloud-dev`. Neither
is hand-edited.

**A model `@date` needs a `number` column.** `@date` writes epoch milliseconds, and WatermelonDB
fits each value to its column's type, so on a `string` column it keeps null (`''` when
required) and reads back null, with no error. Supabase types every timestamp as a string, so
the generator turns each one the models read with `@date` into a number by name, and the
validator lists the same columns; both lists are in
[scripts/README.md](../../../scripts/README.md#validate-watermelon-schemajs), "Timestamps".
Until schema 407 every role on every phone lost `granted_at` and `expires_at` this way (#425).
`src/database/__tests__/dateColumns.test.ts` fails on a `@date` over a non-number column. The
fake database in `tests/setup/helpers/fakeDatabase.ts` keeps whatever it is given, so a test of
what the phone stores needs the real one: `src/services/__tests__/storedDates.test.ts` runs
WatermelonDB on LokiJS with the generated schema.
