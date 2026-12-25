# Message protection library

Rust binding between the application and [OpenMLS](https://github.com/openmls/openmls).
It exposes direct and group conversations, archive keys, the recovery identity
and session snapshots to the browser. OpenMLS and its RustCrypto provider own
the protocol and the cryptography; this crate contains neither.

The crate writes one format: ciphersuite code point `0x0020`, from the
post-quantum ciphersuites draft in OpenMLS `0.10.0-rc.2`.

The application loads the compiled files in `vendor/openmls-0.10.0-rc.2`.
Its README describes how to rebuild and verify them.
