# 0xDMme — Licenses and distribution

## Project license

Copyright © 2026 0xDMme. All rights reserved.

On 2026-12-26 the owner decided that the app is closed source. No license to
copy, change or distribute the authored code, crates, scripts, documentation or
artwork is granted from that version on. Commits published before that date
offered the frontend code under GPL-3.0-only; copies people already received
keep that license.

`src/shared/community-media/index.ts` still carries its earlier license header:
the file is part of the reviewed image-analysis identity, which covers its exact
bytes. The header changes with the next reviewed revision of that pipeline.

Third-party components keep their own licenses, listed below. Their notices and
the original sources that must be offered are served by the app, as described in
[third-party licenses](docs/THIRD_PARTY_LICENSES.md). Before adding a component,
check that its license allows use in a closed-source app: GPL and AGPL do not.

## Third-party components

**Wallet identification marks (2026-10-14).** Exact official developer assets from MetaMask and Phantom under MIT, and Backpack's Wallet Standard package under Apache-2.0. License notices are on the licenses page; no SDK dependency or external runtime request is added. The marks are not app artwork and imply no endorsement. Website-only icons were excluded. See [provenance and pinned revisions](vendor/wallet-marks/README.md).

**Official app languages (2026-10-13).** The original en/zh annotations of CLDR 48.2.3 complement the approved emoji package under **Unicode-3.0**; the upstream notice of the exact version is identical to `LICENSE-CLDR.txt`. The four originals, their hashes and provenance are in the [emoji record](vendor/emoji/README.md). There is no new npm dependency, no change to the artwork license and no external translation service.

**Emoji panel (2026-10-03).** Twemoji 17.0.3 artwork by Twitter, Inc. and contributors under **CC-BY-4.0**; the Emoji 18.0 catalog and CLDR 48.2.3 names/keywords under **Unicode-3.0**. Attribution and original licenses are preserved. Only graphics and data are used, without the MIT Twemoji parser or a new npm dependency. See [provenance, originals and rebuilding](vendor/emoji/README.md); the full package is public on the app's own origin and linked from the licenses page. Packaging keeps the original SVGs; the frontend uses blob images without a CDN or external analysis.

**Messaging engine (2026-10-03).** The frontend incorporates Matrix Crypto WASM 18.9.0, selected and reviewed during the cryptography proof, for Olm/Megolm and recoverable read-key files. The unused Semaphore/ZK lab and its dependencies were removed under the owner's 2026-11-01 decision; messaging cryptography is unchanged. The build delivers the incorporated JavaScript, notices and the preferred Rust sources of the exact tag with the 323 registry files pinned by `Cargo.lock`; the larger sources are separate downloads on the same origin, as described in the [provenance record](vendor/matrix-crypto-18.9.0/README.md) and [third-party licenses](docs/THIRD_PARTY_LICENSES.md). Third-party original licenses remain in the delivered files. Local integration does not authorize activation or migration on the server, and does not change the repository's visibility.

**Message protection library (2026-12-25).** The compiled module contains OpenMLS 0.10.0-rc.2 (MIT) and the packages listed with their versions, checksums and licenses in [provenance.json](vendor/openmls-0.10.0-rc.2/provenance.json). `npm run licenses` checks that list against `Cargo.lock` and refuses any package or license without a review. The licenses are permissive, except `hpke-rs@0.8.2`, `hpke-rs-crypto@0.8.1` and `hpke-rs-rust-crypto@0.8.1` (MPL-2.0), accepted by a specific exception: they are used unmodified and carry no "Incompatible With Secondary Licenses" notice. Only builds with message protection enabled contain the module; they also deliver its notices and the original package archives. See the [provenance record](vendor/openmls-0.10.0-rc.2/README.md).

**Web Push (2026-10-03).** `web-push@3.6.7` (MPL-2.0) is server-only; `http_ece@1.2.0` (MIT) provides the transport encryption and `@types/web-push@3.6.4` (MIT) the types. Delivered versions/licenses and the lockfile were examined; the license checker carries a specific MPL exception. There is no commercial account or contracted relay. Preserve notices and provide the sources of the MPL files according to their obligations when distributing copies or modifications; the backend is not relicensed as a consequence. These packages do not enter the public bundle. Publication required a specific review of the runtime closure and original packages; that review does not authorize network changes or new dependencies.

**Voice calls (2026-10-05).** WebRTC uses the browser implementation, with no new npm dependency. Coturn 4.18.0 (BSD-3-Clause) was examined and used as a separate process in the local proof; Libevent 2.1.12-stable (BSD-3-Clause) and OpenSSL 3 (Apache-2.0) keep their licenses. A Linux installation requires reviewing the versions/packages and notices actually distributed; the local binary is not part of the app artifact.

**Community media (2026-10-06).** FFmpeg/ffprobe are optional external executables, with no embedded library, new npm package or binary redistributed by the app artifact. The runtime license depends on its configuration and components; selecting it for tests does not authorize installing or distributing another version. Preserve notices and review the encoders, sources and obligations of the version actually installed before deployment.

**Public moderation (2026-10-06).** The queue, frame executor and publication paths do not embed a model in the app. Evaluation artifacts and dependencies stay isolated in `.local/`; selecting and reviewing the distribution of the runtime remains a separate review.

**Restricted experimental evaluation (2026-10-06).** The server and the candidate stay separate from the app; no evaluation weight or runtime enters the npm package or the public release. ONNX Runtime/Pillow/NumPy and their transitive notices, Apache-2.0 weights and their pinned conversion remain in the private package checked for the test. This does not accept the detector as a publication policy and does not change the backend license.

**Wallet sign-in (account and profile).** `@wallet-standard/app@1.1.1` and `@solana/wallet-standard-util@1.1.4` (Apache-2.0), `@scure/base@2.4.0` and `@noble/curves@1.9.7` (MIT) were reviewed, including the delivered licenses and the tree resolved in the lockfile. Wallet Standard/app replaces a generic connection SDK; util builds and parses SIWS on the server; Noble verifies Ed25519 with `zip215: false`, rejecting low-order or out-of-subgroup keys. These are not custom cryptographic primitives. The Noble version is pinned to the line required by the official util; updates must review compatibility and signature tests. These dependencies require no Project ID, relay, fees or contracts. npm reported zero vulnerabilities at installation; that is not a security audit.

**Device QR codes (2026-10-02).** `qr@0.7.2` (Paul Miller) generates and reads QR codes locally, with no runtime dependencies, services, fees or relay. The exact npm version, recent maintenance in the [official changelog](https://github.com/paulmillr/qr/blob/main/CHANGELOG.md), Node/ESM compatibility and the delivered dual license `(MIT OR Apache-2.0)` were reviewed; the MIT option is used and both notices are preserved. The review is not an external audit. Both notices are on the licenses page.

**Phantom/Solana native return proof (2026-10-01).** `libsodium-wrappers@0.8.4` and `libsodium@0.8.4` carry a delivered and reviewed ISC license. The proof script incorporates the compiled library. Besides the npm packages, the build delivers the preferred C sources/generators, generation scripts and notices in a separate archive on the same origin, as recorded in the [provenance record and instructions](vendor/libsodium-0.8.4/README.md). The build checks hash and versions; changes require review.

**Interface fonts.** Figtree and Sora under the SIL Open Font License 1.1, served from the app's origin. See [vendor/fonts/README.md](vendor/fonts/README.md).

The library files in `vendor/` keep their original licenses.

## Installed-app integration

The owner approved removing the unused ZK lab and using Capacitor 8.6.0 in the
mobile task. The current web-source catch-up retains those decisions. Capacitor
core, CLI, Android and iOS packages use MIT. The reviewed exact-version tooling
exceptions `big-integer@1.6.52` and `stream-buffers@2.2.0` use the Unlicense.
Third-party source and notice obligations remain in force. The custom license draft is not adopted, and no store-distribution
compatibility or legal acceptance is claimed by this engineering update.

The local iPhone UI correction uses Ionic's official Capacitor Keyboard 8.0.6
(Swift Package Manager, exact version), under MIT. It removes the native form
accessory toolbar; keyboard resizing remains owned by our native viewport.
Its MIT notice and the Apache-2.0 license for its derived native keyboard source
are preserved in `mobile/ios/licenses/CAPACITOR_KEYBOARD_MIT.txt` and packaged
inside the installed app as `native-keyboard-license.txt`.
No keyboard plugin code is bundled into the browser or VPS runtime.
