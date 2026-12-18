# Seyru • Reproducible Signing & Release Runbook (M6 / R04 / R05)

> Never store signing keystores, passwords, `.p8` APNs keys, `.p12` certificates, or `.mobileprovision` files inside Git.

## 1. Android Debug APK & Signed Release AAB (`mobile/android`)
### Prerequisites
- Android SDK (API 36), Build-Tools `36.0.0`, NDK `27.1.12297006`, JDK 17.
- Upload keystore stored outside Git (e.g. `~/.secrets/seyru-upload.jks`).

### Build Commands
1. **Debug APK:**
   ```bash
   cd mobile/android
   ./gradlew assembleDebug
   sha256sum app/build/outputs/apk/debug/app-debug.apk
   ```
2. **Release AAB (with external signing env vars):**
   ```bash
   export SEYRU_UPLOAD_STORE_FILE=/absolute/path/outside/git/seyru-upload.jks
   export SEYRU_UPLOAD_STORE_PASSWORD=...
   export SEYRU_UPLOAD_KEY_ALIAS=seyru-upload
   export SEYRU_UPLOAD_KEY_PASSWORD=...
   cd mobile/android
   ./gradlew bundleRelease
   sha256sum app/build/outputs/bundle/release/app-release.aab
   ```
3. **Validate Bundle & 16 KB Alignment:**
   - Run `bundletool validate --bundle=app/build/outputs/bundle/release/app-release.aab`.
   - Verify ELF `LOAD` segment alignment (`16384`) across all `.so` files in `lib/arm64-v8a/` and `lib/x86_64/`.

## 2. iOS Simulator Build, Archive & Signed IPA (`mobile/ios`)
### Prerequisites
- macOS with Xcode 26+, iOS 26 SDK, CocoaPods, Apple Developer Team membership, and provisioning profiles managed via Xcode / App Store Connect API key outside Git.

### Build Commands
1. **Install Pods:**
   ```bash
   cd mobile/ios && pod install
   ```
2. **Simulator Build (x86_64/arm64):**
   ```bash
   xcodebuild -workspace Seyru.xcworkspace -scheme Seyru \
     -configuration Debug -sdk iphonesimulator \
     -destination 'platform=iOS Simulator,name=iPhone 16 Pro Max' build
   ```
3. **Release Archive & Signed IPA:**
   ```bash
   xcodebuild -workspace Seyru.xcworkspace -scheme Seyru \
     -configuration Release -sdk iphoneos \
     -archivePath ../../release/ios/Seyru.xcarchive archive
   xcodebuild -exportArchive \
     -archivePath ../../release/ios/Seyru.xcarchive \
     -exportOptionsPlist /absolute/path/outside/git/ExportOptions.plist \
     -exportPath ../../release/ios/export
   shasum -a 256 ../../release/ios/export/Seyru.ipa
   ```

## 3. Store & Web Release Validation
1. Copy `store/operator.example.json` to an absolute path outside Git, fill operator-approved legal/contact fields, and run:
   ```bash
   python3 tools/pages.py /absolute/path/outside/git/operator.json
   ```
2. Capture all 6 screens per platform on matching simulator/AVD using `tools/capture.py`.
3. Complete `store/disclosures.csv` (`VERIFIED ...`), `store/reviewer-notes.txt`, and `release/*.md` evidence reports.
4. Run `python3 tools/check.py --release`.
