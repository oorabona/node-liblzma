/**
 * TypeScript bindings for the Emscripten-compiled liblzma WASM module.
 *
 * Provides typed wrappers around the raw C functions exported by liblzma.wasm,
 * with proper memory management and error handling.
 */

import {
  createLZMAError,
  LZMA_OPTIONS_ERROR,
  LZMABufferError,
  LZMAError,
  LZMAOptionsError,
} from '../errors.js';
import { copyFromWasm, copyToWasm, WasmLzmaStream, wasmAlloc, wasmFree } from './memory.js';
import {
  LZMA_CHECK_CRC64,
  LZMA_CONCATENATED,
  LZMA_DATA_ERROR,
  LZMA_FINISH,
  LZMA_OK,
  LZMA_RUN,
  LZMA_STREAM_END,
  type LZMAModule,
} from './types.js';

// Default output buffer size for streaming operations (256KB)
const DEFAULT_OUT_BUF_SIZE = 256 * 1024;
// Maximum memory limit for decoder (256MB, matching WASM max)
const DEFAULT_MEMLIMIT = BigInt(256 * 1024 * 1024);

/** Singleton module instance (lazy-initialized) */
let moduleInstance: LZMAModule | null = null;
let modulePromise: Promise<LZMAModule> | null = null;

/**
 * Dynamically import a Node/Deno built-in without exposing the specifier to
 * browser bundlers' static analysis. Only ever reached after a Node/Deno
 * runtime check (see {@link readLocalWasmBinary}), so a browser bundle never
 * executes it; the variable specifier plus the ignore comments stop
 * Vite/webpack from trying to resolve `node:*` at build time.
 */
function importNodeBuiltin<T>(specifier: string): Promise<T> {
  return import(/* @vite-ignore */ /* webpackIgnore: true */ specifier) as Promise<T>;
}

/**
 * Read the sibling `liblzma.wasm` from disk on Node and Deno.
 *
 * The WASM glue is built for `web,worker`, so its default loader resolves the
 * binary via `import.meta.url` and fetches it — which fails on `file://` URLs
 * under Node and Deno. On those runtimes we read the file ourselves so it can be
 * handed to Emscripten as `wasmBinary`. Returns null in browser/worker runtimes,
 * where Emscripten's built-in fetch loader is used instead.
 */
async function readLocalWasmBinary(): Promise<Uint8Array | null> {
  const g = globalThis as { Deno?: unknown; process?: { versions?: { node?: string } } };
  const hasDeno = typeof g.Deno !== 'undefined';
  /* v8 ignore start - under Node vitest only the Node arm runs; the Deno arm is covered by the CI runtime smoke and the browser arm (return null) needs a browser env */
  const hasNode = !!g.process?.versions?.node;
  if (!hasNode && !hasDeno) {
    return null;
  }
  /* v8 ignore stop */
  const { readFile } =
    await importNodeBuiltin<typeof import('node:fs/promises')>('node:fs/promises');
  const { fileURLToPath } = await importNodeBuiltin<typeof import('node:url')>('node:url');
  const wasmPath = fileURLToPath(new URL('./liblzma.wasm', import.meta.url));
  const buf = await readFile(wasmPath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

/**
 * Default module loader: imports the Emscripten glue and, on Node/Deno, supplies
 * the `.wasm` binary so `node-liblzma/wasm` works with zero configuration.
 * Browsers fall through to Emscripten's built-in fetch loader.
 */
async function loadDefaultModule(): Promise<LZMAModule> {
  const { default: createLZMA } = await import('./liblzma.js');
  const wasmBinary = await readLocalWasmBinary();
  /* v8 ignore start - browser fetch path (wasmBinary === null) only reachable in a browser env */
  if (!wasmBinary) {
    return createLZMA();
  }
  /* v8 ignore stop */
  return createLZMA({ wasmBinary });
}

/**
 * Initialize the WASM module. Must be called before any operation.
 *
 * The module is loaded once and cached. Subsequent calls return the same
 * instance. On Node and Deno the sibling `liblzma.wasm` is loaded automatically
 * (zero config); pass a custom loader only for inline/bundled scenarios or to
 * fetch the binary from a custom location.
 *
 * @param loader - Optional custom module loader (for inline/bundled WASM)
 * @returns The initialized Emscripten module
 */
export async function initModule(loader?: () => Promise<LZMAModule>): Promise<LZMAModule> {
  if (moduleInstance) {
    return moduleInstance;
  }
  if (modulePromise) {
    return modulePromise;
  }

  modulePromise = (async () => {
    moduleInstance = loader ? await loader() : await loadDefaultModule();
    return moduleInstance;
  })();

  try {
    return await modulePromise;
    /* v8 ignore start - requires WASM binary to be missing or corrupt */
  } catch (err) {
    modulePromise = null;
    throw new LZMAError(
      `Failed to load WASM module: ${err instanceof Error ? err.message : String(err)}`,
      -1
    );
  }
  /* v8 ignore stop */
}

/**
 * Get the initialized module, throwing if not yet loaded.
 */
export function getModule(): LZMAModule {
  if (!moduleInstance) {
    throw new LZMAError('WASM module not initialized. Call initModule() first.', -1);
  }
  return moduleInstance;
}

/**
 * Reset module state (for testing purposes).
 */
export function resetModule(): void {
  moduleInstance = null;
  modulePromise = null;
}

// --- Encoding ---

/**
 * Initialize an easy encoder on the given lzma_stream.
 *
 * @param stream - Allocated WasmLzmaStream
 * @param preset - Compression preset (0-9, optionally OR'd with EXTREME flag)
 * @param check - Integrity check type (default: CRC64)
 * @throws LZMAError on initialization failure
 */
export function encoderInit(
  stream: WasmLzmaStream,
  preset: number,
  check = LZMA_CHECK_CRC64
): void {
  const module = getModule();
  const ret = module._lzma_easy_encoder(stream.ptr, preset, check);
  /* v8 ignore start - requires C-level encoder init failure */
  if (ret !== LZMA_OK) {
    throw createLZMAError(ret);
  }
  /* v8 ignore stop */
}

/**
 * Initialize a stream decoder on the given lzma_stream.
 *
 * @param stream - Allocated WasmLzmaStream
 * @param memlimit - Memory limit in bytes (default: 256MB)
 * @param concatenated - Decode every stream of a file instead of only the first
 *   (default: false). The end of the file is then reported only after LZMA_FINISH.
 * @throws LZMAOptionsError if memlimit is invalid
 * @throws LZMAError on initialization failure
 */
export function decoderInit(
  stream: WasmLzmaStream,
  memlimit: number | bigint = DEFAULT_MEMLIMIT,
  concatenated = false
): void {
  validateMemlimit(memlimit);
  const module = getModule();
  const limit = typeof memlimit === 'number' ? BigInt(memlimit) : memlimit;
  const flags = concatenated ? LZMA_CONCATENATED : 0;
  const ret = module._lzma_stream_decoder(stream.ptr, limit, flags);
  /* v8 ignore start - requires C-level decoder init failure */
  if (ret !== LZMA_OK) {
    throw createLZMAError(ret);
  }
  /* v8 ignore stop */
}

/**
 * Initialize an auto decoder (detects format) on the given lzma_stream.
 *
 * @param stream - Allocated WasmLzmaStream
 * @param memlimit - Memory limit in bytes (default: 256MB)
 * @throws LZMAOptionsError if memlimit is invalid
 * @throws LZMAError on initialization failure
 */
export function autoDecoderInit(
  stream: WasmLzmaStream,
  memlimit: number | bigint = DEFAULT_MEMLIMIT
): void {
  validateMemlimit(memlimit);
  const module = getModule();
  const limit = typeof memlimit === 'number' ? BigInt(memlimit) : memlimit;
  const ret = module._lzma_auto_decoder(stream.ptr, limit, 0);
  /* v8 ignore start - requires C-level auto decoder init failure */
  if (ret !== LZMA_OK) {
    throw createLZMAError(ret);
  }
  /* v8 ignore stop */
}

/**
 * Run lzma_code on a stream (one step of encoding/decoding).
 *
 * @param stream - Active WasmLzmaStream
 * @param action - LZMA_RUN, LZMA_FINISH, etc.
 * @returns The lzma return code (LZMA_OK, LZMA_STREAM_END, or error)
 */
export function code(stream: WasmLzmaStream, action: number): number {
  const module = getModule();
  return module._lzma_code(stream.ptr, action);
}

/**
 * Finalize a stream and free its internal resources.
 */
export function end(stream: WasmLzmaStream): void {
  const module = getModule();
  module._lzma_end(stream.ptr);
}

/**
 * Get the memory usage of a stream (in bytes).
 */
export function memusage(stream: WasmLzmaStream): number {
  const module = getModule();
  return Number(module._lzma_memusage(stream.ptr));
}

// --- Buffer API (one-shot) ---

/**
 * Compress a buffer using lzma_easy_buffer_encode.
 *
 * @param input - Data to compress
 * @param preset - Compression preset (0-9)
 * @param check - Integrity check type (default: CRC64)
 * @returns Compressed data
 * @throws LZMAError on compression failure
 */
export function easyBufferEncode(
  input: Uint8Array,
  preset: number,
  check = LZMA_CHECK_CRC64
): Uint8Array {
  const module = getModule();

  // Worst case is incompressible data: LZMA2 stores it in chunks of at most
  // 64 KiB, each with a 3-byte header. The 1024 bytes are more than the rest of
  // the container can take (stream and block headers, check, index, footer).
  const outSize = input.byteLength + 3 * Math.ceil(input.byteLength / 65536) + 1024;
  let inPtr = 0;
  let outPtr = 0;
  let outPosPtr = 0;

  try {
    inPtr = copyToWasm(module, input);
    outPtr = wasmAlloc(module, outSize);
    outPosPtr = wasmAlloc(module, 4);

    // outPos starts at 0
    module.setValue(outPosPtr, 0, 'i32');

    const ret = module._lzma_easy_buffer_encode(
      preset,
      check,
      0, // allocator (NULL = default)
      inPtr,
      input.byteLength,
      outPtr,
      outPosPtr,
      outSize
    );

    /* v8 ignore start - requires C-level buffer encode failure */
    if (ret !== LZMA_OK) {
      throw createLZMAError(ret);
    }
    /* v8 ignore stop */

    const outPos = module.getValue(outPosPtr, 'i32');
    return copyFromWasm(module, outPtr, outPos);
  } finally {
    wasmFree(module, inPtr);
    wasmFree(module, outPtr);
    wasmFree(module, outPosPtr);
  }
}

/**
 * Validate a memlimit value before coercion to BigInt.
 *
 * BigInt() throws a native RangeError for NaN, Infinity, and non-integer
 * numbers (e.g. 1.5). Negative integers produce a huge unsigned value when
 * interpreted by the C ABI (uint64_t wrap-around). Numbers above
 * Number.MAX_SAFE_INTEGER (2^53 - 1) lose precision on coercion to BigInt.
 * All these cases are rejected here with LZMAOptionsError so callers always
 * get an LZMAError subclass.
 *
 * @throws LZMAOptionsError if the value is invalid
 */
export function validateMemlimit(memlimit: number | bigint): void {
  if (typeof memlimit === 'bigint') {
    if (memlimit < 0n) {
      throw new LZMAOptionsError(LZMA_OPTIONS_ERROR, 'memlimit must be a non-negative value');
    }
    if (memlimit > 18446744073709551615n) {
      throw new LZMAOptionsError(
        LZMA_OPTIONS_ERROR,
        'memlimit bigint exceeds UINT64_MAX (2^64 - 1); use a smaller value (UINT64_MAX = no limit on native; WASM buffer APIs default to 256 MiB when omitted)'
      );
    }
    return;
  }
  if (!Number.isFinite(memlimit)) {
    throw new LZMAOptionsError(
      LZMA_OPTIONS_ERROR,
      'memlimit must be a finite number (NaN and Infinity are not allowed)'
    );
  }
  if (!Number.isInteger(memlimit)) {
    throw new LZMAOptionsError(
      LZMA_OPTIONS_ERROR,
      'memlimit must be an integer (fractional values are not allowed)'
    );
  }
  if (memlimit < 0) {
    throw new LZMAOptionsError(LZMA_OPTIONS_ERROR, 'memlimit must be a non-negative value');
  }
  if (memlimit > Number.MAX_SAFE_INTEGER) {
    throw new LZMAOptionsError(
      LZMA_OPTIONS_ERROR,
      'memlimit number exceeds MAX_SAFE_INTEGER (use bigint for values >= 2^53)'
    );
  }
}

/**
 * Decompress a complete XZ buffer, which may contain several streams.
 *
 * The output is collected in chunks, because its size cannot be derived from
 * the input size.
 *
 * @param input - XZ compressed data
 * @param memlimit - Memory limit in bytes (default: 256MB)
 * @returns Decompressed data
 * @throws LZMADataError if the input is truncated, or corrupt after its signature
 * @throws LZMAError if liblzma rejects the input for another reason, such as
 *   LZMAFormatError for an unknown signature or LZMAMemoryLimitError
 * @throws Error if the input does not fit in the WASM heap
 */
export function streamBufferDecode(
  input: Uint8Array,
  memlimit: number | bigint = DEFAULT_MEMLIMIT
): Uint8Array {
  const stream = new WasmLzmaStream(getModule());
  try {
    decoderInit(stream, memlimit, true);
  } catch (err) {
    stream.free();
    throw err;
  }

  try {
    return processStream(stream, input);
  } catch (err) {
    // The whole input was supplied, so a decoder that cannot progress was
    // given a truncated stream.
    if (err instanceof LZMABufferError) {
      throw createLZMAError(LZMA_DATA_ERROR);
    }
    throw err;
  }
}

// --- Streaming helpers ---

/**
 * Process a full input buffer through an initialized encoder/decoder stream,
 * collecting all output chunks. The stream is ended and freed in every case.
 *
 * unxzAsync uses it, through streamBufferDecode, to decode within a single call.
 *
 * @param stream - Initialized WasmLzmaStream (encoder or decoder)
 * @param input - Input data
 * @returns Concatenated output
 * @throws LZMAError on processing failure
 */
export function processStream(stream: WasmLzmaStream, input: Uint8Array): Uint8Array {
  const module = getModule();

  const outBufSize = DEFAULT_OUT_BUF_SIZE;
  let inPtr = 0;
  let outPtr = 0;

  try {
    inPtr = copyToWasm(module, input);
    outPtr = wasmAlloc(module, outBufSize);
    stream.setInput(inPtr, input.byteLength);

    const chunks: Uint8Array[] = [];
    let action = LZMA_RUN;

    while (true) {
      // Once all input consumed, switch to FINISH
      if (stream.availIn === 0) {
        action = LZMA_FINISH;
      }

      stream.setOutput(outPtr, outBufSize);
      const ret = code(stream, action);

      // Collect output produced
      const produced = outBufSize - stream.availOut;
      if (produced > 0) {
        chunks.push(copyFromWasm(module, outPtr, produced));
      }

      if (ret === LZMA_STREAM_END) {
        break;
      }

      if (ret !== LZMA_OK) {
        throw createLZMAError(ret);
      }
    }

    // Concatenate all output chunks
    const totalSize = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    const result = new Uint8Array(totalSize);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  } finally {
    wasmFree(module, inPtr);
    wasmFree(module, outPtr);
    end(stream);
    stream.free();
  }
}

// --- Utility bindings ---

/**
 * Get the liblzma version string (e.g. "5.6.3").
 */
export function versionString(): string {
  const module = getModule();
  const ptr = module._lzma_version_string();
  // Read null-terminated C string from WASM memory
  const bytes = module.HEAPU8;
  let end = ptr;
  while (bytes[end] !== 0) end++;
  const decoder = new TextDecoder();
  return decoder.decode(bytes.subarray(ptr, end));
}

/**
 * Check if a given integrity check type is supported.
 */
export function checkIsSupported(check: number): boolean {
  const module = getModule();
  return module._lzma_check_is_supported(check) !== 0;
}
