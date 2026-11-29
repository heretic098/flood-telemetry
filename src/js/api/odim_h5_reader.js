/**
 * Zero-Dependency Pure-JS Met Office ODIM_H5 v2.2 Somerset Slice Extractor (Issue #73)
 *
 * Extracts the 43x70 Somerset bounding-box `Float32Array` (rain rate in mm/hr)
 * directly from UK Met Office 1 km ODIM_H5 v2.2 composite HDF5 buffers
 * (`dataset1/data1/data`, shape 2175x1725, chunked 75x1725, float32 LE, DEFLATE).
 *
 * Only inflates the 2 HDF5 chunks overlapping Somerset (chunks 18 & 19), keeping
 * memory and CPU usage minimal on constrained containers. Fail-safe: returns `null`
 * on any malformed, truncated, or unexpected HDF5 payload without throwing.
 */

import zlib from 'node:zlib';

const HDF5_SIGNATURE = Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]);
const TREE_SIGNATURE = Buffer.from('TREE', 'ascii');

/**
 * Reads an unsigned 64-bit little-endian integer safely as a JS Number.
 * Returns -1 if out of safe integer range or undefined address (0xffffffffffffffff).
 *
 * @param {Buffer} buf
 * @param {number} offset
 * @returns {number}
 */
function readUInt64LE(buf, offset) {
  if (offset < 0 || offset + 8 > buf.length) return -1;
  const lo = buf.readUInt32LE(offset);
  const hi = buf.readUInt32LE(offset + 4);
  if (lo === 0xffffffff && hi === 0xffffffff) return -1;
  const val = hi * 4294967296 + lo;
  return Number.isSafeInteger(val) ? val : -1;
}

/**
 * Parses the HDF5 superblock to validate signature and read offset size.
 *
 * @param {Buffer} buf
 * @returns {{ version: number, offsetSize: number } | null}
 */
function parseSuperblock(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (!buf.subarray(0, 8).equals(HDF5_SIGNATURE)) return null;
  const version = buf.readUInt8(8);
  let offsetSize = 8;
  if (version === 0 || version === 1) {
    offsetSize = buf.readUInt8(13);
  } else if (version === 2 || version === 3) {
    offsetSize = buf.readUInt8(9);
  } else {
    return null;
  }
  if (offsetSize !== 4 && offsetSize !== 8) return null;
  return { version, offsetSize };
}

/**
 * Reads an address of `offsetSize` bytes (4 or 8).
 *
 * @param {Buffer} buf
 * @param {number} offset
 * @param {number} offsetSize
 * @returns {number}
 */
function readAddr(buf, offset, offsetSize) {
  if (offsetSize === 4) {
    if (offset < 0 || offset + 4 > buf.length) return -1;
    const val = buf.readUInt32LE(offset);
    return val === 0xffffffff ? -1 : val;
  }
  return readUInt64LE(buf, offset);
}

/**
 * Extracts the Somerset bounding-box `Float32Array` (row-major, length `rows * cols`)
 * from a Met Office ODIM_H5 v2.2 composite HDF5 buffer.
 *
 * @param {Buffer|Uint8Array} rawBuffer
 * @param {object} bbox
 * @param {number} bbox.global_row_start
 * @param {number} bbox.global_col_start
 * @param {number} bbox.rows
 * @param {number} bbox.cols
 * @param {object} [gridMeta]
 * @param {number} [gridMeta.chunk_rows=75]
 * @param {number} [gridMeta.chunk_cols=1725]
 * @returns {Float32Array | null}
 */
export function extractSomersetOdimH5Slice(rawBuffer, bbox, gridMeta = {}) {
  try {
    const buf = Buffer.isBuffer(rawBuffer) ? rawBuffer : Buffer.from(rawBuffer);
    const sb = parseSuperblock(buf);
    if (!sb) return null;

    const {
      global_row_start: rowStart,
      global_col_start: colStart,
      rows,
      cols
    } = bbox || {};
    if (!Number.isInteger(rowStart) || !Number.isInteger(colStart) ||
        !Number.isInteger(rows) || !Number.isInteger(cols) ||
        rows <= 0 || cols <= 0) {
      return null;
    }

    const chunkRows = gridMeta.chunk_rows ?? 75;
    const chunkCols = gridMeta.chunk_cols ?? 1725;
    if (!Number.isInteger(chunkRows) || !Number.isInteger(chunkCols) ||
        chunkRows <= 0 || chunkCols <= 0 || colStart < 0 || colStart + cols > chunkCols) {
      return null;
    }
    const expectedChunkBytes = chunkRows * chunkCols * 4;
    const rowEndExclusive = rowStart + rows;

    // Identify target chunk row offsets overlapping Somerset bbox
    const firstChunkRow = Math.floor(rowStart / chunkRows) * chunkRows;
    const lastChunkRow = Math.floor((rowEndExclusive - 1) / chunkRows) * chunkRows;
    const neededChunkRows = new Set();
    for (let r = firstChunkRow; r <= lastChunkRow; r += chunkRows) {
      neededChunkRows.add(r);
    }

    const decodedChunks = new Map();
    const { offsetSize } = sb;
    const headerBytes = 8 + offsetSize * 2;
    // Standard 2D chunk key: chunkSize(4) + filterMask(4) + 3 * uint64 coords (24) = 32 bytes
    const keyBytes = 4 + 4 + 3 * 8;
    const entryBytes = keyBytes + offsetSize;

    // Scan HDF5 v1 B-tree leaf nodes (signature 'TREE', nodeType=1 raw chunks, nodeLevel=0 leaf)
    let searchPos = 8;
    while (searchPos < buf.length - headerBytes && decodedChunks.size < neededChunkRows.size) {
      const idx = buf.indexOf(TREE_SIGNATURE, searchPos);
      if (idx === -1) break;
      searchPos = idx + 4;

      const nodeType = buf.readUInt8(idx + 4);
      const nodeLevel = buf.readUInt8(idx + 5);
      const entriesUsed = buf.readUInt16LE(idx + 6);

      if (nodeType !== 1 || nodeLevel !== 0 || entriesUsed === 0 || entriesUsed > 2048) {
        continue;
      }

      const nodeEnd = idx + headerBytes + entriesUsed * entryBytes + keyBytes;
      if (nodeEnd > buf.length) continue;

      let cursor = idx + headerBytes;
      for (let i = 0; i < entriesUsed; i++) {
        const chunkDiskSize = buf.readUInt32LE(cursor);
        const filterMask = buf.readUInt32LE(cursor + 4);
        const chunkRowOffset = readUInt64LE(buf, cursor + 8);
        const chunkColOffset = readUInt64LE(buf, cursor + 16);
        const chunkAddr = readAddr(buf, cursor + keyBytes, offsetSize);
        cursor += entryBytes;

        if (!neededChunkRows.has(chunkRowOffset) || chunkColOffset !== 0) continue;
        if (decodedChunks.has(chunkRowOffset)) continue;
        if (chunkAddr < 0 || chunkDiskSize <= 0 || chunkAddr + chunkDiskSize > buf.length) continue;

        const rawChunk = buf.subarray(chunkAddr, chunkAddr + chunkDiskSize);
        let inflated = null;
        if (chunkDiskSize === expectedChunkBytes && filterMask !== 0) {
          inflated = rawChunk;
        } else {
          try {
            inflated = zlib.inflateSync(rawChunk, { maxOutputLength: expectedChunkBytes });
          } catch {
            if (chunkDiskSize === expectedChunkBytes) {
              inflated = rawChunk;
            }
          }
        }

        if (inflated && inflated.length === expectedChunkBytes) {
          decodedChunks.set(chunkRowOffset, inflated);
        }
      }
    }

    if (decodedChunks.size < neededChunkRows.size) {
      return null;
    }

    const slice = new Float32Array(rows * cols);
    for (let localRow = 0; localRow < rows; localRow++) {
      const globalRow = rowStart + localRow;
      const chunkOriginRow = Math.floor(globalRow / chunkRows) * chunkRows;
      const rowInChunk = globalRow - chunkOriginRow;
      const chunkBuf = decodedChunks.get(chunkOriginRow);
      if (!chunkBuf) return null;

      const rowByteBase = (rowInChunk * chunkCols + colStart) * 4;
      for (let localCol = 0; localCol < cols; localCol++) {
        const val = chunkBuf.readFloatLE(rowByteBase + localCol * 4);
        slice[localRow * cols + localCol] = Number.isFinite(val) ? val : -1.0;
      }
    }

    return slice;
  } catch {
    return null;
  }
}
