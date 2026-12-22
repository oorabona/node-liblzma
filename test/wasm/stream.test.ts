/**
 * Block 4 Tests — Streaming API (Web TransformStream)
 * Tests: SC-04, SC-05
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LZMADataError, LZMAMemoryLimitError, LZMAOptionsError } from '../../src/errors.js';
import { getModule } from '../../src/wasm/bindings.js';
import { xzAsync } from '../../src/wasm/compress.js';
import { unxzAsync } from '../../src/wasm/decompress.js';
import { createUnxz, createXz } from '../../src/wasm/stream.js';
import { collectStream, concatBytes, createInputStream } from './helpers.utils.js';
import { loadWasmModule, unloadWasmModule } from './wasm-helpers.utils.js';

describe('WASM Streaming (Block 4)', () => {
  beforeAll(async () => {
    await loadWasmModule();
    // The first call of each WASM function replaces it on the module, which would
    // remove a spy. Call them before any test installs one.
    const compressed = createInputStream(new Uint8Array(0)).pipeThrough(createXz());
    await collectStream(compressed.pipeThrough(createUnxz()));
  });

  afterAll(() => {
    unloadWasmModule();
  });

  describe('createXz', () => {
    it('SC-04: should compress a stream to valid XZ', async () => {
      const input = new TextEncoder().encode('Streaming compression test');
      const inputStream = createInputStream(input);
      const compressed = await collectStream(inputStream.pipeThrough(createXz()));

      // Verify XZ magic
      expect(compressed[0]).toBe(0xfd);
      expect(compressed[1]).toBe(0x37);
      // Verify XZ footer
      expect(compressed[compressed.byteLength - 2]).toBe(0x59);
      expect(compressed[compressed.byteLength - 1]).toBe(0x5a);
    });

    it('should compress with custom preset', async () => {
      const input = new TextEncoder().encode('Custom preset stream');
      const inputStream = createInputStream(input);
      const compressed = await collectStream(inputStream.pipeThrough(createXz({ preset: 1 })));
      expect(compressed[0]).toBe(0xfd);
    });
  });

  describe('createUnxz', () => {
    it('SC-05: should decompress a stream', async () => {
      const original = new TextEncoder().encode('Stream decompression test');

      // First compress
      const compressedStream = createInputStream(original).pipeThrough(createXz());
      const compressed = await collectStream(compressedStream);

      // Then decompress
      const decompressedStream = createInputStream(compressed).pipeThrough(createUnxz());
      const decompressed = await collectStream(decompressedStream);

      expect(decompressed).toEqual(original);
    });
  });

  describe('Error handling', () => {
    it('should error on completely invalid data in decompression stream', async () => {
      // Feed random garbage that isn't valid XZ at all
      const garbage = new Uint8Array(1024);
      for (let i = 0; i < garbage.length; i++) garbage[i] = (i * 7 + 13) % 256;

      const decompressStream = createInputStream(garbage).pipeThrough(createUnxz());
      await expect(collectStream(decompressStream)).rejects.toThrow();
    });
  });

  describe('createUnxz memlimit', () => {
    it.each([1024, 1024n])(
      'should reject a file that needs more than %s bytes',
      async (memlimit) => {
        const file = createInputStream(await xzAsync('employees'));
        await expect(collectStream(file.pipeThrough(createUnxz({ memlimit })))).rejects.toThrow(
          LZMAMemoryLimitError
        );
      }
    );

    it('should decompress a file that fits in memlimit', async () => {
      const file = createInputStream(await xzAsync('employees', { preset: 0 }));
      const result = await collectStream(file.pipeThrough(createUnxz({ memlimit: 1_048_576n })));
      expect(new TextDecoder().decode(result)).toBe('employees');
    });
  });

  describe('failed creation', () => {
    /** Run create and report the WASM memory and coders it left behind. */
    function track(create: () => unknown, failingSize?: number) {
      const module = getModule();
      const live = new Set<number>();
      const coders = new Set<number>();
      const { _malloc, _free, _lzma_end, _lzma_easy_encoder, _lzma_stream_decoder } = module;
      const spies = [
        vi.spyOn(module, '_malloc').mockImplementation((size) => {
          if (size === failingSize) return 0;
          const ptr = _malloc(size);
          live.add(ptr);
          return ptr;
        }),
        vi.spyOn(module, '_free').mockImplementation((ptr) => {
          live.delete(ptr);
          _free(ptr);
        }),
        vi.spyOn(module, '_lzma_easy_encoder').mockImplementation((ptr, ...args) => {
          coders.add(ptr);
          return _lzma_easy_encoder(ptr, ...args);
        }),
        vi.spyOn(module, '_lzma_stream_decoder').mockImplementation((ptr, ...args) => {
          coders.add(ptr);
          return _lzma_stream_decoder(ptr, ...args);
        }),
        vi.spyOn(module, '_lzma_end').mockImplementation((ptr) => {
          coders.delete(ptr);
          _lzma_end(ptr);
        }),
      ];
      try {
        let error: unknown;
        try {
          create();
        } catch (e) {
          error = e;
        }
        return { error, live: live.size, coders: coders.size };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    }

    it.each([
      ['createXz', createXz],
      ['createUnxz', createUnxz],
    ])('%s should release everything when its output buffer cannot be allocated', (_, create) => {
      const { error, live, coders } = track(() => create(), 65_536);
      expect(String(error)).toMatch(/malloc failed for 65536 bytes/);
      expect({ live, coders }).toEqual({ live: 0, coders: 0 });
    });

    it('createUnxz should release everything when memlimit is invalid', () => {
      const { error, live, coders } = track(() => createUnxz({ memlimit: -1 }));
      expect(error).toBeInstanceOf(LZMAOptionsError);
      expect({ live, coders }).toEqual({ live: 0, coders: 0 });
    });
  });

  it('createXz should ignore empty chunks', async () => {
    const empty = new Uint8Array(0);
    const source = new ReadableStream<Uint8Array>({
      start(controller) {
        const text = new TextEncoder().encode('employees');
        for (const chunk of [empty, empty, text, empty, empty]) controller.enqueue(chunk);
        controller.close();
      },
    });
    const file = await collectStream(source.pipeThrough(createXz()));
    expect(new TextDecoder().decode(await unxzAsync(file))).toBe('employees');
  });

  describe('End of the input', () => {
    // One chunk for the whole file, then one chunk per byte.
    describe.each([undefined, 1])('chunk size %s', (chunkSize) => {
      const decode = (file: Uint8Array) =>
        collectStream(createInputStream(file, chunkSize).pipeThrough(createUnxz()));

      it('should decompress every stream of a file', async () => {
        const both = concatBytes(await xzAsync('employees'), await xzAsync('contracts'));
        expect(new TextDecoder().decode(await decode(both))).toBe('employeescontracts');
      });

      it('should accept padding between and after streams', async () => {
        const padding = new Uint8Array(4);
        const both = concatBytes(
          await xzAsync('employees'),
          padding,
          await xzAsync('contracts'),
          padding
        );
        expect(new TextDecoder().decode(await decode(both))).toBe('employeescontracts');
      });

      it('should reject a truncated stream', async () => {
        const file = await xzAsync('employees');
        await expect(decode(file.slice(0, -4))).rejects.toThrow(LZMADataError);
      });

      it('should reject a truncated second stream', async () => {
        const second = await xzAsync('contracts');
        const both = concatBytes(await xzAsync('employees'), second.slice(0, -4));
        await expect(decode(both)).rejects.toThrow(LZMADataError);
      });

      it('should reject padding that is not a multiple of four bytes', async () => {
        const first = await xzAsync('employees');
        const second = await xzAsync('contracts');
        const padding = new Uint8Array(1);
        await expect(decode(concatBytes(first, padding, second))).rejects.toThrow(LZMADataError);
        await expect(decode(concatBytes(first, padding))).rejects.toThrow(LZMADataError);
      });

      it('should reject other data after the stream', async () => {
        const other = new TextEncoder().encode('not an xz stream');
        const file = concatBytes(await xzAsync('employees'), other);
        await expect(decode(file)).rejects.toThrow(LZMADataError);
      });

      it('should decompress a file without content', async () => {
        expect(await decode(await xzAsync(''))).toHaveLength(0);
      });
    });

    it('should reject an empty input', async () => {
      const source = new ReadableStream<Uint8Array>({ start: (controller) => controller.close() });
      await expect(collectStream(source.pipeThrough(createUnxz()))).rejects.toThrow(LZMADataError);
    });

    it('should deliver output before the end of the input', async () => {
      const file = await xzAsync('employees');
      const { readable, writable } = createUnxz();
      const reader = readable.getReader();
      const writer = writable.getWriter();
      const [first] = await Promise.all([reader.read(), writer.write(file.slice(0, -4))]);
      expect(new TextDecoder().decode(first.value)).toBe('employees');
      await expect(writer.close()).rejects.toThrow(LZMADataError);
      await expect(reader.read()).rejects.toThrow(LZMADataError);
    });

    it.each([
      ['a complete file', (file: Uint8Array) => file, 'employees'],
      ['a truncated file', (file: Uint8Array) => file.slice(0, -4), LZMADataError],
      ['other data', (file: Uint8Array) => concatBytes(file, file.slice(1)), LZMADataError],
    ])('should release WASM memory after %s', async (_, change, expected) => {
      const file = change(await xzAsync('employees'));
      const module = getModule();
      const malloc = vi.spyOn(module, '_malloc');
      const free = vi.spyOn(module, '_free');
      const init = vi.spyOn(module, '_lzma_stream_decoder');
      const finish = vi.spyOn(module, '_lzma_end');
      try {
        const result = collectStream(createInputStream(file).pipeThrough(createUnxz()));
        if (typeof expected === 'string') {
          expect(new TextDecoder().decode(await result)).toBe(expected);
        } else {
          await expect(result).rejects.toThrow(expected);
        }
        const allocated = malloc.mock.results.map((r) => r.value);
        const freed = free.mock.calls.map(([ptr]) => ptr);
        expect(allocated).not.toHaveLength(0);
        expect(freed.sort()).toEqual(allocated.sort());
        expect(init).toHaveBeenCalledTimes(1);
        expect(finish.mock.calls).toEqual([[init.mock.calls[0][0]]]);
      } finally {
        for (const spy of [malloc, free, init, finish]) spy.mockRestore();
      }
    });

    it('should ignore empty chunks', async () => {
      const file = await xzAsync('employees');
      const empty = new Uint8Array(0);
      const source = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const chunk of [empty, empty, file, empty, empty]) controller.enqueue(chunk);
          controller.close();
        },
      });
      const result = await collectStream(source.pipeThrough(createUnxz()));
      expect(new TextDecoder().decode(result)).toBe('employees');
    });
  });

  describe('Chunked streaming', () => {
    it('should handle data split into small chunks', async () => {
      const original = new TextEncoder().encode('A'.repeat(50000));

      // Compress in 1KB chunks
      const compressedStream = createInputStream(original, 1024).pipeThrough(createXz());
      const compressed = await collectStream(compressedStream);
      expect(compressed[0]).toBe(0xfd);

      // Decompress in 512-byte chunks
      const decompressedStream = createInputStream(compressed, 512).pipeThrough(createUnxz());
      const decompressed = await collectStream(decompressedStream);
      expect(decompressed).toEqual(original);
    });

    it('should handle single-byte chunks', async () => {
      const original = new TextEncoder().encode('Small chunk test');

      // Compress byte by byte
      const compressedStream = createInputStream(original, 1).pipeThrough(createXz());
      const compressed = await collectStream(compressedStream);

      // Decompress normally
      const decompressedStream = createInputStream(compressed).pipeThrough(createUnxz());
      const decompressed = await collectStream(decompressedStream);
      expect(decompressed).toEqual(original);
    });
  });
});
