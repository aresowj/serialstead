# iOS app setup (macOS runbook)

This runbook takes the repo from a clean checkout to a TestFlight build of the
local-first iOS app. The native shell lives in `ios/` (Capacitor 7) and the
native bridges live in the local plugin package `native/serialstead-native/`.
The app-mode web bundle is built into `dist/app` (`npm run build:app`), which is
gitignored and copied into the app by `npx cap sync ios`.

## Placeholders

The committed project and config use placeholders only:

| Value | Placeholder |
| --- | --- |
| Bundle identifier (`appId`) | `com.example.serialstead` |
| App name | `Serialstead` |
| Web bundle directory (`webDir`) | `./dist/app` |
| StoreKit product id | `sync-unlock` (non-consumable) |
| CloudKit container | default iCloud container configured in Xcode (for example `iCloud.com.example.serialstead` locally) |
| CloudKit zone | `LibraryZone` (created on first sync) |

Never commit a real team id, bundle id, hostname, username, or bucket name.
Replace the placeholder locally in Xcode / App Store Connect.

## 1. Install dependencies and build the app bundle

Prerequisites: Node 24, Python 3.12, Xcode 16+ with command-line tools,
CocoaPods (`brew install cocoapods`), and an Apple Developer Program
membership.

```bash
npm ci
npm run build:app      # runs scripts/build_ui.py --app -> dist/app
```

`npm run build:app` compiles the UI with `LIBRARY_APP` defined and writes
`dist/app` with its own hashed assets, icons, and copied webfonts. It does not
touch the committed web build in `public/`. Verify `dist/app/index.html` exists
before continuing.

Re-run `npm run build:app && npx cap sync ios` after every UI or native change
before building in Xcode.

## 2. Sync the iOS project

The Xcode project is committed under `ios/`; do not run `npx cap add ios`
(it would regenerate and discard the committed native files).

```bash
npm run build:app
npx cap sync ios        # copies dist/app, updates plugins/Podfile/packageClassList
cd ios/App && pod install
```

Open `ios/App/App.xcworkspace` in Xcode (use the workspace, not the `.xcodeproj`,
so CocoaPods picks up `SerialsteadNative`).

Syncing copies `dist/app` to `ios/App/App/public` and writes the Capacitor
config/plugin list under `ios/App/App/`; those generated files are gitignored
by `ios/.gitignore`. `native/serialstead-native` is linked through the Podfile
as the `SerialsteadNative` pod, and its Swift plugins are registered
automatically via `packageClassList` in `capacitor.config.json`:

- `LibrarySQLitePlugin` (`window.Capacitor.Plugins.LibrarySQLite`)
- `StoreKitBridgePlugin` (`window.Capacitor.Plugins.StoreKitBridge`)
- `CloudKitBridgePlugin` (`window.Capacitor.Plugins.CloudKitBridge`)

## 3. Xcode signing and capabilities

Open `ios/App/App.xcworkspace` in Xcode:

1. Select the **App** target → **Signing & Capabilities**.
2. Set a real **Bundle Identifier** (replacing
   `com.example.serialstead`) and select your **Team**.
3. Add the **iCloud** capability and enable **CloudKit**.
4. Create/select a CloudKit container (e.g.
   `iCloud.com.example.serialstead` locally) and enable the services the
   sync layer needs (private database, CloudKit sync). The CloudKit bridge
   uses `CKContainer.default()`, so the first enabled container is the one it
   sees.
5. Confirm the deployment target and version/build numbers. The app targets
   iOS 14, with StoreKit 2 and CloudKit sync features available on iOS 15+.

## 4. Local-first app data and native bridges

- **Local SQLite**: the `LibrarySQLite` plugin (`LibrarySQLitePlugin.swift`)
  exposes `open`/`close`/`execute`/`query`/`batch` over the system `SQLite3`
  library and stores the database at
  `Application Support/Serialstead/library.sqlite3`. In the app build
  (`LIBRARY_APP`), `src/ui/lib/data/index.js` selects the local backend
  (`src/ui/lib/data/local-api.js`) when a bridge is present on
  `window.LIBRARY_SQLITE_BRIDGE` or `window.Capacitor.Plugins.LibrarySQLite`;
  the local backend runs the embedded schema (`local-schema.js`) on first use
  and mirrors the Worker API for works, chapters, versions, tags, progress,
  bookmarks, search, and text import. Server-only endpoints (AI assists,
  cover generation, URL/TOC import, follow, illustrations) return
  `501 unsupported_in_app` in app mode instead of making network calls. The
  web build still uses the Worker backend.
- **StoreKit**: `StoreKitBridge` (`StoreKitBridgePlugin.swift`) exposes
  `isAvailable`, `getProduct`, `purchase`, `restorePurchases`, and
  `isUnlocked` for the non-consumable `sync-unlock` product via StoreKit 2
  (iOS 15+ guard). `src/ui/lib/native/storekit.js` is the JS facade; it fails
  closed (returns false/null) when the bridge is absent.
- **CloudKit**: `CloudKitBridge` (`CloudKitBridgePlugin.swift`) exposes
  `available`, `push`, and `pullSince` using the private database's
  `LibraryZone`. Record types map `works→Work`, `chapters→Chapter`,
  `chapter_versions→ChapterVersion`, `bookmarks→Bookmark`, and
  `reading_progress→ReadingProgress`; `body_text`/`cover` strings over 1 MB
  use `CKAsset`; tombstones use the `Tombstone` record type; the sync cursor
  is a serialized `CKServerChangeToken`. `src/ui/lib/sync/cloudkit.js`
  implements the shared `SyncProvider` contract and gates availability on the
  `sync-unlock` entitlement plus iCloud account status. CloudKit sync is
  optional and local-first; the core reader does not require it. The native
  bridges and JS facades are wired for UI/sync-engine integration; a dedicated
  sync/purchase settings screen is not part of the shell yet.

## 5. StoreKit product

In **App Store Connect → My Apps → [app] → In-App Purchases**:

1. Create a **non-consumable** product with product id `sync-unlock`.
2. Set a reference name and price tier, and add a localized display
   name/description.
3. Complete the App Store review screenshot and metadata for the IAP.
4. The app reads `sync-unlock` through `StoreKitBridge` on
   `window.Capacitor.Plugins` (facade in `src/ui/lib/native/storekit.js`).

## 6. Privacy manifest

`ios/App/App/PrivacyInfo.xcprivacy` is already in the repo and registered in
the App target's Resources build phase:

- `NSPrivacyTracking`: `false`.
- `NSPrivacyCollectedDataTypes`: empty (**Data Not Collected**). The library is
  on-device; no analytics or tracking SDKs.
- `NSPrivacyAccessedAPITypes`: declares UserDefaults (`CA92.1`), File Timestamp
  (`C617.1`), and Disk Space (`E174.1`) with reason codes for the app and
  Capacitor/plugin APIs.
- `NSPrivacyTrackingDomains`: empty.

Keep the manifest in sync with any plugin added later.

## 7. Icon and launch screen

- `ios/App/App/Assets.xcassets/AppIcon.appiconset/AppIcon-512@2x.png` is a
  **1024×1024** opaque RGB PNG (no alpha/transparency) derived from the app
  icon; replace it with a final branded icon if desired.
- `ios/App/App/Base.lproj/LaunchScreen.storyboard` is a neutral system
  background with the centered app name; no deprecated launch images are used.
- Check the icon and launch screen in both light and dark appearance.

## 8. TestFlight

1. In Xcode select a real device or **Any iOS Device (arm64)** as the
   destination.
2. **Product → Archive** (Release configuration, real team).
3. In the Organizer: **Distribute App → App Store Connect → Upload**.
4. Fill in export compliance (no custom encryption beyond OS/HTTPS).
5. Complete Test Information and add internal/external testers in App Store
   Connect → TestFlight.
6. Install on a physical device via TestFlight and smoke-test: offline open,
   file import, reading progress, search, bookmarks, and — when StoreKit/
   CloudKit are configured — the `sync-unlock` purchase/restore flow.

## 9. App Review notes

Prepare review notes addressing common guidelines:

- **4.2 (minimum functionality):** the app is a full offline local library
  with on-device storage, file import, reading, search, bookmarks, and export;
  it works without a network or account.
- **17+ rating:** if user-imported content can include adult material, select
  the appropriate age rating (17+ / mature) in App Store Connect rather than
  claiming a lower rating.
- **5.1.1 privacy:** include a privacy policy URL placeholder in App Store
  Connect metadata (e.g. `https://library.example.com/privacy`) and state that
  data stays on-device, with no account required and no data collection.
- Mention that the `sync-unlock` IAP is a one-time non-consumable unlock for
  optional sync; the core reader is free.
- Provide review steps: open the app, import a sample file, read, and (if
  available) test restore purchases.

## 10. Release checklist

- [ ] `npm run build:app && npx cap sync ios && (cd ios/App && pod install)`
- [ ] Real bundle id + team set in Xcode (placeholder removed from the binary)
- [ ] iCloud/CloudKit capability enabled with a container
- [ ] `sync-unlock` non-consumable product live in App Store Connect
- [ ] `PrivacyInfo.xcprivacy` present with Data Not Collected + required APIs
- [ ] 1024×1024 icon and launch screen configured
- [ ] TestFlight build installed and smoke-tested
- [ ] Review notes, age rating, and privacy-policy URL in metadata
