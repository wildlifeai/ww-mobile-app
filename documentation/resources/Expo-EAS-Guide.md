# Expo & EAS Guide

> **Related**: [publishing_guide.md](publishing_guide.md) (store submission), [.env.example](../../.env.example) (environment variables), [Maps.md](Maps.md) (Maps API keys).

## Overview

Wildlife Watcher uses **Expo SDK 55** with a hybrid approach: Expo tooling for builds and configuration, plus native modules (BLE, Maps, DFU) that require a development client.

**Key files**: `app.config.ts` (app configuration), `eas.json` (build profiles), `metro.config.js` (bundler)

## Development Workflow

### Expo Go vs Development Client

| Feature | Expo Go | Development Client |
|---------|---------|-------------------|
| Setup | Install from store | Build once with EAS |
| Native modules (BLE, Maps) | ❌ | ✅ |
| Hot reload | ✅ | ✅ |
| Use for | UI/layout work | Full feature testing |

```bash
# Quick UI testing (no native modules)
npx expo start

# Full functionality (requires dev client build)
npx expo start --dev-client
```

### Daily Development

```bash
# Start dev server (after dev client is installed on device)
npx expo start --dev-client

# If network issues (WSL2, firewall)
npx expo start --dev-client --tunnel

# Clear bundler cache
npx expo start --clear
```

**Keyboard shortcuts in Metro terminal**: `r` = reload, `d` = debug menu

### When You Need a New Build

You only need to rebuild the dev client when:
- Adding/removing native modules
- Changing permissions in `app.config.ts`
- Updating `eas.json` build config

JS/TS changes, UI updates, Redux, and navigation changes work with hot reload — no rebuild needed.

## EAS Build Profiles

Configured in `eas.json`:

| Profile | Output | `EXPO_PUBLIC_SUPABASE_ENV` | Purpose |
|---------|--------|---------------------------|---------|
| `e2e` | APK (internal) | `cloud-dev` | CI builds, locally on the runner, for the Maestro flows; release-type so the bundle is in the APK; signed with a throwaway key, never the release one |
| `e2e-staging` | as `staging` | `cloud-staging` | CI builds for a pull request into `main`; `staging` with the same throwaway key |
| `development` | APK/IPA (internal) | *(unset — falls back to the local `.env`)* | Dev client for testing |
| `staging` | APK/IPA (internal) | `cloud-staging` | Pre-production validation |
| `preview` | APK/IPA (internal) | `cloud-dev` | Internal team testing |
| `production` | AAB/IPA (stores) | `cloud-staging` | Store submission |

> [!NOTE]
> `eas.json` selects the Supabase instance by **environment name**, not by project ref. The mapping from name to URL/key lives in [`src/config/environments.ts`](../../src/config/environments.ts). Regenerate this table from `eas.json` rather than editing it by hand.

### Build Commands

```bash
# Development client (one-time, then use hot reload)
eas build --profile development --platform android

# Preview (staging)
eas build --profile preview --platform all

# Production (for store submission)
eas build --profile production --platform all

# Check build status
eas build:list

# Clear cache if build fails
eas build --profile development --platform android --clear-cache
```

## Environment Variables

### How It Works

1. **Build-time Configuration (`eas.json`)**: Environment variables are defined in the `env` blocks.
2. **Dynamic Injection (EAS Dashboard)**: Sensitive variables (URLs, Keys) are stored in the Expo Dashboard (Project Settings → Environment variables) and automatically injected by EAS at build-time.
3. **App Configuration (`app.config.ts`)**: Reads variables via `process.env` and exposes them to the app bundle via the `extra` object.
4. **Runtime Access**: The app reads `Constants.expoConfig?.extra` through the `EnvironmentManager`.

### EAS Secrets and Visibility (CRITICAL)

EAS has strict rules about environment variable visibility and interpolation:

| Visibility | Hidden in UI/Logs? | Works with `${...}` in `eas.json`? | Allows `EXPO_PUBLIC_` prefix? |
|------------|--------------------|------------------------------------|-------------------------------|
| **Plain text** | No | ✅ Yes | ✅ Yes (but discouraged for keys) |
| **Sensitive** | Yes (Logs `*****`) | ✅ Yes | ❌ No (Will cause warnings) |
| **Secret** | Yes (Completely) | ❌ **No** (Resolves to literal string) | ❌ No |

**The Golden Rule for Secrets (e.g., Supabase Keys):**
Do NOT use `${...}` interpolation in `eas.json` for secrets stored on the Expo dashboard.
Instead, create the variables on the dashboard natively without suffixed environment names (e.g., strictly `SUPABASE_URL` and `SUPABASE_ANON_KEY` mapped directly to the active `preview` or `production` EAS Environment tabs with **Sensitive** visibility). Then read them directly in `app.config.ts`:

```typescript
// app.config.ts
extra: {
  supabaseUrl: process.env.SUPABASE_URL, // Injected directly by EAS based on the active profile environment
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY,
}
```

> [!CAUTION]
> **expo-doctor and the committed native folders**: because `android/` is tracked and prebuild
> runs before a build, `expo-doctor` would warn on every run that EAS will not sync
> `app.config.ts` into it. That check is off in `package.json`
> (`expo.doctor.appConfigFieldsNotSyncedCheck.enabled: false`); the other checks run in CI
> (`.github/workflows/expo-doctor.yml`), with the few packages they skip and why listed in the
> Testing Guide. Turn it back on if the project ever moves to generated native folders.

> **Native File Secret Leaks (Bare Workflow)**: Do NOT use `process.env.SECRET_KEY` in `app.config.ts` for native configuration fields like `android.config.googleMaps.apiKey`. Running `npx expo prebuild` locally will write the raw secret directly into `AndroidManifest.xml` and `Info.plist`. Since `android/` and `ios/` folders are tracked in version control, committing them will leak your secrets to GitHub! Instead, use Gradle placeholders (e.g., `"${GOOGLE_MAPS_API_KEY_ANDROID}"`) in `app.config.ts` so `prebuild` writes the placeholder, and resolve it dynamically in `build.gradle` or native code.

### Accessing Config in Code

```typescript
// ✅ Correct — via expo-constants (after being mapped in app.config.ts)
import Constants from 'expo-constants'
const url = Constants.expoConfig?.extra?.supabaseUrl

// ✅ Correct — via EnvironmentManager (supports runtime switching)
import { getEnvironmentConfig } from "../config/EnvironmentManager"
const config = await getEnvironmentConfig()

// ❌ Wrong — Bypasses the EnvironmentManager, which is the single source of truth for runtime config.
const url = process.env.EXPO_PUBLIC_SUPABASE_URL
```

### Local Development

Copy `.env.example` → `.env.local` and fill in your keys. Local builds will load these from the `.env` file via Expo's dot-env support.

> [!NOTE]
> `EXPO_PUBLIC_` prefixed vars are automatically embedded into the client bundle at build time. Non-prefixed vars are strictly build-time only, and must be explicitly mapped in `app.config.ts` `extra` to be available at runtime.

## Android Keystores

### Two keys: Google signs, EAS uploads

Since December 2026 the app uses Play app signing with two separate keys:

| Key | Held by | Signs |
|---|---|---|
| App signing key | Google (Play Console, Test and release, App integrity, Play app signing) | Every install from Google Play |
| Upload key, alias `wildlifeUpload` | EAS, for every release-type profile | `production` builds before Play re-signs them, and the `preview` and `staging` APKs, which are installed directly |

Until then one key did both jobs. Its keystore (alias `wildlifeProd`) was printed into public
Actions logs by failed CI builds, so Play upgraded the app signing key and the upload key was
reset. A leaked upload key is now fixable by an upload key reset alone; Play allows one app
signing key upgrade a year. CI never fetches either key (see the tooling skill).

### Replacing the upload key

1. Make the new key on your own machine with `keytool -genkeypair` (PKCS12, RSA 2048), export its
   certificate, and keep the `.jks` and its password out of the repository and out of chat.
2. Play Console, App integrity, **Request upload key reset**, and upload the certificate. Google
   emails when the new key is active, usually within two days; until then the old key still
   uploads.
3. Once it is active, in this repository's folder (Windows: plain PowerShell, and `npx.cmd` if
   the execution policy blocks `npx`):

   ```bash
   npx eas-cli@latest whoami        # log in with `npx eas-cli@latest login` if needed
   npx eas-cli@latest credentials -p android
   ```

   Choose the `production` profile, **Keystore: Manage everything needed to build your project**,
   **Set up a new keystore**, answer **No** to generating one, and give the `.jks` path, the alias
   and both passwords. Check `preview` and `staging` afterwards: if they say they use the same
   credentials, nothing more is needed. The keystore is stored on Expo's side for the project, so
   any checkout works. Selecting Keystore again shows the new SHA-1.
4. Add the new upload key's SHA-1 wherever the old one is registered: the Android OAuth client
   for Google sign-in, the Maps API key's Android restriction ([Maps.md](Maps.md)) and Firebase if
   an Android app is registered there. After an app signing key upgrade, add Google's new app
   signing SHA-1 too, since Play installs carry that one.
5. Check: a `production` build submitted to the internal track is accepted, and a `preview` build
   signs in with Google and shows the map. Then remove the old keystore from EAS. Remove an old
   SHA-1 only if it was an upload key alone (see below).

### The legacy app signing key stays registered

After an app signing key upgrade, Play signs new installs and updates on Android 13 and later with
the new key, but keeps updating phones on **Android 12 and older with the previous key**. That key
is listed under *Previous app signing keys* in Play Console. So the previous key's SHA-1
(`7C:44:45:EB:…`, the old `wildlifeProd`) stays on the Maps key and on its Android OAuth client,
with that client's ID kept in Supabase, for as long as the app supports Android 12. Removing them
breaks the map and Google sign-in on those phones. Revisit when `minSdkVersion` reaches 33.

EAS itself needs none of the old keys: since 18 December 2026 its only Android keystore is
`wildlifeUpload` (SHA-1 `CD:47:78:B7:…`), and Google holds both app signing keys.

### Debug Keystore (Local Development)

Local builds use the debug keystore at `~/.android/debug.keystore` (auto-generated by Android SDK). The `build.gradle` conditionally loads release keystores only when present, which allows dev builds without release keystore files.

> [!CAUTION]
> Don't delete the upload keystore from EAS before its replacement is set up and accepted by
> Play: without one, no release can be uploaded until Google approves a reset.

### SHA-1 Fingerprint Issues

If Google Play rejects builds due to SHA-1 mismatch:
1. Check EAS key: `npx eas-cli@latest credentials -p android`, then Keystore, for the SHA-1
2. Check Play Console: Test and release, App integrity, Play app signing, **Upload key**
3. Fix: set the matching keystore in EAS, or request an upload key reset as above

## Account & Project Setup

```bash
# Login
npx expo login

# Check project info
eas project:info

# Switch account (if authorization errors)
npx eas logout
npx eas login
# Then clear owner/projectId from app.config.ts and run:
npx eas init
```

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Build fails | `eas build --clear-cache`; check `eas build:list` for logs |
| Env vars not loading | Check `eas.json` env block; verify `app.config.ts` reads them |
| Device can't connect to Metro | Try `--tunnel` mode; check firewall; `adb reverse tcp:8081 tcp:8081` |
| `maestro: command not found` on EAS | Maestro is local-only, not for cloud builds |
| `releaseStatus` error on Play | Set `"releaseStatus": "draft"` in `eas.json` if store listing incomplete |

## Official Resources

- [EAS Build docs](https://docs.expo.dev/build/introduction/)
- [EAS credentials](https://docs.expo.dev/app-signing/app-credentials/)
- [Environment variables](https://docs.expo.dev/build-reference/variables/)
- [eas.json reference](https://docs.expo.dev/build-reference/eas-json/)

---

**Last Updated**: 2026-03-22
