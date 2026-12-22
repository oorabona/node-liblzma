/**
 * Block 3 Tests — Buffer API (decompression)
 * Tests: SC-02, SC-11
 */

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { LZMADataError, LZMAFormatError, LZMAOptionsError } from '../../src/errors.js';
import { getModule } from '../../src/wasm/bindings.js';
import { xzAsync } from '../../src/wasm/compress.js';
import { unxz, unxzAsync, unxzSync } from '../../src/wasm/decompress.js';
import { concatBytes } from './helpers.utils.js';
import { loadWasmModule, unloadWasmModule } from './wasm-helpers.utils.js';

describe('WASM Decompress (Block 3)', () => {
  beforeAll(async () => {
    await loadWasmModule();
  });

  afterAll(() => {
    unloadWasmModule();
  });

  describe('unxzAsync', () => {
    it('SC-02: should decompress and match original', async () => {
      const original = new TextEncoder().encode('Decompression round-trip test');
      const compressed = await xzAsync(original);
      const decompressed = await unxzAsync(compressed);
      expect(decompressed).toEqual(original);
    });

    it('should handle large data (100KB)', async () => {
      const input = new Uint8Array(100 * 1024);
      for (let i = 0; i < input.length; i++) input[i] = i % 256;
      const compressed = await xzAsync(input, { preset: 1 });
      const decompressed = await unxzAsync(compressed);
      expect(decompressed).toEqual(input);
    });

    it('SC-11: should throw on invalid XZ data', async () => {
      const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x05]);
      await expect(unxzAsync(garbage)).rejects.toThrow();
    });

    it('should reject truncated XZ data with LZMADataError', async () => {
      const compressed = await xzAsync('test data');
      const truncated = compressed.slice(0, compressed.byteLength - 4);
      await expect(unxzAsync(truncated)).rejects.toThrow(LZMADataError);
    });

    it('should decompress highly compressible data', async () => {
      // The output is more than 4096 times larger than the input, larger than
      // memlimit, and three bytes longer than 16 output chunks of 256 KiB.
      const input = new Uint8Array(4_194_307);
      for (let chunk = 0; chunk < 16; chunk++) input[chunk * 262_144] = chunk + 1;
      input.set([1, 2, 3], 4_194_304);
      const compressed = await xzAsync(input, { preset: 0 });
      expect(compressed.byteLength).toBeLessThan(1024);
      const decompressed = await unxzAsync(compressed, { memlimit: 1_048_576 });
      expect(decompressed.byteLength).toBe(4_194_307);
      expect(Buffer.compare(decompressed, input)).toBe(0);
    });

    it('should reject an unknown signature with LZMAFormatError', async () => {
      await expect(unxzAsync(new Uint8Array(12))).rejects.toThrow(LZMAFormatError);
    });

    it('should reject a wrong block checksum with LZMADataError', async () => {
      const corrupted = await xzAsync('test data');
      // The CRC64 is the last field of the block. After it come the index, whose
      // size in 4-byte units minus one is at footer offset 4, and the 12-byte footer.
      const footer = corrupted.byteLength - 12;
      const indexSize = (corrupted[footer + 4] + 1) * 4;
      corrupted[footer - indexSize - 1] ^= 1;
      await expect(unxzAsync(corrupted)).rejects.toThrow(LZMADataError);
    });

    it('should accept padding after the stream', async () => {
      const compressed = await xzAsync('test data');
      const padded = new Uint8Array(compressed.byteLength + 4);
      padded.set(compressed);
      expect(new TextDecoder().decode(await unxzAsync(padded))).toBe('test data');
    });

    describe('files made of several streams', () => {
      it('should decompress every stream', async () => {
        const both = concatBytes(await xzAsync('employees'), await xzAsync('contracts'));
        expect(new TextDecoder().decode(await unxzAsync(both))).toBe('employeescontracts');
      });

      it('should accept padding between streams', async () => {
        const both = concatBytes(
          await xzAsync('employees'),
          new Uint8Array(4),
          await xzAsync('contracts')
        );
        expect(new TextDecoder().decode(await unxzAsync(both))).toBe('employeescontracts');
      });

      it('should reject a truncated second stream', async () => {
        const second = await xzAsync('contracts');
        const both = concatBytes(await xzAsync('employees'), second.slice(0, -4));
        await expect(unxzAsync(both)).rejects.toThrow(LZMADataError);
      });

      it('should reject padding that is not a multiple of four bytes', async () => {
        const first = await xzAsync('employees');
        const second = await xzAsync('contracts');
        const padding = new Uint8Array(1);
        await expect(unxzAsync(concatBytes(first, padding, second))).rejects.toThrow(LZMADataError);
        await expect(unxzAsync(concatBytes(first, padding))).rejects.toThrow(LZMADataError);
      });

      it('should reject other data after the stream', async () => {
        const mixed = concatBytes(
          await xzAsync('employees'),
          new TextEncoder().encode('not an xz stream')
        );
        await expect(unxzAsync(mixed)).rejects.toThrow(LZMADataError);
      });
    });

    describe('releases WASM memory', () => {
      /** Run unxzAsync and report the allocations it left behind. */
      async function track(input: Uint8Array, memlimit?: number) {
        const module = getModule();
        const malloc = vi.spyOn(module, '_malloc');
        const free = vi.spyOn(module, '_free');
        const init = vi.spyOn(module, '_lzma_stream_decoder');
        const end = vi.spyOn(module, '_lzma_end');
        try {
          const error = await unxzAsync(input, { memlimit }).then(
            () => null,
            (e: unknown) => e
          );
          const allocated = malloc.mock.results.map((r) => r.value).filter((ptr) => ptr !== 0);
          const freed = free.mock.calls.map(([ptr]) => ptr);
          const initialized = init.mock.calls.map(([ptr]) => ptr);
          const ended = end.mock.calls.map(([ptr]) => ptr);
          return { error, allocated, freed, initialized, ended };
        } finally {
          malloc.mockRestore();
          free.mockRestore();
          init.mockRestore();
          end.mockRestore();
        }
      }

      it('after success', async () => {
        const { error, allocated, freed, initialized, ended } = await track(
          await xzAsync('test data')
        );
        expect(error).toBeNull();
        expect(allocated).not.toHaveLength(0);
        expect(freed.sort()).toEqual(allocated.sort());
        expect(initialized).toHaveLength(1);
        expect(ended).toEqual(initialized);
      });

      it('after a truncated input', async () => {
        const compressed = await xzAsync('test data');
        const { error, allocated, freed, initialized, ended } = await track(
          compressed.slice(0, -4)
        );
        expect(error).toBeInstanceOf(LZMADataError);
        expect(allocated).not.toHaveLength(0);
        expect(freed.sort()).toEqual(allocated.sort());
        expect(initialized).toHaveLength(1);
        expect(ended).toEqual(initialized);
      });

      it('after an invalid memlimit', async () => {
        const { error, allocated, freed } = await track(await xzAsync('test data'), -1);
        expect(error).toBeInstanceOf(LZMAOptionsError);
        expect(allocated).not.toHaveLength(0);
        expect(freed).toEqual(allocated);
      });

      it('after an input too large for the WASM heap', async () => {
        const { error, allocated, freed, initialized, ended } = await track(
          new Uint8Array(268_435_456)
        );
        expect(String(error)).toMatch(/malloc failed/);
        expect(allocated).not.toHaveLength(0);
        expect(freed).toEqual(allocated);
        expect(initialized).toHaveLength(1);
        expect(ended).toEqual(initialized);
      });
    });
  });

  describe('unxz (callback)', () => {
    it('should decompress via callback', async () => {
      const compressed = await xzAsync('Callback decompress test');
      await new Promise<void>((resolve, reject) => {
        unxz(compressed, (err, result) => {
          if (err || !result) return reject(err ?? new Error('No result'));
          expect(new TextDecoder().decode(result)).toBe('Callback decompress test');
          resolve();
        });
      });
    });

    it('should accept opts + callback (3-arg overload)', async () => {
      const compressed = await xzAsync('Opts overload test');
      await new Promise<void>((resolve, reject) => {
        unxz(compressed, {}, (err, result) => {
          if (err || !result) return reject(err ?? new Error('No result'));
          expect(new TextDecoder().decode(result)).toBe('Opts overload test');
          resolve();
        });
      });
    });

    it('should pass error to callback on invalid input', () =>
      new Promise<void>((resolve) => {
        const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x05]);
        unxz(garbage, (err) => {
          expect(err).toBeInstanceOf(Error);
          resolve();
        });
      }));

    it('should pass error to callback with opts on invalid input', () =>
      new Promise<void>((resolve) => {
        const garbage = new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x05]);
        unxz(garbage, {}, (err) => {
          expect(err).toBeInstanceOf(Error);
          resolve();
        });
      }));
  });

  describe('unxzSync', () => {
    it('SC-10b: should throw in browser (WASM) environment', () => {
      expect(() => unxzSync(new Uint8Array(0))).toThrow(/Sync operations not supported/);
    });
  });
});
