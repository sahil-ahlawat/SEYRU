# Seyru • Dependency & Version Matrix (Audited & Upgraded 2026-12-18)

| Component | Previous | Upgraded / Pinned | Latest Upstream Checked | Upstream Source | Support Status | Notes |
|---|---|---|---|---|---|---|
| Go toolchain | `1.24.0` | `1.24.0` | `1.27.5` | https://go.dev/dl/ | Supported | Matches local sandbox & CI (`CGO_ENABLED=0`) |
| `github.com/go-chi/chi/v5` | `v5.3.2` | `v5.5.0` | `v5.5.0` | https://github.com/go-chi/chi | Active | Upgraded to latest Go 1.24-compatible |
| `github.com/coder/websocket` | `v1.8.12` | `v1.8.14` | `v1.8.17` | https://github.com/coder/websocket | Active | Upgraded to highest Go 1.24-compatible (`v1.8.16+` requires Go >= 1.26) |
| `modernc.org/sqlite` | `v1.34.5` | `v1.46.1` | `v1.64.0` | https://gitlab.com/cznic/sqlite | Active | Upgraded to highest Go 1.24-compatible |
| `github.com/fxamacker/cbor/v2` | — | `v2.10.0` | `v2.10.0` | https://github.com/fxamacker/cbor | Active | Added for RFC 8949 Apple App Attest CBOR verification |
| `github.com/google/uuid` | `v1.6.0` | `v1.6.0` | `v1.6.0` | https://github.com/google/uuid | Active | Current stable |
| Nginx (OCI API VM) | Ubuntu LTS pkg | Ubuntu LTS pkg (`1.18+`/`1.24+`) / `1.27.3-alpine` | `1.27.3` | https://nginx.org/ | LTS security patched | `seyruu-api.conf` avoids Nginx >=1.19.4-only directives for Ubuntu 20.04/22.04 compatibility |
| Certbot / Coturn | Ubuntu LTS pkg | Ubuntu LTS pkg / `coturn:4.6.3-alpine` | `4.6.3` | https://github.com/coturn/coturn | Active | Unattended upgrades + `certbot.timer` deploy hooks |
| Node.js | `20.20.2` | `20` LTS | `20.x` LTS | https://nodejs.org/ | Active LTS | Paired to React Native `0.76.x` |
| React Native & `@react-native/*` | `0.76.6` | `0.76.9` | `0.89.1` | https://github.com/facebook/react-native | Supported | Upgraded to latest `0.76.x` patch; Dependabot grouped & major/minor ignored until intentional React 19 upgrade |
| `react-native-svg` | `15.11.1` | `15.12.1` | `15.16.2` | https://github.com/software-mansion/react-native-svg | Active | Pinned to `15.12.1` (`>=15.13` requires RN `0.78+` `ViewManagerWithGeneratedInterface`); blocked via Dependabot ignore |
| `@babel/core`, `preset-env`, `runtime` | `7.26.0` | `7.29.20` | `8.1.8` (Node 22+) | https://babeljs.io/ | Active | Upgraded to latest Node 20-compatible 7.x |
| `prettier` / `ts-jest` / `@types/react` | `3.4.2` / `29.2.5` / `18.3.18` | `3.10.3` / `29.4.15` / `18.3.33` | `3.10.3` / `29.4.15` / `19.3.x` | npm registry | Active | Upgraded cleanly for React 18 & Jest 29 |
| Android `desugar_jdk_libs` / CameraX / Guava | `2.1.3` / `1.4.0` / `32.1.3-android` | `2.1.5` / `1.4.2` / `33.4.0-android` | Current Maven | Google Maven | Active | Upgraded in `mobile/android/app/build.gradle` |
| `libsignal` (Android & iOS) | `0.58.2` | `0.58.2` | `0.109.3` | https://github.com/signalapp/libsignal | AGPL-3.0 | Pinned with verified prebuild SHA-256 `b93bd716...`; evaluate native API upgrade in dedicated PR |
| GitHub Actions (`checkout`, `setup-*`, `upload/download`, `gradle`, `android`) | v4 / v5 SHAs | v4/v6/v7/v8 Node-24 SHAs | Current releases | https://github.com/actions | Active | Eliminates Node 20 deprecation warnings with SHA pinning |
