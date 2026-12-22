/**
 * Web Streams API for WASM XZ compression/decompression.
 *
 * Returns standard Web TransformStream instances (not Node.js streams).
 * Use `.pipeThrough()` instead of `.pipe()`.
 */

import type { Transformer } from 'node:stream/web';
import { createLZMAError } from '../errors.js';
import type { LZMAOptions } from '../types.js';
import { code, decoderInit, encoderInit, end, getModule } from './bindings.js';
import { copyFromWasm, copyToWasm, WasmLzmaStream, wasmAlloc, wasmFree } from './memory.js';
import {
  LZMA_CHECK_CRC64,
  LZMA_DATA_ERROR,
  LZMA_FINISH,
  LZMA_OK,
  LZMA_RUN,
  LZMA_STREAM_END,
} from './types.js';

// Chunk size for streaming I/O (64KB)
const CHUNK_SIZE = 64 * 1024;

/**
 * Create a Web TransformStream that compresses data to XZ format.
 *
 * @param opts - Compression options (preset, check)
 * @returns A TransformStream<Uint8Array, Uint8Array>
 *
 * @example
 * ```ts
 * const compressed = await new Response(
 *   readableStream.pipeThrough(createXz())
 * ).arrayBuffer();
 * ```
 */
export function createXz(opts?: LZMAOptions): TransformStream<Uint8Array, Uint8Array> {
  const preset = opts?.preset ?? 6;
  const checkType = opts?.check ?? LZMA_CHECK_CRC64;
  const module = getModule();

  const { stream, outPtr } = openStream(module, (s) => encoderInit(s, preset, checkType));

  let cleaned = false;
  const doCleanup = () => {
    /* v8 ignore start - guard against double-cleanup */
    if (!cleaned) {
      cleaned = true;
      cleanup(module, stream, outPtr);
    }
    /* v8 ignore stop */
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // liblzma reports an error when it is called repeatedly without input.
      if (chunk.byteLength === 0) return;
      try {
        processChunk(module, stream, outPtr, chunk, LZMA_RUN, controller);
        /* v8 ignore start - requires WASM compressor to error on valid input */
      } catch (e) {
        doCleanup();
        throw e;
      }
      /* v8 ignore stop */
    },
    flush(controller) {
      try {
        processChunk(module, stream, outPtr, new Uint8Array(0), LZMA_FINISH, controller);
      } finally {
        doCleanup();
      }
    },
    /* cancel() frees WASM resources when the readable side is cancelled.
       Part of the Streams spec; @types/node added `cancel?:` to the Transformer
       interface in 25.7.0. The intersection cast accepts the property on both
       older typings (where it's absent) and newer typings (where it's present),
       keeping the typecheck stable across `@types/node` minor bumps. */
    cancel: doCleanup,
  } as Transformer<Uint8Array, Uint8Array> & {
    cancel?: (reason: unknown) => void | PromiseLike<void>;
  });
}

/**
 * Create a Web TransformStream that decompresses XZ data, which may contain
 * several streams.
 *
 * If the input is truncated, reading fails with LZMADataError at the end of the
 * input. The reader may have received part of the output by then, and output it
 * has not read yet can be discarded. The data is complete only once the stream
 * ends without an error.
 *
 * @param opts - Decompression options (memlimit)
 * @returns A TransformStream<Uint8Array, Uint8Array>
 *
 * @example
 * ```ts
 * const decompressed = await new Response(
 *   xzStream.pipeThrough(createUnxz())
 * ).arrayBuffer();
 * ```
 */
export function createUnxz(opts?: LZMAOptions): TransformStream<Uint8Array, Uint8Array> {
  const module = getModule();

  const { stream, outPtr } = openStream(module, (s) => decoderInit(s, opts?.memlimit, true));
  let cleaned = false;
  const doCleanup = () => {
    /* v8 ignore start - guard against double-cleanup */
    if (!cleaned) {
      cleaned = true;
      cleanup(module, stream, outPtr);
    }
    /* v8 ignore stop */
  };

  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      // liblzma reports an error when it is called repeatedly without input.
      if (chunk.byteLength === 0) return;
      try {
        processChunk(module, stream, outPtr, chunk, LZMA_RUN, controller);
      } catch (e) {
        doCleanup();
        throw e;
      }
    },
    flush() {
      try {
        // transform() has already queued all output, so this call only checks
        // that the input ended where a file may end.
        stream.setInput(0, 0);
        stream.setOutput(outPtr, CHUNK_SIZE);
        if (code(stream, LZMA_FINISH) !== LZMA_STREAM_END) {
          throw createLZMAError(LZMA_DATA_ERROR);
        }
      } finally {
        doCleanup();
      }
    },
    /* cancel() frees WASM resources when the readable side is cancelled.
       See createXz() for the rationale on the intersection cast. */
    cancel: doCleanup,
  } as Transformer<Uint8Array, Uint8Array> & {
    cancel?: (reason: unknown) => void | PromiseLike<void>;
  });
}

/**
 * Process a single chunk through the lzma stream, enqueueing output.
 */
function processChunk(
  module: ReturnType<typeof getModule>,
  stream: WasmLzmaStream,
  outPtr: number,
  chunk: Uint8Array,
  action: number,
  controller: TransformStreamDefaultController<Uint8Array>
): void {
  let inPtr = 0;
  try {
    if (chunk.byteLength > 0) {
      inPtr = copyToWasm(module, chunk);
      stream.setInput(inPtr, chunk.byteLength);
    } else {
      stream.setInput(0, 0);
    }

    while (true) {
      stream.setOutput(outPtr, CHUNK_SIZE);
      const ret = code(stream, action);

      const produced = CHUNK_SIZE - stream.availOut;
      if (produced > 0) {
        controller.enqueue(copyFromWasm(module, outPtr, produced));
      }

      if (ret === LZMA_STREAM_END) {
        return;
      }

      if (ret !== LZMA_OK) {
        throw createLZMAError(ret);
      }

      // If all input consumed and no more output, we're done with this chunk
      if (stream.availIn === 0 && stream.availOut > 0) {
        break;
      }
    }
  } finally {
    if (inPtr) wasmFree(module, inPtr);
  }
}

/** Allocate a coder and its output buffer. Nothing stays allocated on failure. */
function openStream(
  module: ReturnType<typeof getModule>,
  init: (stream: WasmLzmaStream) => void
): { stream: WasmLzmaStream; outPtr: number } {
  const stream = new WasmLzmaStream(module);
  try {
    init(stream);
    return { stream, outPtr: wasmAlloc(module, CHUNK_SIZE) };
  } catch (e) {
    end(stream);
    stream.free();
    throw e;
  }
}

/** Free WASM resources */
function cleanup(
  module: ReturnType<typeof getModule>,
  stream: WasmLzmaStream,
  outPtr: number
): void {
  end(stream);
  stream.free();
  wasmFree(module, outPtr);
}
