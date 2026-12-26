# 0xDMme — Third-party licenses and sources

On 2026-12-26 the owner closed the app's source. The site no longer offers the
authored source. It still offers what other people's licenses require.

**Settings → About the app → Open-source licenses** opens `/licenses.html`,
served without an account. The build writes it with `src/tools/frontend-licenses.ts`:

- every npm package that reaches the bundles, with its version and full notice;
  a bundled package without a notice stops the build;
- the vendored artwork, fonts and wallet marks;
- links to original sources, on the same origin.

## Original sources

These parts are used without changes. MPL-2.0 requires a way to get the sources
of the files it covers, so the Matrix Crypto and OpenMLS downloads must stay
while those libraries ship.

| Part                      | Download                                                                              | Local file                                            |
| ------------------------- | ------------------------------------------------------------------------------------- | ----------------------------------------------------- |
| Matrix Crypto 18.9.0      | `/matrix-crypto-18.9.0-sources.html`, 18 parts of at most 2 MiB to join in order      | `vendor/matrix-crypto-18.9.0/preferred-source.tar.xz` |
| OpenMLS 0.10.0-rc.2       | `openmls-0.10.0-rc.2-sources-<hash>.tar.gz` and its notices, in protected builds only | `vendor/openmls-0.10.0-rc.2/preferred-source.tar.gz`  |
| libsodium 0.8.4           | `libsodium-0.8.4-sources-2528bcbb8a0ed0d1.tar.xz`                                     | `vendor/libsodium-0.8.4/preferred-source.tar.xz`      |
| Twemoji 17.0.3 (original) | `/emoji-d7a2c1166a29ac85.json.gz`                                                     | `vendor/emoji/assets.json.gz`                         |

The build checks the hash of each file. The licenses page and the source
downloads stay outside the PWA offline cache. The deploy command keeps its
16 MiB artifact limit: the Matrix parts are rebuilt on the server from the
synchronized Git blob, checking their hashes.
