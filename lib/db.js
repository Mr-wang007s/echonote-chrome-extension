// IndexedDB wrapper for lessons & chunked video blobs (shared by offscreen, sw, popup, viewer)

const DB_NAME = 'echonote_studio_db';
const DB_VERSION = 1;
const STORE_LESSONS = 'lessons';
const STORE_CHUNKS = 'video_chunks';

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_LESSONS)) {
        const lessons = db.createObjectStore(STORE_LESSONS, { keyPath: 'id' });
        lessons.createIndex('updatedAt', 'updatedAt', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_CHUNKS)) {
        const chunks = db.createObjectStore(STORE_CHUNKS, { keyPath: ['lessonId', 'index'] });
        chunks.createIndex('lessonId', 'lessonId', { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

function reqToPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
  });
}

export async function saveLesson(lesson) {
  const db = await openDb();
  const tx = db.transaction(STORE_LESSONS, 'readwrite');
  const now = Date.now();
  const record = {
    ...lesson,
    createdAt: lesson.createdAt || now,
    updatedAt: now,
  };
  tx.objectStore(STORE_LESSONS).put(record);
  await txDone(tx);
  return record;
}

export async function getLesson(id) {
  const db = await openDb();
  const tx = db.transaction(STORE_LESSONS, 'readonly');
  return reqToPromise(tx.objectStore(STORE_LESSONS).get(id));
}

export async function listLessons() {
  const db = await openDb();
  const tx = db.transaction(STORE_LESSONS, 'readonly');
  const all = await reqToPromise(tx.objectStore(STORE_LESSONS).getAll());
  return (all || []).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}

export async function deleteLesson(id) {
  const db = await openDb();
  const tx = db.transaction([STORE_LESSONS, STORE_CHUNKS], 'readwrite');
  tx.objectStore(STORE_LESSONS).delete(id);
  const chunkStore = tx.objectStore(STORE_CHUNKS);
  const range = IDBKeyRange.bound([id, 0], [id, Number.MAX_SAFE_INTEGER]);
  await new Promise((resolve, reject) => {
    const cursorReq = chunkStore.openCursor(range);
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      } else {
        resolve();
      }
    };
    cursorReq.onerror = () => reject(cursorReq.error);
  });
  await txDone(tx);
}

export async function appendVideoChunk(lessonId, index, blob) {
  const db = await openDb();
  const tx = db.transaction(STORE_CHUNKS, 'readwrite');
  tx.objectStore(STORE_CHUNKS).put({
    lessonId,
    index,
    blob,
    size: blob.size || 0,
  });
  await txDone(tx);
}

export async function clearVideoChunks(lessonId) {
  const db = await openDb();
  const tx = db.transaction(STORE_CHUNKS, 'readwrite');
  const range = IDBKeyRange.bound([lessonId, 0], [lessonId, Number.MAX_SAFE_INTEGER]);
  await new Promise((resolve, reject) => {
    const req = tx.objectStore(STORE_CHUNKS).openCursor(range);
    req.onsuccess = () => {
      const cursor = req.result;
      if (cursor) {
        cursor.delete();
        cursor.continue();
      } else {
        resolve();
      }
    };
    req.onerror = () => reject(req.error);
  });
  await txDone(tx);
}

export async function storeVideoBlob(lessonId, blob, chunkSize = 4 * 1024 * 1024) {
  await clearVideoChunks(lessonId);
  const total = Math.max(1, Math.ceil(blob.size / chunkSize));
  for (let i = 0; i < total; i++) {
    const slice = blob.slice(i * chunkSize, (i + 1) * chunkSize, blob.type);
    await appendVideoChunk(lessonId, i, slice);
  }
  return {
    chunkCount: total,
    size: blob.size,
    mimeType: blob.type || 'video/webm',
  };
}

export async function getVideoBlob(lessonId, fallbackMime = 'video/webm') {
  const db = await openDb();
  const tx = db.transaction(STORE_CHUNKS, 'readonly');
  const range = IDBKeyRange.bound([lessonId, 0], [lessonId, Number.MAX_SAFE_INTEGER]);
  const rows = await reqToPromise(tx.objectStore(STORE_CHUNKS).getAll(range));
  if (!rows || rows.length === 0) return null;
  rows.sort((a, b) => a.index - b.index);
  const parts = rows.map((r) => r.blob).filter(Boolean);
  if (parts.length === 0) return null;
  const mime = parts[0].type || fallbackMime;
  return new Blob(parts, { type: mime });
}

export async function getStorageUsageEstimate() {
  if (!navigator.storage || !navigator.storage.estimate) return null;
  return navigator.storage.estimate();
}

// -----------------------------------------------------------------------------
// Pure-JS WebM EBML Duration patcher (fixes Chrome MediaRecorder Infinity duration)
// -----------------------------------------------------------------------------

function readVint(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  let len = 1;
  let mask = 0x80;
  while (len <= 8 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 8 || offset + len > bytes.length) return null;
  let value = first & (mask - 1);
  let unknown = value === (mask - 1);
  for (let i = 1; i < len; i++) {
    value = value * 256 + bytes[offset + i];
    if (bytes[offset + i] !== 0xff) unknown = false;
  }
  return { length: len, value: unknown ? -1 : value, rawLength: len };
}

function readId(bytes, offset) {
  if (offset >= bytes.length) return null;
  const first = bytes[offset];
  let len = 1;
  let mask = 0x80;
  while (len <= 4 && (first & mask) === 0) {
    len += 1;
    mask >>= 1;
  }
  if (len > 4 || offset + len > bytes.length) return null;
  let id = 0;
  for (let i = 0; i < len; i++) id = id * 256 + bytes[offset + i];
  return { id, length: len };
}

function readUint(bytes, offset, size) {
  let v = 0;
  for (let i = 0; i < size; i++) v = v * 256 + bytes[offset + i];
  return v;
}

/**
 * Patches WebM EBML Duration header in-place when Segment->Info exists with finite size.
 * Falls back cleanly to original blob if container format differs.
 */
export async function patchWebmDuration(blob, durationMs) {
  if (!blob || !durationMs || !Number.isFinite(durationMs) || durationMs <= 0) return blob;
  if (!String(blob.type || '').includes('webm')) return blob;

  try {
    // Only need the header region (first 64 KB) to locate Info -> TimecodeScale / Duration
    const headSize = Math.min(blob.size, 65536);
    const headBuf = await blob.slice(0, headSize).arrayBuffer();
    const bytes = new Uint8Array(headBuf);

    // EBML Segment ID = 0x18538067, Info ID = 0x1549A966, TimecodeScale = 0x2AD7B1, Duration = 0x4489
    let pos = 0;
    const ebmlHeader = readId(bytes, pos);
    if (!ebmlHeader || ebmlHeader.id !== 0x1a45dfa3) return blob;
    pos += ebmlHeader.length;
    const ebmlSize = readVint(bytes, pos);
    if (!ebmlSize || ebmlSize.value < 0) return blob;
    pos += ebmlSize.length + ebmlSize.value;

    const segId = readId(bytes, pos);
    if (!segId || segId.id !== 0x18538067) return blob;
    pos += segId.length;
    const segSize = readVint(bytes, pos);
    if (!segSize) return blob;
    pos += segSize.length;

    const segEnd = segSize.value >= 0 ? Math.min(bytes.length, pos + segSize.value) : bytes.length;
    while (pos < segEnd) {
      const elId = readId(bytes, pos);
      if (!elId) break;
      const elSizePos = pos + elId.length;
      const elSize = readVint(bytes, elSizePos);
      if (!elSize) break;
      const dataStart = elSizePos + elSize.length;

      if (elId.id === 0x1549a966 && elSize.value > 0 && dataStart + elSize.value <= bytes.length) {
        // Inside Segment Info!
        const infoEnd = dataStart + elSize.value;
        let ip = dataStart;
        let timecodeScale = 1000000; // default 1ms
        let durationOffset = -1;
        let durationSize = 0;

        while (ip < infoEnd) {
          const subId = readId(bytes, ip);
          if (!subId) break;
          const subSize = readVint(bytes, ip + subId.length);
          if (!subSize || subSize.value < 0) break;
          const subData = ip + subId.length + subSize.length;
          if (subId.id === 0x2ad7b1) {
            timecodeScale = readUint(bytes, subData, subSize.value) || 1000000;
          } else if (subId.id === 0x4489) {
            durationOffset = subData;
            durationSize = subSize.value;
          }
          ip = subData + subSize.value;
        }

        const durationUnits = (durationMs * 1e6) / timecodeScale;
        if (durationOffset >= 0 && (durationSize === 4 || durationSize === 8)) {
          const view = new DataView(headBuf);
          if (durationSize === 4) view.setFloat32(durationOffset, durationUnits, false);
          else view.setFloat64(durationOffset, durationUnits, false);
          const rest = blob.slice(headSize);
          return new Blob([headBuf, rest], { type: blob.type });
        }

        // Insert Duration element (2B ID + 1B size 0x88 + 8B float64 = 11 bytes) right inside Info
        // Only safe when Info size uses a multi-byte VINT or <= 116 bytes? To keep offsets intact safely,
        // we only insert if Info VINT fits updated size without shifting Segment unknown size issues.
        if (durationOffset < 0 && elSize.length === 1 && elSize.value + 11 < 127) {
          const durEl = new Uint8Array(11);
          durEl[0] = 0x44;
          durEl[1] = 0x89;
          durEl[2] = 0x88; // size = 8
          new DataView(durEl.buffer).setFloat64(3, durationUnits, false);
          const before = bytes.slice(0, infoEnd);
          // Update Info VINT length (1 byte)
          before[elSizePos] = 0x80 | (elSize.value + 11);
          const after = bytes.slice(infoEnd);
          const rest = blob.slice(headSize);
          // NOTE: Only safe when Segment size is unknown (common for MediaRecorder) or we also bump Segment size
          if (segSize.value < 0) {
            return new Blob([before, durEl, after, rest], { type: blob.type });
          }
        }
        break;
      }

      if (elSize.value < 0) break;
      pos = dataStart + elSize.value;
    }
  } catch {
    // Non-fatal: fallback gracefully to original blob
  }
  return blob;
}
