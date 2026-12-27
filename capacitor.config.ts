import type { CapacitorConfig } from '@capacitor/cli';

// Capacitor shell configuration for the local-first iOS app.
// The native Xcode project lives under ios/ and the native bridges live in the
// local plugin package native/serialstead-native; see docs/IOS_SETUP.md for
// the full runbook (Xcode signing, CloudKit capability, StoreKit product,
// privacy manifest, TestFlight, and App Review notes).
//
// `webDir` points at the app-mode bundle built by `npm run build:app`
// (scripts/build_ui.py --app -> dist/app). `dist/` and the generated copy
// under ios/App/App/public are gitignored; never commit generated app output.
//
// All identity values here are placeholders. Replace `appId` with the real
// reverse-DNS bundle identifier locally in Xcode / App Store Connect during
// setup; never commit real identity values.
const config: CapacitorConfig = {
  appId: 'com.example.serialstead',
  appName: 'Serialstead',
  webDir: './dist/app',
};

export default config;
