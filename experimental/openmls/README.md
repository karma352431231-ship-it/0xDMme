# OpenMLS browser pilot

## Approved continuation decisions (December 22, 2026)

The owner explicitly approved all three approaches after reviewing their security
and user-experience consequences.

- Protected backup version 2 keeps the existing wallet/device authorization and
  adds PQ protection for the file key using the independent account recovery
  authority and currently authorized device access. Version 1 remains readable
  for its original historical data. New protected history must never be written
  under the version 1 wallet-vault wrapper.
- Handle messaging uses a separate post-quantum identity, device aliases and
  recovery capsule scoped to the public identity. The owner's private PQ
  authority protects that capsule without exposing private account identifiers
  or keys to a conversation partner. Existing consent and handle UX remain.
- QR linking grants the new trusted device access to accepted history, without
  requiring the independent recovery code when an existing trusted device can
  authorize the grant. Historical access is scoped to already accepted content;
  future delivery uses the current device authority and rotates/excludes revoked
  devices. Do not distribute a permanent archive root to linked devices as a
  shortcut. The all-devices-lost independent-credential policy remains in force.

These are implementation approvals. Publishing this source on its task branch
was approved on December 24, 2026; enabling the pilot in a production build and
deploying it were not. The original integration-plan files live in the main checkout and
must receive the same decision record at integration. This experimental checkout
remains isolated.

### Protected full backup (local pilot)

The v2 archive uses the `0xDMme02` header and an independently generated
AES-GCM file key. The existing wallet-vault key wrap is additionally protected
by PQ HPKE grants for the independent account recovery authority and the
currently authorized devices. The authenticated frame binding includes the
canonical protected header. Older `0xDMme01` files retain their original read
format. Offline creation requires previously verified material for the same
directory. The normal backup controller enumerates protected direct messages,
opens their exact accepted copies, and retains verified encrypted file parts;
view-once rows contain only the ordinary archive placeholder.

The disposable PostgreSQL and Chrome fixture exercised creation, authorized
reopening, a wallet-only refusal, independent-code reopening, attachment
validation, and signed personal cleanup with retry and preservation of the
peer copy until both parties remove it. The v1 backup unit suite passed all
12 tests. Logs are in the ignored local evidence directory. The protected
cleanup adapter participates in the ordinary signed cleanup transaction in the
isolated database; the native volume allocation plan still needs explicit
protected-row accounting before production use.

The pilot exercises application client modules with synthetic participants.
OpenMLS owns the temporary MLS session and device signing key. The archive
uses the application's vault block encryption and the OpenMLS RustCrypto HPKE
provider. A separate recovery identity and archive seed stay inside an
encrypted capsule. The fixture checks the current capsule reference and
the new device proof before returning the recovered message.

The browser fixture supplies the authorized peer records, transports the
encrypted packets in memory and models a wallet-confirmed recovery session.
It exercises an explicitly versioned experimental suite in a separate build.
The production chat transport, mobile key custody and public source delivery
need their own integration and verification.

After `npm ci`, install the Rust `wasm32-unknown-unknown` target and use
`wasm-bindgen` CLI 0.2.130 to match the locked crate. The build accepts
`OPENMLS_WASM_BINDGEN` when the CLI lives outside `PATH`.

```sh
npm run build:openmls-pilot
python3 -m http.server --bind 127.0.0.1 --directory .local/openmls-pilot/assets 8042
```

Open the loopback page at `http://127.0.0.1:8042/`. It runs the first send,
recipient verification, a new-device restore and the related refusal cases.
The output records booleans and the encrypted packet size.

The normal build writes the draft-08 suite with code point `0x0020`. The
signed conversation scope also identifies the archive key derivation. An
archive written by the previous `0x0052` pilot loads its pinned reader on
demand. The encrypted capsule retains its matching derivation and signed
identity. Open `http://127.0.0.1:8042/?archive-upgrade` to write with the old
WASM and recover the same synthetic text with the new client on a new device.
The authenticated server fixture accepts new publications using its configured
write suite and can return receipts for previously accepted publications.

## Protected attachment descriptor

The ordinary attachment fixture keeps file and thumbnail encryption in the
existing attachment format. It encrypts the private descriptor as a separate
block. The OpenMLS message and both account archives protect the short key
ticket. The ticket authenticates the block's conversation scope, upload
references and ciphertext.

Open `http://127.0.0.1:8042/?media-attachment` with the pilot browser build.
The fixture encrypts a 10 MB synthetic file and a maximum-size thumbnail with
the existing attachment SDK. A live MLS recipient and both account archives
recover the descriptor and reproduce the original file and thumbnail bytes.
The fixture rejects altered ciphertext, altered upload references, changed
file bytes and the wrong conversation.

In the opt-in direct chat, the ordinary attachment outbox uploads through the
existing transfer service before publishing. The server admits the signed
references and their completed uploads in the same transaction. A download
checks the active device, conversation and file reference. The client confirms
access before presenting a file, including one served from its ciphertext
cache. The signed author deletion removes the recoverable copy and device
grants and schedules its files for collection.

`OPENMLS_PRODUCT_BROWSER=1 sh experimental/openmls/run-http.sh` exercises this
admission, authorization, retries and bilateral deletion with disposable
PostgreSQL. Chrome also stages an attachment through the production attachment
worker, sends it as an MLS continuation, then recovers and opens its exact bytes
on a fresh synthetic device using the independent recovery code.
It then blocks the conversation and checks that the cached file stays closed.
It also checks cancellation after a lost acceptance reply. The sender verifies
the receipt against its saved publication before deleting the accepted file.
The normal backup catalogue and personal retention, view-once files,
group files, handle files and physical devices require separate validation.

## Single-session group capacity probe

The capacity build uses the draft-08 provider and an independent output
directory. It measures a single MLS group under the approved limits of 200
participants and 32 devices per account. The normal pilot retains its current
roster and transport limits.

```sh
sh experimental/openmls/build-group-capacity.sh
node experimental/openmls/check-group-capacity.mjs 64 1
node experimental/openmls/check-group-capacity.mjs 200 1 --renew
```

The two arguments give the member count and devices per member. The probe
measures package and Welcome size, opening, joining and checkpoint restore.
It opens application messages in both directions and returns only aggregate
sizes and timings. The optional renewal replaces the group with fresh packages
from the surviving device identities and checks that the removed device's old
group cannot open the new message. Application membership, transactional
admission, authorized history and mobile delivery require their own tests.

The December 13 Mac run with 200 synthetic participants recorded these sizes
and single-run opening times. The opening interval starts after preparing the
device credentials and packages. Sizes are decimal MB.

| Devices | Raw Welcome | Base64 Welcome | Recipient checkpoint |  Opening |
| ------: | ----------: | -------------: | -------------------: | -------: |
|     200 |     1.27 MB |        1.70 MB |              3.72 MB |   0.81 s |
|     800 |     5.07 MB |        6.75 MB |             14.64 MB |   8.92 s |
|   1,600 |    10.12 MB |       13.49 MB |             29.18 MB |  33.75 s |
|   3,200 |    20.22 MB |       26.96 MB |             58.28 MB | 129.73 s |

The 200-device case produced a replacement group from the surviving keys and
rejected the removed device. The 3,200-device case restored its checkpoint and
kept the three-byte application packet at 2,504 bytes. The existing pilot's
1.35 MB HTTP body limit is below the 200-device Base64 Welcome alone. The
8.4 MB installed JSON request limit is below the 1,600-device Base64 Welcome.
The 6,400-device run reached the fixture's 170-second time limit before it
reported an opening or checkpoint result.
Raw evidence stays in `.local/openmls-group-capacity/`.

### Staged admission in one MLS group

The capacity build can add devices to the same MLS group in successive
commits. The fixture prepares synthetic device keys and measures a JSON
request that carries the encoded MLS Commit and Welcome for each stage.
`--last-alone` leaves exactly one device for the final stage.

```sh
sh experimental/openmls/build-group-capacity.sh
node experimental/openmls/check-staged-group.mjs 8 1 2 --last-alone
node experimental/openmls/check-staged-group.mjs 200 1 32 --last-alone
node experimental/openmls/check-staged-group.mjs 200 1 16 --last-alone
node experimental/openmls/check-staged-group.mjs 200 4 32 --last-alone
```

The December 13 Mac runs with batches of up to 32 devices recorded the
following decimal MB. Admission time includes key preparation and one
representative recipient joining at each stage.

| Devices | Stages | Largest request | Final request, one device | Final Welcome alone | Admission |
| ------: | -----: | --------------: | ------------------------: | ------------------: | --------: |
|     200 |      8 |         2.01 MB |                   1.71 MB |             1.36 MB |    2.53 s |
|     800 |     26 |         7.02 MB |                   6.68 MB |             5.38 MB |   18.85 s |

Both runs first crossed the 1,350,000-byte request cap at 129 admitted
devices. A 200-device run in batches of 16 reduced the largest request to
1.82 MB. The final one-device Welcome still occupied 1,358,760 encoded bytes.
The Welcome carried the ratchet tree for the group at its new size.

The first recipient opened a live message before the final device joined.
The final device was denied that earlier MLS ciphertext. A device that
missed membership stages caught up in order, and the fixture rejected a
replayed commit. It restored a checkpoint and confirmed that a removed
device could no longer send or open live messages within the same group.
The control also refused a signed addition outside the expected roster.
Account-directory authorization, recoverable group history, persistent
admission and physical-device validation remain separate work.

### Local HTTP transfer of staged MLS objects

`--parts` sends each Commit and Welcome through a loopback HTTP fixture. It
uses the existing attachment part size, hash validation, object storage
and 1,350,000-byte request limit. The initiator signs a manifest binding
the objects and their ordered parts to the group, stage and previous
receipt. The server exposes the stage after all parts and both object
digests have been checked. The recipient verifies the signed manifest and
reassembles the original bytes before calling OpenMLS.

```sh
sh experimental/openmls/build-group-capacity.sh
node experimental/openmls/check-staged-group.mjs 8 1 2 --last-alone --parts
node experimental/openmls/check-staged-group.mjs 200 1 32 --last-alone --parts
node experimental/openmls/check-staged-group.mjs 200 4 32 --last-alone --parts
node experimental/openmls/check-staged-group.mjs 200 8 128 --last-alone --parts
node experimental/openmls/check-staged-group.mjs 200 32 256 --last-alone --parts
```

The fixture drops a response after saving a part. The sender queries the
saved indexes and resumes the same stage. Duplicate uploads and
confirmations return the same results. The fixture also checks oversized
requests, incomplete stages, altered manifests or parts and access by an
outside reader. The original staged checks still exercise live delivery,
ordered catch-up, checkpoint restore and revocation in the same MLS group.

The December 14 Mac runs used 200 synthetic accounts. Sizes are decimal MB
and counts include the initiating device.

| Devices | Devices per account | Batch limit | Largest single-piece stage | Largest request in parts | Transfer time | Admission time |
| ------: | ------------------: | ----------: | -------------------------: | -----------------------: | ------------: | -------------: |
|     200 |                   1 |          32 |                    2.01 MB |                  0.35 MB |        1.55 s |         5.60 s |
|     800 |                   4 |          32 |                    7.02 MB |                  0.35 MB |       13.20 s |        47.14 s |
|   1,600 |                   8 |         128 |                   14.28 MB |                  0.35 MB |       15.50 s |        83.59 s |

The 1,600-device run used at most 42 parts per stage and 349,660 bytes per
upload request. The fixture confirmed the original bytes and retained one
MLS group identifier.

The transfer timing includes one upload and one representative download per
stage over loopback, including verification. All recipients downloading,
real network latency and account-device authorization require app integration
and separate measurements. Fragmentation caps each request. The client still
reassembles the entire MLS object, and total transferred bytes still depend
on the group size.

The December 17 Mac run reached the full synthetic scale of 200 accounts
with 32 devices each. Its 26 stages kept one MLS identifier. The largest
stage represented 56,035,116 bytes in one request and used at most 161
parts. The largest actual request was 349,661 bytes. The run processed
613,965,773 raw bytes across its stage objects and reported 4,826 bounded
requests, including the fixture's control and retry requests.

Admission took 533.7 seconds, including 348.2 seconds creating and merging
commits, 89.6 seconds of local transfer and verification, 56.3 seconds for
one representative join per stage and 38.6 seconds of key preparation.
The returning device processed the missed commits in 30.1 seconds.
The representative checkpoint occupied 116,487,151 bytes and restored
successfully. The fixture rejected a removed device within the same group.
That removal check used the local MLS commit after assembly. Distributed
delivery of removal commits, recipient fan-out and installed-device
resource use still require measurement.

### Group membership and device material in the application pilot

The authenticated pilot endpoint reads current membership through the group
store and serves prepared KeyPackages in bounded pages. A page belongs to
one digest of the group head and sorted participant directory heads. The
client verifies the page against the signed group event and verifies each
offered package against its signed device directory. The disposable
PostgreSQL HTTP fixture opened an MLS conversation from these packages and
rejected an outdated membership head, a changed device directory, a
nonmember and a removed member. Group publication and recovery still use
their existing application paths.

The local application pilot now also accepts a signed stage manifest and
stores its opaque parts in the disposable PostgreSQL schema. Publication
checks the group head and account directory cut, and verifies the complete
objects after all parts arrive. Current members can list and read published
stages from their membership epoch onward. The HTTP fixture drops a part
reply, resumes the same upload, joins the resulting OpenMLS group, and
checks that a removed member cannot fetch the published stage.

At full scale, the measured permanent trace would consume 154,897,555 bytes
of Commit objects and 459,068,218 bytes of Welcome objects, before other
messages and recovery metadata. The existing group text/control allocation
is 500,000,000 bytes. The synthetic schema's storage allowance is for
measurement, so product activation requires an approach that fits the
approved quota and preserves authorized delayed joins.

### Shared storage for detached ratchet trees

The synthetic fixture uses the OpenMLS detached-tree Welcome option.
It stores the serialized public tree nodes once per group and writes a
separate ordered layout for each stage. The publisher signs the group,
stage number, and digests of the Welcome, layout and complete tree.
The offline fixture opens its original stage from disk, verifies the
signature and digests, and lets OpenMLS verify the reconstructed tree
against the authenticated GroupInfo in the Welcome. It catches up in
order and exchanges a live message after the other stages have completed.
The fixture also checks wrong-epoch tree rejection and live revocation.

```sh
sh experimental/openmls/build-group-capacity.sh
node experimental/openmls/check-staged-group.mjs 8 1 2 --last-alone --shared-tree
node experimental/openmls/check-staged-group.mjs 200 32 256 --last-alone --parts --shared-tree
```

The quota measurement counts the staged Commits, detached Welcomes,
removal Commit, unique tree bytes, layouts and signed tree proofs. It
checks the 499,000,000-byte group text/content ceiling, which preserves the
existing 1,000,000-byte administrative reserve.

The December 17 Mac run admitted 6,400 devices in 26 stages. All serialized
trees totaled 450,751,191 bytes. The stored unique nodes occupied
32,675,155 bytes. Layouts and signed proofs occupied 1,527,526 bytes.
The measured control total was 205,041,298 bytes including a removal,
leaving 293,958,702 bytes below the content ceiling. The previous run
used 621,590,094 bytes with its removal included. The detached fixture
admitted the devices in 140.8 seconds, restored a 116,485,788-byte
checkpoint, and caught up the delayed device in 15.4 seconds after
joining from the first stage's stored Welcome and tree. It rejected a
wrong-epoch tree and a replayed commit, and the removed device could
neither send nor open new messages in the same session.

The tree fixture uses local disk and synthetic metadata. The largest
reconstructed tree was 32,176,485 bytes. The maximum HTTP request for the
Commit and detached Welcome transfer was 349,659 bytes. Installed
delivery still needs authorized tree transfer with privacy equivalent to
an embedded Welcome, durable accounting, protected history, and
recipient-side resource measurements.

### Encrypted shared tree delivery and quota admission

The protected stage version uses the OpenMLS exporter for the target
epoch to seal the ordered tree layout. A new device obtains the tentative
export from its addressed ProcessedWelcome and installs the group only
after OpenMLS verifies the reconstructed tree, the signed GroupInfo,
the group identifier and the authorized roster. Existing members obtain
the same export after applying the membership commit.

The client uses random AES-GCM keys per tree block, with group and MLS
session binding, and keeps the block keys and ordering inside the sealed
layout. Only unchanged blocks in the same group/session are reused.
The signed stage contains ciphertext references. The receiver verifies
those bytes before consuming its one-time KeyPackage. A failed local join
requires discarding the temporary device instance and opening its sealed
pre-join state.

```sh
sh experimental/openmls/build-group-capacity.sh
node experimental/openmls/check-protected-tree.mjs 80 32
node experimental/openmls/check-protected-tree.mjs 6400 256
OPENMLS_PRODUCT_BROWSER=1 sh experimental/openmls/run-http.sh
```

The 6,400-device December 17 run used 217,507,645 charged bytes at initial
admission and 233,971,739 bytes after removing and replacing one device.
The count includes control objects, sealed layouts, unique ciphertext
blocks, signed references and their accounting overhead. It reused
5,391 ciphertext block references and left 265,028,261 bytes under the
499,000,000-byte content ceiling. The initial admission took 131.4
seconds. The largest ciphertext block was 86,806 bytes and the largest
layout was 89,151 bytes. The delayed device joined from the first stored
stage. The removed device's old exporter could not open the layout for
the replacement, which joined and sent an authenticated message.

The disposable PostgreSQL application pilot now authenticates stage and
block reads against current membership, reserves bytes in the existing
group and global usage ledgers, and charges shared ciphertext once per
group. It verifies incomplete publication, altered blocks, lost-response
retry, reuse accounting, quota refusal and cancellation. Abandoned
unpublished reservations become eligible for replacement when their
30-minute lease expires; accepted stages are retained. The full-scale
encrypted tree measurement uses local disk. The application fixture
exercises actual HTTP authorization at smaller scale. Signed roster
changes claim the same one-time KeyPackages used by direct conversations
and reject stale or removed devices. An unchanged roster can advance the
MLS epoch when its authenticated group or device-directory cut changes.

The HTTP group fixture persists recoverable epoch grants for account and
device archives, a 3,000,000-byte message split into verified parts, and
an MLS-protected per-message key for the same ciphertext. The current
MLS group, a device without an MLS KeyPackage, and an independently
recovered linked device can read their authorized copies. It rejects
partial publication, modified data, replay and a removed member's access
to new history. Group clearing releases the charged stage, tree, archive
and ciphertext bytes while retaining the message tombstones.

Historical stage, roster and history reads now expose the publisher's
signed archive-device authority only through the existing group epoch
authorization. The fixture verifies these proofs against the signed
device history.

The group session checkpoint stores the MLS provider snapshot, signed
stage pin, verified roster and protected tree layout together with the
exact pending stage or message. The checkpoint has an authenticated
logical-part manifest, independently sealed 4 MiB chunks and one
revision-checked IndexedDB transaction. A successful replacement removes
the previous chunk records in that transaction. Chrome restored an
unaccepted two-member admission from the creator's single-member
snapshot, opened the saved Welcome and tree on the guest, then restored
and opened a pending live group message and exchanged subsequent MLS
traffic. The chunked storage test crosses a chunk boundary, rejects a
stale revision and replaces the old record.

The application-side group service now catches up authenticated stage
pages and opens a Welcome using the exact retained KeyPackage. It
prepares, seals and uploads one new membership stage at a time, reuses
the verified tree layout and reconciles lost acceptance responses before
merging or discarding a pending commit. The server excludes already
admitted devices from preparation pages. It refuses group session
replacement while any prior MLS member remains authorized.

The Chrome application fixture established a real group session through
the disposable PostgreSQL server, retried a lost archive and message
acceptance response, sent and replied through MLS, then recovered both
messages on a replacement device with the independent code. The
surviving device removed the revoked member, admitted the replacement,
and opened a subsequent live message. The normal group composer, durable
outbox and reader were exercised against the disposable database and object
storage, including an original file transfer. Group gallery and backup readers
use the same protected index. The signed stage chain and paginated reader were
also exercised through 17 stages, including numeric ordering across stages 9
and 10. Installed-device resource validation remains pending.

Group, wallet-direct and handle view-once use the existing AES-GCM content format
and a new, signed manifest binding the content-key grants to the authorized
recipient devices and independent account recovery keys. The recoverable
message carries only the display descriptor and its manifest hash. The
normal view-once transaction consumes the recipient's grant once and removes
its keys and ciphertext. The Chrome fixture exercised mobile-only policy
refusal, concurrent opening, recovery of an unopened grant with the independent
code and deletion of consumed keys and bytes in PostgreSQL. The fixture uses
an installed-capability simulation for the successful opening; installed app
validation remains pending.

## Integrated direct chat and statuses

Wallet-direct publications now bind message actions and view-once descriptors
to the signed protected manifest. The existing conversation projection accepts
edits, reactions and pins and rejects a non-author's edit. Direct history
pages include the latest related actions for the selected roots. A definitive
rejection clears the unusable publication checkpoint before the next message.

The native daily controls account for protected direct delivery, unread state,
notification dismissal and read receipt sharing. Protected publications use the
native direct sequence for new acceptance. The disposable HTTP recipient and
Chrome fixture exercised the candidate lookup and privacy-gated receipt without
sending any network push. A local web test build can statically bundle the
OpenMLS worker bindings with `OPENMLS_RECOVERY_TEST=1 npm run build`. Actual OS
notification delivery on installed devices remains unverified.

Statuses version 2 use fresh AES-GCM content keys and PQ HPKE grants for the
recipient's current authorized devices and independent account recovery key.
The packet and recipient envelopes retain the signed directory authority and
add the independent PQ signature. Recipient directories are checked at upload
and final publication. Device-rich envelopes use the existing account quota
and bounded HTTP request budget by splitting audience pages. The Chrome test
published and recovered a text status and a photo through the standard status
publication and media service, then checked blocking and removal. Status
expiry and physical-device acceptance remain part of final validation.

The direct pilot charges accepted encrypted copies, device grants and the
bounded custody and key-package records to the native ledgers. The fixture
checks a failed publication under account quota pressure and rechecks both
participant ledgers after successful publication and removal. Clearing a group
invalidates the saved stage cursor, including a device that had not joined MLS,
and a recovered attachment outbox reconciles acceptance before attempting a new
reservation.

## Protected handle chat and QR history

Handle messages use the separate public identity and device aliases described
in the approved decisions. Native consent, receipts, history, quotas and media
admission still apply. The signed handle publication uses the same protected
MLS and archive transport with public identifiers. Existing historical packets
retain their original read path. The server rejects new classical direct and
handle deliveries once either participant has enrolled the relevant protected
identity.

The disposable HTTP and Chrome suite exchanged protected handle text in both
directions, including a 1.5 MB text, used native photo upload and download,
reconciled the accepted photo without uploading it again, and recovered the
message descriptors. It verified a protected direct profile card and confirmed
that native handle packets contained neither private identifiers nor plaintext.

A trusted source device rewraps the accepted direct and handle message keys
and group epoch keys to the new QR-authorized device. Independently signed
grants bind the resource hash, source, destination and native link proof. The
client verifies the original publication before opening it. Scoped ephemeral
grants also restore active statuses and unopened direct, group and handle
view-once messages. They carry the opening key only and are erased on
consumption or removal. The source retries bounded history pages in the
background and does not copy its permanent recovery material.

The Chrome fixture opened old direct, group and handle history on a QR-linked
device without the permanent recovery root. It also opened an active text and
photo status and single-use messages in all three scopes. The independent
recovery flow subsequently restored the public identity under a new alias and
opened previous history. These checks use synthetic participants and simulated
installed capability for one-time opening. The installed Android and iPhone
acceptance of this integrated version is still pending.

## Authenticated HTTP and persistence

With the browser build available and PostgreSQL 16 with ICU on `PATH`, run
the isolated HTTP fixture on macOS.

```sh
sh experimental/openmls/run-http.sh
```

The runner creates a private Unix socket and a disposable PostgreSQL cluster.
The fixture runs the app's account migrations, registers synthetic wallets
through the app's HTTP sign-in, and enables the experimental route on
loopback. The standard QR endpoint and directory authorize the sender. The
standard contact request and acceptance endpoints grant consent. Publication
and delivery reuse the app's contact admission transactions and current
directory checks. The destination directory is bound to the signed OpenMLS
publication. PostgreSQL persists the encrypted message, the recipient receipt
and the recovered pilot device authorization.

The evidence is written to `.local/openmls-pilot/http-result.json`. The
account handler enables this route through an explicit fixture injection.
The fixture provisions synthetic OpenMLS keys and capsules. Its recovery
operation opens an already received archive after wallet confirmation and
proof of the independent credential. Experimental packets use separate
tables from the Matrix message format.

## Expanded wallet direct chat probe

The version 2 archive encrypts the message once and wraps its key separately
for the sender and recipient accounts. The HTTP fixture restores that archive
for both accounts. It also verifies that a QR-authorized device can bind an
OpenMLS signing key and key package to its current application directory.
The device signs the binding with its application key and the new OpenMLS key.

After building the pilot, run the roster probe against the web WASM.

```sh
node experimental/openmls/check-conversation.mjs
```

The probe verifies the exact roster at join and checks the device that
authenticated each application message. It exercises 4 and 64 synthetic
devices and records Welcome sizes under `.local/openmls-pilot/`. The roster
uses a key package for every invited device.

## Protected direct delivery

The HTTP fixture also prepares a post-quantum archive key as part of setting
up authorized devices, including a wallet-free QR link. This key is separate
from an MLS KeyPackage and never leaves the device in private form. A
protected publication stores one encrypted archive with independently
wrapped keys for both account archives and every currently authorized
device. The signed manifest binds both directory heads, the archive and
each device's envelope, and one database transaction stores the message
and the device grants. The bounded inbox lists pending message identifiers
for the current authorized device. Each sweep starts at cursor zero so a
new sweep can discover deliveries that were previously suspended. The
service returns only the requesting device's envelope and checks current
device authority and contact consent before releasing it.

The fixture publishes while every target has zero MLS KeyPackages, checks
independent-credential recovery before the first receipt, and resumes an
offline device using its archive key. Revocation denies requests for pending
copies and excludes the removed device from later grants. A device that
already obtained a copy retains the bytes it received.

The browser fixture can stage an archive key with `?archive-key=stage` and
read it after a process restart with `?archive-key=reopen`. Use the same
origin and disposable browser profile for both pages. Compare their public
key fingerprints. The local store commits a 48-byte seed sealed with a
nonextractable AES-GCM key before setup can bind the corresponding public key.
The seal authenticates the account and device. Opening uses the seed for the
current operation and clears the byte buffer afterward.

## Mixed first send

A version 2 protected publication adds a signed MLS roster and packet hash
to the protected copy. The sender validates signed KeyPackages and prepares
the MLS group for the devices with usable packages. The service consumes the
referenced packages in the transaction that accepts the publication. A stale
package rolls back the full publication. An exact retry returns the original
receipt. Devices in the MLS roster can retrieve the live packet, and every
active device at publication has its own protected archive envelope. When no
peer device has a usable KeyPackage, the archive-only format remains available.

The HTTP fixture proves that a prepared device and a device without a
KeyPackage can authenticate the same first text from one publication. The
mixed pilot route allows at most 1,350,000 request bytes and bounds both MLS
fields independently.

## Follow-up sends

A version 3 publication references the accepted version 2 opening by its ID
and signed manifest hash. Either participant can send through the same live
OpenMLS group without issuing another Welcome or consuming another KeyPackage.
The client pins the group and opening when the first send is accepted or when
it authenticates the first delivery. It verifies the opening reference and
roster signer before passing a follow-up to OpenMLS.

In the acceptance transaction, the service checks consent, compares both
current directory heads with those of the opening, and checks the sending
device and roster against the active archive bindings. A directory change
requires a new opening for further MLS sends. Every active device receives its
own protected envelope. Only devices from the opening roster can fetch the
live packet. A retry resubmits the exact signed publication. PostgreSQL returns
the existing receipt and refuses a reused MLS application packet under a
different message ID. OpenMLS also rejects a repeated live read.

The HTTP fixture exercises a reply and a further send in the same group, an
offline device opening its protected copy, publication retries and replay,
current consent, and rejection of the stale opening even with current grants.

## Renewal after a directory change

The caller supplies the verified current directories to retire the stale
group. OpenMLS deletes that group's state and retains each device's signing
identity. The retirement checks the pinned group ID and refuses to retire a
replacement group through an older session handle. The service offers and
consumes packages only for the current directory of each device. The client
verifies the same binding before using a package.

The HTTP fixture leaves an unused KeyPackage from the surviving recipient's
previous directory, observes archive-only delivery until the remaining recipient
publishes a fresh KeyPackage, and establishes a new group with the original
signing keys. The new group carries a follow-up. Earlier deliveries remain
readable from their protected copies.

The application activation now offers up to eight unused KeyPackages per
device and current directory. The client seals a bounded pool of up to
32 outstanding private package records, including consumed packages
whose corresponding session has yet to reach durable local storage.
Each invitation restores the record matching its authenticated package
hash. A committed session releases that record. Activation checks the
current reserve and refills it, while the server serializes registration
and atomically claims the selected hash across direct and group admission.
Legacy single-package records remain readable by their exact hash.

The HTTP fixture uses distinct packages from one device for group and
direct conversation opening, rejects obsolete directory offers, and
checks idempotency and the server-side reserve limit. The Chrome
application fixture checks local sealing, retirement following a
durable MLS join, and refill. Independent archive delivery remains
available when the reserve is exhausted or a recipient is offline.

## Protected outbox after process death

The protected session probe uses the `session-persistence-probe` Cargo
feature. It commits the sealed MLS state and the exact signed version 3
request in one IndexedDB record, using a nonextractable AES-GCM key. The
seal binds the account, device, public group ID, accepted opening, local
revision, and pending request digest. Writes compare the stored revision, and
a matching server receipt clears the pending request.

The Android and iPhone transport fixtures hold the first HTTPS response after
PostgreSQL commits, stop the isolated test app, and release the response. A fresh
process restores the original group and retries the saved bytes. The fixture
checks the incoming body digest on the server, the unique accepted delivery,
the original receipt, and new traffic in both directions. A third process
opens the same group with an empty outbox. The snapshot API is available in
the feature-enabled probe build. Product integration and recovery from an
arbitrary rollback of the entire local browser store remain open.

## Integrated phone acceptance

For the local recovery-code test build, generate the two OpenMLS WASM artifacts
with `npm run build:openmls-pilot`, then build the installed assets with
`OPENMLS_RECOVERY_TEST=1 npm run mobile:build`. Enable the same flag on the
temporary mobile server and use a disposable loopback database named
`hash_talk_test_openmls_recovery_<suffix>`. The packaged manifest marks the
test build. The prototype browser check is available at `/?recovery-code-ui`.

After privacy settings, the recovery dialog displays a 256-bit random code and
asks the person to confirm they saved it. A wallet-confirmed device that
holds the sealed recovery material can replace the code from Connected
devices. A separate warning appears immediately. The server activates the new
capsule after confirmation, preserves the identity and archive keys, and
refuses challenges bound to the superseded capsule.

The test build connects the ordinary direct, group, handle and status
controllers to protected delivery. It seals device keys, MLS state, and
pending signed publications in local storage. The recovery screen in Connected
devices verifies the current signed directory and restores the account's
protected history keys with the recovery code in a wallet-confirmed session.
QR linking uses scoped historical grants and does not copy that recovery root.

After building the WASM assets, run the conversation client test with the HTTP
suite and disposable PostgreSQL database. Set `OPENMLS_CHROME_PATH` if Chrome
is installed outside its usual macOS location.

```sh
OPENMLS_PRODUCT_BROWSER=1 sh experimental/openmls/run-http.sh
```

The Chrome fixture sends a message and replies in the accepted MLS session. It
interrupts the reply after acceptance and checks that a retry creates no
duplicate. A fresh device scope refuses the wrong code and opens sent and
received history with the enrolled code. Results are written to
`.local/openmls-pilot/application-browser-result.json`.

The December 23, 2026 local acceptance run passed the complete protected
HTTP and Chrome suite, the selected legacy integration suite, type checks,
lint, dependency boundaries, formatting and localization checks. The native
Android debug APK and generic-device iOS build both compiled with the recovery
test flag enabled. The local asset verification compared all 53 packaged asset
hashes on each platform against the generated manifest. Android debug signing
verified; the iOS build requires current development provisioning before
installation. See the ignored local evidence directory
`.local/openmls-group-capacity/`.

The first physical Android acceptance used three synthetic installed
namespaces and a disposable HTTPS/PostgreSQL server over USB on the Mac.
The revised build verified two-way direct messaging and its reply quote,
process reopening, replacement of the independent credential, refusal of a
wrong code, and recovery of both sides of the conversation in a third
installation. The same Android build passed text and photo statuses, two-way
protected handle chat, and creation and import of a protected v2 backup,
including rejection of a truncated archive.

After reconnecting the Android, a new disposable scenario reproduced the
direct conversation and independent recovery. The recipient downloaded and
compared the original attachment byte for byte. The actual protected native
single-use dialog displayed the synthetic text; closing it disabled the
second opening, and the database confirmed consumption and erasure of the
header and ciphertext. The Android handle flow also verified the actual
received image pixels and native single-use opening, refusal and erasure.
The group creation and direct admission opened the private title on the
new member's installation and both participants exchanged protected text.
The group recipient also downloaded the original file, compared the bytes
with the same accepted message ID, opened single-use content in the native
protected dialog, and confirmed refusal of a second opening and erasure of
the remaining content and keys. These checks exercised the ordinary native
composer and reader with generated synthetic files and messages. The evidence
stays under the ignored local Android test directory.

Physical testing corrected two integration issues. The local recovery test
asset loader now accepts the explicitly bounded OpenMLS WASM and larger app
bundle. The recovery code settings retry one transient mounted-status read
and offer an explicit retry if it remains unavailable. Both normal native
packages were rebuilt and their 53 asset hashes were verified after these
changes. Physical group admission also revealed that a newly admitted member
could receive a generic title until the administrator's deferred maintenance
republished the profile. The direct admission now stages the existing private
metadata and attempts its publication in the confirmed membership epoch
before returning. An interrupted publication remains eligible for outbox
retry; the older conversation and its keys remain outside the new member's
membership period. A controller regression test covers the new epoch and
retained retry draft. Both updated native builds compiled and all 53 product
assets matched their generated manifest. The Android APK's debug signature
verified; the generic iOS build remains unsigned until device provisioning.

Run the same sequence on iPhone and Android with separately installed test
builds and a disposable database.

1. Sign in, confirm consent, link a second device by QR and verify a direct
   message in each direction. Let the linked device go offline before its
   KeyPackage is available and verify the protected copy on return.
2. Interrupt the first accepted send before its response. Reopen the app
   and confirm that the retry retains one accepted message. Revoke a linked
   device and verify that new sends use the new directory.
3. Recover the same account in a fresh test installation. Verify that wallet
   confirmation and the enrolled credential are both required. Read
   history written under `0x0052` and `0x0020`, then send and receive a
   message under `0x0020`.

4. Exercise group invitations, admission, original files and gallery, replies,
   edits, reactions, receipts, removal, and offline continuation. Revoke a member
   device and verify that the next MLS stage excludes it. Verify the group
   history after independent recovery.
5. Open a handle conversation, exchange text and supported media, use message
   actions and verify history and media after QR linking and independent code
   recovery. Confirm that the handle identity stays independent from the
   private wallet conversation.
6. Publish text and photo statuses, verify blocking and expiration, and open
   unconsumed view-once content in each conversation scope on a linked device.
   Confirm that a second opening fails and consumed content is absent from
   recoverable history.
7. Create and restore a protected full backup with the ordinary UI, including
   retained media, and verify recovery-code authorization and historical
   version 1 backup compatibility. Exercise personal history cleanup and
   receipt retries.
8. Verify installed Android and iOS notification previews, private settings,
   offline/restart behavior and device resource budgets during the integrated
   flows.

Keep all device identifiers, signing records, build artifacts and operational
evidence in ignored local directories. The integrated test build is for
synthetic physical acceptance. Production volume-backed protected cleanup and
the ordinary release and distribution gates remain open.
