use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::Serialize;

const LEVELDB_MAGIC: u64 = 0xdb47_7524_8b80_fb57;
const LEVELDB_LOG_BLOCK_SIZE: usize = 32_768;
const MAX_SNAPPY_UNCOMPRESSED_LEN: usize = 64 * 1024 * 1024;

// Chromium IndexedDB LevelDB metadata key type bytes
const IDB_DATABASE_NAME_KEY_TYPE: u8 = 201;
const IDB_OBJECT_STORE_METADATA_TYPE: u8 = 50;
const IDB_INDEX_METADATA_TYPE: u8 = 100;
const IDB_OBJECT_STORE_DATA_INDEX_ID: u64 = 1;
const IDB_KEY_STRING_TYPE: u8 = 3;

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DiscoveredOfficialRepo {
    pub path: String,
    pub alias: Option<String>,
    pub exists_on_disk: bool,
    pub is_tutorial: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OfficialDesktopScanResult {
    pub source_dir: String,
    pub found_profile: bool,
    pub repositories: Vec<DiscoveredOfficialRepo>,
    pub warnings: Vec<String>,
}

/// Default profile directory used by official GitHub Desktop.
pub fn default_official_desktop_dir() -> Option<PathBuf> {
    #[cfg(target_os = "windows")]
    {
        dirs::config_dir().map(|d| d.join("GitHub Desktop"))
    }
    #[cfg(target_os = "macos")]
    {
        dirs::data_dir().map(|d| d.join("GitHub Desktop"))
    }
    #[cfg(target_os = "linux")]
    {
        dirs::config_dir().map(|d| d.join("GitHub Desktop"))
    }
    #[cfg(not(any(target_os = "windows", target_os = "macos", target_os = "linux")))]
    {
        None
    }
}

/// Read-only scan of official GitHub Desktop's Chromium IndexedDB (`Database` ->
/// `repositories`) to extract configured local repository paths without touching
/// or locking official GitHub Desktop's files.
#[tauri::command]
pub async fn host_scan_official_desktop_repos(
    custom_dir: Option<String>,
) -> Result<OfficialDesktopScanResult, String> {
    tauri::async_runtime::spawn_blocking(move || scan_official_desktop_repos_sync(custom_dir))
        .await
        .map_err(|e| format!("Task join error: {e}"))?
}

fn scan_official_desktop_repos_sync(
    custom_dir: Option<String>,
) -> Result<OfficialDesktopScanResult, String> {
    let base_dir = match custom_dir
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        Some(custom) => PathBuf::from(custom),
        None => default_official_desktop_dir().ok_or_else(|| {
            "Unable to determine official GitHub Desktop profile path.".to_string()
        })?,
    };

    let source_dir = base_dir.to_string_lossy().into_owned();
    if !base_dir.is_dir() {
        return Ok(OfficialDesktopScanResult {
            source_dir,
            found_profile: false,
            repositories: Vec::new(),
            warnings: Vec::new(),
        });
    }

    let leveldb_dirs = find_indexeddb_leveldb_dirs(&base_dir);
    if leveldb_dirs.is_empty() {
        return Ok(OfficialDesktopScanResult {
            source_dir,
            found_profile: true,
            repositories: Vec::new(),
            warnings: vec![
                "No IndexedDB database folder (*.indexeddb.leveldb) was found in this directory."
                    .to_string(),
            ],
        });
    }

    let mut warnings = Vec::new();
    let mut by_norm_path: HashMap<String, DiscoveredOfficialRepo> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for ldb_dir in leveldb_dirs {
        match extract_repositories_from_leveldb(&ldb_dir, &mut warnings) {
            Ok(repos) => {
                for repo in repos {
                    let norm = normalize_dedup_key(&repo.path);
                    if let Some(existing) = by_norm_path.get_mut(&norm) {
                        if existing.alias.is_none() && repo.alias.is_some() {
                            existing.alias = repo.alias;
                        }
                        existing.is_tutorial = existing.is_tutorial || repo.is_tutorial;
                    } else {
                        order.push(norm.clone());
                        by_norm_path.insert(norm, repo);
                    }
                }
            }
            Err(err) => {
                warnings.push(format!(
                    "Could not read {}: {err}",
                    ldb_dir.to_string_lossy()
                ));
            }
        }
    }

    let mut repositories: Vec<DiscoveredOfficialRepo> = order
        .into_iter()
        .filter_map(|k| by_norm_path.remove(&k))
        .collect();
    repositories.sort_by(|a, b| {
        a.path
            .to_ascii_lowercase()
            .cmp(&b.path.to_ascii_lowercase())
    });

    Ok(OfficialDesktopScanResult {
        source_dir,
        found_profile: true,
        repositories,
        warnings,
    })
}

fn normalize_dedup_key(path: &str) -> String {
    let trimmed = path.trim();
    #[cfg(target_os = "windows")]
    {
        let mut s = trimmed.replace('\\', "/").to_ascii_lowercase();
        while s.len() > 3 && s.ends_with('/') {
            s.pop();
        }
        s
    }
    #[cfg(not(target_os = "windows"))]
    {
        let mut s = trimmed.to_string();
        while s.len() > 1 && s.ends_with('/') {
            s.pop();
        }
        s
    }
}

fn is_leveldb_dir(path: &Path) -> bool {
    path.is_dir()
        && (path.join("CURRENT").is_file()
            || fs::read_dir(path)
                .ok()
                .map(|entries| {
                    entries.flatten().any(|e| {
                        let name = e.file_name();
                        let s = name.to_string_lossy();
                        s.ends_with(".ldb") || s.ends_with(".sst") || s.ends_with(".log")
                    })
                })
                .unwrap_or(false))
}

fn find_indexeddb_leveldb_dirs(base_dir: &Path) -> Vec<PathBuf> {
    if is_leveldb_dir(base_dir) {
        return vec![base_dir.to_path_buf()];
    }

    let mut candidates = Vec::new();
    let indexeddb_subdir = base_dir.join("IndexedDB");
    let search_roots: Vec<&Path> = if indexeddb_subdir.is_dir() {
        vec![indexeddb_subdir.as_path()]
    } else {
        vec![base_dir]
    };

    for root in search_roots {
        if let Ok(entries) = fs::read_dir(root) {
            for entry in entries.flatten() {
                let p = entry.path();
                if p.is_dir() {
                    let name = entry.file_name();
                    let lower = name.to_string_lossy().to_ascii_lowercase();
                    if lower.ends_with(".indexeddb.leveldb") && is_leveldb_dir(&p) {
                        candidates.push(p);
                    }
                }
            }
        }
    }

    // Prefer `file__0.indexeddb.leveldb` first for deterministic ordering.
    candidates.sort_by(|a, b| {
        let a_file = a
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let b_file = b
            .file_name()
            .map(|n| n.to_string_lossy().to_ascii_lowercase())
            .unwrap_or_default();
        let a_pref = a_file != "file__0.indexeddb.leveldb";
        let b_pref = b_file != "file__0.indexeddb.leveldb";
        a_pref.cmp(&b_pref).then_with(|| a_file.cmp(&b_file))
    });

    candidates
}

// ---------------------------------------------------------------------------
// Read-only LevelDB reader (CURRENT/MANIFEST + SSTable + Snappy + WAL .log)
// ---------------------------------------------------------------------------

fn read_varint_u64(data: &[u8], pos: &mut usize) -> Option<u64> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    while *pos < data.len() && shift < 64 {
        let byte = data[*pos];
        *pos += 1;
        result |= u64::from(byte & 0x7f) << shift;
        if (byte & 0x80) == 0 {
            return Some(result);
        }
        shift += 7;
    }
    None
}

fn read_len_prefixed_slice<'a>(data: &'a [u8], pos: &mut usize) -> Option<&'a [u8]> {
    let len = usize::try_from(read_varint_u64(data, pos)?).ok()?;
    let end = pos.checked_add(len)?;
    if end > data.len() {
        return None;
    }
    let slice = &data[*pos..end];
    *pos = end;
    Some(slice)
}

fn snappy_decompress(input: &[u8]) -> Result<Vec<u8>, String> {
    let mut pos = 0usize;
    let expected_len = usize::try_from(
        read_varint_u64(input, &mut pos).ok_or_else(|| "Truncated Snappy length".to_string())?,
    )
    .map_err(|_| "Snappy length overflow".to_string())?;
    if expected_len > MAX_SNAPPY_UNCOMPRESSED_LEN {
        return Err(format!("Snappy block too large ({expected_len} bytes)"));
    }

    let mut out = Vec::with_capacity(expected_len);

    while pos < input.len() {
        let tag = input[pos];
        pos += 1;
        match tag & 0x03 {
            0 => {
                // Literal
                let len_bits = usize::from(tag >> 2);
                let lit_len = if len_bits < 60 {
                    len_bits + 1
                } else {
                    let extra_bytes = len_bits - 59;
                    if pos + extra_bytes > input.len() {
                        return Err("Truncated Snappy literal length".to_string());
                    }
                    let mut n = 0usize;
                    for i in 0..extra_bytes {
                        n |= usize::from(input[pos + i]) << (i * 8);
                    }
                    pos += extra_bytes;
                    n.checked_add(1)
                        .ok_or_else(|| "Snappy literal length overflow".to_string())?
                };
                let end = pos
                    .checked_add(lit_len)
                    .ok_or_else(|| "Snappy literal range overflow".to_string())?;
                if end > input.len() {
                    return Err("Truncated Snappy literal payload".to_string());
                }
                out.extend_from_slice(&input[pos..end]);
                pos = end;
            }
            1 => {
                // Copy with 1-byte offset
                if pos >= input.len() {
                    return Err("Truncated Snappy copy-1".to_string());
                }
                let length = usize::from((tag >> 2) & 0x07) + 4;
                let offset = (usize::from(tag >> 5) << 8) | usize::from(input[pos]);
                pos += 1;
                snappy_copy(&mut out, offset, length)?;
            }
            2 => {
                // Copy with 2-byte offset
                if pos + 2 > input.len() {
                    return Err("Truncated Snappy copy-2".to_string());
                }
                let length = usize::from(tag >> 2) + 1;
                let offset = usize::from(u16::from_le_bytes([input[pos], input[pos + 1]]));
                pos += 2;
                snappy_copy(&mut out, offset, length)?;
            }
            3 => {
                // Copy with 4-byte offset
                if pos + 4 > input.len() {
                    return Err("Truncated Snappy copy-4".to_string());
                }
                let length = usize::from(tag >> 2) + 1;
                let offset = usize::try_from(u32::from_le_bytes([
                    input[pos],
                    input[pos + 1],
                    input[pos + 2],
                    input[pos + 3],
                ]))
                .map_err(|_| "Snappy copy-4 offset overflow".to_string())?;
                pos += 4;
                snappy_copy(&mut out, offset, length)?;
            }
            _ => unreachable!(),
        }
        if out.len() > expected_len {
            return Err("Snappy output exceeded declared length".to_string());
        }
    }

    if out.len() != expected_len {
        return Err(format!(
            "Snappy length mismatch: got {}, expected {expected_len}",
            out.len()
        ));
    }

    Ok(out)
}

fn snappy_copy(out: &mut Vec<u8>, offset: usize, length: usize) -> Result<(), String> {
    if offset == 0 || offset > out.len() {
        return Err("Invalid Snappy copy offset".to_string());
    }
    let start = out.len() - offset;
    for i in 0..length {
        let b = out[start + i];
        out.push(b);
    }
    Ok(())
}

fn read_log_records(data: &[u8]) -> Vec<Vec<u8>> {
    let mut records = Vec::new();
    let mut fragment = Vec::new();
    let mut in_fragment = false;
    let mut block_start = 0usize;

    while block_start < data.len() {
        let block_end = (block_start + LEVELDB_LOG_BLOCK_SIZE).min(data.len());
        let mut pos = block_start;
        while pos + 7 <= block_end {
            let length = usize::from(u16::from_le_bytes([data[pos + 4], data[pos + 5]]));
            let rec_type = data[pos + 6];
            pos += 7;
            if rec_type == 0 && length == 0 {
                break;
            }
            if pos + length > block_end {
                in_fragment = false;
                fragment.clear();
                break;
            }
            let payload = &data[pos..pos + length];
            pos += length;

            match rec_type {
                1 => {
                    // Full
                    in_fragment = false;
                    fragment.clear();
                    records.push(payload.to_vec());
                }
                2 => {
                    // First
                    fragment.clear();
                    fragment.extend_from_slice(payload);
                    in_fragment = true;
                }
                3 => {
                    // Middle
                    if in_fragment {
                        fragment.extend_from_slice(payload);
                    }
                }
                4 => {
                    // Last
                    if in_fragment {
                        fragment.extend_from_slice(payload);
                        records.push(std::mem::take(&mut fragment));
                        in_fragment = false;
                    }
                }
                _ => {
                    in_fragment = false;
                    fragment.clear();
                }
            }
        }
        block_start += LEVELDB_LOG_BLOCK_SIZE;
    }

    records
}

fn parse_manifest_live_files(dir: &Path) -> Option<(HashSet<u64>, u64)> {
    let current = fs::read_to_string(dir.join("CURRENT")).ok()?;
    let manifest_name = current.trim();
    if manifest_name.is_empty() {
        return None;
    }
    let manifest_bytes = fs::read(dir.join(manifest_name)).ok()?;
    let records = read_log_records(&manifest_bytes);
    if records.is_empty() {
        return None;
    }

    let mut live_tables = HashSet::new();
    let mut log_number: u64 = 0;

    for rec in records {
        let mut pos = 0usize;
        while pos < rec.len() {
            let Some(tag) = read_varint_u64(&rec, &mut pos) else {
                break;
            };
            match tag {
                1 => {
                    // kComparator
                    if read_len_prefixed_slice(&rec, &mut pos).is_none() {
                        break;
                    }
                }
                2 => {
                    // kLogNumber
                    if let Some(n) = read_varint_u64(&rec, &mut pos) {
                        log_number = n;
                    } else {
                        break;
                    }
                }
                3 | 4 | 9 => {
                    // kNextFileNumber | kLastSequence | kPrevLogNumber
                    if read_varint_u64(&rec, &mut pos).is_none() {
                        break;
                    }
                }
                5 => {
                    // kCompactPointer: level + internal key
                    if read_varint_u64(&rec, &mut pos).is_none()
                        || read_len_prefixed_slice(&rec, &mut pos).is_none()
                    {
                        break;
                    }
                }
                6 => {
                    // kDeletedFile: level + file_number
                    if read_varint_u64(&rec, &mut pos).is_none() {
                        break;
                    }
                    let Some(file_num) = read_varint_u64(&rec, &mut pos) else {
                        break;
                    };
                    live_tables.remove(&file_num);
                }
                7 => {
                    // kNewFile: level + file_number + file_size + smallest + largest
                    if read_varint_u64(&rec, &mut pos).is_none() {
                        break;
                    }
                    let Some(file_num) = read_varint_u64(&rec, &mut pos) else {
                        break;
                    };
                    if read_varint_u64(&rec, &mut pos).is_none()
                        || read_len_prefixed_slice(&rec, &mut pos).is_none()
                        || read_len_prefixed_slice(&rec, &mut pos).is_none()
                    {
                        break;
                    }
                    live_tables.insert(file_num);
                }
                _ => break,
            }
        }
    }

    Some((live_tables, log_number))
}

fn read_sstable_block(file_data: &[u8], offset: u64, size: u64) -> Result<Vec<u8>, String> {
    let off = usize::try_from(offset).map_err(|_| "Block offset overflow".to_string())?;
    let sz = usize::try_from(size).map_err(|_| "Block size overflow".to_string())?;
    let end = off
        .checked_add(sz)
        .ok_or_else(|| "Block end overflow".to_string())?;
    if end + 5 > file_data.len() {
        return Err("Block out of bounds".to_string());
    }
    let raw = &file_data[off..end];
    match file_data[end] {
        0 => Ok(raw.to_vec()),
        1 => snappy_decompress(raw),
        other => Err(format!(
            "Unsupported LevelDB block compression type {other}"
        )),
    }
}

fn parse_sstable_block_entries(block: &[u8]) -> Vec<(Vec<u8>, Vec<u8>)> {
    let mut entries = Vec::new();
    if block.len() < 4 {
        return entries;
    }
    let num_restarts = usize::try_from(u32::from_le_bytes([
        block[block.len() - 4],
        block[block.len() - 3],
        block[block.len() - 2],
        block[block.len() - 1],
    ]))
    .unwrap_or(0);
    let trailer_bytes = match num_restarts.checked_mul(4).and_then(|n| n.checked_add(4)) {
        Some(n) if n <= block.len() => n,
        _ => return entries,
    };
    let limit = block.len() - trailer_bytes;
    let mut pos = 0usize;
    let mut prev_key = Vec::new();

    while pos < limit {
        let Some(shared) = read_varint_u64(block, &mut pos).and_then(|v| usize::try_from(v).ok())
        else {
            break;
        };
        let Some(unshared) = read_varint_u64(block, &mut pos).and_then(|v| usize::try_from(v).ok())
        else {
            break;
        };
        let Some(val_len) = read_varint_u64(block, &mut pos).and_then(|v| usize::try_from(v).ok())
        else {
            break;
        };
        if shared > prev_key.len() || pos + unshared + val_len > limit {
            break;
        }
        let mut key = Vec::with_capacity(shared + unshared);
        key.extend_from_slice(&prev_key[..shared]);
        key.extend_from_slice(&block[pos..pos + unshared]);
        pos += unshared;
        let value = block[pos..pos + val_len].to_vec();
        pos += val_len;
        prev_key = key.clone();
        entries.push((key, value));
    }

    entries
}

type LevelDbEntry = (Vec<u8>, u64, Option<Vec<u8>>);

fn read_sstable_entries_filtered<B, F>(
    data: &[u8],
    should_read_block: &B,
    keep_key: &F,
) -> Result<Vec<LevelDbEntry>, String>
where
    B: Fn(Option<&[u8]>, &[u8]) -> bool,
    F: Fn(&[u8]) -> bool,
{
    if data.len() < 48 {
        return Err("SSTable shorter than 48-byte footer".to_string());
    }
    let footer = &data[data.len() - 48..];
    let magic = u64::from_le_bytes([
        footer[40], footer[41], footer[42], footer[43], footer[44], footer[45], footer[46],
        footer[47],
    ]);
    if magic != LEVELDB_MAGIC {
        return Err("Invalid LevelDB SSTable magic".to_string());
    }

    let mut fpos = 0usize;
    // Skip metaindex handle (offset, size)
    let _ = read_varint_u64(footer, &mut fpos).ok_or_else(|| "Bad metaindex offset".to_string())?;
    let _ = read_varint_u64(footer, &mut fpos).ok_or_else(|| "Bad metaindex size".to_string())?;
    let idx_offset =
        read_varint_u64(footer, &mut fpos).ok_or_else(|| "Bad index offset".to_string())?;
    let idx_size =
        read_varint_u64(footer, &mut fpos).ok_or_else(|| "Bad index size".to_string())?;

    let index_block = read_sstable_block(data, idx_offset, idx_size)?;
    let index_entries = parse_sstable_block_entries(&index_block);

    let mut results = Vec::new();
    let mut prev_user_key: Option<Vec<u8>> = None;

    for (index_internal_key, handle_bytes) in index_entries {
        let cur_user_key = if index_internal_key.len() >= 8 {
            &index_internal_key[..index_internal_key.len() - 8]
        } else {
            index_internal_key.as_slice()
        };
        let should_scan = should_read_block(prev_user_key.as_deref(), cur_user_key);
        prev_user_key = Some(cur_user_key.to_vec());
        if !should_scan {
            continue;
        }

        let mut hpos = 0usize;
        let Some(block_off) = read_varint_u64(&handle_bytes, &mut hpos) else {
            continue;
        };
        let Some(block_sz) = read_varint_u64(&handle_bytes, &mut hpos) else {
            continue;
        };
        let Ok(data_block) = read_sstable_block(data, block_off, block_sz) else {
            continue;
        };
        for (internal_key, value) in parse_sstable_block_entries(&data_block) {
            if internal_key.len() < 8 {
                continue;
            }
            let split = internal_key.len() - 8;
            let user_key = &internal_key[..split];
            if !keep_key(user_key) {
                continue;
            }
            let tag = u64::from_le_bytes([
                internal_key[split],
                internal_key[split + 1],
                internal_key[split + 2],
                internal_key[split + 3],
                internal_key[split + 4],
                internal_key[split + 5],
                internal_key[split + 6],
                internal_key[split + 7],
            ]);
            let val_type = (tag & 0xff) as u8;
            let seq = tag >> 8;
            match val_type {
                1 => results.push((user_key.to_vec(), seq, Some(value))),
                0 => results.push((user_key.to_vec(), seq, None)),
                _ => {}
            }
        }
    }

    Ok(results)
}

fn read_wal_entries(data: &[u8]) -> Vec<LevelDbEntry> {
    let mut out = Vec::new();
    for rec in read_log_records(data) {
        if rec.len() < 12 {
            continue;
        }
        let base_seq = u64::from_le_bytes([
            rec[0], rec[1], rec[2], rec[3], rec[4], rec[5], rec[6], rec[7],
        ]);
        let count = u32::from_le_bytes([rec[8], rec[9], rec[10], rec[11]]);
        let mut pos = 12usize;
        for i in 0..count {
            if pos >= rec.len() {
                break;
            }
            let op = rec[pos];
            pos += 1;
            let seq = base_seq.saturating_add(u64::from(i));
            match op {
                1 => {
                    let Some(key) = read_len_prefixed_slice(&rec, &mut pos) else {
                        break;
                    };
                    let Some(val) = read_len_prefixed_slice(&rec, &mut pos) else {
                        break;
                    };
                    out.push((key.to_vec(), seq, Some(val.to_vec())));
                }
                0 => {
                    let Some(key) = read_len_prefixed_slice(&rec, &mut pos) else {
                        break;
                    };
                    out.push((key.to_vec(), seq, None));
                }
                _ => break,
            }
        }
    }
    out
}

fn parse_file_number(path: &Path) -> Option<u64> {
    path.file_stem()?.to_str()?.parse::<u64>().ok()
}

fn load_leveldb_filtered_kv<F, B>(
    dir: &Path,
    warnings: &mut Vec<String>,
    should_read_block: B,
    keep_key: F,
) -> Result<HashMap<Vec<u8>, Vec<u8>>, String>
where
    B: Fn(Option<&[u8]>, &[u8]) -> bool,
    F: Fn(&[u8]) -> bool,
{
    let manifest_filter = parse_manifest_live_files(dir);
    let entries = fs::read_dir(dir).map_err(|e| format!("Failed to read directory: {e}"))?;

    let mut table_files = Vec::new();
    let mut log_files = Vec::new();

    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|e| e.to_ascii_lowercase())
            .unwrap_or_default();
        if ext == "ldb" || ext == "sst" {
            if let Some((live_set, _)) = &manifest_filter {
                if let Some(num) = parse_file_number(&p) {
                    if !live_set.contains(&num) {
                        continue;
                    }
                }
            }
            table_files.push(p);
        } else if ext == "log" {
            if let Some((_, min_log)) = &manifest_filter {
                if let Some(num) = parse_file_number(&p) {
                    if num < *min_log {
                        continue;
                    }
                }
            }
            log_files.push(p);
        }
    }

    let mut latest: HashMap<Vec<u8>, (u64, Option<Vec<u8>>)> = HashMap::new();
    let mut merge = |items: Vec<LevelDbEntry>| {
        for (key, seq, val) in items {
            if !keep_key(&key) {
                continue;
            }
            match latest.get(&key) {
                Some((prev_seq, _)) if *prev_seq > seq => {}
                _ => {
                    latest.insert(key, (seq, val));
                }
            }
        }
    };

    for tbl in table_files {
        match fs::read(&tbl) {
            Ok(bytes) => match read_sstable_entries_filtered(&bytes, &should_read_block, &keep_key)
            {
                Ok(items) => merge(items),
                Err(err) => warnings.push(format!(
                    "Skipped table {}: {err}",
                    tbl.file_name()
                        .map(|n| n.to_string_lossy().into_owned())
                        .unwrap_or_default()
                )),
            },
            Err(err) => warnings.push(format!("Could not read {}: {err}", tbl.display())),
        }
    }

    for log_path in log_files {
        if let Ok(bytes) = fs::read(&log_path) {
            merge(read_wal_entries(&bytes));
        }
    }

    let live = latest
        .into_iter()
        .filter_map(|(k, (_, v))| v.map(|bytes| (k, bytes)))
        .collect();
    Ok(live)
}

// ---------------------------------------------------------------------------
// Chromium IndexedDB key/value decoding (`Database` -> `repositories`)
// ---------------------------------------------------------------------------

fn decode_idb_le_int(bytes: &[u8]) -> u64 {
    let mut val = 0u64;
    for (i, b) in bytes.iter().enumerate() {
        if i < 8 {
            val |= u64::from(*b) << (i * 8);
        }
    }
    val
}

fn decode_idb_be_int(bytes: &[u8]) -> u64 {
    let mut val = 0u64;
    for b in bytes.iter().take(8) {
        val = (val << 8) | u64::from(*b);
    }
    val
}

fn decode_utf16be(bytes: &[u8]) -> Option<String> {
    if bytes.len() % 2 != 0 {
        return None;
    }
    let units: Vec<u16> = bytes
        .chunks_exact(2)
        .map(|c| u16::from_be_bytes([c[0], c[1]]))
        .collect();
    Some(String::from_utf16_lossy(&units))
}

fn decode_utf16be_with_length(data: &[u8], pos: &mut usize) -> Option<String> {
    let char_len = usize::try_from(read_varint_u64(data, pos)?).ok()?;
    let byte_len = char_len.checked_mul(2)?;
    let end = pos.checked_add(byte_len)?;
    if end > data.len() {
        return None;
    }
    let s = decode_utf16be(&data[*pos..end])?;
    *pos = end;
    Some(s)
}

struct IdbKeyPrefix<'a> {
    db_id: u64,
    os_id: u64,
    index_id: u64,
    rest: &'a [u8],
}

/// Parse Chromium IndexedDB's `KeyPrefix`.
///
/// Header bitfield stores `(byte_len - 1)` for each of database_id (3 bits),
/// object_store_id (3 bits), and index_id (2 bits), so each ID occupies at
/// least 1 byte (big-endian).
fn parse_idb_key_prefix(key: &[u8]) -> Option<IdbKeyPrefix<'_>> {
    let header = *key.first()?;
    let db_bytes = usize::from((header >> 5) & 0x07) + 1;
    let os_bytes = usize::from((header >> 2) & 0x07) + 1;
    let idx_bytes = usize::from(header & 0x03) + 1;
    let total = 1usize
        .checked_add(db_bytes)?
        .checked_add(os_bytes)?
        .checked_add(idx_bytes)?;
    if total > key.len() {
        return None;
    }
    let mut pos = 1;
    let db_id = decode_idb_be_int(&key[pos..pos + db_bytes]);
    pos += db_bytes;
    let os_id = decode_idb_be_int(&key[pos..pos + os_bytes]);
    pos += os_bytes;
    let index_id = decode_idb_be_int(&key[pos..pos + idx_bytes]);
    pos += idx_bytes;
    Some(IdbKeyPrefix {
        db_id,
        os_id,
        index_id,
        rest: &key[pos..],
    })
}

#[derive(Debug, Default)]
struct ParsedRepoRecord {
    path: Option<String>,
    alias: Option<String>,
    is_tutorial: bool,
}

#[derive(Debug)]
enum V8Value {
    Str(String),
    Bool(bool),
    Null,
    Other,
}

fn read_v8_string(data: &[u8], pos: &mut usize, tag: u8) -> Option<String> {
    let byte_len = usize::try_from(read_varint_u64(data, pos)?).ok()?;
    let end = pos.checked_add(byte_len)?;
    if end > data.len() {
        return None;
    }
    let slice = &data[*pos..end];
    *pos = end;
    match tag {
        b'"' => {
            // One-byte Latin-1 string
            Some(slice.iter().map(|&b| char::from(b)).collect())
        }
        b'S' => {
            // UTF-8 string
            Some(String::from_utf8_lossy(slice).into_owned())
        }
        b'c' => {
            // Two-byte UTF-16LE string
            if slice.len() % 2 != 0 {
                return None;
            }
            let units: Vec<u16> = slice
                .chunks_exact(2)
                .map(|c| u16::from_le_bytes([c[0], c[1]]))
                .collect();
            Some(String::from_utf16_lossy(&units))
        }
        _ => None,
    }
}

fn skip_v8_padding(data: &[u8], pos: &mut usize) {
    while *pos < data.len() && data[*pos] == 0x00 {
        *pos += 1;
    }
}

fn read_v8_value(data: &[u8], pos: &mut usize, depth: usize) -> Option<V8Value> {
    if depth > 16 {
        return None;
    }
    skip_v8_padding(data, pos);
    if *pos >= data.len() {
        return None;
    }
    let tag = data[*pos];
    *pos += 1;
    match tag {
        b'"' | b'c' | b'S' => Some(V8Value::Str(read_v8_string(data, pos, tag)?)),
        b'0' | b'_' => Some(V8Value::Null),
        b'T' => Some(V8Value::Bool(true)),
        b'F' => Some(V8Value::Bool(false)),
        b'I' | b'U' | b'^' => {
            let _ = read_varint_u64(data, pos)?;
            Some(V8Value::Other)
        }
        b'N' | b'D' => {
            if *pos + 8 > data.len() {
                return None;
            }
            *pos += 8;
            Some(V8Value::Other)
        }
        b'o' => {
            // Nested JS object: read until '{' + property_count
            loop {
                skip_v8_padding(data, pos);
                if *pos >= data.len() {
                    return None;
                }
                if data[*pos] == b'{' {
                    *pos += 1;
                    let _ = read_varint_u64(data, pos)?;
                    return Some(V8Value::Other);
                }
                let _ = read_v8_value(data, pos, depth + 1)?;
                let _ = read_v8_value(data, pos, depth + 1)?;
            }
        }
        b'A' => {
            // Dense JS array
            let len = usize::try_from(read_varint_u64(data, pos)?).ok()?;
            for _ in 0..len {
                let _ = read_v8_value(data, pos, depth + 1)?;
            }
            loop {
                skip_v8_padding(data, pos);
                if *pos >= data.len() {
                    return None;
                }
                if data[*pos] == b'$' {
                    *pos += 1;
                    let _ = read_varint_u64(data, pos)?;
                    let _ = read_varint_u64(data, pos)?;
                    return Some(V8Value::Other);
                }
                let _ = read_v8_value(data, pos, depth + 1)?;
                let _ = read_v8_value(data, pos, depth + 1)?;
            }
        }
        b'a' => {
            // Sparse JS array
            let _len = read_varint_u64(data, pos)?;
            loop {
                skip_v8_padding(data, pos);
                if *pos >= data.len() {
                    return None;
                }
                if data[*pos] == b'@' {
                    *pos += 1;
                    let _ = read_varint_u64(data, pos)?;
                    let _ = read_varint_u64(data, pos)?;
                    return Some(V8Value::Other);
                }
                let _ = read_v8_value(data, pos, depth + 1)?;
                let _ = read_v8_value(data, pos, depth + 1)?;
            }
        }
        b'-' => {
            // Array hole
            Some(V8Value::Other)
        }
        _ => None,
    }
}

/// Decode a Chromium IndexedDB `ObjectStoreData` value representing an
/// `IDatabaseRepository` JS object.
fn decode_idb_repository_value(raw_value: &[u8]) -> Option<ParsedRepoRecord> {
    let mut pos = 0usize;
    // ObjectStoreData values start with a varint version number.
    let _version = read_varint_u64(raw_value, &mut pos)?;

    let payload_buf: Vec<u8>;
    let payload: &[u8] = {
        let mut p = pos;
        // Skip Blink / V8 headers (0xFF <version>, optional 0xFE <12-byte trailer offset>).
        let mut snappy_wrapped = false;
        while p < raw_value.len() {
            match raw_value[p] {
                0xFF => {
                    p += 1;
                    let ver = read_varint_u64(raw_value, &mut p)?;
                    // Chromium IDBValueWrapper compression tag: 0xFF 0x11 0xFF 0x02 <snappy>
                    if ver == 2
                        && p < raw_value.len()
                        && raw_value[p] != 0xFF
                        && raw_value[p] != b'o'
                    {
                        snappy_wrapped = true;
                        break;
                    }
                }
                0xFE => {
                    // Blink kTrailerOffsetTag: 8-byte BE offset + 4-byte BE size
                    p = p.checked_add(13)?;
                }
                0x00 => {
                    p += 1;
                }
                _ => break,
            }
        }
        if snappy_wrapped {
            payload_buf = snappy_decompress(&raw_value[p..]).ok()?;
            pos = 0;
            // Strip inner Blink/V8 headers from decompressed buffer
            while pos < payload_buf.len() {
                match payload_buf[pos] {
                    0xFF => {
                        pos += 1;
                        let _ = read_varint_u64(&payload_buf, &mut pos)?;
                    }
                    0xFE => {
                        pos = pos.checked_add(13)?;
                    }
                    0x00 => pos += 1,
                    _ => break,
                }
            }
            &payload_buf[pos..]
        } else {
            &raw_value[p..]
        }
    };

    let mut p = 0usize;
    skip_v8_padding(payload, &mut p);
    if payload.get(p) != Some(&b'o') {
        return None;
    }
    p += 1;

    let mut record = ParsedRepoRecord::default();
    loop {
        skip_v8_padding(payload, &mut p);
        if p >= payload.len() || payload[p] == b'{' {
            break;
        }
        let Some(key_val) = read_v8_value(payload, &mut p, 0) else {
            // Keep any already-parsed fields (such as `path`) if a later
            // optional field uses an unfamiliar V8 tag.
            break;
        };
        let Some(prop_val) = read_v8_value(payload, &mut p, 0) else {
            break;
        };
        if let V8Value::Str(key_name) = key_val {
            match key_name.as_str() {
                "path" => {
                    if let V8Value::Str(s) = prop_val {
                        if !s.trim().is_empty() {
                            record.path = Some(s);
                        }
                    }
                }
                "alias" => {
                    if let V8Value::Str(s) = prop_val {
                        if !s.trim().is_empty() {
                            record.alias = Some(s);
                        }
                    }
                }
                "isTutorialRepository" => {
                    if let V8Value::Bool(b) = prop_val {
                        record.is_tutorial = b;
                    }
                }
                _ => {}
            }
        }
    }

    if record.path.is_some() {
        Some(record)
    } else {
        None
    }
}

fn extract_repositories_from_leveldb(
    ldb_dir: &Path,
    warnings: &mut Vec<String>,
) -> Result<Vec<DiscoveredOfficialRepo>, String> {
    // Pass 1: Read only IndexedDB metadata keys (os_id == 0, index_id == 0).
    // Skipping data blocks whose previous and current separator keys are both
    // inside data records of the same database avoids decompressing millions
    // of cached mentionable/issue records.
    let meta_kv = load_leveldb_filtered_kv(
        ldb_dir,
        warnings,
        |prev_key, cur_key| {
            !matches!(
                (
                    prev_key.and_then(parse_idb_key_prefix),
                    parse_idb_key_prefix(cur_key),
                ),
                (Some(prev), Some(cur)) if prev.db_id == cur.db_id && prev.os_id > 0
            )
        },
        |key| {
            let Some(prefix) = parse_idb_key_prefix(key) else {
                return false;
            };
            prefix.os_id == 0
                && prefix.index_id == 0
                && matches!(
                    prefix.rest.first().copied(),
                    Some(
                        IDB_DATABASE_NAME_KEY_TYPE
                            | IDB_OBJECT_STORE_METADATA_TYPE
                            | IDB_INDEX_METADATA_TYPE
                    )
                )
        },
    )?;

    // Step 1: Locate database IDs named "Database" (GitHub Desktop's RepositoriesDatabase).
    let mut target_db_ids = HashSet::new();
    for (k, v) in &meta_kv {
        let Some(prefix) = parse_idb_key_prefix(k) else {
            continue;
        };
        if prefix.db_id == 0
            && prefix.os_id == 0
            && prefix.index_id == 0
            && prefix.rest.first() == Some(&IDB_DATABASE_NAME_KEY_TYPE)
        {
            let mut pos = 1usize;
            let _origin = decode_utf16be_with_length(prefix.rest, &mut pos);
            if let Some(db_name) = decode_utf16be_with_length(prefix.rest, &mut pos) {
                if db_name == "Database" {
                    let db_id = decode_idb_le_int(v);
                    if db_id > 0 {
                        target_db_ids.insert(db_id);
                    }
                }
            }
        }
    }

    if target_db_ids.is_empty() {
        return Ok(Vec::new());
    }

    // Step 2: Locate objectStoreId for "repositories" and optional indexId for "path".
    let mut repo_stores: HashSet<(u64, u64)> = HashSet::new();
    let mut path_indexes: HashSet<(u64, u64, u64)> = HashSet::new();

    for (k, v) in &meta_kv {
        let Some(prefix) = parse_idb_key_prefix(k) else {
            continue;
        };
        if !target_db_ids.contains(&prefix.db_id) || prefix.os_id != 0 || prefix.index_id != 0 {
            continue;
        }
        match prefix.rest.first().copied() {
            Some(IDB_OBJECT_STORE_METADATA_TYPE) => {
                let mut pos = 1usize;
                if let Some(os_id) = read_varint_u64(prefix.rest, &mut pos) {
                    if prefix.rest.get(pos) == Some(&0) {
                        if let Some(name) = decode_utf16be(v) {
                            if name == "repositories" {
                                repo_stores.insert((prefix.db_id, os_id));
                            }
                        }
                    }
                }
            }
            Some(IDB_INDEX_METADATA_TYPE) => {
                let mut pos = 1usize;
                if let (Some(os_id), Some(idx_id)) = (
                    read_varint_u64(prefix.rest, &mut pos),
                    read_varint_u64(prefix.rest, &mut pos),
                ) {
                    if prefix.rest.get(pos) == Some(&0) {
                        if let Some(name) = decode_utf16be(v) {
                            if name == "path" {
                                path_indexes.insert((prefix.db_id, os_id, idx_id));
                            }
                        }
                    }
                }
            }
            _ => {}
        }
    }

    if repo_stores.is_empty() {
        return Ok(Vec::new());
    }

    // Pass 2: Read only ObjectStoreData and `&path` IndexData for `repositories`.
    let max_target_db = target_db_ids.iter().copied().max().unwrap_or(0);
    let min_target_db = target_db_ids.iter().copied().min().unwrap_or(0);
    let mut pass2_warnings = Vec::new();
    let kv = load_leveldb_filtered_kv(
        ldb_dir,
        &mut pass2_warnings,
        |prev_key, cur_key| {
            let cur_p = parse_idb_key_prefix(cur_key);
            if let Some(cur) = &cur_p {
                if cur.db_id < min_target_db {
                    return false;
                }
            }
            if let Some(prev) = prev_key.and_then(parse_idb_key_prefix) {
                if prev.db_id > max_target_db {
                    return false;
                }
                if let Some(cur) = &cur_p {
                    if prev.db_id == cur.db_id && !target_db_ids.contains(&cur.db_id) {
                        return false;
                    }
                }
            }
            true
        },
        |key| {
            let Some(prefix) = parse_idb_key_prefix(key) else {
                return false;
            };
            repo_stores.contains(&(prefix.db_id, prefix.os_id))
                && (prefix.index_id == IDB_OBJECT_STORE_DATA_INDEX_ID
                    || path_indexes.contains(&(prefix.db_id, prefix.os_id, prefix.index_id)))
        },
    )?;

    // Step 3: Decode ObjectStoreData records (primary source — preserves alias & tutorial flag).
    let mut discovered: HashMap<String, DiscoveredOfficialRepo> = HashMap::new();

    for (k, v) in &kv {
        let Some(prefix) = parse_idb_key_prefix(k) else {
            continue;
        };
        if prefix.index_id == IDB_OBJECT_STORE_DATA_INDEX_ID
            && repo_stores.contains(&(prefix.db_id, prefix.os_id))
        {
            if let Some(rec) = decode_idb_repository_value(v) {
                if let Some(path) = rec.path {
                    let norm = normalize_dedup_key(&path);
                    let exists_on_disk = Path::new(&path).is_dir();
                    discovered.insert(
                        norm,
                        DiscoveredOfficialRepo {
                            path,
                            alias: rec.alias,
                            exists_on_disk,
                            is_tutorial: rec.is_tutorial,
                        },
                    );
                }
            }
        }
    }

    // Step 4: Cross-check the `&path` index as a fallback in case any record
    // used an unfamiliar V8 serialization tag.
    for k in kv.keys() {
        let Some(prefix) = parse_idb_key_prefix(k) else {
            continue;
        };
        if repo_stores.contains(&(prefix.db_id, prefix.os_id))
            && path_indexes.contains(&(prefix.db_id, prefix.os_id, prefix.index_id))
            && prefix.rest.first() == Some(&IDB_KEY_STRING_TYPE)
        {
            let mut pos = 1usize;
            if let Some(path) = decode_utf16be_with_length(prefix.rest, &mut pos) {
                if !path.trim().is_empty() {
                    let norm = normalize_dedup_key(&path);
                    discovered.entry(norm).or_insert_with(|| {
                        let exists_on_disk = Path::new(&path).is_dir();
                        DiscoveredOfficialRepo {
                            path,
                            alias: None,
                            exists_on_disk,
                            is_tutorial: false,
                        }
                    });
                }
            }
        }
    }

    Ok(discovered.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn write_varint(out: &mut Vec<u8>, mut v: u64) {
        loop {
            let mut byte = (v & 0x7f) as u8;
            v >>= 7;
            if v != 0 {
                byte |= 0x80;
            }
            out.push(byte);
            if v == 0 {
                break;
            }
        }
    }

    fn write_len_prefixed(out: &mut Vec<u8>, bytes: &[u8]) {
        write_varint(out, bytes.len() as u64);
        out.extend_from_slice(bytes);
    }

    fn encode_utf16be(s: &str) -> Vec<u8> {
        let mut out = Vec::new();
        for unit in s.encode_utf16() {
            out.extend_from_slice(&unit.to_be_bytes());
        }
        out
    }

    fn encode_utf16be_with_len(s: &str) -> Vec<u8> {
        let units: Vec<u16> = s.encode_utf16().collect();
        let mut out = Vec::new();
        write_varint(&mut out, units.len() as u64);
        for u in units {
            out.extend_from_slice(&u.to_be_bytes());
        }
        out
    }

    fn encode_idb_prefix(db_id: u64, os_id: u64, idx_id: u64) -> Vec<u8> {
        fn be_bytes(v: u64) -> Vec<u8> {
            if v == 0 {
                return vec![0];
            }
            let raw = v.to_be_bytes();
            let first_non_zero = raw.iter().position(|&b| b != 0).unwrap_or(7);
            raw[first_non_zero..].to_vec()
        }
        let d = be_bytes(db_id);
        let o = be_bytes(os_id);
        let i = be_bytes(idx_id);
        let header =
            (((d.len() - 1) as u8) << 5) | (((o.len() - 1) as u8) << 2) | ((i.len() - 1) as u8);
        let mut out = vec![header];
        out.extend_from_slice(&d);
        out.extend_from_slice(&o);
        out.extend_from_slice(&i);
        out
    }

    fn encode_v8_one_byte(out: &mut Vec<u8>, s: &str) {
        out.push(b'"');
        write_varint(out, s.len() as u64);
        out.extend_from_slice(s.as_bytes());
    }

    fn encode_v8_two_byte(out: &mut Vec<u8>, s: &str) {
        out.push(b'c');
        let units: Vec<u16> = s.encode_utf16().collect();
        write_varint(out, (units.len() * 2) as u64);
        for u in units {
            out.extend_from_slice(&u.to_le_bytes());
        }
    }

    fn encode_repo_idb_value(path: &str, alias: Option<&str>, two_byte_path: bool) -> Vec<u8> {
        let mut out = Vec::new();
        // ObjectStoreData record version
        write_varint(&mut out, 1);
        // Blink header (v20) + trailer offset (12 zero bytes) + V8 header (v15)
        out.extend_from_slice(&[0xFF, 0x14, 0xFE]);
        out.extend_from_slice(&[0u8; 12]);
        out.extend_from_slice(&[0xFF, 0x0F]);
        // JS Object
        out.push(b'o');
        encode_v8_one_byte(&mut out, "id");
        out.push(b'I');
        write_varint(&mut out, 2); // zigzag(1)
        encode_v8_one_byte(&mut out, "path");
        if two_byte_path {
            encode_v8_two_byte(&mut out, path);
        } else {
            encode_v8_one_byte(&mut out, path);
        }
        encode_v8_one_byte(&mut out, "alias");
        if let Some(a) = alias {
            encode_v8_one_byte(&mut out, a);
        } else {
            out.push(b'0');
        }
        encode_v8_one_byte(&mut out, "missing");
        out.push(b'F');
        out.push(b'{');
        write_varint(&mut out, 4);
        out
    }

    fn encode_log_full_record(payload: &[u8]) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&[0u8; 4]); // CRC (unchecked in reader)
        out.extend_from_slice(&(payload.len() as u16).to_le_bytes());
        out.push(1); // Full record
        out.extend_from_slice(payload);
        out
    }

    fn build_uncompressed_sstable(entries: &[(&[u8], u64, u8, &[u8])]) -> Vec<u8> {
        // Build single data block (entries must already be sorted in real LevelDB)
        let mut data_block = Vec::new();
        for (user_key, seq, vtype, val) in entries {
            let mut ikey = user_key.to_vec();
            let tag = (*seq << 8) | u64::from(*vtype);
            ikey.extend_from_slice(&tag.to_le_bytes());
            write_varint(&mut data_block, 0);
            write_varint(&mut data_block, ikey.len() as u64);
            write_varint(&mut data_block, val.len() as u64);
            data_block.extend_from_slice(&ikey);
            data_block.extend_from_slice(val);
        }
        data_block.extend_from_slice(&0u32.to_le_bytes()); // restart[0]
        data_block.extend_from_slice(&1u32.to_le_bytes()); // num_restarts

        let mut file = Vec::new();
        let data_off = 0u64;
        let data_sz = data_block.len() as u64;
        file.extend_from_slice(&data_block);
        file.push(0); // uncompressed
        file.extend_from_slice(&[0u8; 4]); // crc

        // Build index block pointing to data block
        let mut handle = Vec::new();
        write_varint(&mut handle, data_off);
        write_varint(&mut handle, data_sz);

        let mut index_block = Vec::new();
        write_varint(&mut index_block, 0);
        write_varint(&mut index_block, 1);
        write_varint(&mut index_block, handle.len() as u64);
        index_block.push(0xFF);
        index_block.extend_from_slice(&handle);
        index_block.extend_from_slice(&0u32.to_le_bytes());
        index_block.extend_from_slice(&1u32.to_le_bytes());

        let idx_off = file.len() as u64;
        let idx_sz = index_block.len() as u64;
        file.extend_from_slice(&index_block);
        file.push(0);
        file.extend_from_slice(&[0u8; 4]);

        // Footer (48 bytes)
        let mut footer = Vec::new();
        write_varint(&mut footer, 0);
        write_varint(&mut footer, 0);
        write_varint(&mut footer, idx_off);
        write_varint(&mut footer, idx_sz);
        footer.resize(40, 0);
        footer.extend_from_slice(&LEVELDB_MAGIC.to_le_bytes());
        file.extend_from_slice(&footer);
        file
    }

    #[test]
    fn snappy_roundtrip_literal_and_copy() {
        // Encode "abcdabcdabcd" using 4-byte literal "abcd" + copy-1 (offset=4, len=8)
        let mut compressed = Vec::new();
        write_varint(&mut compressed, 12);
        // Literal of length 4: ((4-1) << 2) | 0 = 12
        compressed.push(3 << 2);
        compressed.extend_from_slice(b"abcd");
        // Copy-1 of length 8, offset 4: ((8-4) << 2) | 1 = 17, low offset = 4
        compressed.push((4 << 2) | 1);
        compressed.push(4);

        let decoded = snappy_decompress(&compressed);
        assert_eq!(decoded, Ok(b"abcdabcdabcd".to_vec()));
    }

    #[test]
    fn extracts_repos_from_synthetic_leveldb_respecting_deletes() {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let root = std::env::temp_dir().join(format!("ghdl-import-test-{nanos}"));
        let ldb_dir = root.join("IndexedDB").join("file__0.indexeddb.leveldb");
        assert!(fs::create_dir_all(&ldb_dir).is_ok());

        // 1. DatabaseNameKey("file://", "Database") -> db_id = 1
        let mut db_key = encode_idb_prefix(0, 0, 0);
        db_key.push(IDB_DATABASE_NAME_KEY_TYPE);
        db_key.extend_from_slice(&encode_utf16be_with_len("file://"));
        db_key.extend_from_slice(&encode_utf16be_with_len("Database"));
        let db_val = vec![1u8];

        // 2. ObjectStoreMetaDataKey(db=1, os=1, NAME) -> "repositories"
        let mut os_key = encode_idb_prefix(1, 0, 0);
        os_key.push(IDB_OBJECT_STORE_METADATA_TYPE);
        write_varint(&mut os_key, 1);
        os_key.push(0); // NAME
        let os_val = encode_utf16be("repositories");

        // 3. Repo #1 (kept), Repo #2 (UTF-16LE with alias), Repo #3 (deleted in WAL)
        let mut r1_key = encode_idb_prefix(1, 1, 1);
        r1_key.push(1);
        let r1_val = encode_repo_idb_value(r"W:\VisualStudio\Photonia\PHOTONIA", None, false);

        let mut r2_key = encode_idb_prefix(1, 1, 1);
        r2_key.push(2);
        let r2_val = encode_repo_idb_value(r"C:\Repos\Café-Project", Some("My Alias"), true);

        let mut r3_key = encode_idb_prefix(1, 1, 1);
        r3_key.push(3);
        let r3_val = encode_repo_idb_value(r"C:\Repos\DeletedRepo", None, false);

        let sst = build_uncompressed_sstable(&[
            (&db_key, 1, 1, &db_val),
            (&os_key, 2, 1, &os_val),
            (&r1_key, 3, 1, &r1_val),
            (&r2_key, 4, 1, &r2_val),
            (&r3_key, 5, 1, &r3_val),
        ]);
        assert!(fs::write(ldb_dir.join("000005.ldb"), sst).is_ok());

        // Write WAL deleting r3_key at seq=10
        let mut batch = Vec::new();
        batch.extend_from_slice(&10u64.to_le_bytes());
        batch.extend_from_slice(&1u32.to_le_bytes());
        batch.push(0); // Delete
        write_len_prefixed(&mut batch, &r3_key);
        let wal = encode_log_full_record(&batch);
        assert!(fs::write(ldb_dir.join("000006.log"), wal).is_ok());

        let result = scan_official_desktop_repos_sync(Some(root.to_string_lossy().into_owned()));
        let _ = fs::remove_dir_all(&root);

        let Ok(scan) = result else {
            panic!("expected Ok scan result");
        };
        assert!(scan.found_profile);
        assert_eq!(scan.repositories.len(), 2);
        assert!(scan
            .repositories
            .iter()
            .any(|r| r.path == r"W:\VisualStudio\Photonia\PHOTONIA" && r.alias.is_none()));
        assert!(scan.repositories.iter().any(|r| {
            r.path == r"C:\Repos\Café-Project" && r.alias.as_deref() == Some("My Alias")
        }));
    }

    #[test]
    fn scans_optional_env_profile_dir() {
        let Ok(dir) = std::env::var("GHDL_TEST_SCAN_DIR") else {
            return;
        };
        let t0 = std::time::Instant::now();
        let res = scan_official_desktop_repos_sync(Some(dir));
        let elapsed = t0.elapsed();
        let Ok(scan) = res else {
            panic!("expected Ok scan result");
        };
        eprintln!(
            "found_profile={} repos={} warnings={} elapsed={:?}",
            scan.found_profile,
            scan.repositories.len(),
            scan.warnings.len(),
            elapsed
        );
        for r in scan.repositories.iter().take(10) {
            eprintln!(
                "  - {} (alias={:?}, tutorial={})",
                r.path, r.alias, r.is_tutorial
            );
        }
        assert!(scan.found_profile);
        assert!(!scan.repositories.is_empty());
    }
}
