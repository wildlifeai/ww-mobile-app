# Maps Feature

## Overview

The app uses `react-native-maps` with `PROVIDER_GOOGLE` on both platforms for deployment location display and map interactions. The maps feature lives in `src/features/maps/` as a self-contained module.

---

## Architecture

```
src/features/maps/
├── components/
│   ├── BasicMapView.tsx             # Core map with Google provider, gesture handling
│   ├── DeploymentMarker.tsx         # Deployment location pins
│   ├── DeploymentCard.tsx           # Deployment info card overlay
│   ├── MapControls.tsx              # Zoom, center-on-user, map type controls
│   ├── LocationPermissionPrompt.tsx # Permission request UI
│   └── PinMap.tsx                   # Satellite map with one pin to drag onto the camera (#601)
├── hooks/
│   ├── useLocation.ts               # Location permission & tracking (expo-location)
│   └── useMapRegion.ts              # Map viewport/region management
├── screens/
│   └── MapScreen.tsx                # Main map screen (used in tab navigation)
├── types/
│   └── index.ts                     # MapRegion, MapType, MapViewConfig types
└── index.ts                         # Exports MapScreen
```

`PinMap` is the one component used from outside the feature, imported from its own file: Start
Monitoring's "Where is the camera?" (`StartLocationPicker`) and the Deployment Location screen
place a deployment with it ([05-DEVICE-FLOWS.md](../onboarding/05-DEVICE-FLOWS.md#part-4-correcting-a-deployments-location)).

A deployed camera's marker is ringed when its LoRaWAN check-ins, read live, need attention, by
the states in [`cameraHealth.ts`](../../src/utils/cameraHealth.ts) (#546). The marker's card opens
the Monitoring Summary, whose Remote check-in card shows the last check-in.

### Key Design Decisions

- **`PROVIDER_GOOGLE`** on both platforms for visual consistency
- **`expo-location`** over `@react-native-community/geolocation` (better Expo integration)
- **Gesture-only region updates** — `handleRegionChangeComplete` ignores programmatic changes to prevent infinite loops
- **5-second location interval** with `balanced` priority for battery efficiency
- **No Location Accuracy dialog.** The Map tab's requests pass `mayShowUserSettingsDialog: false`
  and its first fix is asked for once, so Google's dialog never opens there; it looped until
  #660 ([traps.md](../../.agents/skills/references/traps.md))
- **Custom controls** — built-in Android toolbar disabled, custom `MapControls` used instead

---

## Google Maps API Setup

### Environment Variables

Create `.env.local` in the project root (gitignored):

```bash
GOOGLE_MAPS_API_KEY_ANDROID=your_android_key_here
GOOGLE_MAPS_API_KEY_IOS=your_ios_key_here
```

For EAS cloud builds:

```bash
eas secret:create --scope project --name GOOGLE_MAPS_API_KEY_ANDROID --value "your_key"
eas secret:create --scope project --name GOOGLE_MAPS_API_KEY_IOS --value "your_key"
```

### Expo Config

`app.config.ts` reads the environment variables and passes them to the native SDKs:

- **iOS:** react-native-maps' own config plugin, `["react-native-maps", { iosGoogleMapsApiKey }]`.
  It adds the `react-native-maps/Google` pod to the Podfile and the key to `Info.plist`.
  Since react-native-maps 1.27 (the Expo SDK 55 upgrade) the old `react-native-google-maps` pod
  is gone, so `ios.config.googleMapsApiKey` must stay unset: Expo's built-in maps plugin still
  adds that pod for it, and pod install fails with "No podspec found for
  `react-native-google-maps`". `plugins/withGoogleMapsKey.js` adds the `GMSServices` call in the
  AppDelegate, and `plugins/withReactNativeMapsModularHeaders.js` fixes its headers for static
  frameworks.
- **Android:** `android.config.googleMaps.apiKey`.

### Google Cloud Console

1. **Enable APIs** at https://console.cloud.google.com/apis/library:
   - ✅ Maps SDK for Android (required)
   - ✅ Maps SDK for iOS (required)
   - ✅ Geolocation API (optional, improves accuracy)

2. **Configure key restrictions** at https://console.cloud.google.com/google/maps-apis/credentials:

   | Build | Package Name | SHA-1 |
   |-------|-------------|-------|
   | Development | `com.wildlife.wildlifewatcher.expo` | `5E:8F:16:06:2E:A3:CD:2C:4A:0D:54:78:76:BA:A6:F3:8C:AB:F6:25` |
   | Production, Play installs | `com.wildlife.wildlifewatcher` | App signing key, `21:53:CC:5D:…` (full value: Play Console, App integrity, App signing, *Classical key*) |
   | Production, EAS `preview` and `staging` APKs | `com.wildlife.wildlifewatcher` | Upload key `wildlifeUpload`, `CD:47:78:B7:08:CC:79:D6:C7:2B:1D:53:2D:A1:04:CF:7B:A0:6B:D2` |
   | Production, Play installs on Android 12 and older | `com.wildlife.wildlifewatcher` | Previous app signing key, `7C:44:45:EB:DD:A7:E7:01:E8:98:64:42:18:69:73:71:E7:8E:C4:3D` |

   > [!NOTE]
   > On **iOS** the bundle ID switches on `APP_VARIANT` in `app.config.ts`. On **Android**
   > it does not: `android/` is committed, so prebuild never regenerates it and that logic
   > is dead. The Android suffix comes from `applicationIdSuffix '.expo'` on the debug
   > buildType in `android/app/build.gradle`, which is why the SHA-1 above is this repo's
   > `android/app/debug.keystore` rather than a developer's personal one.
   >
   > That entry therefore covers **local debug builds only**. EAS `preview` and `staging`
   > builds are release-type: they keep the production package name and are signed with the
   > EAS upload key, so maps in those builds depend on the Production row. Since December 2026
   > the EAS upload key and Google's app signing key are separate keys
   > ([Expo-EAS-Guide](Expo-EAS-Guide.md#two-keys-google-signs-eas-uploads)), so the Production
   > package needs both SHA-1s registered: the upload key's for `preview` and `staging` APKs,
   > the app signing key's for Play installs. The third row is the old shared key. Play still
   > signs updates for Android 12 and older with it, so it stays while the app supports those
   > versions ([Expo-EAS-Guide](Expo-EAS-Guide.md#the-legacy-app-signing-key-stays-registered)).

3. **Restrict API access** to Maps SDK for Android, Maps SDK for iOS, and Geolocation API only.

---

## Usage

### Screen Integration

```typescript
// Already wired in tab navigation
import { MapScreen } from "../../features/maps"
export const Maps = MapScreen
```

### Using Components Directly

```typescript
import { BasicMapView } from '../features/maps/components/BasicMapView';
import { MapControls } from '../features/maps/components/MapControls';
import { useLocation } from '../features/maps/hooks/useLocation';
import { useMapRegion } from '../features/maps/hooks/useMapRegion';

const MyMapScreen = () => {
  const { location, permissions, requestPermissions } = useLocation();
  const { region, zoomIn, zoomOut, resetToUserLocation, mapRef } = useMapRegion();

  return (
    <BasicMapView
      region={region}
      onRegionChangeComplete={setRegion}
      mapRef={mapRef}
    >
      <MapControls
        onZoomIn={zoomIn}
        onZoomOut={zoomOut}
        onCenterUser={() => resetToUserLocation(location)}
        onMapTypeChange={setMapType}
        currentMapType={mapType}
      />
    </BasicMapView>
  );
};
```

---

## Troubleshooting

| Symptom | Check |
|---------|-------|
| Transparent map / spinner | Maps SDK for Android not enabled in Cloud Console |
| Key not working after setup | Wait 5 min; verify package name + SHA-1 match exactly |
| Tiles load in dev but not prod | Different package name — add production entry to key restrictions |
| Still broken | Temporarily remove all key restrictions to isolate the issue |

---

## References

- [Google Maps Android SDK setup](https://developers.google.com/maps/documentation/android-sdk/get-api-key)
- [react-native-maps](https://github.com/react-native-maps/react-native-maps)
- [expo-location](https://docs.expo.dev/versions/latest/sdk/location/)

*Last Updated: December 6, 2026*
