/**
 * node-liblzma - Node.js bindings for liblzma
 * Copyright (C) Olivier Orabona <olivier.orabona@gmail.com>
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Lesser General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE.  See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU Lesser General Public License
 * along with this program.  If not, see <https://www.gnu.org/licenses/>.
 */

import * as assert from 'node:assert';
import { createRequire } from 'node:module';
import * as os from 'node:os';
import * as path from 'node:path';
import { Transform, type TransformOptions } from 'node:stream';
import { fileURLToPath } from 'node:url';
import {
  createLZMAError,
  LZMABufferError,
  LZMADataError,
  LZMAError,
  LZMAFormatError,
  LZMAMemoryError,
  LZMAMemoryLimitError,
  LZMAOptionsError,
  LZMAProgrammingError,
} from './errors.js';
import { validateMemlimit } from './wasm/bindings.js';
import type {
  CheckType,
  CompressionCallback,
  FilterType,
  LZMAActionType,
  LZMAOptions,
  LZMAStatusType,
  ModeType,
  NativeLZMA,
  PresetType,
  ProgressInfo,
  XZFileIndex,
} from './types.js';

// Re-export error classes for public API
export {
  LZMAError,
  LZMAMemoryError,
  LZMAMemoryLimitError,
  LZMAFormatError,
  LZMAOptionsError,
  LZMADataError,
  LZMABufferError,
  LZMAProgrammingError,
};

// Re-export pool for concurrency control
// biome-ignore lint/suspicious/noImportCycles: intentional ESM cycle resolved at runtime; LZMAPool re-exports from lzma.ts to keep public surface flat
export { LZMAPool, type PoolMetrics } from './pool.js';

// F-009: Type for internal Node.js stream state (no public API equivalent for _writableState.ended)
// Using internal API is intentional - writableFinished has different semantics than _writableState.ended
interface WritableState {
  ending: boolean;
  ended: boolean;
  length: number;
  needDrain: boolean;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const require = createRequire(import.meta.url);

type NativeConstant =
  | 'LZMA_BUF_ERROR'
  | 'LZMA_CHECK_CRC32'
  | 'LZMA_CHECK_CRC64'
  | 'LZMA_CHECK_NONE'
  | 'LZMA_CHECK_SHA256'
  | 'LZMA_CONCATENATED'
  | 'LZMA_DATA_ERROR'
  | 'LZMA_FILTERS_MAX'
  | 'LZMA_FILTER_ARM'
  | 'LZMA_FILTER_ARMTHUMB'
  | 'LZMA_FILTER_IA64'
  | 'LZMA_FILTER_LZMA2'
  | 'LZMA_FILTER_POWERPC'
  | 'LZMA_FILTER_SPARC'
  | 'LZMA_FILTER_X86'
  | 'LZMA_FINISH'
  | 'LZMA_FORMAT_ERROR'
  | 'LZMA_FULL_FLUSH'
  | 'LZMA_GET_CHECK'
  | 'LZMA_MEMLIMIT_ERROR'
  | 'LZMA_MEM_ERROR'
  | 'LZMA_MODE_FAST'
  | 'LZMA_MODE_NORMAL'
  | 'LZMA_NO_CHECK'
  | 'LZMA_OK'
  | 'LZMA_OPTIONS_ERROR'
  | 'LZMA_PRESET_DEFAULT'
  | 'LZMA_PRESET_EXTREME'
  | 'LZMA_PROG_ERROR'
  | 'LZMA_RUN'
  | 'LZMA_STREAM_END'
  | 'LZMA_SYNC_FLUSH'
  | 'LZMA_TELL_ANY_CHECK'
  | 'LZMA_TELL_NO_CHECK'
  | 'LZMA_TELL_UNSUPPORTED_CHECK'
  | 'LZMA_UNSUPPORTED_CHECK';

interface NativeBinding extends Readonly<Record<NativeConstant, number>> {
  readonly BUFSIZ: number;
  readonly STREAM_ENCODE: number;
  readonly STREAM_DECODE: number;
  readonly HAS_THREADS_SUPPORT: boolean;
  readonly LZMA: new (mode: number, options: LZMAOptions) => NativeLZMA;
  isXZ(buffer: Buffer): boolean;
  versionString(): string;
  versionNumber(): number;
  easyEncoderMemusage(presetLevel: number): number;
  easyDecoderMemusage(): number;
  parseFileIndex(buffer: Buffer): XZFileIndex;
}

const bindingPath = path.resolve(path.join(__dirname, '..'));
const liblzma: NativeBinding = require('node-gyp-build')(bindingPath);

// Should not change over time... :)
const maxThreads = os.cpus().length;

/**
 * Integrity check types for XZ streams.
 * Use CRC64 for best balance of speed and error detection.
 * @example
 * ```ts
 * const compressor = createXz({ check: check.CRC64 });
 * ```
 */
export const check = {
  NONE: liblzma.LZMA_CHECK_NONE,
  CRC32: liblzma.LZMA_CHECK_CRC32,
  CRC64: liblzma.LZMA_CHECK_CRC64,
  SHA256: liblzma.LZMA_CHECK_SHA256,
} as const;

/**
 * Compression preset flags.
 * Can be combined with preset level using bitwise OR.
 * @example
 * ```ts
 * const compressor = createXz({ preset: 6 | preset.EXTREME });
 * ```
 */
export const preset = {
  /** Default compression level (6) */
  DEFAULT: liblzma.LZMA_PRESET_DEFAULT,
  /** Extreme mode flag - slower but better compression */
  EXTREME: liblzma.LZMA_PRESET_EXTREME,
} as const;

/**
 * Decoder flags for controlling decompression behavior.
 * @example
 * ```ts
 * const decompressor = createUnxz({ flushFlag: flag.CONCATENATED });
 * ```
 */
export const flag = {
  /** Tell decoder if input has no integrity check */
  TELL_NO_CHECK: liblzma.LZMA_TELL_NO_CHECK,
  /** Tell decoder if integrity check is unsupported */
  TELL_UNSUPPORTED_CHECK: liblzma.LZMA_TELL_UNSUPPORTED_CHECK,
  /** Tell decoder about any integrity check type */
  TELL_ANY_CHECK: liblzma.LZMA_TELL_ANY_CHECK,
  /** Allow concatenated XZ streams */
  CONCATENATED: liblzma.LZMA_CONCATENATED,
} as const;

/**
 * Compression filters for preprocessing data before LZMA2.
 * BCJ filters improve compression for executable code.
 * @example
 * ```ts
 * // Compress x86 executable with BCJ filter
 * const compressor = createXz({ filters: [filter.X86, filter.LZMA2] });
 * ```
 */
export const filter = {
  /** LZMA2 compression filter (required, must be last) */
  LZMA2: liblzma.LZMA_FILTER_LZMA2,
  /** BCJ filter for x86 executables */
  X86: liblzma.LZMA_FILTER_X86,
  /** BCJ filter for PowerPC executables */
  POWERPC: liblzma.LZMA_FILTER_POWERPC,
  /** BCJ filter for IA-64 executables */
  IA64: liblzma.LZMA_FILTER_IA64,
  /** BCJ filter for ARM executables */
  ARM: liblzma.LZMA_FILTER_ARM,
  /** BCJ filter for ARM-Thumb executables */
  ARMTHUMB: liblzma.LZMA_FILTER_ARMTHUMB,
  /** BCJ filter for SPARC executables */
  SPARC: liblzma.LZMA_FILTER_SPARC,
} as const;
/* v8 ignore next */

/**
 * Compression mode selection.
 * FAST uses less memory, NORMAL provides better compression.
 */
export const mode = {
  /** Fast compression mode - less memory, faster */
  FAST: liblzma.LZMA_MODE_FAST,
  /** Normal compression mode - better ratio */
  NORMAL: liblzma.LZMA_MODE_NORMAL,
} as const;
/* v8 ignore next 2 */

/**
 * LZMA stream action constants.
 * Control how the encoder/decoder processes input.
 */
export const LZMAAction = {
  /** Normal processing - continue encoding/decoding */
  RUN: liblzma.LZMA_RUN,
  /** Flush pending output synchronously */
  SYNC_FLUSH: liblzma.LZMA_SYNC_FLUSH,
  /** Flush and reset encoder state */
  FULL_FLUSH: liblzma.LZMA_FULL_FLUSH,
  /** Finish the stream - no more input */
  FINISH: liblzma.LZMA_FINISH,
} as const;
/* v8 ignore next 2 */

/**
 * LZMA operation status/return codes.
 * Used to indicate the result of encoding/decoding operations.
 */
export const LZMAStatus = {
  /** Operation completed successfully */
  OK: liblzma.LZMA_OK,
  /** End of stream was reached */
  STREAM_END: liblzma.LZMA_STREAM_END,
  /** Input stream has no integrity check */
  NO_CHECK: liblzma.LZMA_NO_CHECK,
  /** Cannot verify the integrity check type */
  UNSUPPORTED_CHECK: liblzma.LZMA_UNSUPPORTED_CHECK,
  /** Integrity check type is now available */
  GET_CHECK: liblzma.LZMA_GET_CHECK,
  /** Cannot allocate memory */
  MEM_ERROR: liblzma.LZMA_MEM_ERROR,
  /** Memory usage limit was reached */
  MEMLIMIT_ERROR: liblzma.LZMA_MEMLIMIT_ERROR,
  /** File format not recognized */
  FORMAT_ERROR: liblzma.LZMA_FORMAT_ERROR,
  /** Invalid or unsupported options */
  OPTIONS_ERROR: liblzma.LZMA_OPTIONS_ERROR,
  /** Data is corrupt */
  DATA_ERROR: liblzma.LZMA_DATA_ERROR,
  /** No progress is possible (input/output buffers full) */
  BUF_ERROR: liblzma.LZMA_BUF_ERROR,
  /** Programming error in caller */
  PROG_ERROR: liblzma.LZMA_PROG_ERROR,
} as const;

/** Extended filter constants including aliases and FILTERS_MAX limit. Superset of {@link filter}. */
export const LZMAFilter = {
  ...filter,
  X86_ALT: liblzma.LZMA_FILTER_X86,
  POWERPC_ALT: liblzma.LZMA_FILTER_POWERPC,
  IA64_ALT: liblzma.LZMA_FILTER_IA64,
  ARM_ALT: liblzma.LZMA_FILTER_ARM,
  ARMTHUMB_ALT: liblzma.LZMA_FILTER_ARMTHUMB,
  FILTERS_MAX: liblzma.LZMA_FILTERS_MAX,
} as const;

// Legacy individual exports for backward compatibility
// Prefer LZMAAction, LZMAStatus, and LZMAFilter objects instead.

/** Action: continue encoding/decoding */
export const LZMA_RUN = LZMAAction.RUN;
/** Action: flush pending output synchronously */
export const LZMA_SYNC_FLUSH = LZMAAction.SYNC_FLUSH;
/** Action: flush and reset encoder state */
export const LZMA_FULL_FLUSH = LZMAAction.FULL_FLUSH;
/** Action: finish the stream — no more input */
export const LZMA_FINISH = LZMAAction.FINISH;
/** liblzma return code: operation completed successfully */
export const LZMA_OK = LZMAStatus.OK;
/** liblzma return code: end of stream was reached */
export const LZMA_STREAM_END = LZMAStatus.STREAM_END;
/** liblzma return code: input stream has no integrity check */
export const LZMA_NO_CHECK = LZMAStatus.NO_CHECK;
/** liblzma return code: cannot verify the integrity check type */
export const LZMA_UNSUPPORTED_CHECK = LZMAStatus.UNSUPPORTED_CHECK;
/** liblzma return code: integrity check type is now available */
export const LZMA_GET_CHECK = LZMAStatus.GET_CHECK;
/** liblzma return code: cannot allocate memory */
export const LZMA_MEM_ERROR = LZMAStatus.MEM_ERROR;
/** liblzma return code: memory usage limit was reached */
export const LZMA_MEMLIMIT_ERROR = LZMAStatus.MEMLIMIT_ERROR;
/** liblzma return code: file format not recognized */
export const LZMA_FORMAT_ERROR = LZMAStatus.FORMAT_ERROR;
/** liblzma return code: invalid or unsupported options */
export const LZMA_OPTIONS_ERROR = LZMAStatus.OPTIONS_ERROR;
/** liblzma return code: data is corrupt */
export const LZMA_DATA_ERROR = LZMAStatus.DATA_ERROR;
/** liblzma return code: no progress is possible */
export const LZMA_BUF_ERROR = LZMAStatus.BUF_ERROR;
/** liblzma return code: programming error in caller */
export const LZMA_PROG_ERROR = LZMAStatus.PROG_ERROR;
/** BCJ filter for x86 architecture */
export const LZMA_FILTER_X86 = LZMAFilter.X86_ALT;
/** BCJ filter for PowerPC architecture */
export const LZMA_FILTER_POWERPC = LZMAFilter.POWERPC_ALT;
/** BCJ filter for IA-64 architecture */
export const LZMA_FILTER_IA64 = LZMAFilter.IA64_ALT;
/** BCJ filter for ARM architecture */
export const LZMA_FILTER_ARM = LZMAFilter.ARM_ALT;
/** BCJ filter for ARM-Thumb architecture */
export const LZMA_FILTER_ARMTHUMB = LZMAFilter.ARMTHUMB_ALT;
/** Maximum number of filters in a chain */
export const LZMA_FILTERS_MAX = LZMAFilter.FILTERS_MAX;
/* v8 ignore next */

// Re-export types for public API
export type {
  LZMAOptions,
  CompressionCallback,
  LZMAActionType,
  LZMAStatusType,
  CheckType,
  PresetType,
  FilterType,
  ModeType,
  ProgressInfo,
};
export type { NativeLZMA, NativeLZMACallback, StreamOptions } from './types.js';

/**
 * Abstract base class for XZ compression/decompression streams.
 * Extends Node.js Transform stream with LZMA2 encoding/decoding.
 *
 * @example
 * ```ts
 * // Use Xz or Unxz classes instead of XzStream directly
 * const compressor = new Xz({ preset: 6 });
 * readStream.pipe(compressor).pipe(writeStream);
 * ```
 *
 * Emits `progress` event after each chunk with `{bytesRead, bytesWritten}` info.
 */

/**
 * Internal resolved options for XzStream instances.
 *
 * All fields are required (defaults applied in constructor) EXCEPT memlimit,
 * which is genuinely optional: validated by validateMemlimit() at the XzStream
 * constructor for decode streams; passed through to both the native N-API decoder
 * and the WASM Buffer API. xzAsync is compression-only and ignores this field.
 */
interface ResolvedLZMAOptions {
  check: number;
  preset: number;
  filters: number[];
  mode: number;
  threads: number;
  chunkSize: number;
  flushFlag: number;
  /** Optional memlimit. Validated at the public XzStream constructor; passed through to the decoder backend (native or WASM). */
  memlimit?: number | bigint;
}

interface ProcessChunkState {
  availInBefore: number | undefined;
  availOutBefore: number;
  inOff: number;
}

// XzStream implements the chunk hook. Its public declaration inherits the
// protected signature while source callers can use the implementation directly.
declare class XzTransform extends Transform {
  protected _processChunk(
    chunk: Buffer | null,
    flushFlag: number,
    callback?: (error?: Error) => void
  ): Buffer | undefined;

  /** Listen for progress updates emitted when data is written to output. */
  on(event: 'progress', listener: (info: ProgressInfo) => void): this;
  on(event: string | symbol, listener: (...args: unknown[]) => void): this;
}

// Retain the published property types for subclasses that define these counters.
interface XzTransform {
  /** Total bytes read from input so far. */
  readonly bytesRead: number;
  /** Total bytes written to output so far. */
  readonly bytesWritten: number;
}

export abstract class XzStream extends (Transform as typeof XzTransform) {
  /** @internal */
  protected _opts: ResolvedLZMAOptions;
  /** @internal */
  protected _chunkSize: number;
  /** @internal */
  protected _flushFlag: number;
  /** @internal */
  protected lzma: NativeLZMA;
  /** @internal */
  protected _closed: boolean;
  /** @internal */
  protected _hadError: boolean;
  /** @internal */
  protected _offset: number;
  /** @internal */
  protected _buffer: Buffer;
  /** @internal */
  private readonly _isDecoder: boolean;
  /** @internal */
  private _decoderFinished = false;

  /** Total bytes read from input. @internal */
  protected _bytesRead: number;
  /** Total bytes written to output. @internal */
  protected _bytesWritten: number;

  // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Constructor needs complex validation for LZMA options
  constructor(streamMode: number, opts: LZMAOptions = {}, options?: TransformOptions) {
    super(options);

    let clonedFilters: number[];
    if (opts.filters) {
      if (!Array.isArray(opts.filters)) {
        throw new Error('Filters need to be in an array!');
      }
      try {
        clonedFilters = [...opts.filters];
        /* v8 ignore start */
      } catch {
        throw new Error('Filters need to be in an array!');
      }
      /* v8 ignore stop */
    } else {
      clonedFilters = [filter.LZMA2];
    }

    // Validate memlimit early for decoder streams so callers get LZMAOptionsError
    // (not a raw RangeError) before any native object is allocated.
    // Encoder streams pass memlimit through but it has no effect on the C side.
    if (streamMode === liblzma.STREAM_DECODE && opts.memlimit !== undefined) {
      validateMemlimit(opts.memlimit);
    }

    this._opts = {
      check: opts.check ?? check.NONE,
      preset: opts.preset ?? preset.DEFAULT,
      filters: clonedFilters,
      mode: opts.mode ?? mode.NORMAL,
      threads: opts.threads ?? 1,
      chunkSize: opts.chunkSize ?? liblzma.BUFSIZ,
      flushFlag: opts.flushFlag ?? liblzma.LZMA_RUN,
      // memlimit is passed through to the native binding for STREAM_DECODE.
      // Validated above for decode streams. Ignored for encode streams.
      memlimit: opts.memlimit,
    };

    this._chunkSize = this._opts.chunkSize;
    this._flushFlag = this._opts.flushFlag;

    assert.ok(Array.isArray(this._opts.filters), 'Filters need to be in an array!');

    // Add default filter LZMA2 if none provided
    /* v8 ignore start */
    if (this._opts.filters.indexOf(filter.LZMA2) === -1) {
      this._opts.filters.push(filter.LZMA2);
    }
    /* v8 ignore stop */

    // Ensure LZMA2 is always the last filter (requirement of liblzma)
    const lzma2Index = this._opts.filters.indexOf(filter.LZMA2);
    if (lzma2Index !== -1 && lzma2Index !== this._opts.filters.length - 1) {
      // Remove LZMA2 from its current position and add it to the end
      this._opts.filters.splice(lzma2Index, 1);
      this._opts.filters.push(filter.LZMA2);
    }

    // Multithreading is only available for encoding, so if we are encoding, check
    // opts threads value.
    if (streamMode === liblzma.STREAM_ENCODE) {
      /* If threads are requested but not supported, fallback to single thread */
      /* c8 ignore start */
      if (!liblzma.HAS_THREADS_SUPPORT) {
        this._opts.threads = 1;
      }
      /* c8 ignore stop */

      // By default set to maximum available processors
      if (this._opts.threads === 0) {
        this._opts.threads = maxThreads;
      }
    }

    // Initialize engine
    this.lzma = new liblzma.LZMA(streamMode, this._opts);
    this._isDecoder = streamMode === liblzma.STREAM_DECODE;
    this._closed = false;
    this._hadError = false;
    this._offset = 0;
    this._buffer = Buffer.alloc(this._chunkSize);
    this._bytesRead = 0;
    this._bytesWritten = 0;
    if (this._isDecoder) {
      // Node installs an optional destroy hook on the instance. Its cleanup
      // does not own the native decoder, even when it delays its callback.
      const destroy = this._destroy;
      this._destroy = (error, callback) => {
        this._closeNative();
        destroy.call(this, error, callback);
      };
    }
    /* v8 ignore next */

    // F-007: Let errors propagate naturally (removed defensive listener anti-pattern)
    (this as Transform).on('onerror', (errno: number) => {
      this._hadError = true;
      const error = this._createLZMAError(errno);
      this.emit('error', error);
    });
    /* v8 ignore next */

    this.once('end', () => {
      if (this._isDecoder) this._closeNative();
      else this.close();
    });
  }

  /** @internal */
  private _createLZMAError(errno: number): Error & { errno: number; code: number } {
    return createLZMAError(errno) as Error & { errno: number; code: number };
  }

  // Keep the emission marker separate from the public TypeDoc description.
  /** Total bytes read from input so far. */
  /* @internal */
  override get bytesRead(): XzTransform['bytesRead'] {
    return this._bytesRead;
  }

  /** Total bytes written to output so far. */
  /* @internal */
  override get bytesWritten(): XzTransform['bytesWritten'] {
    return this._bytesWritten;
  }

  /**
   * Emit a progress event with current bytesRead and bytesWritten
   * @internal
   */
  protected _emitProgress(): void {
    const info: ProgressInfo = {
      bytesRead: this._bytesRead,
      bytesWritten: this._bytesWritten,
    };
    this.emit('progress', info);
  }

  /** @internal */
  private _reallocateBuffer(): void {
    this._offset = 0;
    this._buffer = Buffer.alloc(this._chunkSize);
  }

  /** Flush the stream with the default sync flush action. */
  flush(callback?: () => void): void;
  /** Flush the stream with the specified liblzma action. */
  flush(kind: number, callback?: () => void): void;
  flush(kindOrCallback?: number | (() => void), callback?: () => void): void {
    // F-009: Access internal _writableState with type safety (no public API equivalent for .ended)
    const ws = (this as unknown as { _writableState: WritableState })._writableState;

    let kind: number;
    let cb: (() => void) | undefined;
    /* v8 ignore next */

    if (
      typeof kindOrCallback === 'function' ||
      (typeof kindOrCallback === 'undefined' && !callback)
    ) {
      cb = kindOrCallback as () => void;
      kind = liblzma.LZMA_SYNC_FLUSH;
    } else {
      kind = kindOrCallback as number;
      cb = callback;
    }

    if (ws.ended) {
      if (cb) {
        process.nextTick(cb);
      }
    } else if (ws.ending) {
      if (cb) {
        this.once('end', cb);
      }
    } else if (ws.needDrain) {
      this.once('drain', () => {
        this.flush(cb);
      });
    } else {
      this._flushFlag = kind;
      this.write(Buffer.alloc(0), 'utf8', cb);
    }
  }

  /** Close the stream. */
  close(callback?: () => void): void {
    if (callback) {
      process.nextTick(callback);
    }

    if (this._isDecoder) {
      this.destroy();
      return;
    }

    // We will trigger this case with #xz and #unxz
    if (this._closed) {
      return;
    }
    /* v8 ignore next */

    this._closeNative();
    /* v8 ignore next */

    process.nextTick(() => {
      this.emit('close');
    });
  }

  /** @internal */
  private _closeNative(): void {
    if (this._closed) return;
    this._closed = true;
    this.lzma.close();
  }
  /* v8 ignore next */

  override _transform(
    chunk: Buffer | null,
    _encoding: string,
    callback: (error?: Error) => void
  ): void {
    // F-009: Access internal _writableState with type safety (no public API equivalent for .ended)
    const ws = (this as unknown as { _writableState: WritableState })._writableState;
    const ending = ws.ending || ws.ended;
    const last = ending && (!chunk || ws.length === chunk.length);

    if (chunk !== null && !(chunk instanceof Buffer)) {
      callback(new Error('invalid input'));
      return;
    }
    if (this._closed) {
      callback(new Error('lzma binding closed'));
      return;
    }

    // Track bytes read from input
    if (chunk) {
      this._bytesRead += chunk.length;
    }
    /* v8 ignore next */

    let flushFlag: number;
    if (last) {
      flushFlag = liblzma.LZMA_FINISH;
    } else {
      flushFlag = this._flushFlag;
      // once we've flushed the last of the queue, stop flushing and
      // go back to the normal behavior.
      if (chunk && chunk.length >= ws.length) {
        this._flushFlag = this._opts.flushFlag;
      }
    }
    /* v8 ignore next */

    this._processChunk(chunk, flushFlag, callback);
  }

  override _flush(callback: () => void): void;
  override _flush(callback: (error?: Error) => void): void {
    if (this._decoderFinished) {
      callback();
      return;
    }
    /* v8 ignore start - Defensive check for double close scenario */
    if (this._closed) {
      process.nextTick(() =>
        callback(this._isDecoder ? new Error('lzma binding closed') : undefined)
      );
      return;
    }
    /* v8 ignore stop */
    this._transform(Buffer.alloc(0), 'utf8', callback);
  }

  /** @internal */
  public override _processChunk(
    chunk: Buffer | null,
    flushFlag: number,
    cb?: (error?: Error) => void
  ): Buffer | undefined {
    /* v8 ignore start */
    return typeof cb === 'function'
      ? this._processChunkAsync(chunk, flushFlag, cb)
      : this._processChunkSync(chunk, flushFlag);
    /* v8 ignore stop */
  }

  /** @internal */
  private _consumeProcessOutput(
    state: ProcessChunkState,
    availOutAfter: number,
    onOutput: (out: Buffer, used: number) => void
  ): void {
    const used = state.availOutBefore - availOutAfter;
    assert.ok(used >= 0, `More bytes after than before! Delta = ${used}`);

    if (used > 0) {
      const out = this._buffer.subarray(this._offset, this._offset + used);
      this._offset += used;
      onOutput(out, used);
    }

    /* v8 ignore start */
    // exhausted the output buffer, or used all the input create a new one.
    if (availOutAfter === 0 || this._offset >= this._chunkSize) {
      this._reallocateBuffer();
    }
    state.availOutBefore = this._chunkSize - this._offset;
    /* v8 ignore stop */
  }

  /** @internal */
  private _advanceProcessInput(state: ProcessChunkState, availInAfter: number): void {
    /* v8 ignore next */
    state.inOff += (state.availInBefore ?? 0) - availInAfter;
    state.availInBefore = availInAfter;
  }

  /** @internal */
  private _processChunkSync(chunk: Buffer | null, flushFlag: number): Buffer | undefined {
    // Sanity checks
    assert.ok(!this._closed, 'Stream closed!');

    const state: ProcessChunkState = {
      availInBefore: chunk?.length,
      availOutBefore: this._chunkSize - this._offset,
      inOff: 0,
    };

    // Doing it synchronously
    const buffers: Buffer[] = [];
    const finishingDecoder = this._isDecoder && flushFlag === liblzma.LZMA_FINISH;
    let nread = 0;
    let error: Error | null = null;
    /* v8 ignore next */

    const callback = (errno: number, availInAfter: number, availOutAfter: number): boolean => {
      /* v8 ignore start */
      if (this._hadError) {
        return false;
      }

      // if LZMA engine returned something else, we are running into trouble!
      if (errno !== liblzma.LZMA_OK && errno !== liblzma.LZMA_STREAM_END) {
        this.emit('onerror', errno);
        return false;
      }
      /* v8 ignore stop */

      this._consumeProcessOutput(state, availOutAfter, (out, used) => {
        buffers.push(out);
        nread += used;
      });

      /* v8 ignore start */
      if (finishingDecoder ? errno === liblzma.LZMA_OK : availOutAfter === 0 || availInAfter > 0) {
        this._advanceProcessInput(state, availInAfter);
        return true;
      }

      /* v8 ignore stop */
      return false;
    };

    /* v8 ignore start */
    (this as Transform).on('error', (e: Error) => {
      error = e;
    });
    /* v8 ignore stop */

    /* v8 ignore next - processing loop entry */
    while (true) {
      const [status, availInAfter, availOutAfter] = this.lzma.codeSync(
        flushFlag,
        chunk,
        state.inOff,
        state.availInBefore,
        this._buffer,
        this._offset
      );
      /* v8 ignore start */
      if (this._hadError || !callback(status, availInAfter, availOutAfter)) {
        break;
      }
      /* v8 ignore stop */
    }

    // F-012: Use try-finally to ensure close() runs even on error
    try {
      /* v8 ignore start */
      if (this._hadError) {
        throw error ?? new Error('Unknown LZMA error');
      }
      /* v8 ignore stop */

      const buf = Buffer.concat(buffers, nread);
      return buf;
    } finally {
      /* v8 ignore next - cleanup path */
      this.close();
    }
  }

  /** @internal */
  private _processChunkAsync(
    chunk: Buffer | null,
    flushFlag: number,
    cb: (error?: Error) => void
  ): Buffer | undefined {
    // Sanity checks
    assert.ok(!this._closed, 'Stream closed!');

    const state: ProcessChunkState = {
      availInBefore: chunk?.length,
      availOutBefore: this._chunkSize - this._offset,
      inOff: 0,
    };

    const finishingDecoder = this._isDecoder && flushFlag === liblzma.LZMA_FINISH;
    const decoderCancelled = () => this._isDecoder && (this._closed || this.destroyed);
    const cancel = () => cb(new Error('lzma binding closed'));

    // biome-ignore lint/complexity/noExcessiveCognitiveComplexity: Complex but necessary async LZMA callback logic with proper error handling
    const callback = (errno: number, availInAfter: number, availOutAfter: number): boolean => {
      if (decoderCancelled()) {
        cancel();
        return false;
      }
      /* v8 ignore start - error state handling is difficult to test */
      if (this._hadError) {
        return false;
      }
      /* v8 ignore stop */
      /* v8 ignore start - async error path handling */
      if (errno !== liblzma.LZMA_OK && errno !== liblzma.LZMA_STREAM_END) {
        if (this._isDecoder) {
          this._hadError = true;
          // A stream with autoDestroy disabled still owns a terminal decoder.
          this._closeNative();
          cb(this._createLZMAError(errno));
        } else if (!this._closed) {
          this.emit('onerror', errno);
        }
        return false;
      }
      /* v8 ignore stop */
      /* v8 ignore next */

      this._consumeProcessOutput(state, availOutAfter, (out, used) => {
        this._bytesWritten += used;
        this.push(out);
        this._emitProgress();
      });

      if (decoderCancelled()) {
        cancel();
        return false;
      }

      if (finishingDecoder) {
        if (errno === liblzma.LZMA_OK) {
          this._advanceProcessInput(state, availInAfter);
          queueMicrotask(run);
        } else {
          this._decoderFinished = true;
          cb();
        }
        return false;
      }

      if (availOutAfter === 0 || availInAfter > 0) {
        /* v8 ignore start - complex async processing continuation */
        this._advanceProcessInput(state, availInAfter);
        /* v8 ignore stop */
        run();
        return false;
      }

      // Safely call callback to avoid uncaught exceptions
      if (cb && !this._closed) {
        try {
          cb();
        } catch {
          // If callback throws, emit error instead of crashing
          this.emit('onerror', liblzma.LZMA_PROG_ERROR);
        }
      }
      return false;
    };

    const run = () => {
      if (decoderCancelled()) {
        cancel();
        return;
      }
      this.lzma.code(
        flushFlag,
        chunk,
        state.inOff,
        state.availInBefore,
        this._buffer,
        this._offset,
        callback
      );
    };
    // The binding releases its worker's references after the callback returns.
    if (finishingDecoder) queueMicrotask(run);
    else run();
    return;
  }
}

/**
 * XZ compression stream.
 * Compresses data using LZMA2 algorithm.
 *
 * @example
 * ```ts
 * const compressor = new Xz({ preset: 6 });
 * input.pipe(compressor).pipe(output);
 * ```
 */
export class Xz extends XzStream {
  constructor(lzmaOptions?: LZMAOptions, options?: TransformOptions) {
    super(liblzma.STREAM_ENCODE, lzmaOptions, options);
  }
}

/**
 * XZ decompression stream.
 * Decompresses data compressed with XZ/LZMA2.
 *
 * @example
 * ```ts
 * const decompressor = new Unxz();
 * compressedInput.pipe(decompressor).pipe(output);
 * ```
 */
export class Unxz extends XzStream {
  constructor(lzmaOptions?: LZMAOptions, options?: TransformOptions) {
    super(liblzma.STREAM_DECODE, lzmaOptions, options);
  }
}
/* v8 ignore next */

/**
 * Create a new XZ compression stream.
 * @param lzmaOptions - LZMA compression options
 * @param options - Node.js Transform stream options
 * @returns New Xz compression stream
 *
 * @example
 * ```ts
 * const compressor = createXz({ preset: 9 });
 * ```
 */
export function createXz(lzmaOptions?: LZMAOptions, options?: TransformOptions): Xz {
  return new Xz(lzmaOptions, options);
}
/* v8 ignore next */

/**
 * Create a new XZ decompression stream.
 * @param lzmaOptions - LZMA decompression options
 * @param options - Node.js Transform stream options
 * @returns New Unxz decompression stream
 *
 * @example
 * ```ts
 * const decompressor = createUnxz();
 * ```
 */
export function createUnxz(lzmaOptions?: LZMAOptions, options?: TransformOptions): Unxz {
  return new Unxz(lzmaOptions, options);
}
/* v8 ignore next */

/**
 * Check if liblzma was built with threading support.
 * @returns true if multi-threaded compression is available
 */
export function hasThreads(): boolean {
  return liblzma.HAS_THREADS_SUPPORT;
}

/**
 * Check if a buffer contains XZ compressed data by examining magic bytes.
 * @param buffer - Buffer to check (needs at least 6 bytes)
 * @returns true if the buffer starts with XZ magic bytes
 * @example
 * ```ts
 * const compressed = await xzAsync(Buffer.from('Hello'));
 * console.log(isXZ(compressed)); // true
 * console.log(isXZ(Buffer.from('Hello'))); // false
 * ```
 */
export function isXZ(buffer: Buffer): boolean {
  return liblzma.isXZ(buffer);
}

/**
 * Get the runtime version of liblzma as a string.
 * @returns Version string like "5.4.1"
 * @example
 * ```ts
 * console.log(versionString()); // "5.4.1"
 * ```
 */
export function versionString(): string {
  return liblzma.versionString();
}

/**
 * Get the runtime version of liblzma as a number.
 * Format: MAJOR * 10000000 + MINOR * 10000 + PATCH * 10
 * @returns Version number (e.g., 50040010 for 5.4.1)
 * @example
 * ```ts
 * console.log(versionNumber()); // 50040010
 * ```
 */
export function versionNumber(): number {
  return liblzma.versionNumber();
}

/**
 * Get the memory usage estimate for encoding with a given preset.
 * @param presetLevel - Compression preset (0-9, optionally OR'd with preset.EXTREME)
 * @returns Memory usage in bytes, or 4294967295 (UINT32_MAX) if the converted uint32 preset is unsupported
 * @example
 * ```ts
 * console.log(easyEncoderMemusage(6)); // ~104857600 (100 MB)
 * console.log(easyEncoderMemusage(9 | preset.EXTREME)); // ~712507392 (680 MB)
 * ```
 */
export function easyEncoderMemusage(presetLevel: number): number {
  return liblzma.easyEncoderMemusage(presetLevel);
}

/**
 * Get the memory usage estimate for decoding.
 * @returns Memory usage in bytes for decoder initialization
 * @example
 * ```ts
 * console.log(easyDecoderMemusage()); // ~18874368 (18 MB)
 * ```
 */
export function easyDecoderMemusage(): number {
  return liblzma.easyDecoderMemusage();
}

export type { XZFileIndex } from './types.js';

/**
 * Parse the index from a complete XZ file buffer to get metadata.
 * This allows you to know the uncompressed size before decompressing.
 * @param buffer - Complete XZ file buffer
 * @returns Object with file metadata
 * @throws Error if buffer is not a valid XZ stream
 * @example
 * ```ts
 * const compressed = await xzAsync(largeBuffer);
 * const info = parseFileIndex(compressed);
 * console.log(`Uncompressed: ${info.uncompressedSize}, Compressed: ${info.compressedSize}`);
 * console.log(`Ratio: ${(info.compressedSize / info.uncompressedSize * 100).toFixed(1)}%`);
 * ```
 */
export function parseFileIndex(buffer: Buffer): XZFileIndex {
  return liblzma.parseFileIndex(buffer);
}

/* v8 ignore next */

/**
 * Human-readable error messages for LZMA status codes.
 */
export enum LZMAErrorMessage {
  SUCCESS = 'Operation completed successfully',
  STREAM_END = 'End of stream was reached',
  NO_CHECK = 'Input stream has no integrity check',
  UNSUPPORTED_CHECK = 'Cannot calculate the integrity check',
  GET_CHECK = 'Integrity check type is not available',
  MEM_ERROR = 'Cannot allocate memory',
  MEMLIMIT_ERROR = 'Memory usage limit was reached',
  FORMAT_ERROR = 'File format not recognized',
  OPTIONS_ERROR = 'Invalid or unsupported options',
  DATA_ERROR = 'Data is corrupt',
  BUF_ERROR = 'No progress is possible',
  PROG_ERROR = 'Programming error',
}

/**
 * Decompress a buffer asynchronously using callback.
 * @param buffer - Compressed data to decompress
 * @param callback - Callback with error or decompressed data
 *
 * @example
 * ```ts
 * unxz(compressedBuffer, (err, result) => {
 *   if (err) throw err;
 *   console.log(result.toString());
 * });
 * ```
 */
export function unxz(buffer: Buffer | string, callback: CompressionCallback): void;
export function unxz(
  buffer: Buffer | string,
  opts: LZMAOptions,
  callback: CompressionCallback
): void;
export function unxz(
  buffer: Buffer | string,
  optsOrCallback: LZMAOptions | CompressionCallback,
  callback?: CompressionCallback
): void {
  let opts: LZMAOptions;
  let cb: CompressionCallback;
  /* v8 ignore next - simple parameter parsing */
  if (typeof optsOrCallback === 'function') {
    cb = optsOrCallback;
    opts = {};
  } else {
    opts = optsOrCallback;
    cb = callback as CompressionCallback;
  }

  xzBuffer(new Unxz(opts), buffer, cb);
}

/**
 * Decompress a buffer synchronously.
 * Incomplete XZ input can throw {@link LZMABufferError} at the end of input.
 * @param buffer - Compressed data to decompress
 * @param opts - LZMA decompression options
 * @returns Decompressed data buffer
 *
 * @example
 * ```ts
 * const decompressed = unxzSync(compressedBuffer);
 * ```
 */
export function unxzSync(buffer: Buffer | string, opts?: LZMAOptions): Buffer {
  return xzBufferSync(new Unxz(opts), buffer);
}

/**
 * Compress a buffer asynchronously using callback.
 * @param buffer - Data to compress
 * @param callback - Callback with error or compressed data
 *
 * @example
 * ```ts
 * xz(data, { preset: 6 }, (err, result) => {
 *   if (err) throw err;
 *   fs.writeFileSync('data.xz', result);
 * });
 * ```
 */
export function xz(buffer: Buffer | string, callback: CompressionCallback): void;
export function xz(buffer: Buffer | string, opts: LZMAOptions, callback: CompressionCallback): void;
export function xz(
  buffer: Buffer | string,
  optsOrCallback: LZMAOptions | CompressionCallback,
  callback?: CompressionCallback
): void {
  let opts: LZMAOptions;
  let cb: CompressionCallback;
  /* v8 ignore next - simple parameter parsing */
  if (typeof optsOrCallback === 'function') {
    cb = optsOrCallback;
    opts = {};
  } else {
    opts = optsOrCallback;
    cb = callback as CompressionCallback;
  }

  xzBuffer(new Xz(opts), buffer, cb);
}

/**
 * Compress a buffer synchronously.
 * @param buffer - Data to compress
 * @param opts - LZMA compression options
 * @returns Compressed data buffer
 *
 * @example
 * ```ts
 * const compressed = xzSync(data, { preset: 9 });
 * ```
 */
export function xzSync(buffer: Buffer | string, opts?: LZMAOptions): Buffer {
  return xzBufferSync(new Xz(opts), buffer);
}

/**
 * Compress a buffer asynchronously using Promise.
 * @param buffer - Data to compress
 * @param opts - LZMA compression options
 * @returns Promise resolving to compressed data buffer
 *
 * @example
 * ```ts
 * const compressed = await xzAsync(data, { preset: 6 });
 * ```
 */
export function xzAsync(buffer: Buffer | string, opts?: LZMAOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    xz(buffer, opts || {}, (error, result) => {
      /* v8 ignore start - error handling is tested in callback-based tests */
      if (error) {
        reject(error);
        /* v8 ignore stop */
      } else {
        resolve(result as Buffer);
      }
    });
  });
}

/**
 * Decompress a buffer asynchronously using Promise.
 * @param buffer - Compressed data to decompress
 * @param opts - LZMA decompression options
 * @returns Promise resolving to decompressed data buffer
 *
 * @example
 * ```ts
 * const decompressed = await unxzAsync(compressedBuffer);
 * console.log(decompressed.toString());
 * ```
 */
export function unxzAsync(buffer: Buffer | string, opts?: LZMAOptions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    unxz(buffer, opts || {}, (error, result) => {
      /* v8 ignore start - error handling is tested in callback-based tests */
      if (error) {
        reject(error);
        /* v8 ignore stop */
      } else {
        resolve(result as Buffer);
      }
    });
  });
}

function xzBuffer(engine: XzStream, buffer: Buffer | string, callback: CompressionCallback): void {
  const buffers: Buffer[] = [];
  let nread = 0;

  const flow = (): void => {
    let chunk: Buffer | null;
    // biome-ignore lint/suspicious/noAssignInExpressions: necessary for while loop pattern
    while ((chunk = engine.read()) !== null) {
      buffers.push(chunk);
      nread += chunk.length;
    }
    engine.once('readable', flow);
  };

  const onEnd = (): void => {
    const buf = Buffer.concat(buffers, nread);
    callback(null, buf);
    engine.close();
  };

  /* v8 ignore start - error callback path */
  const onError = (err: Error): void => {
    engine.removeListener('end', onEnd);
    engine.removeListener('readable', flow);
    callback(err);
  };
  /* v8 ignore stop */

  (engine as Transform).on('error', onError);
  engine.on('end', onEnd);
  engine.end(buffer);
  flow();
}

function xzBufferSync(engine: XzStream, buffer: Buffer | string): Buffer {
  let buf: Buffer;

  if (typeof buffer === 'string') {
    buf = Buffer.from(buffer);
  } else if (buffer instanceof Buffer) {
    buf = buffer;
  } else {
    throw new TypeError('Not a string or buffer');
  }

  return engine._processChunk(buf, liblzma.LZMA_FINISH) as Buffer;
}

// File-based compression/decompression helpers
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';

/**
 * Compress a file using XZ compression
 * @param inputPath Path to input file
 * @param outputPath Path to output compressed file
 * @param opts LZMA compression options
 * @returns Promise that resolves when compression is complete
 */
export async function xzFile(
  inputPath: string,
  outputPath: string,
  opts?: LZMAOptions
): Promise<void> {
  const input = createReadStream(inputPath);
  const output = createWriteStream(outputPath);
  const compressor = createXz(opts);

  await pipeline(input, compressor, output);
}

/**
 * Decompress an XZ compressed file
 * The output file can contain decoded bytes if decompression fails.
 * @param inputPath Path to compressed input file
 * @param outputPath Path to output decompressed file
 * @param opts LZMA decompression options
 * @returns Promise that resolves when decompression is complete
 */
export async function unxzFile(
  inputPath: string,
  outputPath: string,
  opts?: LZMAOptions
): Promise<void> {
  const input = createReadStream(inputPath);
  const output = createWriteStream(outputPath);
  const decompressor = createUnxz(opts);

  await pipeline(input, decompressor, output);
}
