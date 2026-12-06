# Changelog

## Unreleased

- **Native hashing is the default everywhere:** `native/prebuilds/` is committed (Linux, macOS, Windows, FreeBSD and Android, x64 and arm64 where they exist), so a clone, a `file:` dependency and CI hash natively with no build step. The FreeBSD build is no longer optional in the `native` workflow.

- **Hashing can be stopped:** `hashFile(path, { signal })` and `ContentSource.open(path, { signal })` look at `signal.aborted`
  between batches of 64 MiB (a few tens of ms of hashing) and reject with `CANCELLED`; the addon has `hashRange` for that. A
  file of 64 MiB or less, or no signal: one call as before. For an app that adds a big file and lets the person cancel.

- **`download.read(offset, length, { signal })`:** verified bytes of a range of a download in progress, fetching its groups
  first and then the file in order from there (a seek is a read somewhere else), for playing a file while it arrives. The
  scheduler goes into that mode while someone reads and for 15 s after: sequential from the last read, a window of 32 per
  peer, then back to rarest first. Each group is still checked alone, so any range can be read in any order.

- **`sync` can be a function**, called with `{ path, root }` instead of the flush, before a finished download is renamed
  into place (a rejection fails the download and its files are closed). For an app that checks its files itself after a
  crash and only needs to record, durably and once for many files, which ones to check.

- **Folders download their files concurrently** (`downloadCollection({ concurrency })`, 8 by default; `onfile` now
  runs in completion order), and a new **`sync` option** says when a finished file is flushed to disk: by default
  only from 1 MiB up (`true`: always, `false`: never). Per file the flush cost about 120 ms on a hard disk and 1 ms on
  an SSD: 200 small files went from 7.7 s to 0.44 s (hard disk), 0.37 s (SSD). A power cut can leave an unflushed
  file damaged; apps that trust a file by its size and time should keep `sync: true`.
- **Two leaks fixed:** a destination whose file could not be sized (`ftruncate`) left its handle open, and a failed
  open threw from a message handler.

- **Ranged requests.** A downloader asks for up to `range` (16) consecutive groups in one message and the
  sender reads them with one read; each group still comes back as its own `data` with its own proof, so
  nothing about checking a group changed (any group, any order). The handshake version is 1; a version 0
  peer is asked one group at a time. A receiver also writes neighbouring groups in one write and
  appends their part-file records together, checks a group (leaf, proof and root) in one native call, and
  refills the window a run at a time instead of scanning at every answer. Loopback, two processes: the
  64 MiB `wire.split` scenario went from about 25 to about 30 MiB/s, the 32 MiB one-process from 17 to 22.
  `perf/scenarios/stages.mjs` times each stage of a group alone.
- **A finished download adopted by a node being destroyed** left its file open; it is closed now.

- **Native hashing.** When `native/` is built (`npm run build:native`, Rust), `ContentSource.open` and
  `hashFile` hash with it: SIMD, all cores, reads overlapped with hashing — about 30x the JavaScript
  hashing on a 1 GiB file, same groups and root. Where it isn't built or can't load (Bare today),
  the JavaScript path runs as before; `SWARMWIRE_NO_NATIVE=1` forces it. `GroupTree` remembers its
  root once every group is known, and `fromGroupHashes` accepts a known one. Checking a group that
  arrives or is served (`groupHash`, `verifyGroup`) uses it too: a loopback transfer of 256 MiB went
  from 21.7 to about 32 MiB/s. It also loads under Bare now (it needed `Bare`, not `process`).
- **Upload limit.** `new Swarmwire({ uploadLimit })` bytes per second for all peers together, in the
  order they asked; `setUploadLimit(rate)` changes it while running.
- **Downloads of chosen groups that keep seeding.** `download(link, path, { groups })` fetches only
  those ranges of groups, resolves when they are held and serves them until `stop()`;
  `groups: []` reopens a part file as a seeder after a restart; `fetchGroups(ranges)` adds more;
  `holders(index)` says how many peers hold a group.
- **No protomux clash with hypergraph.** protomux's hand-written types ship as a module of
  swarmwire's own (`dist/types/vendor/protomux.d.cts`), not a global `declare module 'protomux'`,
  which clashed with hypergraph's (`Duplicate identifier 'Protomux'`) in a strict build loading both.
- **Types.** The library is checked by TypeScript in strict mode (`npm run typecheck`, 0 errors,
  enforced by a test) and ships `.d.ts` files (`types` and the `exports` `types` condition),
  with its shapes exported as types: `ParsedLink`, `LinkFields`, `FileEntry`, `FileList`,
  `PeerIdentity`, `Swarm`, `SwarmSession`, `DestinationLike`, `Timers` and more. `Swarmwire` and
  `Download` events are typed. `@types/node` is now a dependency.
- **`download({ root })` works without a size.** A link given as fields with no `size` key never
  finished (it opened a destination of `NaN` groups); it now waits for a peer to say the size,
  as a link with no size hint does.
- **A descriptor served on demand no longer crashes the process.** With `resolve` returning
  `fd:N`, the idle close 5 s after the last read threw from a timer (`close()` on a descriptor
  returned nothing to chain `.catch()` on).
- **Destroying the node during `readList` resolves the list to `undefined`**, as `stop()` does,
  instead of rejecting with an internal `TypeError`.

- **`resolve(root, peer)` is told who asks** (SwarmFS S10). `peer` is `{ id, publicKey }`. A file
  open for one peer is no longer served to another peer without asking `resolve` for that one:
  before, anyone connected could fetch any file the node had open, or had just downloaded, by
  its hash. A `resolve` that ignores `peer` works as before.
- **`allowed(root, peer)`**, a new option: asked before a download in progress is served to a
  peer. Without it a partial download still serves anyone who asks, as before.
- **A served file is closed once idle.** With `resolve`, a file nobody has read for 5 s is closed
  (never mid-read) and reopened through `resolve` when asked for again. On Windows an open file
  kept its folder from being renamed, moved or deleted (`EPERM`) for as long as the node ran
  (SwarmFS S9).
- **Late-handed streams connect.** A connection handed to one side after the other side already
  opened the channel (an app that muxes the stream itself, e.g. hypergraph's member streams)
  connected on neither side: Protomux rejected the early open. Now the side whose open was
  rejected accepts the other's later open.
- **A stopped download says nothing more.** Groups still being written when `stop()` was called
  emitted `progress` and `stalled` afterwards (one per group in flight).
- Tests: the collection, list and on-demand tests drive the network by time, not by 5000 rounds,
  which slow disk I/O could outlast (a hang in about half the runs on a busy disk).

## 0.7.0

- **Verify before send.** Every group read from a file is checked against the root's tree before
  it is sent. A file changed on disk, even keeping its size and mtime or while open, is answered
  as not held (the root stops being served; peers that asked are told), never with wrong bytes
  that would get this node banned. Cost: one BLAKE3 pass over what is served, about 255 → 92
  MiB/s reading a 256 MiB file, 17 → 13 MiB/s for a loopback transfer.
- **Bounded hash cache.** Remembered group hashes are evicted least recently used first beyond
  32 MiB of hashes (about 32 GiB of content).
- **`hashFile(path)`**, stable: a file's root, read a group at a time.
- `docs/contract.md`: admission and peer hints move to feature 006.

## 0.6.0

- **Serve on demand.** `new Swarmwire({ resolve, maxOpen })`: `resolve(root)` (may be async) maps a
  root nobody is serving to a path when a peer asks for it. The file is opened and hashed then and
  served only if it still has that root; otherwise it is answered as not held. At most `maxOpen`
  (64) such files stay open. A device can host thousands of files without opening or announcing
  any of them.
- **No announce of its own**, documented and proved: given a network whose `join` goes nowhere,
  nothing swarmwire does joins a topic; it talks only to the connections it is handed.
- **Download to `<path>.part`** with `temporary: true` (constructor or per `download`), renamed
  into place once verified. Off by default.
- A download now emits `stalled` as soon as every peer it asked said it does not hold the
  content, instead of only after timeouts.
- A read failing on a source closed meanwhile is answered with a refusal, not an unhandled
  rejection.
- `docs/contract.md`: admission and peer hints are now planned for feature 005.

## 0.5.0

- `serveCollection(null, { name, files: [{ path, from }] })` serves a folder from an explicit list of
  files instead of walking a directory. `from` may be an `fd:N` descriptor, so a folder an Android
  app can only reach file by file can be shared.
(0.4.1 added `fd:N` paths for single files.)

## 0.4.0

- **Serving a large file is no longer slow.** Every proof recomputed the hash of every subtree from
  the leaves, so each group served cost time proportional to the file's size: a 300 MB file
  was served at under 1 MB/s with the sender's processor full. Larger subtrees are now
  remembered, and a proof costs about a dozen hashes. The same 300 MB transfer on one machine
  went from over 90 s to 22 s.
- `downloadCollection(link, dir, { onprogress })` reports `{ bytes, total }` for the whole folder as
  bytes arrive, first with `bytes: 0` once the list is known.
- Not shipped: `npm run bench:sim` gained a `hotswap` strategy and `--slow` peers, and
  `docs/research/p2p-landscape.md` records what other peer-to-peer systems do.

## 0.3.0

- **Downloads no longer proceed roughly in file order.** A download scans for wanted groups from
  a random place in the file and orders equally rare groups at random. A crowd of newcomers therefore spreads a seeder's uploads
  over the whole file instead of all asking for its first groups. Fixed along the way: a peer
  holding only groups beyond the first 256 missing was asked for nothing.
- Per-group availability counts replace a loop over every peer for every candidate group.
- `npm run bench:sim` (not shipped): a seeded model of a large swarm comparing selection
  strategies. `docs/scaling.md` records the numbers and why endgame mode and both kinds of
  super-seeding were not built.
- `docs/contract.md`: download order added; hints and admission are now planned for feature 004.

## 0.2.0

- `Swarmwire` is now an event emitter: `peer-connected` and `peer-disconnected`, each `{ id }`,
  fired once per distinct peer that completed the handshake. New `peerCount` and
  `counts(link)`, which gives `{ peers, seeders, leechers }` for a file or folder over direct
  connections. A node that only serves now learns what its peers hold (it sends the ordinary
  `want`; no wire change).
- New `readList(link)`: a folder's files, sizes and total without fetching any content, held in
  memory, looking for peers without announcing. New `downloadFile(link, file, outPath)` to
  fetch one listed file.
- `downloadCollection` now reads the list through `readList`'s code. It behaves as before.
- Fixed: a peer's old connection closing no longer removes the peer when a newer connection
  from the same key replaced it.
- Fixed: stopping a download, or unserving content, now leaves only its own announce session.
  It used to leave the whole topic, which also dropped other users of it.
- `docs/contract.md`: peer activity and the file-list reader move from planned to *exists*;
  hints and admission are now planned for feature 003.

## 0.1.0

First publication, as `swarmwire-lib`.

- Added `docs/contract.md`: what applications can rely on, supply and must not expect, with
  a test that keeps its export list true.
- Removed the `swarmwire` command from the package (`bin`). The command-line tool is moving to
  its own package, `swarmwire-cli`.
- The package now publishes only `index.js`, `lib/` and the format and contract documents.
