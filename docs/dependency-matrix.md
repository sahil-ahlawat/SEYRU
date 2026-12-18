# Seyru • Dependency & Version Matrix (Audited 2026-12-18)

| Component | Installed / Pinned | Latest Upstream Checked | Chosen Version | Upstream Source | Support Status | Rationale / Exception |
|---|---|---|---|---|---|---|
| Go toolchain | `1.24.0` | `1.27.5` | `1.24.0` | https://go.dev/dl/ | Supported | Matches local sandbox & CI baseline (`CGO_ENABLED=0` reproducible builds) |
| `github.com/go-chi/chi/v5` | `v5.3.2` | `v5.3.2` | `v5.3.2` | https://github.com/go-chi/chi | Active | Zero-dep idiomatic HTTP router |
| `github.com/coder/websocket` | `v1.8.12` | `v1.8.17` | `v1.8.12` | https://github.com/coder/websocket | Active | Pinned in `go.mod` / `go.sum`; upgrade via weekly Dependabot PR |
| `modernc.org/sqlite` | `v1.34.5` | `v1.64.0` | `v1.34.5` | https://gitlab.com/cznic/sqlite | Active | Pure-Go SQLite WAL compatible with Go `1.24.0` (`CGO_ENABLED=0`) |
| `github.com/google/uuid` | `v1.6.0` | `v1.6.0` | `v1.6.0` | https://github.com/google/uuid | Active | Current stable |
| Nginx (OCI API VM) | Ubuntu LTS distro pkg | `1.27.3` (Docker dev) | Distro patched (`1.24+`) / `1.27.3-alpine` | https://nginx.org/ | LTS security patched | Uses Ubuntu `unattended-upgrades` on VMs; pinned SHA digest in Compose |
| Certbot | Ubuntu LTS distro pkg | Current distro | Distro patched | https://certbot.eff.org/ | Active | Managed via `systemd` `certbot.timer` |
| Coturn | Ubuntu LTS distro pkg | `4.6.3` / `4.19.2-r0` | Distro patched / `4.6.3-alpine` | https://github.com/coturn/coturn | Active | Hardened config; pinned Docker SHA digest for local Compose |
| Node.js | `20.20.2` | `20.x` LTS | `20` | https://nodejs.org/ | Active LTS | Matches RN `0.76` & ESLint tooling |
| React Native | `0.76.6` | `0.89.1` | `0.76.6` | https://github.com/facebook/react-native | Supported | Stable bare RN with matched `gradle-plugin` `8.11.1` + AGP `8.6.0`; RN `0.89` requires React 19 & New Arch migration |
| React | `18.3.1` | `19.3.1` | `18.3.1` | https://react.dev/ | Supported | Paired to RN `0.76.6` |
| TypeScript | `5.7.2` | `7.1.2` | `5.7.2` | https://www.typescriptlang.org/ | Supported | Paired to `@react-native/typescript-config@0.76.6` |
| `react-native-webrtc` | `124.0.4` | `155.0.2` | `124.0.4` | https://github.com/react-native-webrtc/react-native-webrtc | Supported | Verified M124 `JitsiWebRTC` with RN `0.76.6` |
| `react-native-svg` | `15.11.1` | `15.16.2` | `15.11.1` | https://github.com/software-mansion/react-native-svg | Active | Verified autolinking with RN `0.76.6` |
| `react-native-safe-area-context` | `4.14.0` | `5.11.1` | `4.14.0` | https://github.com/th3rdwave/react-native-safe-area-context | Active | Compatible with RN `0.76.6` legacy/paper bridge |
| `libsignal` (Android & iOS) | `0.58.2` | `0.109.3` | `0.58.2` | https://github.com/signalapp/libsignal | AGPL-3.0 | Pinned with verified prebuild SHA-256 `b93bd716...`; upgrade evaluated via weekly Dependabot + native build test |
| Android SDK / NDK / Gradle / JDK | API 36 / NDK `26.1.10909125` / Gradle `8.11.1` / JDK `17` | API 36 / AGP `8.6+` | API 36 / `26.1.10909125` / `8.11.1` / `17` | https://developer.android.com/ | Supported | Satisfies Play Store target API 36 + 16 KB page alignment |
| macOS / Xcode Runner | `macos-15` | `macos-15` (Xcode 16+) | `macos-15` | https://github.com/actions/runner-images | Supported | Supports iOS 16+ deployment target & Simulator tests |
| GitHub Actions (`checkout`, `setup-*`, `gradle`, `upload/download-artifact`) | Pinned full SHAs | Current v4/v5 tags | Pinned full SHAs | https://github.com/actions | Active | Weekly Dependabot updates enabled in `.github/dependabot.yml` |
