# Technology Stack Guide

## Overview

Wildlife Watcher is a React Native mobile app that communicates with wildlife cameras over BLE, stores data locally with WatermelonDB, and syncs to a Supabase backend. This guide covers the real dependencies, patterns, and architecture as they exist in the codebase today.

---

## Core Framework

React Native and React, TypeScript, and the Expo SDK in the prebuild ("bare") workflow:
`android/` is tracked in git. Node.js 22 or later. Every version, Node's `engines` included, is in
[package.json](../../package.json).

**Key concepts for web developers:**
- Components render to native views (not DOM) — no CSS files, use `StyleSheet` API
- Flexbox is the default layout model
- Platform-specific code via `Platform` API
- Hermes JavaScript engine for startup performance

### TypeScript Configuration

```json
{
  "extends": "@react-native/typescript-config/tsconfig.json"
}
```

---

## Application Entry Point

**File:** [App.tsx](../../src/App.tsx)

The app wraps `<MainNavigation />` in a tree of context providers. The nesting order matters — inner providers can access outer ones.

> For the full provider hierarchy diagram, see [02-CODEBASE-GUIDE.md](./02-CODEBASE-GUIDE.md#srcapptsx-provider-hierarchy).

> [!NOTE]
> `SupabaseSyncService.setStore(store)` is called **before** the provider tree renders. This injects the Redux store into the sync service to avoid a circular dependency.

---

## State Management

### Redux Toolkit

**Store:** [redux/index.ts](../../src/redux/index.ts) lists every reducer and middleware; the
slices are in [redux/slices/](../../src/redux/slices). Redux holds session and UI state only,
see [02-CODEBASE-GUIDE.md](./02-CODEBASE-GUIDE.md#state-management-redux-vs-watermelondb).

**Typed hooks:**
```typescript
export const useAppDispatch = () => useDispatch<AppDispatch>()
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector
```

### RTK Query

Two APIs: `api` ([redux/api/index.ts](../../src/redux/api/index.ts)), with the auth endpoints
injected in `redux/api/auth/`, and `projectsApi`
([projectsApi.ts](../../src/redux/api/projectsApi.ts)), which answers from the local services.

### Auth Pattern

**File:** [authSlice.ts](../../src/redux/slices/authSlice.ts)

Authentication uses `createSlice` with synchronous reducers — **not** async thunks. The `AuthProvider` handles Supabase session management and dispatches `setCredentials` / `setInitialState` / `logout` actions.

| Action | Purpose |
|--------|---------|
| `setCredentials` | Store JWT + user + calculate permissions from role |
| `logout` | Clear all state, reset permissions to empty |
| `setInitialState` | Restore persisted session on app start |
| `setCurrentOrganisation` | Switch active org, recalculate permissions |

Permissions are computed from `UserRole` (`ww_admin`, `project_admin`, `project_member`) — not fetched from the server.

---

## Database

### WatermelonDB

**Package:** `@nozbe/watermelondb`

High-performance, reactive, offline-first local database built on SQLite. This is the **primary local data store** — all entity data (projects, deployments, devices, etc.) lives here.

**Schema:** [database/schema.ts](../../src/database/schema.ts)

> [!IMPORTANT]
> The schema is **auto-generated** by `npm run schema:generate`. Do not edit it manually. The generator reads `src/types/database.types.ts` (Supabase types). The current version and table count are the `version:` field and `tableSchema` entries in [schema.ts](../../src/database/schema.ts) — read them there rather than from this doc, which will drift.

**Models:** one class per table in [database/models/](../../src/database/models); read the
fields there.

**Model pattern:**
```typescript
import { Model } from '@nozbe/watermelondb'
import { field, text, date, readonly } from '@nozbe/watermelondb/decorators'

export default class Project extends Model {
    static table = 'projects'
    @text('name') name!: string
    @field('organisation_id') organisationId!: string
    @field('capture_method_id') captureMethodId?: number | null
    @field('is_active') isActive!: boolean
    @readonly @date('created_at') createdAt!: number  // Note: number, not Date
    // ...
}
```

> [!NOTE]
> WatermelonDB dates are stored as **numbers** (Unix timestamps), not JavaScript `Date` objects.

### Data Access Pattern

Components subscribe to WatermelonDB via `withObservables`. This replaces traditional `useEffect` + fetch patterns — the UI re-renders automatically when data changes.

> For detailed data access patterns, code examples, and the offline-first architecture, see [03-DATA-AND-SYNC.md](./03-DATA-AND-SYNC.md).

### Supabase

**Package:** `@supabase/supabase-js`

**Client:** [services/supabase.ts](../../src/services/supabase.ts)

Uses a **factory pattern** with dynamic environment switching:

```typescript
import { getSupabaseClient } from '../services/supabase'

const client = getSupabaseClient()  // Throws if not initialized
```

| Function | Purpose |
|----------|---------|
| `initializeSupabaseClient()` | Create client from current environment config |
| `getSupabaseClient()` | Get current client (throws if uninitialised) |
| `reconnectSupabase()` | Recreate client after environment switch |
| `onSupabaseClientChange()` | Subscribe to client change events |
| `getCurrentEnvironment()` | Get active environment config |

> [!WARNING]
> A legacy `export default supabase` uses a `Proxy` for backward compatibility. **New code should always use `getSupabaseClient()`**.

### Sync Architecture

**Service:** [SupabaseSyncService.ts](../../src/services/SupabaseSyncService.ts)

Bidirectional sync between WatermelonDB and Supabase, tracking per-entity status via `syncSlice` in Redux. Most local writes ask for a sync 2 s later; starting or ending a deployment asks at once, and a sync asked for while one runs follows it (see [When the outbox is pushed](./03-DATA-AND-SYNC.md#when-the-outbox-is-pushed)).

> For the sync flow, push and pull logic, and retry behaviour, see [03-DATA-AND-SYNC.md](./03-DATA-AND-SYNC.md#supabasesyncservice).

---

## Navigation

### React Navigation

**Packages:** `@react-navigation/native`, `@react-navigation/native-stack`, version 7 (#636)

**File:** [navigation/index.tsx](../../src/navigation/index.tsx)

#### Route Table

> [!IMPORTANT]
> Route names and params are defined in [`src/navigation/index.tsx`](../../src/navigation/index.tsx) and typed in [`src/navigation/types.ts`](../../src/navigation/types.ts). Read those — a hand-maintained copy here drifts within weeks. The grouping below is orientation only.

| Group | Routes |
|-------|--------|
| System gates | `AppLoading`, `BluetoothProblems`, `BLEProblems` |
| Auth | `Login`, `Register`, `ForgotPassword` |
| Onboarding | `Tutorial` |
| Shell | `Home` (BottomTabs: Scanner, Map, Projects), `Notifications`, `Profile`, `Settings` |
| Projects | `NewProjectScreen`, `ProjectDetailsScreen`, `EditProjectScreen`, `ProjectMembersScreen`, `ProjectDevicesScreen`, `ProjectVisualizationScreen` |
| Deployment | `DeviceDiscovery`, `DeviceMonitoringSummary`, `DeploymentLocation`, `StartMonitoringDetailsStep`, `StopMonitoringDetailsStep`, `SoftwareUpdateScreen` |
| Engineer Console | `EngineerConsoleScreen`, `CapturePictureScreen`, `StandaloneMotionDetectionScreen`, `LightSensorScreen`, `DeviceResetScreen`, `DeviceCheckScreen`, `FocusTestScreen`, `DevDeploymentTestScreen` |
| Firmware and transfer, from the Engineer Console | `FirmwareUpdateScreen`, `FirmwareStatusScreen`, `FileTransferTestScreen`, `ModelValidationTestScreen` |

Dev-only routes (`__DEV__`): `DevBuildInfo`, `AuthTestScreen`, `DeveloperSettings`.

What those three screens show, which of their buttons destroy local data, and what gates the
`Tutorial` route (a transient flag set only on an explicit sign-in, not a stored "seen" value)
are in [Developer-Settings.md](../resources/Developer-Settings.md).

#### Navigation Guard Logic

The navigator conditionally renders screens based on system state:

```mermaid
flowchart TD
    A{"App loading?"} -- Yes --> B["AppLoading screen"]
    A -- No --> C{"Bluetooth powered on?"}
    C -- No --> D["BluetoothProblems screen"]
    C -- Yes --> E{"BLE initialized?"}
    E -- No --> F["BLEProblems screen"]
    E -- Yes --> G{"Token exists?"}
    G -- No --> H["Auth screens (Login, Register, ForgotPassword)"]
    G -- Yes --> I["Main app screens"]
```

> [!NOTE]
> There is no location gate. A `locationStatusSlice` tracks GPS availability for feature-level checks, but the navigator does not block on it.

#### Typed Navigation

```typescript
import type { NativeStackNavigationProp } from '@react-navigation/native-stack'

type NavigationProp = NativeStackNavigationProp<RootStackParamList>
const navigation = useNavigation<NavigationProp>()

navigation.navigate('ProjectDetailsScreen', { projectId })
```

#### navigate goes back only when asked

In React Navigation 7 `navigate` pushes the screen even when it is already lower in the stack;
only `{ pop: true }` goes back to it, as 6 always did. Every call whose screen can be in the
stack already passes it:

- every `navigate` to `Home`, which the flows above it return to
- the drawer's links (`SideNavigation`) and Engineer Connect (`useEngineerConnect`), which open
  over any screen
- `Login` from Register and Forgot password, and the Tutorial from Settings
- `FirmwareUpdateScreen`, which the DFU path of Engineer Connect can leave under the console
- the two auth links in `useDeepLinking`, and any link the container handles while the app
  runs, through `getActionFromState` in `navigation/linking.ts`

A call to a screen that cannot be lower in the stack, such as a project's details from the
list, behaves the same either way and is left as it was. A new call whose screen can already be
open passes `{ pop: true }`. `navigation/__tests__/linking.test.tsx` runs every link the app
answers through the real container.

The main stack has no `initialRouteName`. Each set of screens it renders opens on its first,
`Home` included, and 7 throws at launch when `initialRouteName` names a screen its first render
does not have: signed out, there is no `Home`.

---

## UI Library

### React Native Paper

Material Design 3 component library. Theme configured in [theme.ts](../../src/theme.ts).

**Theme construction:** Uses `adaptNavigationTheme()` + `deepmerge` to combine React Navigation and Paper themes with custom color palettes. The app ships in **dark mode by default** — `CombinedDefaultTheme` uses `MD3DarkTheme` with custom green/amber colors.

| Theme Export | Base | Usage |
|-------------|------|-------|
| `CombinedDefaultTheme` | `MD3DarkTheme` | Default (dark mode) |
| `CombinedLightTheme` | `MD3LightTheme` | Light mode alternative |
| `useExtendedTheme()` | — | Hook for accessing theme in components |

Custom theme extensions: `appPadding: 20`, `roundness: 10`, `spacing: 10`.

### WW-Prefixed Components

The app has a custom component library in `src/components/ui/`. **Always check here before building new UI elements.**

| Component | Purpose |
|-----------|---------|
| `WWButton` | Standardised button |
| `WWText` | Typography with theme integration |
| `WWTextInput` | Form input with validation |
| `WWSelect` | Dropdown/picker; the label is optional |
| `FieldBox` | An input box with its title on the border and a "?" after it (Start Monitoring, Stop Monitoring, New and Edit Project) |
| `FieldGroup` | A panel a shade lighter than the screen that groups boxes; inputs inside take its colour |
| `ActionRow`, `ActionDialog` | An action: a quiet filled button showing its result, which runs in a closable popup |
| `WWScreenView` | Screen container with safe areas |
| `WWProgressBar` | Progress visualisation |

---

## Maps

### React Native Maps

**Provider:** Google Maps (both iOS and Android)

**Location:** [features/maps/](../../src/features/maps)

A marker is ringed when its camera's LoRaWAN check-ins need attention, by the states in
[`cameraHealth.ts`](../../src/utils/cameraHealth.ts) (#546). The module layout and the API key
setup are in [Maps.md](../resources/Maps.md).

---

## Hardware Integration

### Bluetooth Low Energy

**Package:** `react-native-ble-manager`

Communication with Wildlife Watcher cameras. Uses an event-driven architecture with typed command registry and session-based execution.

**Command definitions:** [ble/protocol/commandRegistry.ts](../../src/ble/protocol/commandRegistry.ts) — single source of truth for all BLE commands and response parsers

| Layer | Entry point | Purpose |
|-------|-------------|---------|
| Protocol | `src/ble/protocol/eventBus.ts` | Central event dispatcher (7 frozen event types + `any` wildcard) |
| Protocol | `src/ble/protocol/rxRouter.ts` | Binary/text classification from raw bytes |
| Protocol | `src/ble/protocol/commandRegistry.ts` | Typed command factories with success/failure matchers |
| Protocol | `src/ble/protocol/bleTransportController.ts` | Serialized command queue + exclusive transport lock |
| Session | `src/ble/session/createBleSession.ts` | Deterministic workflow execution API |
| Workflows | `src/ble/workflows/` | Shared deployment pipeline, OP reset, config verification |
| UI-only | `src/ble/messageClassifier.ts` | Log categorization for monitoring display |

For the full BLE module tree see [02-CODEBASE-GUIDE.md](./02-CODEBASE-GUIDE.md#srcble-ble-protocol-engine); for the hook inventory see [02-CODEBASE-GUIDE.md](./02-CODEBASE-GUIDE.md#srchooks-custom-hooks).

> [!IMPORTANT]
> **Critical timing constraint:** The device enters Deep Power Down (DPD) after 1000ms of inactivity. The device has a single-slot command buffer, so `bleTransportController` serializes commands and only one is in flight at a time.

**See:** [BLE Architecture Guide](../resources/BLE_Architecture.md) for complete patterns and firmware constraints.

### Firmware Updates (DFU)

**Package:** `@getquip/expo-nordic-dfu`

Over-the-air firmware updates using Nordic Semiconductor's DFU protocol. Handles DFU mode transitions, bootloader detection, and firmware image upload.

The update runs as a `connectedDevice` foreground service, so the app declares `FOREGROUND_SERVICE_CONNECTED_DEVICE` (`app.config.ts` and the tracked manifest). Without it Android 14 and later refuse the foreground service, and the library falls back to the background, where Android can stop the update if the phone locks (#577).

**Current limitations:**
- **ZIP format required** — Must use Nordic DFU-compatible ZIP packages for BLE (nRF) firmware
- **Himax AI processor** — Separate flow: the `.IMG` is first staged on the SD card via the BLE file-transfer pipeline, then flashed with `AI firmware <file> [crc]` + `reset`. See [Himax-Firmware-Update.md](../resources/Himax-Firmware-Update.md)
- **No SD card config** — Cannot write to `CONFIG.TXT` on the SD card (planned)

---

## Network & Connectivity

### NetInfo

**Package:** `@react-native-community/netinfo`

Read through `services/connectivityWatch.ts`, which also starts a sync when the connection comes
back (`reconnectSync.ts`).

---

## Expo Modules Used

| Package | Purpose |
|---------|---------|
| `expo-location` | GPS access |
| `expo-file-system` | File read/write |
| `expo-constants` | App configuration values |
| `expo-linking` | Deep linking |
| `expo-crypto` | UUID generation |
| `expo-secure-store` | Secure credential storage |
| `expo-clipboard` | Copy to clipboard |
| `expo-localization` | Locale detection |
| `expo-splash-screen` | Splash screen management |
| `expo-status-bar` | Status bar styling |
| `expo-updates` | OTA app updates |
| `expo-dev-client` | Development builds |

---

## Development Tools

### Testing

| Tool | Purpose | Command |
|------|---------|---------|
| Jest | Unit & integration tests | `npm test` |
| `@testing-library/react-native` | Component testing | — |
| Maestro | E2E UI testing | `npm run test:maestro` |

### Code Quality

| Tool | Purpose |
|------|---------|
| ESLint | Linting |
| Prettier | Code formatting |
| TypeScript | Static type checking |
| `tsc --noEmit` | Type-check without emitting (`npm run type-check`) |

### Build, Deploy & Version Control

| Tool | Purpose |
|------|---------|
| Git & GitHub | See the org-level [git-SKILL.md](https://github.com/wildlifeai/.github/blob/main/agents/git-SKILL.md) for branching, Conventional Commits, and CI rules |
| EAS (Expo Application Services) | Cloud builds for iOS and Android |
| Metro | JavaScript bundler |
| Babel | Transpiler |
| `patch-package` | Patching node_modules |

### Key Scripts

| Script | Purpose |
|--------|---------|
| `npm run android` | Build and run on Android |
| `npm run ios` | Build and run on iOS |
| `npm run schema:generate` | Regenerate WatermelonDB schema from Supabase types |
| `npm run schema:validate` | Validate schema consistency |
| `npm run types:cloud-dev` | Regenerate Supabase TypeScript types |
| `npm run type-check` | Run `tsc --noEmit` |

---

## Performance Considerations

- **FlatList** for long lists (not ScrollView)
- **useMemo / useCallback** for expensive computations
- **React.memo** for component memoisation
- **Hermes** engine for faster startup and lower memory usage
- WatermelonDB lazy-loads records — queries are fast even with large datasets

---

## Error Handling

| Area | Strategy |
|------|----------|
| BLE connection failures | Auto-retry with backoff; clear error screens |
| BLE command timeouts | Logged + user notification; configurable per-command timeout |
| Device disconnection | Detected via listeners; cleanup and navigation guard |
| Bluetooth/Location off | Navigation guard shows dedicated problem screens |
| Sync failures | Debounced retry; per-entity error tracking in `syncSlice` |
| Offline mode | Full local functionality via WatermelonDB |
| Sync conflicts | See [Conflict Resolution](./03-DATA-AND-SYNC.md#conflict-resolution) |
| Missing permissions | Guided flow via `AndroidPermissionsProvider` |

---

## Next Steps

1. [04-ENGINEER-CONSOLE.md](./04-ENGINEER-CONSOLE.md) — BLE commands, OP parameters, hardware testing
2. [05-DEVICE-FLOWS.md](./05-DEVICE-FLOWS.md) — Device deployment, monitoring, and retrieval
3. [02-CODEBASE-GUIDE.md](./02-CODEBASE-GUIDE.md) — Project structure, type architecture, and state management
4. [BLE_Architecture.md](../resources/BLE_Architecture.md) — BLE patterns and firmware constraints
5. [03-DATA-AND-SYNC.md](./03-DATA-AND-SYNC.md) — Offline-first architecture and sync

