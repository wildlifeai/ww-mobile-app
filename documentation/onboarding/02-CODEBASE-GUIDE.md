# Codebase Guide

Navigate the Wildlife Watcher codebase. Understand where everything lives, how state management works, and the patterns used throughout.

## Root Directory

```
wildlife-watcher-mobile-app/
├── src/                    # All application source code
├── tests/                  # Test files (unit, integration, e2e)
├── documentation/          # Developer documentation
├── android/                # Android native code, tracked; there is no tracked ios/
├── patches/                # patch-package patches, applied on postinstall
├── plugins/                # Expo config plugins
├── supabase/               # Schema files synced from backend
├── scripts/                # Build validation and tooling
├── package.json            # Dependencies and scripts
├── app.config.ts           # Expo/EAS configuration (dynamic)
├── tsconfig.json           # TypeScript configuration
├── babel.config.js         # Babel transpiler config
└── metro.config.js         # Metro bundler config
```

## Source Code (`src/`)

```
src/
├── App.tsx                 # Root component with nested providers
├── theme.ts                # Theming (React Native Paper + Navigation)
├── components/             # Reusable UI components
├── screens/                # Screen components (by feature)
├── navigation/             # Navigation configuration + auth screens
├── redux/                  # Redux Toolkit (session + UI state only)
├── services/               # Business logic & data services
├── database/               # WatermelonDB schema and models
├── types/                  # TypeScript type definitions
├── hooks/                  # Custom React hooks (BLE, sync, auth)
├── utils/                  # Utility functions (incl. cameraVariant.ts, firmwareWords.ts, firmwareOrder.ts, softwareUpdate.ts, himaxFirmwareState.ts, aiImage.ts, flashCameraMatch.ts, networkErrors.ts, cameraAddress.ts for a camera's address from its DevEUI (#685), cameraHealth.ts, startLocation.ts and deploymentLocation.ts for placing a deployment (#601), cacheFiles.ts for Settings, Offline's sizes (#345))
├── providers/              # React context providers
├── ble/                    # BLE protocol engine (protocol/, session/, command registry)
├── features/               # Feature-specific modules (maps, laid out in resources/Maps.md)
└── assets/                 # Images, fonts
```

### `src/App.tsx`: Provider Hierarchy

The app wraps all content in nested providers. The order matters, inner providers can access outer ones.

```typescript
export const App = () => {
  return (
    <GestureHandlerRootView>
      <KeyboardProvider>
        <SafeAreaProvider>
          <ReduxProvider store={store}>
            <PaperProvider>
              <NavigationContainer>
                <AndroidPermissionsProvider>
                  <AppSetupProvider>
                    <BleEngineProvider>
                      <ListenToBleEngineProvider>
                        <AuthProvider>
                          <MainNavigation />
                        </AuthProvider>
                      </ListenToBleEngineProvider>
                    </BleEngineProvider>
                  </AppSetupProvider>
                </AndroidPermissionsProvider>
              </NavigationContainer>
            </PaperProvider>
          </ReduxProvider>
        </SafeAreaProvider>
      </KeyboardProvider>
    </GestureHandlerRootView>
  )
}
```

### `src/components/`: Reusable Components

```
components/
├── ui/                    # WW-prefixed generic components (WWButton, WWText, etc.)
├── form/                  # Form-specific components
├── device/                # Camera mode and flash selectors, shared by the device screens
├── ProjectCard.tsx        # Project list item
├── EngineerConnectDialog.tsx # Side-drawer quick BLE connect for engineer console
├── BleConsoleOutput.tsx   # The Engineer Console's output, one memoised row per line
├── CommandReferenceModal.tsx # The console's Commands list
├── commandArgs.ts         # A command's typed arguments, checked before anything is sent
├── FlowsReferenceModal.tsx # The console's Flows list
├── DeviceHealthBanner.tsx # Hardware warnings from the self-test bits
├── FileTransferProgressCard.tsx # A file transfer's progress
├── ImagePreviewModal.tsx  # A picture in a popup
├── RefusedChangesItem.tsx # Settings: changes the server refused (#461)
├── OfflineSection.tsx     # Settings, Offline: what the phone keeps for the field, per project, with sizes (#345)
├── NavigationBar.tsx      # Header bar
├── AppDrawer.tsx          # Side drawer menu
├── OrgSwitcher.tsx        # Organisation switcher
├── GoogleSignInButton.tsx # "Continue with Google" on Login and Register
└── SideNavigation.tsx     # Drawer content (includes Engineer Console trigger)
```

> [!TIP]
> Always check `src/components/ui/` before building new UI elements. The `WW`-prefixed components (`WWButton`, `WWTextInput`, `WWSelect`, etc.) provide consistent styling and theme integration.

### `src/screens/`: Screen Components

Screens live in two locations:

```
screens/                                  navigation/screens/
├── Deployments/                          ├── auth/
│   ├── StartMonitoringScreen.tsx         │   ├── LoginScreen.tsx
│   ├── StopMonitoringScreen.tsx          │   ├── RegisterScreen.tsx
│   ├── DeploymentLocationScreen.tsx      │   │
│   ├── components/                       │   └── ForgotPasswordScreen.tsx
│   │   ├── DeploymentMonitorView.tsx     ├── user/
│   │   └── StartLocationPicker.tsx       ├── system/
│   └── hooks/                            ├── developer/       # __DEV__ only
│       ├── useStartDeployment.ts         └── MapsScreen.tsx
│       ├── useEndDeployment.ts
│       ├── useSoftwareState.ts       # Start Monitoring's word on the software (#529)
│       └── useDeploymentMonitor.ts
├── Devices/
│   ├── DeviceDiscoveryScreen / EngineerConsoleScreen
│   ├── DevDeploymentTestScreen / DeviceResetScreen / DeviceCheckScreen
│   ├── FocusTestScreen                   # The colour camera's focus test (#614)
│   ├── FirmwareUpdateScreen / FirmwareStatusScreen
│   ├── SoftwareUpdateScreen              # Start Monitoring's Update software (#529)
│   ├── FileTransferTestScreen / ModelValidationTestScreen
│   ├── CapturePictureScreen / LightSensorScreen
│   ├── StandaloneMotionDetectionScreen
│   ├── DeviceMonitoringSummaryScreen
│   ├── components/
│   │   ├── RemoteCheckInCard.tsx         # A deployed camera's last LoRaWAN check-in, live (#518)
│   │   └── ScannerRoutingDialog.tsx      # Post-scan routing
│   └── hooks/
│       ├── useDeviceDiscovery.ts         # Scanner auto-connect + routing
│       ├── useAutoConnectStateMachine.ts
│       ├── useFirmwareUpdate.ts          # One processor's update, BLE DFU or the Himax pair (both sent, then each installed)
│       ├── useSoftwareUpdate.ts          # Update software's steps on the two (#529)
│       ├── useMotionDetectionStream.ts
│       ├── useDeviceCheck.ts             # Screen state for the ship check
│       └── useFocusTest.ts               # Screen state for the focus test (#614)
├── Projects/
```

> [!NOTE]
> Auth screens live in `navigation/screens/auth/` with a `Screen` suffix, not flat in `navigation/screens/`.

> [!NOTE]
> The old `PrepareAndTestScreen` has been removed. Device configuration and metrics snapshots are captured directly during Deployment.

> [!NOTE]
> `navigation/screens/developer/` holds the three developer screens and their sections.
> [Developer-Settings.md](../resources/Developer-Settings.md) lists what each one shows, which
> actions wipe the local database, and how to reach them.

### `src/navigation/`: Navigation Setup

```
navigation/
├── index.tsx              # Stack navigator + route definitions
├── BottomTabs.tsx         # Bottom tab navigator (Scanner, Map, Projects, 3 tabs)
├── types.ts               # Navigation TypeScript types
├── linking.ts             # Deep linking configuration; a link to a screen already in the stack goes back to it (#636)
├── __tests__/linking.test.tsx # Every link the app answers, through the real container
└── screens/               # Auth & utility screens
```

The app launches to the **Scanner** tab by default. The **Engineer Console** is accessible from the side drawer (hamburger menu), not from a tab.

Routes are registered in `navigation/index.tsx` and their params typed in `navigation/types.ts`;
[01-TECHNOLOGY-STACK.md](./01-TECHNOLOGY-STACK.md#route-table) groups them.

### `src/services/`: Business Logic

```
services/
├── supabase.ts                # Supabase client (factory pattern)
├── supabaseFetch.ts           # The client's fetch: 30 s limit on auth and PostgREST reads
├── auth.ts                    # Session lifecycle management; offline, the stored session stands
├── organisationMembership.ts  # User's organisations and roles, cloud or local; current org remembered
├── connectivityWatch.ts       # NetInfo: offline and reconnect handlers, isKnownOffline(), isKnownWithoutInternet()
├── reconnectSync.ts           # One sync per reconnect, on a valid session
├── ProjectService.ts          # Project CRUD + outbox
├── DeploymentService.ts       # Deployment lifecycle, and a corrected location (#601)
├── deploymentStatus.ts        # Deployment status ids, and which deployments are open: started with no end (#681)
├── DeviceService.ts           # Device record management
├── goneFromServer.ts          # The mark on a deployment the server no longer has but the phone keeps for unsent work (#411)
├── serverDevices.ts           # A camera's server row: read by Bluetooth id, written to the phone (#451)
├── cameraRegistration.ts      # The camera's row on every connection, by address then DevEUI (#685), for the scanner and the Dev Deployment Test (#480); a DevEUI for a record with none (#620)
├── cameraPeripheralMap.ts     # An iPhone's own id for a camera, to the camera's row, kept on the phone (#685)
├── rehomeDevice.ts            # Moves a stale camera row's deployments and queued changes onto the kept row (#451, #685)
├── UserRoleService.ts         # User role management
├── roleAccess.ts              # What the roles let a user see, and do with a deployment
├── deploymentAccess.ts        # May this account start or end a deployment (#450), or correct its location (#601), from the phone's roles
├── InvitationService.ts       # Member invitations
├── AiModelService.ts          # AI model metadata, the model file cache
├── ReferenceDataService.ts    # Downloaded reference data (capture methods, etc.)
├── FirmwareService.ts         # Firmware blob management, the firmware file cache
├── himaxUpdateRecord.ts       # This phone's record of an AI pair update, to finish one that stopped (#374)
├── himaxStatus.ts             # Whether a camera's AI firmware is current, for Firmware Status and the connect check (#464)
├── OfflinePrefetchService.ts  # Fills the model, firmware and photo caches after a sync, for the field (#333), and removes what Settings, Offline does not keep (#345)
├── offlineChoices.ts          # Settings, Offline: which projects and firmware the phone keeps, and the default (#345)
├── offlinePhotoCache.ts       # Copies of uploaded site photos, for offline viewing (#345)
├── DfuService.ts              # Firmware updates (Nordic DFU)
├── bleFirmwareFile.ts         # A Bluetooth firmware .zip picked on the phone, for the Engineer Console's update
├── aiImageFile.ts             # An AI processor .img picked on the phone, for the same (#629)
├── DeploymentPhotoService.ts  # Deployment photo capture + upload; shows the offline copy when there is one
├── SupabaseSyncService.ts     # Bidirectional WatermelonDB ↔ Supabase sync
├── OutboxService.ts           # Queues offline operations for sync
├── refusedChanges.ts          # A refused change in plain words, its record named, for Settings (#461)
├── remoteCheckIns.ts          # Each deployment's newest LoRaWAN check-in, read live from deployment_latest_lorawan (#518)
├── SyncStateService.ts        # Sync state tracking
└── SyncBarrier.ts             # Event-driven initial-sync readiness barrier
```

**Service Pattern**, all data services write to WatermelonDB first:
```typescript
// src/services/ProjectService.ts
export class ProjectService {
  async createProject(data: ProjectCreate): Promise<Project> {
    await database.write(async () => {
      await projectsCollection.create(project => {
        project.name = data.name;
        // ...
      });
    });
    // WatermelonDB observers update UI automatically
    // OutboxService queues the change for sync
  }
}
```

### `src/hooks/`: Custom Hooks

> This is the maintained inventory. Other documents link here rather than keeping their own copies.

```
hooks/
├── useBle.ts                  # Low-level BLE connect/writeRaw/disconnect
├── useBleSession.ts           # React hook wrapping createBleSession (deterministic workflows)
├── useBleInitialization.ts    # Shared self-test + UTC sync
├── useBleListeners.tsx        # BLE event listeners → rxRouter
├── useBleHeartbeat.ts         # 30s inactivity keep-alive
├── useReconnectCamera.ts      # Reconnect in place after the link dropped (#571)
├── useSetupBLELibrary.ts      # BLE library initialization
├── useBluetoothStatus.ts      # Bluetooth adapter state
├── useEngineerConnect.ts      # Console connection management
├── useScanLoop.ts             # Shared 3s burst scan loop + cache flush
├── useDeviceSelfTest.ts       # Device health from the self-test cache (Capture Picture banner)
├── useSelfTestAck.ts          # `selftest ack` once per shown reading with bit 12 (Start Monitoring, Device Check; #589)
├── useDeploymentConfiguration.ts # Capture method and capture flash → OP mapping
├── useDeploymentProgress.ts   # Deployment progress tracking
├── useDevicePreDeploymentChecks.ts # Battery/firmware/SD validation
├── useMonitoringActions.ts    # Deployment monitoring commands and the end sequence, endDeploymentSequence
├── useCapturePreview.ts       # Image capture flow
├── useDeviceSettings.ts       # OP_PARAMETER enum, FACTORY_DEFAULTS, quiesce
├── useCameraSwitch.ts         # Camera variant switching
├── useLightSensor.ts          # Light readings: AI light, the AE register block, op23/24/25, and the flash mode op34
├── useLightSensorLog.ts       # The Light Sensor screen's saved readings, and their CSV export
├── useCameraReadiness.ts      # Is the camera usable: self-test bits + op10
├── useOfflineFiles.ts         # Is the project's model / the firmware image on this phone
├── useRemoteCheckIns.ts       # Live check-ins online, none offline; a deployment's camera state (#518)
├── useSupabaseAuth.ts         # Supabase auth hook
├── useUserOrganisations.ts    # Org management
├── useGPSLocation.ts          # GPS access; Google's Location Accuracy dialog at most once per screen (#660)
├── useAndroidPermissions.ts   # Android runtime permissions
├── useDeepLinking.ts          # Deep link handling
├── useAppNavigation.tsx       # Typed navigation hook
└── useInterval.tsx            # Interval utility
```

Screen-scoped hooks live beside their screens, see `src/screens/Devices/hooks/` (scanner, firmware update, console) and `src/screens/Deployments/hooks/` (start/end/monitor).

### `src/ble/`: BLE Protocol Engine

```
ble/
├── types.ts                    # UI command definitions (CommandNames, COMMANDS for Console)
├── transport.ts                # Raw BLE write + service discovery
├── messageClassifier.ts        # classifyForMonitor: device lines to the live monitor's events (UI only)
├── emitters.ts                 # Legacy EventEmitter3 (retained for ImageReassembler)
├── protocol/                   # Event-driven command engine
│   ├── eventBus.ts             # bleEventBus, frozen event types
│   ├── rxRouter.ts             # Binary/text classification
│   ├── commandRegistry.ts      # Typed command factories (frozen schema)
│   ├── runCommandPipeline.ts   # Multi-command sequential executor
│   ├── bleTransportController.ts # Low-level BLE transport management
│   ├── protocolConstants.ts    # Timing constants (MTU, timeouts)
│   ├── deviceSignals.ts        # Sleep/Wake/ConfigError/Disconnect signals
│   ├── textStreamScope.ts      # Text stream scoping for responses
│   ├── selfTestCache.ts        # Latest `Error bits` per connection, from the wake broadcast
│   ├── opCache.ts              # Op table cached per device for one wake window; dropped on Wake
│   ├── sleepState.ts           # Whether each device is in Deep Power Down, and whether a write still waits for its next wake
│   ├── bleVersionCache.ts      # BLE firmware per connection, from the last `ver`; picks the "AI processor not responding" resend
│   ├── connectionPriority.ts   # Android: the fast connection interval while a photo downloads, or held for a whole console test
│   ├── lightCheck.ts           # Parser for the `AE light check` telemetry line
│   ├── awaitAeRegisters.ts     # Wait for the `HM0360 AE regs` block that answers the two-phase `AI light`
│   └── fileTransfer/           # Chunked file transfer protocol
│       ├── runFileTransferPipeline.ts
│       ├── bleFirmwareFloor.ts # Oldest BLE firmware the transfer window works on; refuses below it
│       ├── fileTransferPackets.ts
│       ├── ackMatcher.ts
│       ├── crc16ccitt.ts
│       └── filenameValidator.ts
├── session/                    # Deterministic workflow API
│   ├── createBleSession.ts     # Session factory
│   ├── keepAwake.ts            # Hold a device awake for a screen visit (op8 raised, restored on exit or next connection)
│   ├── flashHold.ts            # Hold the capture flash armed for a screen visit (op34 always-on, restored the same way; a deployment drops it)
│   ├── flashLedHold.ts         # Hold a motion test's flash LED and brightness (op13, op9, restored the same way; a deployment drops it)
│   ├── mdIntervalHold.ts       # Hold an op for a motion test and owe its restore on disk: op11, the HM0360 motion rate, and op18, the test mode bits (#705); a deployment drops both
│   ├── capturePause.ts         # op7 and op11 at 0 around the app's photos, put back after; owed ones on the scanner's next connection
│   └── endDeploymentSession.ts # Ending a deployment: one probe, skip the camera after its first timeout, 20 s cap, `dis` exempt
└── workflows/                  # Reusable BLE workflow functions
    ├── deploymentPipeline.ts   # Shared deployment pipeline
    ├── resetToDefaults.ts      # executeResetToDefaults, shared OP factory reset
    ├── configVerification.ts   # Post-firmware-update CONFIG.TXT handshake
    ├── checkSdCard.ts          # SD card health validation
    ├── deviceCheck.ts          # The ship check's steps (rules in utils/deviceCheck/)
    ├── focusTest.ts            # The focus test: a photo at each lens position (rule in utils/deviceCheck/lensSweep.ts, #614)
    ├── downloadPhoto.ts        # One photo off the SD card, outside a screen
    ├── selfTestAck.ts          # `selftest ack <bits>`: clears the self-test bits BLE 0.30.64 keeps until reported (#589)
    ├── cameraGps.ts            # The camera's EXIF location in step with its open deployment's: on connection and after a correction (#601)
    └── lorawanPing.ts          # LoRaWAN test: does the network hear the camera (join, acknowledgement, signal), its words and warnings; the first and final check-ins
```

### `src/providers/`: Context Providers

```
providers/
├── AndroidPermissionsProvider.tsx  # Runtime permission requests
├── AppSetupProvider.tsx            # App initialisation (DB, sync, config)
├── BleEngineProvider.tsx           # Bluetooth engine lifecycle
├── ListenToBleEngineProvider.tsx   # BLE event routing
└── AuthProvider.tsx                # Auth state + token management
```

### `src/database/`: WatermelonDB

```
database/
├── index.ts               # Database instance + collection accessors; no migrations, a version change resets the local database
├── schema.ts              # Auto-generated schema, version + table count live in the file
└── models/                # WatermelonDB model classes
    ├── Project.ts
    ├── Deployment.ts
    ├── Device.ts
    └── ... (one class per synced table)
```

### `src/types/`: TypeScript Definitions

```text
types/
├── database.types.ts      # Auto-generated from Supabase schema
├── device.ts              # Device-specific types
├── project.ts             # Project-specific types
├── UserProfile.ts         # User profile types
└── expo-constants.d.ts    # Typing for the app config extras
```

**Type Import Pattern:** import a type from the file that defines it, and take anything from
`database.types.ts` with `import type`, which Babel removes, so the generated file never reaches
the bundle or Jest. There is no central type index: the old `types/index.ts` was imported by
nothing and went with the dead-code cleanup of #393.

```typescript
import type { ProjectWithDetails } from "../../types/project"
import type { Database } from "../../types/database.types"
```

**Regenerate types after backend changes:**
```bash
npm run types:cloud-dev     # Regenerate database.types.ts from cloud-dev environment
npm run schema:generate     # Regenerate WatermelonDB schema
```

---

## State Management: Redux vs WatermelonDB

> [!IMPORTANT]
> This is the most important architectural concept to understand. **Redux does NOT hold domain data.** All entity data (projects, deployments, devices, user roles) lives in WatermelonDB. Redux handles session state and UI state only.

| Concern | Where | Example |
|---------|-------|---------|
| Domain data | WatermelonDB | Projects, deployments, devices, user roles |
| Session state | Redux | Auth tokens, user profile, permissions |
| UI state | Redux | Sync status, loading flags |
| Data fetching | WatermelonDB observables | `withObservables`, `database.get('projects').query().observe()` |
| API calls | RTK Query | Non-DB API calls (reference data, user search) |

### Data Access Pattern

Components subscribe to WatermelonDB via `withObservables`, **not** `useAppSelector`:

```typescript
// ✅ CORRECT: Observe database directly
const enhance = withObservables([], () => ({
  projects: database.collections.get('projects').query().observe()
}));
export default enhance(ProjectsList);

// ❌ WRONG: Don't fetch domain data from Redux
const projects = useAppSelector(state => state.projects.items);
```

> [!WARNING]
> **Aggregated Data & RLS:** WatermelonDB local queries (like `.fetchCount()`) only reflect what the current user is authorized to sync. For cross-user aggregated data (e.g., total members in a project), do not rely on local observables. Use RTK Query (`projectsApi.ts`) to fetch the true count from the Cloud.

### Redux Store

**Location:** `src/redux/index.ts`

The file lists every reducer and middleware. The key slices:

| Slice | Purpose |
|-------|---------|
| `authSlice` | Auth tokens, user info, current org, permissions |
| `syncSlice` | Per-entity sync status tracking |
| `deploymentsSlice` | Active deployment session state |
| `devicesSlice` | Device discovery + connection state |
| `logsSlice` | BLE log buffer |

**Typed hooks:**
```typescript
export const useAppDispatch = () => useDispatch<AppDispatch>();
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
```

### Creating a Slice (Session/UI State Only)

```typescript
// src/redux/slices/syncSlice.ts
const syncSlice = createSlice({
  name: 'sync',
  initialState: { isSyncing: false, lastSyncAt: null, entityStatus: {} },
  reducers: {
    setSyncing: (state, action) => { state.isSyncing = action.payload },
    setEntityStatus: (state, action) => {
      state.entityStatus[action.payload.entity] = action.payload.status
    },
  },
});
```

### Best Practices

**DO:**
- ✅ Use Redux for **session state** (auth, permissions)
- ✅ Use Redux for **UI state** (sync status, modals)
- ✅ Use WatermelonDB for **all domain data**
- ✅ Use `withObservables` to connect components to data
- ✅ Write to WatermelonDB directly, the sync engine handles the rest

**DON'T:**
- ❌ Duplicate WatermelonDB data into Redux
- ❌ Use `useAppSelector` for projects, deployments, devices
- ❌ Dispatch actions to "save" data. Write to the DB directly instead

---

## File Naming Conventions

| Type | Convention | Example |
|------|-----------|---------|
| Components | PascalCase | `ProjectCard.tsx` |
| Screens | PascalCase + `Screen` | `ProjectDetailsScreen.tsx` |
| Services | PascalCase + `Service` | `ProjectService.ts` |
| Hooks | camelCase + `use` prefix | `useScanLoop.ts` |
| Types | camelCase | `project.ts` |
| Redux slices | camelCase + `Slice` suffix | `authSlice.ts` |

---

## Quick Navigation Cheatsheet

| What You Need | Where to Look |
|---------------|---------------|
| App entry point | `src/App.tsx` |
| Redux store | `src/redux/index.ts` |
| Auth state | `src/redux/slices/authSlice.ts` |
| Navigation + routes | `src/navigation/index.tsx` |
| Offline sync engine | `src/services/SupabaseSyncService.ts` |
| Outbox (queued ops) | `src/services/OutboxService.ts` |
| Local database | `src/database/index.ts` |
| WatermelonDB schema | `src/database/schema.ts` |
| API layer | `src/redux/api/` |
| Supabase client | `src/services/supabase.ts` (use `getSupabaseClient()`) |
| BLE commands | `src/ble/protocol/commandRegistry.ts` |
| BLE events | `src/ble/protocol/eventBus.ts` |
| BLE sessions | `src/ble/session/createBleSession.ts` |
| BLE types/constants | `src/ble/types.ts` (UI definitions only) |
| Custom hooks | `src/hooks/` |
| UI components | `src/components/ui/` |
| Screens | `src/screens/{Feature}/` |
| Theme | `src/theme.ts` |
| Tests | `tests/` |
| Configuration | `app.config.ts`, `package.json` |

---

## Next Steps

1. [03-DATA-AND-SYNC.md](./03-DATA-AND-SYNC.md): WatermelonDB, Supabase sync, and security model
2. [05-DEVICE-FLOWS.md](./05-DEVICE-FLOWS.md): device deployment lifecycle
3. [01-TECHNOLOGY-STACK.md](./01-TECHNOLOGY-STACK.md): complete dependency reference

---

*Last Updated: December 6, 2026*
