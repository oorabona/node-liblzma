import { createHook, executionAsyncId } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setImmediate } from 'node:timers/promises';
import { describe, expect, it } from 'vitest';
import {
  createUnxz,
  LZMABufferError,
  LZMAFormatError,
  unxz,
  unxzAsync,
  xzAsync,
  xzSync,
} from '../../src/lzma.js';

const plainText = Buffer.from('not compressed data');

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

describe('Native decoder teardown', () => {
  it('settles pending writes and end with the native error before closing the failed stream', async () => {
    const decoder = createUnxz();
    const writes: unknown[] = [];
    const ends: unknown[] = [];
    const events: string[] = [];
    const reported = new Promise<Error>((resolve) => decoder.once('error', resolve));

    for (const event of ['error', 'close', 'finish', 'end']) {
      decoder.on(event, () => events.push(event));
    }
    decoder.write(plainText, (error) => writes.push(error));
    decoder.write(plainText, (error) => writes.push(error));
    decoder.end((error: unknown) => ends.push(error));

    const error = await reported;
    expect(error).toBeInstanceOf(LZMAFormatError);
    expect(error).toMatchObject({ errno: 7 });
    await setImmediate();
    expect(writes).toHaveLength(2);
    expect(writes[0]).toBe(error);
    expect(writes[1]).toBe(error);
    expect(ends).toHaveLength(1);
    expect(ends[0]).toBe(error);
    expect(decoder.destroyed).toBe(true);
    expect(decoder.writableFinished).toBe(false);
    expect(decoder.readableEnded).toBe(false);
    expect(events).toEqual(['error', 'close']);

    let acknowledged = false;
    decoder.close(() => {
      acknowledged = true;
    });
    expect(acknowledged).toBe(false);
    await new Promise<void>((resolve) => process.nextTick(resolve));
    expect(acknowledged).toBe(true);
    await setImmediate();
    expect(events).toEqual(['error', 'close']);
  });

  it('closes after a typed error during finalization', async () => {
    const decoder = createUnxz();
    const events: unknown[] = [];
    decoder.on('error', (error) => events.push(error));
    decoder.on('close', () => events.push('close'));
    const error = await new Promise((resolve) => decoder.end(resolve));
    expect(error).toBeInstanceOf(LZMABufferError);
    expect(error).toMatchObject({ errno: 10 });
    await setImmediate();
    expect(events).toEqual([error, 'close']);
    expect(decoder.destroyed).toBe(true);
    expect(decoder.writableFinished).toBe(false);
    expect(decoder.readableEnded).toBe(false);
  });

  it.for([
    { options: { autoDestroy: false }, destroyed: false, manualCloseEvents: 1 },
    { options: { emitClose: false }, destroyed: true, manualCloseEvents: 0 },
    { options: { autoDestroy: false, emitClose: false }, destroyed: false, manualCloseEvents: 0 },
  ])(
    'preserves stream event options $options',
    async ({ options, destroyed, manualCloseEvents }, { onTestFinished }) => {
      const decoder = createUnxz({}, options);
      onTestFinished(() => {
        decoder.destroy();
      });
      let closes = 0;
      decoder.on('close', () => closes++);
      const reported = new Promise<Error>((resolve) => decoder.once('error', resolve));
      decoder.end(plainText);
      const error = await reported;
      expect(error).toBeInstanceOf(LZMAFormatError);
      expect(error).toMatchObject({ errno: 7 });
      await setImmediate();
      expect(decoder.destroyed).toBe(destroyed);
      expect(closes).toBe(0);

      await new Promise<void>((resolve) => decoder.close(resolve));
      await new Promise<void>((resolve) => decoder.close(resolve));
      await setImmediate();
      expect(decoder.destroyed).toBe(true);
      expect(closes).toBe(manualCloseEvents);
    }
  );

  it.for([
    { hookResult: null, emitClose: true },
    { hookResult: new Error('custom destroy result'), emitClose: true },
    { hookResult: new Error('custom destroy result'), emitClose: false },
  ])(
    'passes the original decode error to a custom destroy hook and honors its result ($hookResult, emitClose: $emitClose)',
    async ({ hookResult, emitClose }) => {
      const observed: { receiver: unknown; error: Error | null }[] = [];
      const decoder = createUnxz(
        {},
        {
          emitClose,
          destroy(error, callback) {
            observed.push({ receiver: this, error });
            callback(hookResult);
          },
        }
      );
      const errors: Error[] = [];
      let closes = 0;
      decoder.on('error', (error: Error) => errors.push(error));
      decoder.on('close', () => closes++);

      const written = new Promise((resolve) => decoder.write(plainText, resolve));
      const error = await new Promise((resolve) => decoder.end(resolve));
      expect(error).toBeInstanceOf(LZMAFormatError);
      expect(error).toMatchObject({ errno: 7 });
      await expect(written).resolves.toBe(error);
      await setImmediate();
      expect(observed).toHaveLength(1);
      expect(observed[0]?.receiver).toBe(decoder);
      expect(observed[0]?.error).toBe(error);
      expect(errors).toHaveLength(hookResult ? 1 : 0);
      if (hookResult) expect(errors[0]).toBe(hookResult);
      expect(closes).toBe(emitClose ? 1 : 0);
    }
  );

  it.for([true, false])(
    'acknowledges close during a custom destroy with emitClose: %s',
    async (emitClose) => {
      let finishDestroy: (() => void) | undefined;
      let receiver: unknown;
      let destroyError: Error | null | undefined;
      const decoder = createUnxz(
        {},
        {
          emitClose,
          destroy(error, callback) {
            receiver = this;
            destroyError = error;
            finishDestroy = () => callback();
          },
        }
      );
      let closes = 0;
      decoder.on('close', () => closes++);
      decoder.destroy();
      try {
        await new Promise<void>((resolve) => decoder.close(resolve));
        expect(receiver).toBe(decoder);
        expect(destroyError).toBeNull();
        expect(decoder.destroyed).toBe(true);
        expect(closes).toBe(0);
      } finally {
        finishDestroy?.();
      }
      await setImmediate();
      expect(closes).toBe(emitClose ? 1 : 0);
    }
  );

  it('rejects a native decoding pipeline with the original format error', async () => {
    const sink = new Writable({ write: (_chunk, _encoding, done) => done() });
    const result = pipeline(Readable.from([plainText]), createUnxz(), sink);
    await expect(result).rejects.toBeInstanceOf(LZMAFormatError);
    await expect(result).rejects.toMatchObject({ errno: 7 });
  });

  it('cancels the pending native write when destroyed by the first data listener', async () => {
    const input = Buffer.alloc(32 * 1024, 0x61);
    const compressed = xzSync(input);
    const decoder = createUnxz({ chunkSize: 1024 });
    const output: Buffer[] = [];
    decoder.on('data', (chunk: Buffer) => output.push(chunk));
    decoder.once('data', () => decoder.destroy());

    const closed = new Promise<void>((resolve) => decoder.once('close', resolve));
    const written = new Promise((resolve) => decoder.write(compressed, resolve));

    await expect(written).resolves.toMatchObject({ message: 'lzma binding closed' });
    await closed;
    expect(output).toEqual([input.subarray(0, 1024)]);
  });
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
      const workerResources = new Set<number>();
      const hook = createHook({
        init(asyncId, type, triggerAsyncId) {
          if (type === 'LZMAWorker' || workerResources.has(triggerAsyncId)) {
            workerResources.add(asyncId);
          }
        },
      }).enable();
      onTestFinished(() => {
        hook.disable();
      });

      const results: unknown[] = [];
      const { error, asyncId } = await new Promise<{ error: Error | null; asyncId: number }>(
        (resolve) => {
          unxz(plainText, (error, result) => {
            results.push(result);
            resolve({ error, asyncId: executionAsyncId() });
          });
        }
      );

      expect(workerResources.has(asyncId)).toBe(true);
      expect(error).toBeInstanceOf(LZMAFormatError);
      expect(error).toMatchObject({ errno: 7 }); // LZMA_FORMAT_ERROR
      await setImmediate();
      expect(results).toEqual([undefined]);
    });
  });

  describe('unxzAsync', () => {
    it('should reject promise on decompression error', async () => {
      const result = unxzAsync(plainText);
      await expect(result).rejects.toBeInstanceOf(LZMAFormatError);
      await expect(result).rejects.toMatchObject({ errno: 7 });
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
