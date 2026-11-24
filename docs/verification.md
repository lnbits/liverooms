# Verification record — 2026-11-24

## Automated checks

- `make check`: 35 tests covering identities, free/paid admission, invoice
  replay and duplicate events, reconnect and revocation, speaker limits,
  moderation, chat bounds, WebM parsing/audio filtering, permission denial,
  cleanup, stale resource events, bounded queues and backend admission bursts.
- `make test-host`: compiled WASM against actual core migrations, storage,
  routing and invoice imports; owner isolation, protected organizer routes and
  anonymous public routes. Its disposable funding boundary is substituted.
- Native Iroh and browser WASM release builds passed with Rust 1.95.0;
  backend component built with ComponentizeJS 0.23.0 and Jco 1.37.0.
- `npm audit`: zero findings with the pinned minimatch override.
- Core source was not changed. Core was initially at `f862e553c`; an external
  update to `3927f51bc` regenerated its existing browser-bridge assets.

## Real browser and Iroh checks

Used Chromium 151.0.7922.34 with independent host, speaker and anonymous viewer
contexts. Camera/microphone input came from Chromium's test devices; capture,
permission dialogs, VP8/Opus encoding, Iroh WASM, QUIC connections, native
broadcaster fanout and trusted MediaSource playback were real. No media transport
was mocked. Test automation pressed Play on the core-owned playback elements.
These were interactive smoke checks, not a new end-to-end test suite.

The public defaults completed real WebSocket handshakes and transported chat,
audio and initial video, but explicitly reported `RateLimited` during sustained
video. Final checks used official Iroh relay 1.5.0 behind a temporary HTTPS
tunnel, restricted to the broadcaster and identified test browser endpoints.
Its exact origins were declared and administratively approved in a disposable
LNbits installation. Browser dialing was held briefly while provisioning that
test relay's allowlist, then released to the real transport. Production
deployments do not need this test arrangement.

Verified:

- Anonymous private organizer API requests return 401; guest pages and room
  APIs work without an account. Room creation and the organizer studio work.
- Free joins and reloads retain application identities and approved roles.
- Admission QR invoices start pending and become paid only after core
  settlement. Duplicate creation attempts return the same purchase.
- Normal LNbits payment APIs settled a 21-sat admission, a 5-sat host tip,
  a 7-sat configured speaker-wallet tip and a 10-sat highlighted question.
  These used **FakeWallet test sats**, not a real Lightning funding node.
- Highlighting requires the no-answer-guarantee acknowledgement. Duplicate
  fulfilment returns one message; host deletion prevents replay.
- Real Iroh connections reject an unpaid viewer and an admitted viewer
  attempting to publish. Kicking a paid participant closes its active
  connection; the revoked credential fails backend reauthorization.
- Speaker requests reach the host; approval, mute, permission to unmute and
  revocation propagate. Approval/unmuting does not start devices.
- HTML-shaped chat renders literally, creates no HTML element or script
  execution, and host deletion propagates. Emoji reactions reach peers.
- Denying camera permission leaves no capture. Closing/replacing captures,
  leaving and losing a connection release their media resources.

## Measured media and audience

A host and one guest speaker sent VP8 video plus Opus audio to a viewer for
320 seconds. Both streams continued advancing: approximately 6,000 decoded
frames each, fewer than 1% dropped frames, empty publisher upload queues and
zero relay-rate-limit notices. Inputs were 1280×720 test cameras; core's
recorder requested 2 Mbit/s video and 96 kbit/s audio, with actual variable
bitrate depending on the synthetic content.

The larger run had one host, one speaker and three viewers. All five connected
and received media, but under local load playback fell behind and backend
verification exceeded its deadline after roughly 100 seconds. The broadcaster
failed closed. **The shipping default is therefore two non-host connections**,
counting both viewers and speakers. Raise the broadcaster ceiling and room
setting only after measuring the intended deployment. The role system supports
three guest speakers; using all three requires a tested limit of at least three.

This is a local deployment measurement, not a guarantee for other hardware,
motion complexity, relay bandwidth or concurrent rooms. Four simultaneous
publishers, high-motion screen sharing and long-duration sessions require
further capacity testing.

## Operational constraints and remaining verification

- Production video requires an adequately provisioned relay. The temporary
  smoke-test relay is not a production service; public defaults throttled video.
- One core worker and one broadcaster per room are required. The inspected
  host API supplies no cross-worker transaction/lock for purchase serialization.
- Host commands suspend fanout while committing their decision. External
  changes are polled every 1.5 seconds with four-second admission leases.
  Expired leases never distribute media; backend outages fail closed. Core
  must respond within that window. Backend concurrency is bounded and policy
  renewal has priority over queued new admissions.
- Paused/slow playback can be closed by core's 15-second lag limit. Press Play
  when a stream appears; reconnect if playback closes. Live seeking and playback
  controls are owned by the generic core bridge.
- Ordinary chat is limited to 200 in-memory messages; reactions are transient.
  Paid highlights recover from the ledger. Purchases are bounded to 1,000 per
  room and session records to 5,000. The overview counts distinct guest sessions,
  including unpaid guests, rather than reconnect attempts.
- Safari/iOS, Firefox, physical mobile devices, real Lightning settlement and
  a physical screen-picker/sharing session have not been verified. Feature
  detection explains unsupported recording/playback. Permission cancellation
  and cleanup have automated coverage.
