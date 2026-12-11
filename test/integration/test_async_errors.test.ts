import { createHook, executionAsyncId } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { LZMAFormatError, unxz, unxzAsync, xzAsync } from '../../src/lzma.js';

it('validates XZ completion through the built native package entry', () => {
  execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '--eval',
      `
        import assert from 'node:assert/strict';
        import { LZMABufferError, unxzAsync, unxzSync, xzSync } from 'node-liblzma';

        const input = Buffer.from('native package decoder');
        const complete = xzSync(input);
        assert.deepEqual(unxzSync(complete), input);
        assert.deepEqual(await unxzAsync(complete), input);

        const incomplete = complete.subarray(0, -1);
        const hasBufferError = (err) => err instanceof LZMABufferError && err.errno === 10;
        assert.throws(() => unxzSync(incomplete), hasBufferError);
        await assert.rejects(unxzAsync(incomplete), hasBufferError);
      `,
    ],
    { cwd: new URL('../../', import.meta.url) }
  );
});

describe('Async Error Handling', () => {
  describe('xzAsync', () => {
    it('should reject promise on compression error', async () => {
      // Use invalid filters array that will cause an error
      const invalidOptions = {
        /* biome-ignore lint/suspicious/noExplicitAny: Testing async error handling with invalid filter type */
        filters: 'not-an-array' as any, // Should be array but passing string
      };

      await expect(xzAsync('test data', invalidOptions)).rejects.toThrow(
        'Filters need to be in an array!'
      );
    });

    it('should reject promise on invalid input type', async () => {
      // Pass truly invalid input that causes validation error
      /* biome-ignore lint/suspicious/noExplicitAny: Testing async error handling with invalid input type */
      const invalidInput = 123 as any; // Number instead of Buffer/string

      await expect(xzAsync(invalidInput)).rejects.toThrow();
    });
  });

  describe('unxz', () => {
    it('should report the format error from the native worker callback', async ({
      onTestFinished,
    }) => {
      const workers = new Set<number>();
      const hook = createHook({
        init(asyncId, type) {
          if (type === 'LZMAWorker') workers.add(asyncId);
        },
      }).enable();
      onTestFinished(() => {
        hook.disable();
      });

      const { error, asyncId } = await new Promise<{ error: Error | null; asyncId: number }>(
        (resolve) => {
          unxz(Buffer.from('not compressed data'), (error) => {
            resolve({ error, asyncId: executionAsyncId() });
          });
        }
      );

      expect(workers.has(asyncId)).toBe(true);
      expect(error).toBeInstanceOf(LZMAFormatError);
      expect(error).toMatchObject({ errno: 7 }); // LZMA_FORMAT_ERROR
    });
  });

  describe('unxzAsync', () => {
    it('should reject promise on decompression error', async () => {
      const invalidCompressed = Buffer.from('not compressed data');

      await expect(unxzAsync(invalidCompressed)).rejects.toThrow();
    });

    it('should reject promise with invalid filters option', async () => {
      const xzMagic = Buffer.from([0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]);
      const invalidOptions = {
        /* biome-ignore lint/suspicious/noExplicitAny: Testing async error handling with invalid filter type */
        filters: 'invalid-filters' as any, // Should be array
      };

      await expect(unxzAsync(xzMagic, invalidOptions)).rejects.toThrow(
        'Filters need to be in an array!'
      );
    });
  });
});
