/**
 * Block 4 Tests — Streaming API (Web TransformStream)
 * Tests: SC-04, SC-05
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LZMADataError } from '../../src/errors.js';
import { xzAsync } from '../../src/wasm/compress.js';
import { createUnxz, createXz } from '../../src/wasm/stream.js';
import { collectStream, concatBytes, createInputStream } from './helpers.utils.js';
import { loadWasmModule, unloadWasmModule } from './wasm-helpers.utils.js';

describe('WASM Streaming (Block 4)', () => {
  beforeAll(async () => {
    await loadWasmModule();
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
