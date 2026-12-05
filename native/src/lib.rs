//! Group hashing for swarmwire: BLAKE3 chaining values of a file's 16 KiB groups, computed
//! natively (SIMD, all cores). JS gets back the same bytes `GroupTreeBuilder` would produce.

use blake3::hazmat::HasherExt;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use rayon::prelude::*;
use std::fs::File;

#[cfg(unix)]
use std::os::unix::fs::FileExt;
#[cfg(windows)]
use std::os::windows::fs::FileExt;

/// Groups read per batch: 8 MiB at the default group size.
const BATCH_GROUPS: usize = 512;
/// Bytes from which a whole small file is worth spreading over the cores.
const SMALL_PARALLEL: usize = 1 << 20;

#[cfg(unix)]
fn read_at(f: &File, buf: &mut [u8], off: u64) -> std::io::Result<usize> {
    f.read_at(buf, off)
}
#[cfg(windows)]
fn read_at(f: &File, buf: &mut [u8], off: u64) -> std::io::Result<usize> {
    f.seek_read(buf, off)
}

/// Fill `buf` from `off`; fewer bytes only at end of file (the file may have shrunk).
fn read_full(f: &File, buf: &mut [u8], off: u64) -> std::io::Result<usize> {
    let mut got = 0;
    while got < buf.len() {
        match read_at(f, &mut buf[got..], off + got as u64) {
            Ok(0) => break,
            Ok(n) => got += n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(got)
}

fn group_cv(data: &[u8], offset: u64) -> [u8; 32] {
    let mut h = blake3::Hasher::new();
    h.set_input_offset(offset);
    h.update(data);
    h.finalize_non_root()
}

/// (bytes actually read, 32 bytes per group, root). A lone group holds the root hash itself, as
/// `GroupTreeBuilder` does. A reader thread keeps the next batch coming while this one hashes.
fn hash_groups_sync(path: &str, group_log: u32) -> std::io::Result<(u64, Vec<u8>, [u8; 32])> {
    let glen = 1024usize << group_log;
    let file = File::open(path)?;
    let mut out: Vec<u8> = Vec::new();
    let mut total = 0u64;
    let mut lone: Vec<u8> = Vec::new(); // the first batch's bytes, kept only while it may be the whole file

    // Small files are most files: one exact-size read on this thread. A buffer ring and a reader thread cost
    // more than the hashing, and rayon's wake-up more than a few groups.
    let size = file.metadata()?.len();
    if size <= (glen * BATCH_GROUPS) as u64 {
        let mut buf = vec![0u8; size as usize];
        let n = read_full(&file, &mut buf, 0)?;
        let groups = buf[..n].chunks(glen).enumerate();
        out = if n >= SMALL_PARALLEL {
            buf[..n].par_chunks(glen).enumerate().map(|(i, g)| group_cv(g, (i * glen) as u64)).collect::<Vec<_>>().concat()
        } else {
            groups.map(|(i, g)| group_cv(g, (i * glen) as u64)).collect::<Vec<_>>().concat()
        };
        if n <= glen {
            out = blake3::hash(&buf[..n]).as_bytes().to_vec(); // a lone group is the root
        }
        let cvs: Vec<[u8; 32]> = out.chunks_exact(32).map(|c| c.try_into().unwrap()).collect();
        return Ok((n as u64, out, merge(&cvs, true)));
    }

    let (full_tx, full_rx) = std::sync::mpsc::sync_channel::<std::io::Result<(Vec<u8>, usize)>>(1);
    let (free_tx, free_rx) = std::sync::mpsc::channel::<Vec<u8>>();
    for _ in 0..3 {
        free_tx.send(vec![0u8; glen * BATCH_GROUPS]).unwrap();
    }

    std::thread::scope(|scope| {
        let file = &file;
        scope.spawn(move || {
            let mut off = 0u64;
            while let Ok(mut buf) = free_rx.recv() {
                let r = read_full(file, &mut buf, off).map(|n| (buf, n));
                let stop = !matches!(&r, Ok((b, n)) if *n == b.len());
                if let Ok((_, n)) = &r { off += *n as u64 }
                if full_tx.send(r).is_err() || stop { break }
            }
        });

        while let Ok(batch) = full_rx.recv() {
            let (buf, n) = batch?;
            if n == 0 {
                break;
            }
            if total == 0 && n <= glen {
                lone = buf[..n].to_vec();
            }
            let first = total / glen as u64;
            let cvs: Vec<[u8; 32]> = buf[..n]
                .par_chunks(glen)
                .enumerate()
                .map(|(i, g)| group_cv(g, (first + i as u64) * glen as u64))
                .collect();
            for cv in &cvs {
                out.extend_from_slice(cv);
            }
            total += n as u64;
            let last = n < buf.len();
            let _ = free_tx.send(buf);
            if last {
                break;
            }
        }
        Ok::<(), std::io::Error>(())
    })?;

    if total <= glen as u64 {
        // empty content is one empty group; a lone group is the root
        out = blake3::hash(&lone).as_bytes().to_vec();
    }
    let cvs: Vec<[u8; 32]> = out.chunks_exact(32).map(|c| c.try_into().unwrap()).collect();
    let root = merge(&cvs, true);
    Ok((total, out, root))
}

/// BLAKE3's tree shape over group CVs: split at the largest power of two strictly below the count.
fn merge(cvs: &[[u8; 32]], is_root: bool) -> [u8; 32] {
    use blake3::hazmat::{merge_subtrees_non_root, merge_subtrees_root, Mode};
    if cvs.len() == 1 {
        return cvs[0];
    }
    let mut mid = 1;
    while mid * 2 < cvs.len() {
        mid *= 2;
    }
    let (l, r) = (merge(&cvs[..mid], false), merge(&cvs[mid..], false));
    if is_root {
        *merge_subtrees_root(&l, &r, Mode::Hash).as_bytes()
    } else {
        merge_subtrees_non_root(&l, &r, Mode::Hash)
    }
}

#[napi(object)]
pub struct GroupHashes {
    /// The content's BLAKE3 hash, hex.
    pub root: String,
    /// Bytes read: differs from the file's size if it changed while being hashed.
    pub size: f64,
    /// 32 bytes per group, in order.
    pub hashes: Buffer,
}

pub struct HashTask {
    path: String,
    group_log: u32,
}

#[napi]
impl Task for HashTask {
    type Output = (u64, Vec<u8>, [u8; 32]);
    type JsValue = GroupHashes;

    fn compute(&mut self) -> Result<Self::Output> {
        // a panic in an addon aborts the whole process: it is an error here, and the caller can hash in JavaScript
        std::panic::catch_unwind(|| hash_groups_sync(&self.path, self.group_log))
            .map_err(|_| Error::new(Status::GenericFailure, format!("native hasher panicked on {}", self.path)))?
            .map_err(|e| Error::new(Status::GenericFailure, format!("{}: {}: {}", e.kind(), self.path, e)))
    }

    fn resolve(&mut self, _env: Env, (size, hashes, root): Self::Output) -> Result<Self::JsValue> {
        Ok(GroupHashes { root: root.iter().map(|b| format!("{b:02x}")).collect(), size: size as f64, hashes: hashes.into() })
    }
}

/// Hash a file's groups off the main thread.
#[napi]
pub fn hash_groups(path: String, group_log: Option<u32>) -> AsyncTask<HashTask> {
    AsyncTask::new(HashTask { path, group_log: group_log.unwrap_or(4) })
}

/// One group's chaining value, synchronously: what `bao.chunkGroupCV` gives, for verifying and serving a group. It
/// holds no state between calls, so any group can be checked in any order (a reader that starts mid-file needs that).
#[napi]
pub fn hash_group(data: Uint8Array, index: f64, group_log: u32, only: bool) -> Buffer {
    if only || data.is_empty() { // an empty group is only ever the lone, empty content: BLAKE3 has no non-root hash of nothing
        return blake3::hash(&data).as_bytes().to_vec().into(); // a lone group is the root
    }
    group_cv(&data, index as u64 * (1024u64 << group_log)).to_vec().into()
}

/// Whether `data` is group `index` of the content with this `root`, given the proof: 32 bytes per sibling, nearest
/// first, and for each of them whether the group's side is the left one. The whole check in one call, since the
/// hashing up the proof (14 parents for a 256 MiB file) cost more in JavaScript than hashing the group.
#[napi]
pub fn verify_group(data: Uint8Array, index: f64, group_log: u32, only: bool, proof: Uint8Array, goes_left: Uint8Array, root: Uint8Array) -> bool {
    use blake3::hazmat::{merge_subtrees_non_root, merge_subtrees_root, Mode};
    let steps = goes_left.len();
    if root.len() != 32 || proof.len() != steps * 32 {
        return false;
    }
    let root: [u8; 32] = root[..32].try_into().unwrap();
    if only || data.is_empty() {
        return steps == 0 && blake3::hash(&data) == root;
    }
    if steps == 0 {
        return false;
    }
    let mut cv = group_cv(&data, index as u64 * (1024u64 << group_log));
    for i in 0..steps {
        let sibling: [u8; 32] = proof[i * 32..i * 32 + 32].try_into().unwrap();
        let (left, right) = if goes_left[i] == 1 { (cv, sibling) } else { (sibling, cv) };
        if i + 1 == steps {
            return merge_subtrees_root(&left, &right, Mode::Hash) == root;
        }
        cv = merge_subtrees_non_root(&left, &right, Mode::Hash);
    }
    false
}


pub struct RangeTask {
    path: String,
    first: u64,
    count: u32,
    group_log: u32,
}

#[napi]
impl Task for RangeTask {
    type Output = (u64, Vec<u8>);
    type JsValue = GroupHashes;

    fn compute(&mut self) -> Result<Self::Output> {
        std::panic::catch_unwind(|| -> std::io::Result<(u64, Vec<u8>)> {
            let glen = 1024usize << self.group_log;
            let file = File::open(&self.path)?;
            let mut buf = vec![0u8; glen * self.count as usize];
            let n = read_full(&file, &mut buf, self.first * glen as u64)?;
            let base = self.first;
            let out: Vec<u8> = buf[..n]
                .par_chunks(glen)
                .enumerate()
                .map(|(i, g)| group_cv(g, (base + i as u64) * glen as u64))
                .collect::<Vec<_>>()
                .concat();
            Ok((n as u64, out))
        })
        .map_err(|_| Error::new(Status::GenericFailure, format!("native hasher panicked on {}", self.path)))?
        .map_err(|e| Error::new(Status::GenericFailure, format!("{}: {}: {}", e.kind(), self.path, e)))
    }

    fn resolve(&mut self, _env: Env, (size, hashes): Self::Output) -> Result<Self::JsValue> {
        Ok(GroupHashes { root: String::new(), size: size as f64, hashes: hashes.into() })
    }
}

/// The chaining values of `count` groups from group `first`, for a file hashed in batches (a caller that can stop between
/// them): `size` is the bytes read, fewer than asked at the end of the file. Never the lone group of a file (`hash_groups`).
#[napi]
pub fn hash_range(path: String, first: f64, count: u32, group_log: u32) -> AsyncTask<RangeTask> {
    AsyncTask::new(RangeTask { path, first: first as u64, count, group_log })
}

