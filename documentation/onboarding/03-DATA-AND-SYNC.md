# Data & Sync — Offline-First Architecture

The heart of Wildlife Watcher — understanding offline-first design patterns, WatermelonDB, Supabase sync, and the security model.

## Core Philosophy

**"The network is a lie"** — this app must function perfectly in remote wilderness areas with zero connectivity for days or weeks.

| Traditional App | Offline-First (Our App) |
|-----------------|-------------------------|
| API call → Update UI | Save locally → Update UI → Queue sync |
| Network errors = app broken | Network errors = invisible to user |
| Data loss risk when offline | Data integrity guaranteed |
| Optimistic UI as feature | Optimistic UI as default |

## Architecture Overview

```
┌─────────────────────────────────────────────┐
│  Mobile App (Offline-First)                 │
│                                             │
│  ┌───────────────────────────────┐          │
│  │  React Native UI              │          │
│  │  (withObservables)            │          │
│  └───────────────────────────────┘          │
│             ↓ ↑                              │
│  ┌───────────────────────────────┐          │
│  │  WatermelonDB (Local SQLite)  │          │
│  │  - Source of truth for UI     │          │
│  │  - Reactive observables       │          │
│  │  - No security enforcement    │          │
│  └───────────────────────────────┘          │
│             ↓                                │
│  ┌───────────────────────────────┐          │
│  │  SupabaseSyncService          │  ◄── Sync Boundary
│  │  - JWT authentication         │          │
│  │  - Bi-directional sync        │          │
│  └───────────────────────────────┘          │
└─────────────────────────────────────────────┘
                 ↓ HTTPS + JWT
┌─────────────────────────────────────────────┐
│  Supabase (Server-Side)                     │
│  - PostgreSQL database                      │
│  - RLS policies (security)                  │
│  - Constraints (validation)                 │
│  - Source of truth for data                 │
└─────────────────────────────────────────────┘
```

---

## WatermelonDB Schema

**Location:** [`src/database/schema.ts`](../../src/database/schema.ts) — auto-generated. The `version:` field and the `tableSchema` entries in that file are authoritative; this doc deliberately does not restate them.

### Key Tables

**projects** — project data:
```typescript
tableSchema({
  name: 'projects',
  columns: [
    { name: 'name', type: 'string' },
    { name: 'description', type: 'string', isOptional: true },
    { name: 'organisation_id', type: 'string', isIndexed: true },
    { name: 'is_active', type: 'boolean' },
    { name: 'created_by', type: 'string' },
    { name: 'modified_by', type: 'string' },
    { name: 'created_at', type: 'number' },   // Unix timestamp
    { name: 'updated_at', type: 'number' },
    { name: 'deleted_at', type: 'number' },
    { name: '_version', type: 'number' },      // Sync tracking
    { name: '_custom_sync_status', type: 'string', isOptional: true },
  ]
})
```

**user_roles** — permissions (replaces legacy `project_members`):
```typescript
tableSchema({
  name: 'user_roles',
  columns: [
    { name: 'user_id', type: 'string', isIndexed: true },
    { name: 'role', type: 'string' },        // 'ww_admin', 'organisation_manager', 'organisation_member', 'project_admin', 'project_member', 'project_viewer'
    { name: 'scope_type', type: 'string' },  // 'system', 'organisation', 'project'
    { name: 'scope_id', type: 'string', isOptional: true, isIndexed: true },
    { name: 'granted_by', type: 'string' },
    { name: 'is_active', type: 'boolean' },
    // ... timestamps
  ]
})
```

Which projects and deployments a user sees on the phone follows the backend's role
rules, in `services/roleAccess.ts` (#351): `ww_admin` is system scope and sees everything, an
`organisation_manager` sees every project of its organisation, and project roles cover their
own project only. Sync already sends only what the account may read; the local rule keeps
another account's unsynced rows out of view on a shared phone. Cameras are not filtered: every
account reads every camera ([the
contract](../../.agents/skills/references/cross-repo-contracts.md)).

What a user may do with a deployment follows the backend too, in the same file (#450), from
ww-backend's `yyy_policies/52_deployments.sql` and `has_project_role`:

| | `project_admin` | `project_member` | `project_viewer` | `organisation_manager` only | `ww_admin` |
|---|:-:|:-:|:-:|:-:|:-:|
| Start one in the project | yes | yes | no | no | yes |
| End or change one | any | only one they started | no | no | any |
| Correct its location (`62_set_deployment_location.sql`, #601) | any | any | no | no | any |
| Change the project's settings (`50_projects.sql`) | yes | no | no | no | yes |

A role past its `expires_at` counts for nothing. Start Monitoring, Stop Monitoring and the Dev
Deployment Test ask before anything is written to the camera, through `deploymentAccess.ts`,
which reads only this account's rows (the member cache keeps other people's in the same table)
and words the refusal: why, and who can. It answers from the phone, so offline as well. With
no roles on the phone at all the answer is no, since the server would refuse the change
anyway: a start would leave the camera recording under a deployment id the server never gets,
and an end would show the deployment ended on the phone while it runs on the server. Row
level security is still the enforcement; the check is there so the operator is told first.

A project created on the phone also gets a local `project_admin` row for its creator, written
by `ProjectService.createProject` in the same batch as the project. It mirrors ww-backend's
`on_project_created` trigger, so the creator is the project's admin offline as well. It is
never queued for upload; when the server's own row arrives, `syncUserRoles` updates the local
row in place, since it matches a role by id and then by role and scope.

The sync only ever brings the signed-in user's own `user_roles` rows, because the table's
select policy is own-row-only, and `public.users` gives no one else's profile. Other members of
a project reach `user_roles` and `users` one way: `fetchMembersFromCloud` writes each
`get_project_members` answer there, so the member list, and the member counts on the project
cards, work offline for any project whose members were seen online (#307). The cache is only as
fresh as that last view. Offline, the Members screen shows what the phone has, at least the
current user, and raises no Alert; the offline banner is the one offline signal. Invitations
are made on the server, so offline the Invite card says it needs a connection and sends
nothing, and nothing is queued. An admin cancels a pending invitation from the same screen
(`cancel_project_invitation`, #364), which is server-only in the same way.

Changing a member's role and removing a member are server actions too (#335).
`UserRoleService` calls `update_project_member_role` and `remove_project_member`, which check
that the caller is a project admin and is the signed-in user, and refuse the last admin's
removal or demotion. The app never writes `user_roles`: RLS refused the insert and the update,
and turned an unauthorised delete into "0 rows", which the app once reported as a removal, and
ww-backend #219 has since revoked the table's write grants from `authenticated`. A refusal is
shown with its reason, a success reloads the list from `get_project_members`, and offline both
say they need a connection and send nothing.

**sync_outbox** — queued offline operations:
```typescript
tableSchema({
  name: 'sync_outbox',
  columns: [
    { name: 'operation_id', type: 'string', isIndexed: true },
    { name: 'table_name', type: 'string' },
    { name: 'record_id', type: 'string' },
    { name: 'operation_type', type: 'string' },  // CREATE, UPDATE, DELETE
    { name: 'payload', type: 'string' },          // JSON
    { name: 'status', type: 'string', isIndexed: true },  // pending, syncing, synced, failed, refused, orphaned
    { name: 'retry_count', type: 'number' },
    { name: 'error_message', type: 'string', isOptional: true },
    { name: 'created_at', type: 'number' },
  ]
})
```

For the complete table list, read [`src/database/schema.ts`](../../src/database/schema.ts) directly.

---

## Security & Data Integrity

### The 3-Layer Security Model

**Critical Concept:** Security is enforced at the **sync boundary**, not in the local database.

```
Layer 1: WatermelonDB (Local)
├─ ❌ No RLS policies
├─ ❌ No constraints
├─ ❌ No authorization checks
└─ ✅ Fast, optimistic storage for UI

Layer 2: SupabaseSyncService (Sync Boundary)
├─ ✅ JWT authentication
├─ ⚠️ Client-side filtering (efficiency, not security)
└─ ✅ Sync error handling

Layer 3: Supabase/PostgreSQL (Server)
├─ ✅ RLS policies (authorization)
├─ ✅ Constraints (validation)
└─ ✅ Source of truth
```

### How RLS Works in Practice

**Row Level Security (RLS)** policies on Supabase automatically filter data based on the authenticated user's permissions.

```sql
-- Server-side (Supabase PostgreSQL)
CREATE POLICY "projects_org_isolation" 
ON projects FOR ALL 
TO authenticated
USING (
    organisation_id IN (
        SELECT organisation_id 
        FROM user_roles
        WHERE user_id = auth.uid()
        AND scope_type IN ('system', 'organisation')
        AND is_active = true
    )
);
```

**What happens during sync:**

1. **Local write** (offline): User creates project → ✅ Always succeeds locally
2. **Sync attempt**: App sends to Supabase with JWT token
3. **RLS enforcement**: PostgreSQL checks if user has access
4. **Result**: ✅ Allowed → synced | ❌ Denied → stays local, kept as `refused` with the reason ([Retry Logic](#retry-logic))

### Offline Security Example

```typescript
// Step 1: Local write (NO security check — by design)
await database.write(async () => {
    await projects.create(p => {
        p.name = "My Project"
        p.organisation_id = "other-org-id"  // ← User doesn't belong to this org!
    })
})
// ✅ Succeeds locally — UI updates immediately

// Step 2: Sync to server (RLS ENFORCES)
// ❌ RLS blocks: "new row violates row-level security policy"
// The operation is kept as refused, never sent again; Settings shows it
```

### Security Best Practices

```typescript
// ❌ BAD: Client-side security
if (user.role === 'admin') {
    await deleteProject()  // Attacker can bypass this
}

// ✅ GOOD: Client-side UX only
if (user.role === 'admin') {
    showAdminUI()  // Better UX — server still enforces via RLS
}
```

---

## SupabaseSyncService

**Location:** `src/services/SupabaseSyncService.ts`

### Core Sync Logic

```typescript
async sync(): Promise<void> {
  if (this.isSyncing) {
    this.syncAgain = true             // one more when this one ends
    return
  }
  this.isSyncing = true

  try {
    await this.uploadOutbox()         // Push local changes
    await this.pullRemoteChanges()    // Pull reference data
    await this.syncUserRoles(userId)  // Pull roles, all of them
    await this.syncDevices()          // Pull devices
    // ... more entity syncs

    await SyncStateService.set(SYNC_STATE_KEYS.LAST_SYNCED_AT, Date.now().toString())
  } catch (error) {
    await SyncStateService.set(SYNC_STATE_KEYS.LAST_SYNC_ERROR, error.message)
  } finally {
    this.isSyncing = false
    this.syncAgainIfAsked()
  }
}
```

Sync tracks per-entity status via `syncSlice` in Redux. The sync methods are in
[SupabaseSyncService.ts](../../src/services/SupabaseSyncService.ts).

### When the outbox is pushed

Nothing pushes on a timer. A sync runs when:

- the app starts with a signed-in user, or someone signs in (`AppSetupProvider`);
- the connection comes back and stays for 3 s (`connectivityWatch.ts`, `reconnectSync.ts`);
- a deployment is started or ended on the phone, at once: `DeploymentService.createDeployment`
  and `endDeployment` call `SupabaseSyncService.requestSync()`, so Start Monitoring, the Dev
  Deployment Test, End Deployment and Stop Monitoring all send it while the app is open;
- 2 s after a project is made or edited, a site photo is uploaded, or a realtime change arrives
  from the server (`debouncedSync()`);
- the Projects list is pulled to refresh, the organisation is switched, or an invitation is
  accepted.

A sync asked for while one is running is not dropped (8 October 2026). The running one read the
outbox before the new change was queued, so it syncs once more when it ends: one more, however
many asked. Before, a deployment started during a sync waited for the next trigger while its
camera stamped photos with an id the website did not have. A sync turned away by the in-progress
flag a killed run left behind runs once `resetSyncState` clears the flag at start-up. Offline, a
request does nothing, and the reconnect sync uploads the change.

A push that does not complete no longer skips the pull (#287). The pulls run, the initial sync
is marked complete, the pending site photos are uploaded and the [offline
pre-download](#files-for-the-field) is asked for (#449), and only then is the push error thrown,
so one refused change cannot stop the phone seeing anything new from the cloud, nor stop every
deployment's site photos and the files a field visit needs. The error still lands in
`LAST_SYNC_ERROR`.

A deployment's site photos are uploaded only by an account that may change the deployment
([the rule](#key-tables), #467): after the upload the app swaps the local path for the bucket
path on the record, and the server refuses that update from anyone else. The photos stay on
the phone for an account that may, such as their creator signing in again.

### Push (Outbox Upload)

```typescript
private async uploadOutbox() {
  const pendingOps = await database
    .get<SyncOutbox>('sync_outbox')
    .query(Q.where('status', 'pending'))
    .fetch()

  if (pendingOps.length === 0) return

  // Group by table and operation type, then push via RPC
  const client = getSupabaseClient();
  const { data, error } = await client.rpc('push_changes', { changes })
  // Mark operations as synced or failed
}
```

The outbox is uploaded in a fixed foreign-key order, `projects`, then `devices`, then
`deployments`, so a parent row always lands before the child that references it. A camera's
device row is queued once, when the scanner or a Dev Deployment Test first registers it
(`resolveCamera`, then `DeviceService.createDevice`), and not at all when it takes the server's
row instead ([A camera the server already has](#a-camera-the-server-already-has)). The one
device `UPDATE` fills a DevEUI the record lacks, read from the camera
([05-DEVICE-FLOWS.md](./05-DEVICE-FLOWS.md#a-camera-whose-record-has-no-deveui), #620).
`createDeployment` refuses a deployment without a camera or a project, which the server could
never take (#480). A deployment start queues no device `CREATE` (#451):
until then it queued one with every deployment, which the server refused with `42501` for a
camera of another organisation. A deployment whose device the server has never seen fails
`23503` (foreign key), and the self-healing path in `SupabaseSyncService` then queues the
device's `CREATE`, unless one is already pending, failed or refused (#294). That `CREATE` goes up
straight away in the same push, and the refused deployments are sent once more, so the sync
that starts a deployment on a camera the server lost (a re-seeded database) still ends clean
(#702). A second `23503` stands, with no second heal. A bare "touch" of the device to trigger UI reactivity records no outbox operation.

**When the server refuses part of a push (#287).** Each table is still one `push_changes` call,
but a refused table no longer stops the ones after it:

- `push_changes` applies a call all or nothing, so when the server refuses a call with more than
  one record, the table is retried one record at a time and the refusal stays with its own row.
- A deployment waits only when a lookup shows the server does not have its parent. Every
  deployment's project is looked up, since a project can vanish from the server on its own
  (#330); a device only when its own change failed in this sync. Every other deployment goes
  ahead. A waiting deployment goes back to `pending` with the reason in `error_message`.
- `push_changes` reports each row it did not write as `{id, reason: 'not_applied'}` in
  `conflicts`. For a `CREATE` that means the server already has the row, so it counts as saved.
  For an `UPDATE` or `DELETE` the change did not land (the row is missing, or row-level security
  would not let this account change it), so the operation is `refused` rather than marked
  `synced`. The one exception is a change sent in the same call as its record's `CREATE`: the
  reply names rows, not operations, so the entry may be the `CREATE`'s, and the change stays
  `failed` and goes again on its own.
- A call carrying one record, the record-by-record retry or a table with only one record to
  send, that the server refuses with `42501` (row-level security or a trigger) or `23P01` (the
  camera already has an open deployment on the server, ww-backend #324) leaves that record's
  operations `refused`, with the code and the server's message in `error_message` (#449).
  `42501` with HTTP 401 is the exception: PostgREST answers that way to a call made with no
  signed-in user, which the next sync may get through, so it stays `failed`. A device `CREATE`
  refused `23505` on its Bluetooth id is settled as in [A camera the server already
  has](#a-camera-the-server-already-has).
- Operations found in `syncing` at the start of a push were stranded by a sync that was cut
  short, and are pushed again.
- The error names each table and why, for example `Push incomplete. projects: 1 saved; devices:
  1 refused by the server (42501 new row violates row-level security policy for table
  "devices"); deployments: 1 saved, 1 waiting for their project or device to reach the server`.
  It lands in the app log and in `LAST_SYNC_ERROR`.

**Another account on the same phone (#267).** The outbox has one queue for the phone. An
operation recorded by a different account than the one syncing (its `user_id`) is held, not
pushed: pushing it would write it under this session with the audit fields rewritten to this
user. It goes out the next time its own account syncs on this phone. A device `CREATE` is the
exception, because it registers the camera rather than anyone's work, and this account may be
deploying that camera.

#### A camera the server already has

`devices.bluetooth_id` is unique on the server, and `push_changes` inserts a device `ON
CONFLICT (id)` only, so a second id for one camera fails the whole call with `23505` ([the
contract](../../.agents/skills/references/cross-repo-contracts.md)). The phone makes one when no
local device matches: a camera registered on another phone and not pulled yet, or one this phone
removed when a deployment moved it out of this account's reach (#411, #451). The scanner asks
the server first ([05-DEVICE-FLOWS.md](./05-DEVICE-FLOWS.md#a-camera-this-phone-has-not-met)),
but offline, slow or unable to read the camera, it registers a new one, and the push settles it.

A call carrying one device whose `CREATE` fails `23505` naming `bluetooth_id` asks the server
for the device with that Bluetooth id, then for the one with the `CREATE`'s DevEUI or the address
it names (`SupabaseSyncService.settleTakenBluetoothId`, #685):

- **This account may read it.** In one write, the phone takes the server's row under its id,
  moves every local deployment on the local id to it, rewrites `device_id` in every
  deployments change not yet uploaded that names the local id (pending, failed, in flight,
  refused or orphaned, each keeping its status), marks the local `CREATE` `synced` with `replaced: ...` in `error_message`, and
  removes the local device (`rehomeDevice.ts`, which the scanner also uses on an iPhone). The
  deployments go up with the server's id in the same push.
- **The server shows no such camera.** Every live camera is readable since ww-backend #346, so
  its row was deleted there and still holds the Bluetooth id. The `CREATE` is `refused`
  ([Retry Logic](#retry-logic)), and its deployments fail `23503` on every sync while that
  deleted row holds the id (#501).
- **The lookup fails.** The `CREATE` stays `failed`, and the next sync asks again.

A device `CREATE` refused `42501`, from a call carrying that one device, is the other case
(`SupabaseSyncService.settleDeviceAlreadyOnServer`). Postgres checks the INSERT policy before
`ON CONFLICT`. Since ww-backend #346 any signed-in account but the demo one may insert a camera,
so this is the demo account's case, and the copies phones still hold from deployment starts
before #451, when the INSERT needed the camera's organisation. When the server shows this account a device with that id, they are marked `synced` with
`already on the server: ...` in `error_message`. When it shows none, the refusal stands, and a
lookup that fails leaves them `failed`.

### Pull

```typescript
private async pullRemoteChanges() {
  const lastPulledAt = await SyncStateService.get(SYNC_STATE_KEYS.LAST_PULL_TIMESTAMP)
  const client = getSupabaseClient();
  const { data, error } = await client.rpc('pull_changes', {
    last_pulled_at: lastPulledAt || 0
  })
  // Apply changes to local database
  // RLS has already filtered to allowed data only
}
```

Every pull is incremental from a "last pulled at" watermark in `sync_state`, one per table, and
there is one set for the phone, not one per account. Roles are the exception, below. `LAST_SYNC_USER_ID` records whose they
are. When a different account syncs, `resetWatermarksOnUserChange` clears them so its first pull
is a full one (#267); before that, a second account only asked for rows changed after the first
account's last sync and never received its own older roles, so its Projects tab was empty. Rows
already on the phone are kept, and signing out also resets `syncSlice`, so the scanner waits for
the new account's own first sync.

**Roles are read whole on every sync (#375).** The server's select policy on `user_roles` hides
soft-deleted rows, so a role taken away, or the lower of two roles in one scope that ww-backend
#248 soft-deleted, never reaches an incremental pull: it only shows as absence. `syncUserRoles`
reads this account's live roles, a handful of rows, and makes the phone match:

- Each server role finds its local row by id, then by role and scope, where a system role's NULL
  scope matches NULL. A new row takes the server's id, and a row that has not changed is not
  written.
- This account's other local roles are removed: copies, and roles the server no longer has.
  The creator's role in a project whose `CREATE` is still queued stays, and nothing is removed
  when the server lists no roles at all.
- Other accounts' rows (the member cache, an earlier sign-in) are not touched.

Before #375 the lookup asked for `scope_id = ''` while the row stored NULL, and left out the
role, so each full pull added a copy of a system role, and two roles in one scope shared one
row. A phone that holds such copies loses them at its next sync.

**A record with a change still to push keeps its local copy (#349).** The project, device and
deployment pulls skip any row whose record has an outbox operation not yet on the server
(pending, failed or being sent), and log `Kept the local deployment ...`. The server's row is
older than that change; applying it once put a deployment's local photo path back over the
uploaded one, and the next upload dropped the photo (#347). The record is pulled again after the
push. A `refused` or `orphaned` change is never pushed, so it holds nothing back, and the
server's row is the one that stands.

**A project that disappears from the server (#330).** An incremental pull never sees a row that
no longer exists, so a project deleted on the website, wiped by a Dev database reset, or taken
away by removing the account from it used to stay on the phone for good, and every deployment
made on it was refused on each sync. After a project pull that completed, `reconcileProjects`
reads the full list of project ids the server gives this account (`projects_with_stats`, not
soft-deleted, with an exact count) and compares the phone with it:

- A project missing from that list, with no `CREATE` queued, in flight or refused, is gone. Its
  row, its synced deployments and every role scoped to it are removed. A project whose `CREATE`
  the server refused stays on the phone, with its creator's role.
- Nothing not yet uploaded is destroyed. A deployment with an unsynced change, or a photo still
  only on the phone, keeps its row. This account's queued operations for the project become
  `orphaned`: never retried, and `error_message` names the project. `OutboxService` exposes them
  (`getOrphanedOperations`, and `getStatistics().orphaned`) for a screen to show later.
  Another account's held operations are left for that account.
- It does nothing when the read fails, when the list is shorter than its own count, or when it
  would remove every project on the phone, which reads as a bad answer rather than deletions.
- If a project comes back, its orphaned operations return to `pending`. If the server lists a
  project the phone has never pulled, the project and deployment watermarks are cleared so the
  next sync pulls them in full.

The push side uses the same lookup: a deployment whose project the server does not have waits
instead of being refused, and the reconcile then orphans it.

**Deployments and devices the server deletes or takes away (#411).** A deployment soft-deleted
on the website or moved out of this account's projects (ww-backend #260), and a device this
account can no longer read, never appear in an incremental REST pull either. `pull_changes`
lists their ids in `changes.deployments.deleted` and `changes.devices.deleted`, and
`applyServerDeletions` applies them before the pull watermark moves; if it fails, the watermark
stays and the next sync lists them again. Projects are left to the reconcile above.

- A listed deployment with nothing still to upload is removed.
- One with work not yet uploaded, an outbox operation not on the server or a site photo only on
  the phone, keeps its row and its photos, as in a gone project. This account's queued changes
  to it become `orphaned`, with the reason in `error_message`, and the row is marked
  `GONE_FROM_SERVER` (`services/goneFromServer.ts`): a change made to it later is orphaned at
  the push, its photos are not uploaded, and the reconcile does not queue its work again because
  its project is still there. Another account's held changes are left for that account.
- If the server sends the deployment again, moved back or restored, the deployment pull clears
  the mark and puts its orphaned changes back in the queue.
- A listed device is removed unless a deployment still on the phone uses it, or a change to it
  has not reached the server.

**A deployment whose device is not on the phone (#411).** A deployment moved into one of this
account's projects arrives through the deployment pull, and its camera may never have been on
this phone. ww-backend #260 bumps the device's `updated_at` on a move, so the device pull
normally brings it; after the deployment pull, `pullMissingDevices` fetches by id any device a
deployment on the phone points at and the phone lacks. It leaves the device watermark alone.

A project edit queues only the fields it changed (`ProjectService.updateProject`), and
`push_changes` keeps any column the payload leaves out. Before #330 the edit sent the whole
record, so a phone holding a stale copy put back the old value of every field it had not
touched, over a newer change made on the website. Deployment updates do the same since #411
(`prepareDeploymentUpdate`, used by `endDeployment` and the photo path write-back): ending a
deployment on a phone holding an old copy used to put the old location back over a website
correction. A location correction (`correctLocation`, #601) is the one deployment update that
also sends columns it did not change: the point whole, with `location_changed_at`, so the server
applies it as one ([the contract](../../.agents/skills/references/cross-repo-contracts.md)). The
device update carries the stored name, which `push_changes` writes on every update
([the contract](../../.agents/skills/references/cross-repo-contracts.md), #620). A `CREATE` still sends the whole record. The outbox never merges two changes to one
row: each is its own operation, and the push sends them oldest first, so a later change to a
column lands last.

> [!WARNING]
> **Both directions name their columns by hand, and both have dropped some.** `syncProjects`
> assigns each field of a project row one line at a time, and ww-backend's `push_changes` lists
> the columns it accepts in an `INSERT` and an `UPDATE`. A column missing from either list is
> not an error: the pull leaves the local record at its model default, and the push writes the
> row without that value and still reports success. `lorawan_required`, `record_gps_in_images`
> and `is_archived` were missing from both for months (#285, ww-backend #170), so a project set
> to record GPS on the website deployed with GPS zeroed and nothing said why. `syncDeployments`
> is the same: it never read back the start snapshot (`camera_model` through
> `lorawan_snr_at_start`) the push sends, so a deployment pulled onto a second phone had none
> (#426). When you add a column, add it to both lists in the same change, and check the round
> trip rather than the save dialog. The app's half is guarded: `syncProjects.columns.test.ts`
> and `syncDeployments.columns.test.ts` read the pull's source and fail when a local column, or
> one the deployment push sends, has no line in both branches.

### Retry Logic

There is no backoff and no retry limit. Every sync pushes every `pending` and `failed`
operation of the signed-in account again, and `retry_count` only counts attempts. A change that
did not get through for any other reason keeps being retried, which is what lets it go through
by itself once the network or the server side is fixed, and it only holds back the deployments
that depend on it. Two kinds of operation are kept but never sent again:

- `orphaned`: the server no longer has its project (#330) or its deployment (#411) for this
  account. It goes back to `pending` if they come back.
- `refused` (#449): the server said no in a way it will repeat however often the change is
  sent, as in the push section above. The codes are:

  | In `error_message` | Means |
  |---|---|
  | `23P01 ... deployments_one_open_per_device` | The camera already has an open deployment on the server (ww-backend #324) |
  | `42501 ...` | Row-level security or a trigger would not let this account write it: no role in the project or organisation, or a viewer |
  | `23505 This camera was deleted on the server, which still holds its Bluetooth id, so it cannot be registered again` | A new camera whose Bluetooth id a deleted server row still holds ([A camera the server already has](#a-camera-the-server-already-has)) |
  | `not_applied: ...` | An update or delete that matched no row: the row is gone, or this account may no longer change it (a creator made a viewer, ww-backend #266) |

  A refused change stays on the phone with its record. Nothing sends it again: once the cause
  is fixed on the server, the change has to be made again. If the server later deletes its
  project or deployment, it turns `orphaned` with the rest of the work there.

Settings, under **Data**, shows a line such as `2 changes the server refused`
while there are any (`RefusedChangesItem`, fed by `OutboxService.observeRefusedOperations`). A
tap lists each change with its record's name, from the change or, for an update that carries
only the columns it changed, from the phone's own copy, and why in one plain sentence per code
above, with a fallback for any other (`refusalSentence` in `src/services/refusedChanges.ts`,
#461). The code and the server's message are not shown; the tap writes them to the app log. A
new code in this table needs a sentence there. `OutboxService.getStatistics()` counts them as
`refused`.

---

## Files for the field

Rows sync; files do not. A deployment needs its AI model's `.TFL` and labels, and a firmware
update needs its image, and until #333 both were fetched only at the moment of use. The first
deployment of a model somewhere without signal went out without it. A site photo went the
other way: deleted from the phone once uploaded and shown afterwards through a signed URL, so
offline the photos of a deployment about to be stopped could not be seen.

`OfflinePrefetchService` (`src/services/OfflinePrefetchService.ts`) fetches them ahead, and
since #345 only what Settings, Offline keeps. It runs after each successful
`SupabaseSyncService.sync()`, after each `syncReferenceData()` and after each switch in
Settings, Offline, one file at a time, in the background:

| What | Which | Cache |
|------|-------|-------|
| AI models | The model of each project kept offline. Skips a model not in the reference data or without firmware IDs, since the deployment refuses those anyway (#290) | `documentDirectory/aimodels/`, through `AiModelService.ensureFilesDownloaded` |
| Firmware | While Software updates is on: the latest BLE image, and the latest Himax image per camera variant (RP3, HM0360), the images the update screen flashes. Older images of a variant are deleted once its new one is complete, never while an update holds the cache | `documentDirectory/firmware/`, through `FirmwareService.ensureFirmwareDownloaded` |
| Site photos | Copies of the uploaded photos of the active deployments of each project kept offline | `documentDirectory/offline-photos/`, through `offlinePhotoCache.ts` |

### What the phone keeps (Settings, Offline)

Settings has an Offline section (`components/OfflineSection.tsx`, #345): a Software updates
switch, a switch for each project this account belongs to (the Projects list's role rules,
`ProjectService.getProjectRecordsForUser`, active and unarchived), the space each takes and a
total. The rules are in `services/offlineChoices.ts`:

- **A project nobody has set is on once this phone has seen it with an active deployment**
  (started with no end, as the device screens count "Currently Monitoring", #681), and
  stays on after that deployment ends, so ending the last deployment at a site does not take
  the model from the next camera deployed there without a signal. A project this phone never
  saw active is off. A switch overrides that either way, for good. The phone records a project
  as seen whenever a pass, the Settings list or a photo upload finds it with an active
  deployment; a deployment that ended before the phone looked does not count, with one
  exception. Until anything is stored, every project with a deployment this account set up on
  the phone, active or ended, counts as seen, so installing this build over one that kept every
  model keeps the models of the projects this account deploys.
- **The choices are this phone's**, in AsyncStorage (`@settings_offline_projects` by project
  id, `@settings_offline_firmware`, and `@settings_offline_seen_active`, the ids seen active,
  never pruned), so they survive a restart and need no backend.
- **A project on** keeps its model files and copies of the uploaded photos of its active
  deployments: `DeploymentPhotoService` moves a photo there after its upload instead of
  deleting it, and the pre-download fetches the ones uploaded elsewhere. `getDisplayUrl` shows
  the copy, so the photo strip works offline.
- **A project off** keeps nothing. Each pass, even offline, removes the model files no project
  on uses (a model two projects share stays while either is on) and the photo copies of
  deployments not kept, so a switch takes effect at once. Its photos show from the server again
  with a connection, and its model is fetched when a deployment needs it; offline, Start
  Monitoring stops as in #333 when the model is on neither the camera nor the phone.
- **Software updates** is on unless switched off. Off keeps no firmware: nothing is fetched and
  the cached images go, except while an update holds the cache. The update downloads its image
  with a connection.
- **Never removed**: a model file while a flow holds the model cache (`syncAiModel` holds it
  for its whole run, so a Start Monitoring or a Dev Deployment Test never loses the file it
  reads, and so does the Engineer Console's Model Validation test; the next pass removes it),
  a file a download is writing, a firmware image an update holds, and a photo not yet
  uploaded, which stays under its local path in `deployment-photos/` whatever the switches.
- **The sizes**: Software updates is the firmware cache, a project its model's files (under each
  project that uses the model) plus its photo copies, and the total every file of the three
  caches once (`measureOfflineFiles`).
- With no project of this account on the phone (nobody signed in, or a first sync before the
  roles), the model and photo caches are left alone.

### Downloading

- **Nothing downloads offline**, and nothing on mobile data while the Settings switch
  "Download offline files on mobile data" is off. It is on by default, so mobile data is used
  too, and models, firmware and site photos all follow it. The switch is stored under
  `@settings_sync_mode`, the key of the three sync choices it replaced (#573): `auto`, or
  nothing, is on, and `wifi` or `ask` is off. It decides only this pre-download; sync, uploads
  and a flow's own download use any connection. For scale, the rat model is 73 KB, the person
  model 920 KB and a Himax image about 450 KB, and each is fetched once.
- **A file already there is not fetched again** when it passes the check the consumer makes:
  for a model, [the row's hash and size](../resources/AI-Model-Integration.md#what-the-app-does-with-them)
  (labels by presence, and a model whose row has neither is fetched once per app session), the
  size within 100 bytes for firmware, presence for a photo copy.
  Model files and photo copies are written to a `.part` name and moved into place, so a file
  under its final name is always whole.
- **Failures are quiet.** A warning in the log, and the next sync tries again.
- **It never starts a firmware update**; `useFirmwareUpdate` finds the file in the cache and
  flashes it without a connection.

The screens say what is on the phone: Start Monitoring and the Dev Deployment Test show whether
the project's model is ready, and the firmware update screen shows "On this phone" in its
pre-flight card. Offline, `syncAiModel` stops a deployment whose model is on neither the camera
nor its card and not on the phone, before anything is written to the camera.

---

## Conflict Resolution

There is no conflict step. Two rules decide what happens to a record changed on the phone and
on the server before a sync:

- A pull keeps a local row that still has a change to push ([Pull](#pull), #349).
- A project or deployment update sends only the columns it changed, so the server keeps every
  column the phone did not touch
  ([data-and-sync.md](../../.agents/skills/references/data-and-sync.md), #330, #411).

---

## Practical Example: Complete Offline Flow

**Scenario:** User creates a project in airplane mode

```typescript
// 1. Component calls service
await ProjectService.createProject({ name: "Kea Monitoring", ... })

// 2. Service writes to WatermelonDB
await database.write(async () => {
  await projectsCollection.create(project => {
    project.name = input.name
    project.organisation_id = currentUser.organisation_id
  })
})
// → UI updates automatically via withObservables
// → sync_outbox entry created

// 3. User lands, network returns
// → AppSetupProvider's connectivity watch (connectivityWatch.ts) sees it
// → after 3 s of connection, once the session is valid, reconnectSync.ts
//   runs SupabaseSyncService.sync() (one per reconnect, never two at once)
// → Outbox pushes to Supabase
// → RLS validates, server confirms
// → Local record updated with server timestamps
```

---

## Best Practices

**DO:**
- ✅ Save to WatermelonDB before any API call
- ✅ Update UI optimistically
- ✅ Handle sync failures gracefully
- ✅ Test offline scenarios thoroughly
- ✅ Show sync status to users

**DON'T:**
- ❌ Rely on network availability
- ❌ Skip local persistence
- ❌ Ignore conflict scenarios
- ❌ Trust client-side security checks
- ❌ Show raw network errors to users

---

## Debugging

### Check Sync Status
```typescript
const lastSync = await SyncStateService.get(SYNC_STATE_KEYS.LAST_SYNCED_AT)
const lastError = await SyncStateService.get(SYNC_STATE_KEYS.LAST_SYNC_ERROR)
```

### Inspect Outbox
```typescript
const pendingOps = await database
  .get('sync_outbox')
  .query(Q.where('status', 'pending'))
  .fetch()
console.log('Pending operations:', pendingOps.length)
```

### View Local Data
```typescript
const projects = await database.get('projects').query().fetch()
console.log('Local projects:', projects.map(p => p.name))
```

### Dev Database Reset

A development-only utility resets the local WatermelonDB when testing with fresh seed data or after backend migrations.

> [!WARNING]
> Only available when `__DEV__ === true`. Throws in production builds.

**Use cases:** New seed data deployed, testing multi-tenancy, database corruption, post-migration clean slate.

```typescript
import { resetDatabaseForDev } from '@/utils/devDatabaseReset';

// Drops all data + schema, recreates from scratch
await resetDatabaseForDev();
```

This calls `database.unsafeResetDatabase()` internally. After reset:
1. Restart the app
2. Log out → log back in to trigger a fresh initial sync

The reset is also available from the **Database Dev Tools** UI section (`DatabaseDevToolsSection.tsx`).

**Source:** `src/utils/devDatabaseReset.ts`

---

## Schema Drift Prevention

The project uses a **5-layer defence strategy** to prevent the mobile WatermelonDB schema from drifting from the backend Supabase schema:

1. **Backend Pre-Commit** — blocks commits if types aren't regenerated
2. **Coordination Messages** — manual notifications from backend devs
3. **Mobile Inbox Check** — daily manual check by mobile devs
4. **Mobile Pre-Commit** — blocks commits if types don't match schema
5. **GitHub Actions** — blocks PRs if types are out of sync

### Schema Change Workflow

```bash
# 1. Regenerate types
npm run types:cloud-dev

# 2. Regenerate src/database/schema.ts; `version:` moves only if a table changed
npm run schema:generate

# 3. Validate schema
npm run schema:validate:live:cloud-dev

# 4. Add the new columns to the model, the pull in SupabaseSyncService and the push payload
#    (a timestamp the model reads with @date must be a number: scripts/README.md, "Timestamps")
```

There are no migrations. The adapter in `src/database/index.ts` configures none on purpose,
so a version change resets the local database and the next sync pulls everything again.
Anything still in the outbox is lost with it, so sync before installing such a build.

### What the validator actually checks, and what it cannot

Ground-truthed on 5 September 2026 against `qegeovogqxiouqbrxmnh` (Dev_Wildlife_Watcher).
Read this before trusting a green run.

The counts below come from a branch whose `database.types.ts` was current. Run it on a
branch whose types are stale and it stops at step 1 instead, which is the tool doing its
job: on `dev` that day it refused to go further because the live database had the four
`projects` flash columns and the committed types did not.

**It compared nothing at all until that date.** `parseSupabaseTypes` used a regex to find the
`Tables` block, and a regex cannot match balanced braces more than one level deep. Against a
real generated types file it captured nothing, found **zero** tables, downgraded every
WatermelonDB table to a *warning* ("exists in WatermelonDB but not in Supabase types"), and
then reported `✅ Schema validation PASSED (with warnings)` because there were no errors. A
validator that passes vacuously is worse than one that fails, because layer 4 of the defence
above reads as green while checking nothing. It now walks the braces explicitly and finds 43
tables.

**A reported difference is not automatically a bug.** The first honest run found 83, and the
shape matters more than the number:

| Column | Count | What it is |
|---|---|---|
| `modified_by`, `deleted_at`, `updated_at`, `created_at` | 76 | audit columns the app defines on tables that genuinely lack them in Supabase (verified: `account_deletion_requests` has none of the three) |
| `deployment_comments`, `camera_location_description`, `camera_location_image_path` | 3 | **legacy**. The backend split the first into `start_`/`end_deployment_comments` and pluralised the third to `camera_location_image_paths`; the app uses the new names everywhere. Dropped from the model and the schema at schema 407 (#425) |
| `remote_id` on `project_invitations` | 1 | confirmed absent upstream. An empty table defeats reading columns from a row, so ask for the one column: `GET /rest/v1/<table>?select=<column>&limit=1` returns 400 when it does not exist, and 200 when it does |

So the validator cannot tell deliberate legacy from real drift, and never will be able to.
Treat its output as a list to explain, not a list to fix.

**Two traps that stop it running at all on Windows.** `check-types-cloud.ps1` must be saved as
**UTF-8 with a BOM**: it contains emoji, and Windows PowerShell 5.1 reads a BOM-less `.ps1` as
ANSI, then fails to tokenise and reports a syntax error on an innocent line. And if
PowerShell's execution policy blocks `npx.ps1`, use `npx.cmd` rather than changing the policy.

**The environment label is not the project ref.** `validate-watermelon-schema-live.js` takes
the ref from `EXPO_PUBLIC_SUPABASE_URL` in `.env.development` at runtime. Its `cloud-dev`
description used to hardcode `nuhwmubvygxyddkycmpa`, which is Stag_Wildlife_Watcher, while
validating against dev all along. Confirmed with `npx supabase projects list`: dev is
`qegeovogqxiouqbrxmnh`, staging is `nuhwmubvygxyddkycmpa`.

> [!WARNING]
> **Never make schema changes directly in this repo.** All schema changes originate from the `wildlife-watcher-backend` repository. See the README for the full database workflow.

---

## Security Checklist

- ✅ All Supabase requests include JWT authentication
- ✅ RLS policies enabled on all tables
- ✅ Sync errors logged and surfaced to user
- ✅ Organisation filtering in sync queries
- ⚠️ Client-side validation for UX (not security)
- ❌ Local database has no security (by design)

**Key Takeaway:**
- **Local DB** = Optimistic cache for UI performance
- **Sync boundary** = Authentication (who you are)
- **Server** = Authorisation & validation (what you can do)

---

## 🚧 Guardrails for Future Development

Based on past architectural issues, adhere strictly to these operational guardrails:

### 1. The RLS "Offline Blindspot"
**Trigger:** Writing UI that displays aggregated numbers or cross-user data (e.g. "Total Members", "Pending Global Invitations").
**Guardrail:** Never rely on a local WatermelonDB `.fetchCount()` or `.fetch()` for data relating to other users. RLS physically prevents the mobile app from downloading records the current user doesn't own (like another user's `user_roles`).
**Solution:** Use a **"Network-First, Fallback to Local"** strategy via RTK Query (`projectsApi.ts`) or `Supabase.rpc()`. Fetch the authoritative data directly from the cloud when online, and gracefully degrade to the local WatermelonDB estimate when completely offline.

### 2. Silent RPC Parameter Drift
**Trigger:** Modifying a backend database function (`.sql` migration) that changes the parameters.
**Guardrail:** The Supabase JavaScript client does not fail at compile-time when calling `.rpc()` with outdated runtime arguments. If an argument is dropped on the server, the mobile app will receive a generic "function does not exist" error, leading to obscure fallback behavior.
**Solution:** Always run `npm run types:cloud-dev` after backend schema changes, and manually search the `src/services/` directory for any hardcoded `.rpc('your_function', { ... })` calls to verify the parameter signatures match precisely.

### 3. Sync Performance vs. Data Leaks
**Trigger:** Building or modifying the `pull_changes` sync function.
**Guardrail:** Do not use repeated subqueries or generic `EXISTS(SELECT 1 FROM user_roles...)` inline checks directly within the massive JSON aggregation blocks. It destroys horizontal scaling performance. Furthermore, do not define wide open `SECURITY DEFINER` queries without explicitly scoping data to the calling user limit, or you will leak data (e.g. users seeing deployments for projects they aren't members of).
**Solution:** Pre-compute the user's accessible scope IDs natively up front via PostgreSQL arrays (e.g. `array_agg(scope_id)`), store them in local variables (`_project_ids`, `_org_ids`), and perform rapid array intersection checks (`project_id = ANY(_project_ids)`) in the body JSON payloads.

---

## Next Steps

1. [02-CODEBASE-GUIDE.md](./02-CODEBASE-GUIDE.md) — Where the offline code lives
2. [05-DEVICE-FLOWS.md](./05-DEVICE-FLOWS.md) — Device deployment lifecycle
3. [01-TECHNOLOGY-STACK.md](./01-TECHNOLOGY-STACK.md) — Complete dependency and sync service reference

## Resources

- [WatermelonDB Documentation](https://watermelondb.dev/docs)
- [Supabase RLS Documentation](https://supabase.com/docs/guides/auth/row-level-security)

---

*Last Updated: December 6, 2026*
