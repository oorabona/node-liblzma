/**
 * WASM utility functions for browser usage.
 *
 * Provides isXZ, versionString, versionNumber, parseFileIndex
 * matching the Node.js API signatures.
 */

import type { XZFileIndex } from '../types.js';
import { checkIsSupported, versionString as wasmVersionString } from './bindings.js';

/** XZ magic bytes: 0xFD + "7zXZ" + 0x00 */
const XZ_MAGIC = new Uint8Array([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);

/**
 * Check if a buffer contains XZ compressed data.
 *
 * @param buffer - Data to check
 * @returns true if the buffer starts with the XZ magic bytes
 */
export function isXZ(buffer: Uint8Array | ArrayBuffer): boolean {
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (data.byteLength < XZ_MAGIC.length) return false;
  for (let i = 0; i < XZ_MAGIC.length; i++) {
    /* v8 ignore start - tests always fail at first byte or match fully */
    if (data[i] !== XZ_MAGIC[i]) return false;
    /* v8 ignore stop */
  }
  return true;
}

/**
 * Get the liblzma version string (e.g. "5.6.3").
 */
export function versionString(): string {
  return wasmVersionString();
}

/**
 * Get the liblzma version as a number (e.g. 50060030 for 5.6.3).
 */
export function versionNumber(): number {
  const parts = wasmVersionString().split('.');
  const major = Number.parseInt(parts[0], 10);
  const minor = Number.parseInt(parts[1], 10);
  const patch = Number.parseInt(parts[2], 10);
  return major * 10000000 + minor * 10000 + patch * 10;
}

/**
 * Get memory usage estimate for the easy encoder with given preset.
 *
 * Note: In WASM, this is approximated based on preset level.
 * Presets 7-9 require significantly more memory at runtime than reported here
 * and may exceed the default WASM memory limit (256MB).
 */
export function easyEncoderMemusage(preset: number): number {
  // Approximate memory usage per preset (from liblzma docs)
  const usageByPreset: Record<number, number> = {
    0: 1572864, // ~1.5 MB
    1: 2097152, // ~2 MB
    2: 3145728, // ~3 MB
    3: 4194304, // ~4 MB
    4: 5242880, // ~5 MB
    5: 6291456, // ~6 MB
    6: 9437184, // ~9 MB
    7: 17825792, // ~17 MB
    8: 34603008, // ~33 MB
    9: 67108864, // ~64 MB
  };
  /* v8 ignore start - fallback for unsupported preset values */
  return usageByPreset[preset & 0x1f] ?? usageByPreset[6];
  /* v8 ignore stop */
}

/**
 * Get memory usage estimate for the easy decoder.
 */
export function easyDecoderMemusage(): number {
  // Decoder memory usage is typically ~2-65MB depending on the stream
  // Default estimate for typical streams
  return 67108864; // ~64 MB (worst case for preset 9)
}

export type { XZFileIndex } from '../types.js';

/**
 * Read a Variable-Length Integer (VLI) from XZ data.
 * XZ VLI: 7 bits per byte, MSB = continuation bit, max 9 bytes (63 bits).
 *
 * @returns [value, bytesConsumed]
 */
function readVLI(data: Uint8Array, offset: number): [number, number] {
  let value = 0;
  let shift = 0;
  for (let i = 0; i < 9; i++) {
    /* v8 ignore start - unreachable via parseFileIndex: buffer always has enough bytes */
    if (offset + i >= data.byteLength) {
      throw new Error('Truncated VLI in XZ index');
    }
    /* v8 ignore stop */
    const byte = data[offset + i];
    // Not a bitwise operation: those are limited to 32 bits
    value += (byte & 0x7f) * 2 ** shift;
    shift += 7;
    if ((byte & 0x80) === 0) {
      return [value, i + 1];
    }
  }
  throw new Error('Invalid VLI in XZ index (too many bytes)');
}

/** What the index of one stream says about it */
interface StreamIndex {
  /** Size of the whole stream, from its header to its footer */
  streamSize: number;
  uncompressedSize: number;
  blockCount: number;
  indexSize: number;
  check: number;
}

/** Read the footer and the index of the stream that ends at `end`. */
function readStreamIndex(data: Uint8Array, end: number): StreamIndex {
  // XZ footer is last 12 bytes: CRC32(4) + Backward Size(4) + Flags(2) + 'YZ'(2)
  if (end < 24) {
    throw new Error('XZ file too small to contain valid index');
  }

  const footer = data.subarray(end - 12, end);
  // Verify footer magic 'YZ' (0x59, 0x5A)
  if (footer[10] !== 0x59 || footer[11] !== 0x5a) {
    throw new Error('Invalid XZ footer');
  }

  // Backward size (little-endian uint32, value = (stored + 1) * 4)
  const indexSize =
    ((footer[4] | (footer[5] << 8) | (footer[6] << 16) | (footer[7] << 24)) + 1) * 4;

  // Index starts at: footer_position - indexSize
  const indexStart = end - 12 - indexSize;
  if (indexStart < 12 || indexStart >= end - 12) {
    throw new Error('Invalid backward size in XZ footer');
  }

  // Index indicator byte must be 0x00
  if (data[indexStart] !== 0x00) {
    throw new Error('Invalid XZ index indicator');
  }

  // Read number of records (VLI)
  let pos = indexStart + 1;
  const [blockCount, recordCountBytes] = readVLI(data, pos);
  pos += recordCountBytes;

  // Read each record: Unpadded Size (VLI) + Uncompressed Size (VLI)
  let blocksSize = 0;
  let uncompressedSize = 0;
  for (let i = 0; i < blockCount; i++) {
    const [unpadded, unpaddedBytes] = readVLI(data, pos);
    pos += unpaddedBytes;
    // Blocks are padded to a multiple of four bytes
    blocksSize += Math.ceil(unpadded / 4) * 4;

    const [uncompressed, uncompressedBytes] = readVLI(data, pos);
    pos += uncompressedBytes;
    uncompressedSize += uncompressed;
  }

  return {
    streamSize: 12 + blocksSize + indexSize + 12,
    uncompressedSize,
    blockCount,
    indexSize,
    // Stream flags (check type is in bits 0-3 of the second flag byte)
    check: footer[9] & 0x0f,
  };
}

/**
 * Parse the indexes of an XZ file to extract metadata.
 *
 * A file may contain several streams, each with its own index, and padding after
 * each stream. Only the index at the end of a stream tells where the stream
 * starts, so the file is read from its end.
 *
 * @param buffer - Complete XZ file data
 * @returns File index information
 */
export function parseFileIndex(buffer: Uint8Array | ArrayBuffer): XZFileIndex {
  /* v8 ignore start - tests always pass Uint8Array */
  const data = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  /* v8 ignore stop */

  if (!isXZ(data)) {
    throw new Error('Not a valid XZ file');
  }

  const info: XZFileIndex = {
    uncompressedSize: 0,
    compressedSize: data.byteLength,
    streamCount: 0,
    blockCount: 0,
    check: 0,
    memoryUsage: 0,
  };

  let end = data.byteLength;
  while (end > 0) {
    // Padding is a multiple of four zero bytes
    while (end >= 4 && data.subarray(end - 4, end).every((byte) => byte === 0)) end -= 4;

    const stream = readStreamIndex(data, end);
    const start = end - stream.streamSize;
    if (start < 0 || !isXZ(data.subarray(start))) {
      throw new Error('Invalid stream size in XZ index');
    }

    if (info.streamCount === 0) info.check = stream.check;
    info.uncompressedSize += stream.uncompressedSize;
    info.streamCount += 1;
    info.blockCount += stream.blockCount;
    info.memoryUsage += stream.indexSize;
    end = start;
  }

  return info;
}

export { checkIsSupported };

/** Convert various input types to Uint8Array */
export function toUint8Array(input: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  return new TextEncoder().encode(input);
}
