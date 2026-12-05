/**
 * A swarmwire node: serve content you already have, download content you want.
 */

import { EventEmitter } from 'events'
import b4a from 'b4a'

import { bao } from './blake3.js'

import { ContentSource, MemorySource } from './source.js'
import { encodeManifest, decodeManifest, totalSize } from './collection.js'
import { Destination } from './destination.js'
import { discoveryTopic, formatLink, parseLink } from './address.js'
import { DEFAULT_GROUP_LOG, groupCount, groupLength } from './tree.js'
import { openChannel, PROTOCOL, VERSION } from './wire.js'
import { Availability, candidates, rank } from './select.js'
import { Holdings } from './holdings.js'
import { Listing } from './listing.js'
import { OnDemand } from './on-demand.js'
import { systemTimers } from './timers.js'
import { UploadLimit } from './limiter.js'
import * as fsx from './fs.js'

/** Starting window; it adapts. vs the best fixed window on a distant link: 8 costs 1.46x, 32 1.25x, 64 1.19x for twice the memory. */
const WINDOW = 32

/** 512 groups = 8 MiB: the most one peer may reserve. */
const WINDOW_MAX = 512

/** While a reader waits (`Download.read`): requests in flight per peer at most, so a seek waits behind little. */
const STREAM_WINDOW = 32

/** Groups fetched ahead of the last read, in file order (128 of 16 KiB: 2 MiB). */
const READ_AHEAD = 128

/** How long after a read the download goes on in file order before it goes back to rarest first. */
const STREAM_IDLE_MS = 15000

/** The most bytes one `read` returns: 8 MiB. */
const MAX_READ = 8 * 1024 * 1024

/** Never go below this: a peer that keeps failing still deserves a chance to answer. */
const WINDOW_MIN = 4

/** Groups one request may ask for (16 = 256 KiB) unless `range` says otherwise. */
const RANGE = 16

/** The most groups a peer may ask for in one request: 64 = 1 MiB held in memory while it is sent. */
const MAX_RANGE = 64

/** Files this size and over are flushed to disk when they complete, unless `sync` says otherwise: 1 MiB. */
const SYNC_MIN = 1024 * 1024

/** Files of a folder downloaded at once. */
const CONCURRENCY = 8

const REQUEST_TIMEOUT = 15000

const MAX_TIMEOUTS = 3

const MAX_OPEN = 64

/** Passing options makes `join` return a session that leaves only itself. */
const ANNOUNCE = { server: true, client: true }

/**
 * What `Swarmwire` needs of a swarm. A Hyperswarm is one.
 *
 * @typedef {object} Swarm
 * @property {(topic: Uint8Array, opts: {server: boolean, client: boolean}) => SwarmSession|void} join
 * @property {(event: 'connection', listener: ConnectionListener) => unknown} on
 * @property {(event: 'connection', listener: ConnectionListener) => unknown} [removeListener]
 */

/**
 * @callback ConnectionListener
 * @param {import('stream').Duplex} stream - an encrypted connection to one peer
 * @param {ConnectionInfo} [info]
 * @returns {void}
 */

/**
 * What the swarm says about a connection. Without a `publicKey`, `name` (or `'unknown'`) is the
 * peer's id.
 *
 * @typedef {object} ConnectionInfo
 * @property {Uint8Array|null} [publicKey]
 * @property {string} [name]
 */

/**
 * What `join` returns: a Hyperswarm discovery, or anything with these, or nothing.
 *
 * @typedef {object} SwarmSession
 * @property {() => Promise<unknown>} [flushed] - resolves once the announce has landed
 * @property {() => Promise<unknown>} [destroy] - leaves the topic
 */

/**
 * The peer `resolve` and `allowed` are asked about: the same object for the whole connection.
 *
 * @typedef {object} PeerIdentity
 * @property {string} id - the remote public key in hex
 * @property {Uint8Array|null} publicKey - as the swarm gave it
 */

/**
 * @callback Resolve
 * @param {string} root - 64 hex characters
 * @param {PeerIdentity} peer
 * @returns {string|null|Promise<string|null>} a path, or null when not held or not for this peer
 */

/**
 * @callback Allowed
 * @param {string} root - 64 hex characters
 * @param {PeerIdentity} peer
 * @returns {boolean|Promise<boolean>}
 */

/**
 * Makes what a `Download` writes into, instead of a file at its `outPath`.
 *
 * @callback DestinationFactory
 * @param {{root: string, size: number, groupLog: number, sync: import('./destination.js').SyncOption}} content - `sync`: what to do when the file completes (see the `sync` option)
 * @returns {import('./destination.js').DestinationLike|Promise<import('./destination.js').DestinationLike>}
 */

/** @typedef {ContentSource|MemorySource} Source */

/**
 * A connection that opened the swarmwire channel.
 *
 * @typedef {object} Peer
 * @property {string} id
 * @property {import('./wire.js').Send} send
 * @property {Set<string>} wants - roots it asked about, told when we gain a group
 * @property {boolean} ready - it completed the handshake
 * @property {number} version - the protocol version it said in its handshake (0 until then)
 * @property {PeerIdentity} who
 * @property {Set<string>} granted - roots `allowed` said yes to, for this connection
 */

/**
 * @typedef {object} SwarmwireEvents
 * @property {[{id: string}]} peer-connected
 * @property {[{id: string}]} peer-disconnected
 */

/**
 * @typedef {object} DownloadEvents
 * @property {[{have: number, total: number, from: string|null}]} progress
 * @property {[{index: number, from: string}]} rejected
 * @property {[{index: number, from: string, strikes: number}]} timeout
 * @property {[{have: number, total: number}]} stalled
 */

/**
 * A node that serves and downloads content over one swarm.
 *
 * Emits `peer-connected` and `peer-disconnected`, each with `{ id }` (the remote public key in
 * hex), once per distinct peer that completed the swarmwire handshake. `peerCount` and
 * `counts(link)` read the same state.
 *
 * @extends {EventEmitter<SwarmwireEvents>}
 */
export class Swarmwire extends EventEmitter {
  /**
   * @param {object} opts
   * @param {Swarm} opts.swarm - a Hyperswarm, or anything with `join(topic, opts)` and a
   *   `connection` event. The application creates and destroys it.
   * @param {number} [opts.groupLog=4] - log2 of the 1 KiB chunks per verified group (4 = 16 KiB).
   *   Both sides must use the same value.
   * @param {import('./timers.js').Timers} [opts.timers] - clock used for
   *   request timeouts; tests pass a manual one
   * @param {number} [opts.requestTimeout=15000] - ms to wait for a requested group before
   *   giving it to another peer; three timeouts and the peer is no longer asked
   * @param {number} [opts.window=32] - requests in flight per peer to start with; it then
   *   adapts between 4 and 512
   * @param {number} [opts.range=16] - most consecutive groups asked for in one request (to a peer that
   *   understands ranges: older ones are asked one at a time); 1 asks for one at a time
   * @param {Resolve|null} [opts.resolve] - maps a root nothing is serving
   *   to a path, or null. Called when a peer asks; the file is served only if it still hashes
   *   to that root, and only to peers `resolve` said yes to.
   * @param {Allowed|null} [opts.allowed] - asked before a download in progress is
   *   served to a peer. Anything but a truthy answer, a throw included, refuses. Without it a
   *   download in progress serves any peer.
   * @param {number} [opts.maxOpen=64] - files opened through `resolve` that stay open at once;
   *   each is also closed after 5 s without a read
   * @param {import('./destination.js').SyncOption|null} [opts.sync=null] - flush a downloaded file to disk (fsync) when it completes, before
   *   it is renamed into place: it survives a power cut, at the price of a wait for the disk (about 100 ms a file
   *   on a hard disk, which is most of the time of a folder of small files). `null`: only files of 1 MiB and over.
   *   Without it a power cut can leave a file of the right size and wrong bytes; every group is checked when it is
   *   read for serving, so it is caught there, not when it is written. A function `({ path, root }) => Promise` is called
   *   instead of the flush, before the rename: an app that checks its files itself after a crash can record that this one
   *   needs checking (and wait for that record to be durable, one flush for many files) rather than flush each.
   * @param {boolean} [opts.temporary=false] - download to `<path>.part` and rename it into
   *   place once complete
   * @param {number} [opts.uploadLimit=0] - bytes per second sent to all peers together, taken in
   *   the order they asked; 0 or Infinity: no limit. Change it later with `setUploadLimit`.
   */
  constructor ({
    swarm,
    groupLog = DEFAULT_GROUP_LOG,
    timers = systemTimers,
    requestTimeout = REQUEST_TIMEOUT,
    window = WINDOW,
    range = RANGE,
    resolve = null,
    allowed = null,
    maxOpen = MAX_OPEN,
    temporary = false,
    sync = null,
    uploadLimit = 0
  }) {
    super()
    this.swarm = swarm
    this.groupLog = groupLog
    this.timers = timers
    this.requestTimeout = requestTimeout
    this.window = window
    this._destroyed = false
    this.range = Math.max(1, Math.min(Math.floor(range), MAX_RANGE))
    this.temporary = temporary
    this.sync = sync
    this.allowed = allowed
    this.upload = new UploadLimit({ rate: uploadLimit, timers })
    /** Content bytes sent to peers and received from them (verified), since the start: a meter takes the difference over time. */
    this.traffic = { up: 0, down: 0 }
    this.onDemand = resolve ? new OnDemand({ resolve, max: maxOpen, groupLog, timers }) : null
    this.random = Math.random // decides between equally rare groups; tests replace it with a seeded one
    /** @type {Map<string, Source>} */
    this.serving = new Map()
    /** @type {Map<string, Download>} */
    this.downloads = new Map()
    /** @type {Map<string, Peer>} */
    this.peers = new Map()
    this.holdings = new Holdings({ groupLog })
    /** @type {Map<string, import('./collection.js').FileEntry[]>} */
    this.lists = new Map()
    /** @type {Map<string, Listing>} */
    this._listings = new Map()
    /** @type {Map<string, SwarmSession|void>} */
    this._sessions = new Map()

    /** @type {ConnectionListener} */
    this._onconnection = (stream, info) => this._onPeer(stream, info)
    this.swarm.on('connection', this._onconnection)
  }

  /** @param {number} rate bytes per second for all peers together; 0 or Infinity: no limit */
  setUploadLimit (rate) {
    this.upload.set(rate)
  }

  /**
   * Share a file that already exists on disk. Nothing is copied, nothing is written next to
   * it: the file is hashed where it lies and served from there.
   *
   * Without a `secret` the content is announced on its public topic: anyone who knows the
   * root can find this node. Resolves once the announce has landed.
   *
   * @param {string} path - a file path, or `fd:N` for an already-open descriptor
   * @param {{secret?: string|null, name?: string|null}} [opts] - `secret`: 64 hex characters,
   *   the swarm key for a private topic; `name`: the link's filename hint (default: the
   *   file's basename)
   * @returns {Promise<{root: string, size: number, link: string}>}
   */
  async serve (path, { secret = null, name = basename(path) } = {}) {
    const source = await ContentSource.open(path, { groupLog: this.groupLog })

    const existing = this.serving.get(source.root)
    if (existing && existing !== source) await source.close()
    else this.serving.set(source.root, source)
    this._watch(source.root, source.size)

    // Until the announce lands a lookup finds nobody, which looks like a broken link.
    const discovery = this._announce(source.root, discoveryTopic(source.root, secret))
    if (typeof discovery?.flushed === 'function') await discovery.flushed()

    return {
      root: source.root,
      size: source.size,
      link: formatLink({ root: source.root, size: source.size, name, secret })
    }
  }

  /**
   * Share a whole folder under one link.
   *
   * Every file is hashed where it lies and a manifest naming them is served from memory, so
   * sharing a folder does not add anything to it. The link addresses the manifest; the files
   * are fetched over the same connections afterwards, so a thousand files still cost one
   * announce.
   *
   * `files` replaces the walk of `dir` with an explicit list, for folders that have no path to
   * walk (on Android, a picked folder is only reachable file by file, as `fd:N` descriptors).
   *
   * @param {string|null} dir - the folder; may be null when `files` is given
   * @param {{secret?: string|null, name?: string|null, files?: {path: string, from: string}[]|null}} [opts]
   *   `secret` and `name` as for `serve`; `files`: each file's path inside the folder, and
   *   where to read it from
   * @returns {Promise<{root: string, size: number, files: number, link: string}>} `root` is
   *   the manifest's root, `size` the total of the files
   */
  async serveCollection (dir, { secret = null, name = dir && basename(dir), files = null } = {}) {
    const found = files ?? (await fsx.list(/** @type {string} */ (dir))).map((relative) => ({ path: relative, from: join(/** @type {string} */ (dir), relative) })) // no `files`: `dir` is needed
    const entries = []

    for (const { path: relative, from } of found) {
      const source = await ContentSource.open(from, { groupLog: this.groupLog })
      if (!this.serving.has(source.root)) this.serving.set(source.root, source)
      else await source.close()

      entries.push({ path: relative, root: source.root, size: source.size })
      this._watch(source.root, source.size)
    }

    const manifest = MemorySource.from(encodeManifest(entries), { groupLog: this.groupLog })
    this.serving.set(manifest.root, manifest)
    this.lists.set(manifest.root, entries)
    this._watch(manifest.root, manifest.size)

    const discovery = this._announce(manifest.root, discoveryTopic(manifest.root, secret))
    if (typeof discovery?.flushed === 'function') await discovery.flushed()

    return {
      root: manifest.root,
      size: totalSize(entries),
      files: entries.length,
      link: formatLink({ root: manifest.root, size: manifest.size, name, secret, type: 'collection' })
    }
  }

  /**
   * Read a folder's file list without fetching any of it: each file's path, root and size, and
   * the total. Nothing is written to disk and this node is never announced as a provider.
   *
   * @param {string|import('./address.js').LinkFields} link - a folder link
   * @returns {Listing} thenable, resolving to `{ files, size }`; `stop()` gives up waiting
   */
  readList (link) {
    const parsed = typeof link === 'string' ? parseLink(link) : link
    if (parsed.type !== 'collection') return Listing.failed(new Error('not a folder: that link is a single file'))

    return this._list(parsed)
  }

  /**
   * Fetch one file of a folder, using only the folder's link and an entry from its list. It is
   * not announced on its own: the peers holding it are the ones connected through the folder.
   *
   * @param {string|import('./address.js').LinkFields} link - the folder's link
   * @param {import('./collection.js').FileEntry} file - an entry of `readList`'s result
   * @param {string} outPath - where to write it; its directory must exist
   * @returns {Download}
   */
  downloadFile (link, file, outPath) {
    const { secret } = typeof link === 'string' ? parseLink(link) : link

    return this.download(
      { root: file.root, size: file.size, secret, name: file.path },
      outPath,
      { announce: false }
    )
  }

  /**
   * @param {import('./address.js').LinkFields} parsed
   * @returns {Listing}
   */
  _list (parsed) {
    // shortcut: a folder's list is kept for the node's lifetime; evict if a node reads thousands of folders
    const known = this.lists.get(parsed.root)
    if (known) return Listing.known(known)

    let listing = this._listings.get(parsed.root)
    if (!listing) {
      listing = new Listing(this, parsed)
      this._listings.set(parsed.root, listing)
      const done = () => this._listings.delete(parsed.root)
      listing.then(done, done)
    }

    return listing
  }

  /**
   * @param {string} root
   * @param {import('./collection.js').FileEntry[]} files
   */
  _learnList (root, files) {
    this.lists.set(root, files)
    for (const file of files) this._watch(file.root, file.size)
  }

  /**
   * Fetch a collection: the list first, then every file it names, `concurrency` at a time, into
   * `dir` (created if missing). This node announces the folder while it downloads.
   *
   * @param {string|import('./address.js').LinkFields} link - a folder link, or a parsed one
   * @param {string} dir
   * @param {{onfile?: ((file: {path: string, size: number}) => void)|null,
   *   onprogress?: ((progress: {bytes: number, total: number}) => void)|null,
   *   concurrency?: number}} [opts] - `onfile({ path, size })` runs
   *   as each file completes (in the order they complete); `onprogress({ bytes, total })` as bytes of the whole folder
   *   arrive, first with `bytes: 0` once the list is known; `concurrency` (8): files fetched at once, which hides
   *   what each file costs besides its bytes (asking, opening, flushing): 1 fetches them one after another
   * @returns {Promise<{files: number, bytes: number}>}
   */
  async downloadCollection (link, dir, { onfile = null, onprogress = null, concurrency = CONCURRENCY } = {}) {
    const parsed = typeof link === 'string' ? parseLink(link) : link

    await fsx.mkdir(dir)

    // Downloading a folder announces it (reading the list only looks), so others can fetch from us.
    this.swarm.join(discoveryTopic(parsed.root, parsed.secret), ANNOUNCE)

    const list = await this._list(parsed)
    if (!list) throw new Error('the folder list read was stopped')

    let done = 0 // bytes of the files complete
    /** @type {Map<Download, number>} */
    const running = new Map() // each file in flight: bytes it has so far
    const total = list.size
    const report = () => onprogress?.({ bytes: done + [...running.values()].reduce((a, b) => a + b, 0), total })
    report()

    const queue = [...list.files]
    let failed = false
    const active = new Set() // roots in flight: a second file with the same content waits for the first (one download per root)
    /** @type {Array<() => void>} */
    const waiting = []
    const take = () => {
      const i = queue.findIndex((file) => !active.has(file.root))
      return i === -1 ? null : queue.splice(i, 1)[0]
    }
    const worker = async () => {
      while (!failed) {
        const file = take()
        if (!file) {
          if (queue.length === 0) return
          await new Promise((resolve) => waiting.push(() => resolve(undefined))) // only copies of what others are fetching are left
          continue
        }

        active.add(file.root)
        const target = join(dir, file.path)
        let download = null
        try {
          await fsx.mkdir(parentOf(target))

          download = this.downloadFile(parsed, file, target)
          const mine = download
          running.set(mine, 0)
          mine.on('progress', ({ have }) => {
            running.set(mine, Math.min(have * groupLength(this.groupLog), file.size))
            report()
          })
          await mine
        } catch (err) {
          failed = true
          throw err
        } finally {
          if (download) running.delete(download)
          active.delete(file.root)
          for (const wake of waiting.splice(0)) wake()
        }

        done += file.size
        report()
        if (onfile) onfile({ path: file.path, size: file.size })
      }
    }

    const workers = Array.from({ length: Math.max(1, Math.min(Math.floor(concurrency), queue.length)) }, worker)
    try {
      await Promise.all(workers)
    } catch (err) {
      // the others would go on downloading into a folder the caller has given up on
      for (const download of running.keys()) await download.stop()
      await Promise.allSettled(workers)
      throw err
    }

    return { files: list.files.length, bytes: done }
  }

  /**
   * Stop serving content and leave its topic. The file itself is untouched.
   *
   * @param {string} root
   * @returns {Promise<void>}
   */
  async unserve (root) {
    const source = this.serving.get(root)
    if (!source) return

    this.serving.delete(root)
    this.holdings.unwatch(root)
    this.lists.delete(root)
    await this._sessions.get(root)?.destroy?.()
    this._sessions.delete(root)
    await source.close()
  }

  /**
   * @param {string} root
   * @param {Uint8Array} topic
   * @returns {SwarmSession|void}
   */
  _announce (root, topic) {
    if (!this._sessions.has(root)) this._sessions.set(root, this.swarm.join(topic, ANNOUNCE))
    return this._sessions.get(root)
  }

  /**
   * Connected peers that completed the handshake, counting each distinct peer once.
   *
   * @returns {number}
   */
  get peerCount () {
    return this._ready().length
  }

  /**
   * How many direct connections hold this content: all of it (seeders) or part of it
   * (leechers). It describes who is connected to this node, not the swarm, and a peer that has
   * said nothing about the content is counted in `peers` only. A folder's counts need its file
   * list, which a node knows once it has served, read or downloaded it; until then they are 0.
   *
   * @param {string|import('./address.js').LinkFields} link
   * @returns {{peers: number, seeders: number, leechers: number}}
   */
  counts (link) {
    const parsed = typeof link === 'string' ? parseLink(link) : link
    const list = this.lists.get(parsed.root)

    let roots = [parsed.root]
    if (list) roots = [parsed.root, ...list.map((file) => file.root)]
    else if (parsed.type === 'collection') roots = []

    return this.holdings.count(this._ready(), roots)
  }

  _ready () {
    /** @type {string[]} */
    const ids = []
    for (const peer of this.peers.values()) if (peer.ready) ids.push(peer.id)
    return ids
  }

  /**
   * @param {string} root
   * @param {number} size
   */
  _watch (root, size) {
    this.holdings.watch(root, size, this.peers.values(), (/** @type {string} */ r) => this.downloads.has(r))
  }

  /**
   * Fetch content by link. Returns immediately; await the result for completion, or
   * `await download.ready()` to know the destination has been opened. Asking again for a root
   * already downloading returns the same `Download`.
   *
   * @param {string|import('./address.js').LinkFields} link - a link, or a parsed one (`{ root, size, secret }`)
   * @param {string|null} outPath - where to write it; its directory must exist. May be null
   *   with a `destination`
   * @param {{announce?: boolean, destination?: DestinationFactory|null, temporary?: boolean, groups?: Array<[number, number]>|null}} [opts]
   *   `announce` (default true): join the root's topic; `destination`: an async factory
   *   `({ root, size, groupLog }) => destination` used instead of a file at `outPath`;
   *   `temporary` (default: the node's option): write to `<outPath>.part` and rename at the end;
   *   `groups`: ranges `[start, end)` of group indices; only those are fetched, the download resolves
   *   when they are held and keeps serving them until `stop()` (the file is not completed or moved).
   *   `[]` fetches nothing: it reopens what a part file holds, as a seeder (a link with its `size` is
   *   needed to do so without a peer).
   * @returns {Download}
   */
  download (link, outPath, { announce = true, destination = null, temporary = this.temporary, groups = null } = {}) {
    const parsed = typeof link === 'string' ? parseLink(link) : link

    const existing = this.downloads.get(parsed.root)
    if (existing) return existing

    const download = new Download(this, parsed, outPath, { announced: announce, destination, temporary, groups })
    this.downloads.set(parsed.root, download)

    // Files of a folder are found through the folder's topic: one announce, not one per file.
    if (announce) download._session = this.swarm.join(discoveryTopic(parsed.root, parsed.secret), ANNOUNCE)

    download._start()

    return download
  }

  /**
   * Stop every download (keeping their resume state), stop serving, close open files. The
   * swarm and its connections are left alone.
   *
   * @returns {Promise<void>}
   */
  async destroy () {
    this._destroyed = true
    this.swarm.removeListener?.('connection', this._onconnection)

    for (const download of [...this.downloads.values()]) await download.stop()
    for (const root of [...this.serving.keys()]) await this.unserve(root)
    await this.onDemand?.close()

    this.peers.clear()
  }

  /** @type {ConnectionListener} */
  _onPeer (stream, info) {
    const id = peerId(info)
    /** @type {Peer|null} */
    let peer = null

    const channel = openChannel(stream, {
      onhandshake: (message) => peer && this._onHandshake(peer, message),
      onwant: (message) => this._onWant(id, message),
      onhave: (message) => this._onHave(id, message),
      onrequest: (message) => this._onRequest(id, message),
      onrequestRange: (message) => this._onRequestRange(id, message),
      ondata: (message) => this._onData(id, message),
      onunavailable: (message) => this._onUnavailable(id, message),
      onholds: (message) => this._onHolds(id, message),
      onreject: (message) => this._onReject(id, message),
      onclose: () => peer && this._onPeerGone(peer)
    })

    if (channel === null) return

    // The other side may open after ours was rejected (it was handed the stream later, as
    // with an app's member streams): accept that open instead of letting Protomux reject it.
    channel.mux.pair({ protocol: PROTOCOL }, () => {
      if (channel.channel.closed) this._onPeer(stream, info)
    })

    // A second connection from the same peer replaces the first without announcing it again.
    peer = /** @type {Peer} */ ({ id, send: channel.send, wants: new Set(), ready: this.peers.get(id)?.ready === true, version: 0 }) // who and granted just below
    peer.who = { id, publicKey: info?.publicKey ?? null }
    peer.granted = new Set() // roots allowed() said yes to, for this connection
    this.peers.set(id, peer)

    peer.send.handshake({ version: VERSION, groupLog: this.groupLog })

    // A peer without the content stays quiet and is never asked.
    for (const download of this.downloads.values()) download._askPeer(peer)
    this.holdings.wantAll(peer, (/** @type {string} */ root) => this.downloads.has(root))
  }

  /**
   * @param {Peer} peer
   * @param {import('./wire.js').Handshake} message
   */
  _onHandshake (peer, { version }) {
    peer.version = version
    if (peer.ready) return

    peer.ready = true
    this.emit('peer-connected', { id: peer.id })
  }

  /** @param {Peer} peer */
  _onPeerGone (peer) {
    // The connection that closed may be one a newer connection from the same peer replaced.
    if (this.peers.get(peer.id) !== peer) return

    this.peers.delete(peer.id)
    this.holdings.dropPeer(peer.id)
    for (const download of this.downloads.values()) download._peerGone(peer)

    if (peer.ready) this.emit('peer-disconnected', { id: peer.id })
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Want} message
   */
  async _onWant (id, { root }) {
    const peer = this.peers.get(id)
    if (!peer) return

    const rootHex = hex(root)
    peer.wants.add(rootHex) // so new groups can be announced to them later

    /** @type {Source|null|undefined} */
    let source = this.serving.get(rootHex)
    if (!source && this.onDemand && !this.downloads.get(rootHex)?.servable) {
      source = await this.onDemand.get(rootHex, peer.who)
      if (this.peers.get(id) !== peer) return // they left while the file was opened
    }

    if (source) {
      peer.send.have({
        root,
        size: source.size,
        groupLog: source.groupLog,
        bitfield: fullBitfield(source.groupCount)
      })
      return
    }

    const partial = this.downloads.get(rootHex)
    if (partial?.servable && await this._mayServe(peer, rootHex)) {
      if (this.peers.get(id) !== peer) return
      peer.send.have({
        root,
        size: /** @type {number} */ (partial.size), // servable: the size is known
        groupLog: this.groupLog,
        bitfield: partial.bitfield()
      })
      return
    }

    peer.send.unavailable({ root })
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Request} message
   */
  async _onRequest (id, { root, index }) {
    return this._serve(id, root, index, 1)
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').RequestRange} message
   */
  async _onRequestRange (id, { root, index, count }) {
    return this._serve(id, root, index, Math.min(count, MAX_RANGE))
  }

  /**
   * Answer a request for `count` groups from `index`: each group its own `data` (or `reject`), as if asked one by one.
   *
   * @param {string} id
   * @param {Uint8Array} root
   * @param {number} index
   * @param {number} count
   */
  async _serve (id, root, index, count) {
    const peer = this.peers.get(id)
    if (!peer) return

    const rootHex = hex(root)
    /** @type {Source|null|undefined} */
    let source = this.serving.get(rootHex)
    if (!source && this.onDemand && !this.downloads.get(rootHex)?.servable) {
      source = await this.onDemand.get(rootHex, peer.who) // reopened if it was closed since the `have`
    }

    if (source) {
      if (index < 0 || index >= source.groupCount) return peer.send.reject({ root, index })
      count = Math.min(count, source.groupCount - index)

      // A source closed under us (evicted, unserved) is a refusal, not a crash.
      const read = count === 1
        ? (this.onDemand ? this.onDemand.read(rootHex, source, index) : source.readGroup(index)).then((data) => [data])
        : (this.onDemand ? this.onDemand.readGroups(rootHex, source, index, count) : source.readGroups(index, count))
      const datas = await read.catch((err) => {
        if (err.code === 'CHANGED') this._changed(rootHex, source)
        return null
      })
      if (!this.peers.has(id)) return // they left while we were reading
      if (datas === null) {
        for (let k = 0; k < count; k++) peer.send.reject({ root, index: index + k })
        return
      }

      for (let k = 0; k < count; k++) {
        const data = datas[k]
        await this.upload.take(data.length)
        if (!this.peers.has(id)) return
        peer.send.data({ root, index: index + k, proof: source.proof(index + k), data })
        this.traffic.up += data.length
      }
      return
    }

    // A download in progress answers group by group: what it holds may have holes.
    if (count > 1) {
      for (let k = 0; k < count; k++) await this._serve(id, root, index + k, 1)
      return
    }

    // Refuse rather than stay silent, so the asker reassigns now, not after a timeout.
    const partial = this.downloads.get(rootHex)
    if (!partial?.servable || !(await this._mayServe(peer, rootHex))) {
      if (this.peers.has(id)) peer.send.reject({ root, index })
      return
    }

    const served = await partial.serve(index)
    if (!this.peers.has(id)) return
    if (served === null) return peer.send.reject({ root, index })

    await this.upload.take(served.data.length)
    if (!this.peers.has(id)) return
    peer.send.data({ root, index, proof: served.proof, data: served.data })
    this.traffic.up += served.data.length
  }

  /**
   * Whether `allowed` lets this peer have a download in progress. A yes lasts the connection.
   *
   * @param {Peer} peer
   * @param {string} rootHex
   * @returns {Promise<boolean>}
   */
  async _mayServe (peer, rootHex) {
    if (!this.allowed || peer.granted.has(rootHex)) return true
    const yes = await Promise.resolve().then(() => /** @type {Allowed} */ (this.allowed)(rootHex, peer.who)).catch(() => false) // checked above
    if (yes) peer.granted.add(rootHex)
    return Boolean(yes)
  }

  /**
   * Keep serving a finished download from where it landed, without rehashing.
   *
   * @param {string} root
   * @param {string} path
   * @param {import('./tree.js').GroupTree} tree
   */
  async _adopt (root, path, tree) {
    if (this._destroyed || this.serving.has(root) || this.onDemand?.open.has(root)) return

    try {
      const source = await ContentSource.adopt(path, tree)
      if (this._destroyed) return source.close() // destroy() ran while the file was being opened: nobody would close it
      // Serving on demand keeps no file open for good: it joins the others, closed when unused.
      if (this.onDemand) return this.onDemand.add(root, source)
      this.serving.set(root, source)
      this._watch(root, source.size)
    } catch {
      // The file was moved or deleted between finishing and adopting it. Nothing to serve.
    }
  }

  /**
   * The file behind a root no longer hashes to it. Stop serving it and tell everyone who asked
   * that we do not hold it: wrong bytes would get us banned, silence would cost them timeouts.
   *
   * @param {string} rootHex
   * @param {Source} source
   */
  _changed (rootHex, source) {
    if (this.serving.get(rootHex) === source) this.unserve(rootHex).catch(() => {})
    else if (this.onDemand?.open.get(rootHex) === source) {
      this.onDemand._drop(rootHex)
      source.close().catch(() => {})
    } else return

    const root = b4a.from(rootHex, 'hex')
    for (const peer of this.peers.values()) {
      if (peer.wants.has(rootHex)) peer.send.unavailable({ root })
    }
  }

  /**
   * @param {string} rootHex
   * @param {number} index
   */
  _announceHolds (rootHex, index) {
    const root = b4a.from(rootHex, 'hex')

    for (const peer of this.peers.values()) {
      if (peer.wants.has(rootHex)) peer.send.holds({ root, index })
    }
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Holds} message
   */
  _onHolds (id, message) {
    const rootHex = hex(message.root)
    const download = this.downloads.get(rootHex)
    const peer = this.peers.get(id)
    if (!peer) return

    const size = this.serving.get(rootHex)?.size ?? download?.size ?? this.holdings.watched.get(rootHex)
    this.holdings.grow(id, rootHex, message.index, size ?? undefined)
    download?._onHolds(peer, message)
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Reject} message
   */
  _onReject (id, message) {
    const download = this.downloads.get(hex(message.root))
    const peer = this.peers.get(id)
    if (download && peer) download._onReject(peer, message)
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Have} message
   */
  _onHave (id, message) {
    const rootHex = hex(message.root)
    const download = this.downloads.get(rootHex)
    const peer = this.peers.get(id)
    if (!peer) return

    this.holdings.set(id, rootHex, message)
    download?._onHave(peer, message)
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Data} message
   */
  _onData (id, message) {
    const download = this.downloads.get(hex(message.root))
    const peer = this.peers.get(id)
    if (download && peer) download._onData(peer, message)
  }

  /**
   * @param {string} id
   * @param {import('./wire.js').Unavailable} message
   */
  _onUnavailable (id, message) {
    const rootHex = hex(message.root)
    const download = this.downloads.get(rootHex)
    const peer = this.peers.get(id)
    if (!peer) return

    this.holdings.remove(id, rootHex)
    download?._onUnavailable(peer)
  }
}

/**
 * One transfer in progress, made by `Swarmwire.download`. Thenable: `await download` resolves
 * when it completes or is stopped, and rejects if the destination cannot be written.
 *
 * Events:
 * - `progress` `{ have, total, from }`: a group verified and written (`from` is the peer id;
 *   null on the final event)
 * - `rejected` `{ index, from }`: a group failed verification; that peer is never asked again
 * - `timeout` `{ index, from, strikes }`: a request went unanswered
 * - `stalled` `{ have, total }`: nobody connected can supply what is missing. It never fails
 *   for lack of peers; waiting or `stop()` is the caller's choice.
 *
 * Counters: `have`, `total` (groups), `complete`, `received`, `rejected`, `timedOut`,
 * `rejectedByPeers`, `inflight`, `peersUsed` (a Set of peer ids).
 *
 * @extends {EventEmitter<DownloadEvents>}
 * @implements {PromiseLike<void>}
 */
export class Download extends EventEmitter {
  /**
   * @param {Swarmwire} node
   * @param {import('./address.js').LinkFields} link
   * @param {string|null} outPath - null only with a `destination`
   * @param {{announced?: boolean, destination?: DestinationFactory|null, temporary?: boolean, groups?: Array<[number, number]>|null}} [opts]
   */
  constructor (node, { root, size, secret }, outPath, { announced = true, destination = null, temporary = false, groups = null } = {}) {
    super()

    this.announced = announced
    /** @type {SwarmSession|void|null} */
    this._session = null
    this._destinationFactory = destination

    this.node = node
    this.root = root
    /** @type {number|null} */
    this.size = size ?? null // null until a peer tells us
    this.secret = secret ?? null
    this.path = outPath
    this._writePath = temporary && !destination ? outPath + '.part' : outPath

    this.received = 0
    this.rejected = 0
    this.timedOut = 0
    this.rejectedByPeers = 0
    /** @type {Set<string>} */
    this.peersUsed = new Set()
    this.stopped = false
    /** @type {Uint8Array|null} */
    this._targets = null // bitfield of the groups wanted; null: all of them
    this._targetLeft = 0 // targeted groups not held yet
    /** @type {Set<{ first: number, last: number, resolve: () => void, reject: (err: Error) => void }>} */
    this._readers = new Set() // `read`s waiting for groups
    this._cursor = 0 // the group after the last read: where the download goes on while someone reads
    this._lastRead = 0
    this._targetRanges = groups
    this._settled = false

    /** @type {import('./destination.js').DestinationLike|null} */
    this._destination = null
    /** @type {Map<string, Uint8Array>} */
    this._bitfields = new Map()
    /** @type {Availability|null} */
    this._availability = null
    /** @type {Set<string>} */
    this._sources = new Set()
    /** @type {Set<string>} */
    this._liars = new Set() // peer ids that sent something that did not verify: never again
    /** @type {Set<string>} */
    this._asked = new Set()
    /** @type {Set<string>} */
    this._unavailable = new Set()
    /** @type {Map<string, Map<number, () => void>>} */
    this._inflight = new Map() // peer id → Map(group index → cancel its timer)
    /** @type {Map<string, number>} */
    this._strikes = new Map()
    /** @type {Map<string, number>} */
    this._windows = new Map()
    /** @type {Promise<void>|null} */
    this._ready = null
    // Both set by the executor below, which runs at once.
    /** @type {() => void} */
    this._resolve = /** @type {any} */ (null)
    /** @type {(err: unknown) => void} */
    this._reject = /** @type {any} */ (null)
    /** @type {Promise<void>} */
    this._promise = new Promise((resolve, reject) => {
      this._resolve = resolve
      this._reject = reject
    })
  }

  /**
   * Resolves once the destination file is open and progress is known.
   *
   * @returns {Promise<void>}
   */
  ready () {
    return this._ready ?? Promise.resolve()
  }

  /** @returns {number} groups in the content; 0 while its size is unknown */
  get total () {
    return this._destination ? this._destination.groupCount : (this.size === null ? 0 : groupCount(this.size, this.node.groupLog))
  }

  /** @returns {number} groups verified and written */
  get have () {
    return this._destination ? this._destination.have : 0
  }

  /** @returns {boolean} */
  get complete () {
    return this._destination ? this._destination.complete : false
  }

  /**
   * Whether it has verified groups to offer other peers.
   *
   * @returns {boolean}
   */
  get servable () {
    return !this.stopped && this._destination !== null && this._destination.have > 0
  }

  /**
   * What this download currently holds, for advertising to peers.
   *
   * @returns {Uint8Array}
   */
  bitfield () {
    return this._destination ? this._destination.bitfield() : new Uint8Array(0)
  }

  /**
   * Serve one group out of what has been verified so far.
   *
   * @param {number} index
   * @returns {Promise<{data: Uint8Array, proof: Uint8Array[]}|null>} null when it cannot be
   *   proved yet: holding a group is not enough, the sibling hashes have to be there too
   */
  async serve (index) {
    if (!this.servable) return null

    const destination = /** @type {import('./destination.js').DestinationLike} */ (this._destination) // servable: it is open
    const proof = destination.proof(index)
    if (proof === null) return null

    const data = await destination.readGroup(index)
    return data === null ? null : { data, proof }
  }

  /**
   * Requests sent and not yet answered.
   *
   * @returns {number}
   */
  get inflight () {
    let n = 0
    for (const requests of this._inflight.values()) n += requests.size
    return n
  }

  /**
   * Stop without finishing. What has been verified stays on disk, ready to resume.
   *
   * @returns {Promise<void>}
   */
  async stop () {
    if (this.stopped) return
    this.stopped = true

    // Let a destination that is mid-open finish, so there is something to close.
    await this.ready().catch(() => {})

    this._cancelEverything()
    this._dropReaders(new Error('download stopped'))
    this.node.downloads.delete(this.root)
    await this._session?.destroy?.() // only ours: the same topic may be served or read elsewhere

    if (this._destination) await this._destination.close()

    // Never resolve with `this`: a thenable resolved with itself waits forever.
    this._resolve()
  }

  /**
   * @template [A=void]
   * @template [B=never]
   * @param {((value: void) => A|PromiseLike<A>)|null} [onfulfilled]
   * @param {((reason: unknown) => B|PromiseLike<B>)|null} [onrejected]
   * @returns {Promise<A|B>}
   */
  then (onfulfilled, onrejected) {
    return this._promise.then(onfulfilled, onrejected)
  }

  /**
   * @template [B=never]
   * @param {((reason: unknown) => B|PromiseLike<B>)|null} [onrejected]
   * @returns {Promise<void|B>}
   */
  catch (onrejected) {
    return this._promise.catch(onrejected)
  }

  /**
   * @param {(() => void)|null} [onfinally]
   * @returns {Promise<void>}
   */
  finally (onfinally) {
    return this._promise.finally(onfinally)
  }

  _start () {
    if (this.size === null) return // wait for a peer to tell us how big it is

    this._ready = this._open()
    this._ready.catch((err) => this._fail(err))
  }

  /** @returns {Promise<void>} */
  async _open () {
    if (this._destination) return

    const size = /** @type {number} */ (this.size) // opened once the size is known
    const options = { root: this.root, size, groupLog: this.node.groupLog, sync: this.node.sync ?? size >= SYNC_MIN }
    const destination = this._destinationFactory
      ? await this._destinationFactory(options)
      : await Destination.open(/** @type {string} */ (this._writePath), options) // no factory: there is an outPath

    // Stopped while opening: close it here, nobody else will.
    if (this.stopped) return destination.close()

    this._destination = destination
    this._availability = new Availability(destination.groupCount)
    for (const bitfield of this._bitfields.values()) this._availability.add(bitfield)
    if (this._targetRanges) this._target(this._targetRanges)
    if (this._destination.complete) return this._finish()

    // Asked even when nothing is wanted yet: the answers are what `holders` reads.
    for (const peer of this.node.peers.values()) this._askPeer(peer)
    if (this._targets && this._targetLeft === 0) this._settle()
  }

  /** @param {Peer} peer */
  _askPeer (peer) {
    if (this.stopped || this._asked.has(peer.id)) return

    this._asked.add(peer.id)
    peer.send.want({ root: b4a.from(this.root, 'hex'), size: this.size ?? 0 })
  }

  /**
   * @param {Peer} peer
   * @param {import('./wire.js').Have} message
   */
  async _onHave (peer, { size, groupLog, bitfield }) {
    if (this.stopped) return
    if (groupLog !== this.node.groupLog) return // we do not speak that granularity yet

    if (this._liars.has(peer.id)) return

    this._setBitfield(peer.id, b4a.from(bitfield ?? []))
    this._sources.add(peer.id)
    this._unavailable.delete(peer.id)

    if (this.size === null) {
      // No size hint: take the peer's word; every group is still checked against the root.
      this.size = size
      this._ready = this._open()
      this._ready.catch((err) => this._fail(err))
    }

    // A destination that cannot be opened has already failed the download (`_fail`); nothing to throw from a message handler.
    try { await this.ready() } catch { return }
    this._pump(peer)
  }

  /**
   * @param {Peer} peer
   * @param {import('./wire.js').Data} message
   */
  async _onData (peer, { index, proof, data }) {
    if (this.stopped || !this._destination) return

    // Answer arrived with the window full: the window, not the link, is the limit, so grow it.
    const saturated = this._requests(peer).size >= this._windowFor(peer)

    // Late answers still count: the bytes verify either way, and asking someone else would waste them.
    const accepted = await this._destination.put(index, data, proof).catch(() => false)
    if (this.stopped && !this.complete) return // stop() while writing: the group stays on disk, nothing more to say
    this._release(peer, index) // only now: the group stays claimed while it is being written

    if (accepted) {
      this.received++
      this.node.traffic.down += data.length
      this.peersUsed.add(peer.id)
      // An answer clears past timeouts and earns a slow peer its place back.
      this._strikes.delete(peer.id)
      this._widen(peer, saturated)
      if (!this._liars.has(peer.id) && this._bitfields.has(peer.id)) this._sources.add(peer.id)
      this.node._announceHolds(this.root, index)
      this._wake()
      if (this._targets && this._targeted(index)) this._targetLeft--
      this.emit('progress', { have: this.have, total: this.total, from: peer.id })
    } else {
      this.rejected++
      this.emit('rejected', { index, from: peer.id })
      this._liars.add(peer.id)
      this._sources.delete(peer.id)
      this._dropBitfield(peer.id)
    }

    if (this.complete) return this._finish()
    if (this._targets && this._targetLeft === 0) return this._settle()
    this._pumpAll()
  }

  /** Silence costs more than refusal (the group sits reserved), so a peer that keeps timing out stops being asked. */
  /**
   * @param {Peer} peer
   * @param {number} index
   */
  _onTimeout (peer, index) {
    if (this.stopped) return

    this._requests(peer).delete(index)
    this.timedOut++

    const strikes = (this._strikes.get(peer.id) ?? 0) + 1
    this._strikes.set(peer.id, strikes)
    if (strikes >= MAX_TIMEOUTS) this._sources.delete(peer.id)

    this._narrow(peer)

    this.emit('timeout', { index, from: peer.id, strikes })
    this._pumpAll()
  }

  /** @param {Peer} peer */
  _pump (peer) {
    if (this.stopped || !this._destination || !this._sources.has(peer.id)) return

    const requests = this._requests(peer)
    const streaming = this._readers.size > 0 || Date.now() - this._lastRead < STREAM_IDLE_MS
    const window = streaming ? Math.min(this._windowFor(peer), STREAM_WINDOW) : this._windowFor(peer)
    const ranges = peer.version >= 1 ? this.node.range : 1
    // Refill when a run's worth of slots is free, not at every answer: the scan below costs as much as the group's other work.
    // Someone waiting for a group takes any free slot.
    if (window - requests.size < (this._readers.size > 0 ? 1 : Math.min(ranges, window))) return

    const destination = this._destination
    const random = this.node.random

    const root = b4a.from(this.root, 'hex')
    const eligible = (/** @type {number} */ index) => index < destination.groupCount && !destination.has(index) && this._targeted(index) &&
      this._peerHas(peer.id, index) && !this._claimed(index)

    /** @type {number[]} */
    let wanted
    if (streaming) {
      // What a reader waits for first, then the file in order from where it read: a player needs what comes next, not the rarest
      wanted = []
      for (const r of this._readers) for (let i = r.first; i <= r.last; i++) if (eligible(i)) wanted.push(i)
      const urgent = new Set(wanted)
      for (const i of candidates({
        count: destination.groupCount,
        has: (index) => destination.has(index) || !this._targeted(index),
        peerHas: (index) => this._peerHas(peer.id, index),
        claimed: (index) => this._claimed(index),
        from: this._cursor,
        limit: READ_AHEAD
      })) if (!urgent.has(i)) wanted.push(i)
    } else {
      const pool = candidates({
        count: destination.groupCount,
        has: (index) => destination.has(index) || !this._targeted(index),
        peerHas: (index) => this._peerHas(peer.id, index),
        claimed: (index) => this._claimed(index),
        from: Math.floor(random() * destination.groupCount)
      })
      wanted = rank(pool, /** @type {Availability} */ (this._availability), random) // made with the destination
    }

    for (const index of wanted) {
      if (requests.size >= window) break
      if (this._claimed(index)) continue // an earlier run of this loop took it

      // The wanted group and the ones after it that are just as askable: one request, one read at the sender.
      let count = 1
      for (const most = Math.min(ranges, window - requests.size); count < most && eligible(index + count);) count++

      for (let k = 0; k < count; k++) this._claim(peer, index + k)
      if (count === 1) peer.send.request({ root, index })
      else peer.send.requestRange({ root, index, count })
    }
  }

  _pumpAll () {
    for (const peer of this.node.peers.values()) {
      if (this._sources.has(peer.id)) this._pump(peer)
    }

    // Say so rather than sit silent; waiting or giving up is the caller's choice.
    if (this._sources.size === 0 && this.inflight === 0 && !this.complete) {
      this.emit('stalled', { have: this.have, total: this.total })
    }
  }

  /**
   * AIMD, as in congestion control: the right depth depends on latency and speed, which only the traffic shows.
   */
  /**
   * @param {Peer} peer
   * @returns {number}
   */
  _windowFor (peer) {
    return this._windows.get(peer.id) ?? this.node.window
  }

  /**
   * @param {Peer} peer
   * @param {boolean} saturated
   */
  _widen (peer, saturated) {
    if (!saturated) return // the link, not the window, is what we are waiting on

    const next = Math.min(this._windowFor(peer) + 1, WINDOW_MAX)
    this._windows.set(peer.id, next)
  }

  /** @param {Peer} peer */
  _narrow (peer) {
    const next = Math.max(Math.floor(this._windowFor(peer) / 2), WINDOW_MIN)
    this._windows.set(peer.id, next)
  }

  /**
   * @param {string} peerId
   * @param {Uint8Array} bitfield
   */
  _setBitfield (peerId, bitfield) {
    this._dropBitfield(peerId)
    this._bitfields.set(peerId, bitfield)
    this._availability?.add(bitfield)
  }

  /** @param {string} peerId */
  _dropBitfield (peerId) {
    const old = this._bitfields.get(peerId)
    if (old) this._availability?.remove(old)
    this._bitfields.delete(peerId)
  }

  /**
   * Does this peer hold that group? An empty bitfield means we were told nothing useful.
   *
   * @param {string} peerId
   * @param {number} index
   */
  _peerHas (peerId, index) {
    const bitfield = this._bitfields.get(peerId)
    if (!bitfield || bitfield.length === 0) return false

    return bao.getBit(bitfield, index)
  }

  /**
   * A refused group goes back to the pool, and the peer no longer counts as holding it.
   *
   * @param {Peer} peer
   * @param {import('./wire.js').Reject} message
   */
  _onReject (peer, { index }) {
    if (this.stopped) return

    this._release(peer, index)
    this.rejectedByPeers++
    this._narrow(peer)

    const bitfield = this._bitfields.get(peer.id)
    if (bitfield && index < bitfield.length * 8 && bao.getBit(bitfield, index)) {
      bao.clearBit(bitfield, index)
      this._availability?.unset(index)
    }

    this._pumpAll()
  }

  /**
   * @param {Peer} peer
   * @param {import('./wire.js').Holds} message
   */
  _onHolds (peer, { index }) {
    const bitfield = this._bitfields.get(peer.id)
    if (!bitfield || index >= bitfield.length * 8) return

    if (!bao.getBit(bitfield, index)) {
      bao.setBit(bitfield, index)
      this._availability?.set(index)
    }
    this._pump(peer)
  }

  /**
   * @param {Peer} peer
   * @returns {Map<number, () => void>}
   */
  _requests (peer) {
    let requests = this._inflight.get(peer.id)
    if (!requests) {
      requests = new Map()
      this._inflight.set(peer.id, requests)
    }
    return requests
  }

  /**
   * @param {Peer} peer
   * @param {number} index
   */
  _claim (peer, index) {
    const cancel = this.node.timers.setTimer(
      this.node.requestTimeout,
      () => this._onTimeout(peer, index)
    )

    this._requests(peer).set(index, cancel)
  }

  /**
   * @param {Peer} peer
   * @param {number} index
   */
  _release (peer, index) {
    const requests = this._requests(peer)
    const cancel = requests.get(index)

    if (cancel) cancel()
    requests.delete(index)
  }

  /** @param {string} peerId */
  _releaseAll (peerId) {
    const requests = this._inflight.get(peerId)
    if (!requests) return

    for (const cancel of requests.values()) cancel()
    this._inflight.delete(peerId)
  }

  /** @param {number} index */
  _claimed (index) {
    for (const requests of this._inflight.values()) {
      if (requests.has(index)) return true
    }
    return false
  }

  /**
   * Once every peer asked has said it holds none, `stalled` fires now, not after the caller's timeout.
   *
   * @param {Peer} peer
   */
  _onUnavailable (peer) {
    this._sources.delete(peer.id)
    this._unavailable.add(peer.id)
    if ([...this._asked].every((id) => this._unavailable.has(id))) this._pumpAll()
  }

  /** @param {Peer} peer */
  _peerGone (peer) {
    this._sources.delete(peer.id)
    this._unavailable.delete(peer.id)
    this._dropBitfield(peer.id)
    this._asked.delete(peer.id)
    this._releaseAll(peer.id)

    this._pumpAll()
  }

  /**
   * How many peers hold a group, as last told: the rarest groups are the ones worth keeping.
   *
   * @param {number} index
   * @returns {number}
   */
  holders (index) {
    return this._availability?.at(index) ?? 0
  }

  /**
   * Also fetch these groups (ranges `[start, end)`), once the destination is open. Resolves when every
   * group asked for so far is held.
   *
   * @param {Array<[number, number]>} ranges
   * @returns {Promise<void>}
   */
  fetchGroups (ranges) {
    if (this.stopped) return Promise.reject(new Error('download stopped'))
    if (!this._destination) {
      this._targetRanges = [...(this._targetRanges ?? []), ...ranges]
      return this._promise
    }
    this._renew()
    this._target(ranges)
    if (this._targetLeft === 0) this._settle()
    else this._pumpAll()
    return this._promise
  }

  /**
   * `length` bytes of the content from `offset` (fewer at the end), verified, fetching the groups they lie in before
   * any other and then the ones after them in file order: a player's read, a seek being a read somewhere else. The
   * download goes on to the whole file behind it. Rejects when the download stops or fails, or `signal` aborts.
   *
   * @param {number} offset
   * @param {number} length at most 8 MiB
   * @param {{ signal?: { aborted: boolean, addEventListener: (type: 'abort', fn: () => void) => void, removeEventListener: (type: 'abort', fn: () => void) => void } }} [opts]
   * @returns {Promise<Uint8Array>}
   */
  async read (offset, length, { signal } = {}) {
    await this.ready()
    const size = /** @type {number} */ (this.size)
    if (!(offset >= 0) || !(length >= 0) || offset > size) throw new RangeError('read outside the content')
    if (length > MAX_READ) throw new RangeError('read at most 8 MiB at a time')
    length = Math.min(length, size - offset)
    if (length === 0) return b4a.alloc(0)

    const unit = groupLength(this.node.groupLog)
    const first = Math.floor(offset / unit)
    const last = Math.floor((offset + length - 1) / unit)
    this._lastRead = Date.now()
    this._cursor = first
    if (this._targets) this._target([[first, last + 1]])

    await this._until(first, last, signal)
    this._cursor = last + 1 // where playing goes on
    this._pumpSources()

    const parts = []
    for (let i = first; i <= last; i++) parts.push(await this._groupBytes(i))
    return b4a.concat(parts).subarray(offset - first * unit, offset - first * unit + length)
  }

  /**
   * @param {number} first
   * @param {number} last
   * @param {{ aborted: boolean, addEventListener: (type: 'abort', fn: () => void) => void, removeEventListener: (type: 'abort', fn: () => void) => void }} [signal]
   * @returns {Promise<void>}
   */
  _until (first, last, signal) {
    const destination = /** @type {import('./destination.js').DestinationLike} */ (this._destination) // ready
    /** @param {number} i */
    const held = (i) => destination.has(i)
    let all = true
    for (let i = first; i <= last && all; i++) all = held(i)
    if (all) return Promise.resolve()
    if (this.stopped) return Promise.reject(new Error('download stopped'))
    if (signal?.aborted) return Promise.reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' }))
    return new Promise((resolve, reject) => {
      const reader = { first, last, resolve: () => { signal?.removeEventListener('abort', onAbort); resolve() }, reject: (/** @type {Error} */ err) => { signal?.removeEventListener('abort', onAbort); reject(err) } }
      const onAbort = () => { this._readers.delete(reader); reject(Object.assign(new Error('cancelled'), { code: 'CANCELLED' })) }
      signal?.addEventListener('abort', onAbort)
      this._readers.add(reader)
      this._pumpSources()
    })
  }

  /** Ask the peers that hold something, without saying `stalled` when there are none yet: a reader may come before the first peer does. */
  _pumpSources () {
    for (const peer of this.node.peers.values()) if (this._sources.has(peer.id)) this._pump(peer)
  }

  /** A group arrived: the readers whose groups are all held go on. */
  _wake () {
    const destination = this._destination
    if (!destination) return
    for (const r of this._readers) {
      let all = true
      for (let i = r.first; i <= r.last && all; i++) all = destination.has(i)
      if (all) { this._readers.delete(r); r.resolve() }
    }
  }

  /** @param {Error} err */
  _dropReaders (err) {
    for (const r of this._readers) r.reject(err)
    this._readers.clear()
  }

  /**
   * One held group: from the destination, or from the finished file when the download completed meanwhile and closed it.
   * @param {number} index
   * @returns {Promise<Uint8Array>}
   */
  async _groupBytes (index) {
    const destination = /** @type {import('./destination.js').DestinationLike} */ (this._destination)
    try {
      const data = await destination.readGroup(index)
      if (data) return data
    } catch (err) {
      if (!this.complete) throw err
    }
    await this._promise // finished: renamed into place, closed
    const unit = groupLength(this.node.groupLog)
    const file = await fsx.openRead(/** @type {string} */ (this.path))
    try {
      return await file.read(index * unit, Math.min(unit, /** @type {number} */ (this.size) - index * unit))
    } finally {
      await file.close()
    }
  }

  /** A new promise for a download that settled and now has more to do. */
  _renew () {
    if (!this._settled) return
    this._settled = false
    this._promise = new Promise((resolve, reject) => {
      this._resolve = resolve
      this._reject = reject
    })
  }

  /** @param {number} index */
  _targeted (index) {
    return this._targets === null || bao.getBit(this._targets, index)
  }

  /** @param {Array<[number, number]>} ranges */
  _target (ranges) {
    const destination = /** @type {import('./destination.js').DestinationLike} */ (this._destination) // open
    if (!this._targets) this._targets = bao.createBitfield(destination.groupCount)
    for (const [start, end] of ranges) {
      for (let i = Math.max(0, start); i < Math.min(end, destination.groupCount); i++) {
        if (bao.getBit(this._targets, i)) continue
        bao.setBit(this._targets, i)
        if (!destination.has(i)) this._targetLeft++
      }
    }
  }

  /** The groups asked for are held: resolve, and keep serving them until `stop()`. */
  _settle () {
    this._cancelEverything()
    this._settled = true
    this.emit('progress', { have: this.have, total: this.total, from: null })
    this._resolve()
  }

  /** @returns {Promise<void>} */
  async _finish () {
    if (this.stopped) return
    this.stopped = true

    this._cancelEverything()
    this.node.downloads.delete(this.root)

    const destination = /** @type {import('./destination.js').DestinationLike} */ (this._destination) // complete, so open
    // Keep seeding from the tree built on the way in, so the swarm outlives the original sender.
    const tree = destination.tree

    try {
      await destination.finish()
      // Only a file at outPath is renamed or adopted, and then there is one.
      if (this._writePath !== this.path) await fsx.rename(/** @type {string} */ (this._writePath), /** @type {string} */ (this.path))
    } catch (err) {
      return this._reject(err)
    }
    if (!this._destinationFactory) await this.node._adopt(this.root, /** @type {string} */ (this.path), tree)

    this.emit('progress', { have: this.have, total: this.total, from: null })
    this._resolve()
  }

  _cancelEverything () {
    for (const peerId of [...this._inflight.keys()]) this._releaseAll(peerId)
  }

  /** @param {unknown} err */
  _fail (err) {
    if (this.stopped) return
    this.stopped = true
    this._cancelEverything()
    this._dropReaders(err instanceof Error ? err : new Error(String(err)))
    this.node.downloads.delete(this.root)
    this._reject(err)
  }
}

/** @param {number} count */
function fullBitfield (count) {
  const bitfield = bao.createBitfield(count)
  for (let i = 0; i < count; i++) bao.setBit(bitfield, i)
  return bitfield
}

/** @param {ConnectionInfo} [info] */
function peerId (info) {
  return info?.publicKey ? hex(info.publicKey) : String(info?.name ?? 'unknown')
}

/** @param {string|Uint8Array} bytes */
function hex (bytes) {
  return typeof bytes === 'string' ? bytes : b4a.toString(b4a.from(bytes), 'hex')
}

/**
 * @param {string} dir
 * @param {string} relative
 */
function join (dir, relative) {
  return dir.replace(/[\/]+$/, '') + '/' + relative
}

/** @param {string} path */
function parentOf (path) {
  const at = path.lastIndexOf('/')
  return at === -1 ? '.' : path.slice(0, at)
}

/** @param {string} path */
function basename (path) {
  const parts = String(path).split(/[\\/]/)
  return parts[parts.length - 1] || null
}
