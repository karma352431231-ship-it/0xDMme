# Message protection library — OpenMLS 0.10.0-rc.2

Compiled from [`crates/openmls-messaging`](../../crates/openmls-messaging/README.md).
Only builds with message protection enabled contain these files. A normal build
needs no Rust tools: it checks each file against `provenance.json` and refuses
any other content.

| File                       | Content                                                                  |
| -------------------------- | ------------------------------------------------------------------------ |
| `openmls-pilot.js`         | Generated loader                                                         |
| `openmls-pilot_bg.wasm`    | Compiled module                                                          |
| `provenance.json`          | Toolchain, lockfile and file hashes, and every package with its license  |
| `THIRD-PARTY-NOTICES.txt`  | Notices of every package used in the build and the Rust standard library |
| `preferred-source.tar.gz`  | The original `.crate` archives of those packages, checked by checksum    |
| `LICENSE-*`, `COPYRIGHT-*` | Texts for packages published without a license file                      |

## Verify

The build needs rustc 1.95.0 with the `wasm32-unknown-unknown` target and the
`wasm-bindgen` command 0.2.130. `RUSTC` and `OPENMLS_WASM_BINDGEN` accept other
locations.

```sh
npm run openmls:verify
```

It compiles in a clean temporary folder and requires the same bytes. Local
folders are replaced by fixed names inside the module, and the build fails if
one remains. Cargo also mixes the host name into symbol names, so the build
gives it a fixed one; the compiler itself is unchanged. The release workflow
repeats the verification on macOS and Linux.

`cargo` downloads the packages pinned by `Cargo.lock` and checks their
checksums. The archives in `preferred-source.tar.gz` can be copied to the Cargo
registry cache instead.

## Update

After changing the crate, `Cargo.lock` or a tool version, run
`npm run openmls:update` and review the difference in `provenance.json`.
`npm run licenses` refuses a package that is missing from the lockfile or has a
license without a review.

## Licenses

- The binding in `crates/openmls-messaging` is part of the closed-source app
  (see [LICENSES.md](../../LICENSES.md)).
- `hpke-rs`, `hpke-rs-crypto` and `hpke-rs-rust-crypto` are MPL-2.0. They are
  used unmodified, their sources are in the archive, and they carry no
  "Incompatible With Secondary Licenses" notice.
- The other packages use permissive licenses, listed in `provenance.json`.
- `LICENSE-OPENMLS.txt` comes from the
  [OpenMLS repository](https://github.com/openmls/openmls/blob/main/LICENSE),
  `LICENSE-MPL.txt` from [Mozilla](https://www.mozilla.org/media/MPL/2.0/index.txt),
  and the Rust texts from the 1.95.0 standard library package.

## Upstream releases and advisories

This is a release candidate. It is for test accounts; a public launch needs the
final OpenMLS release and the final ciphersuite. Before each update and each
public release, check:

- [OpenMLS releases](https://github.com/openmls/openmls/releases) and
  [advisories](https://github.com/openmls/openmls/security/advisories);
- [libcrux and hpke-rs advisories](https://github.com/celabshq/libcrux/security/advisories);
- the [RustSec database](https://rustsec.org/advisories/) for the packages in
  `provenance.json`;
- the [ciphersuites draft](https://datatracker.ietf.org/doc/draft-ietf-mls-pq-ciphersuites/).
