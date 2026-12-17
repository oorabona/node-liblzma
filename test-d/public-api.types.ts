import type { Transform } from 'node:stream';
import {
  check,
  createUnxz,
  createXz,
  LZMA_FINISH,
  type LZMAOptions,
  LZMAPool,
  type NativeLZMA,
  type NativeLZMACallback,
  type PoolMetrics,
  type ProgressInfo,
  type StreamOptions,
  Unxz,
  unxzFile,
  Xz,
  xzFile,
  XzStream,
} from 'node-liblzma';
import type { LZMAModule } from 'node-liblzma/wasm';
import createLZMA from 'node-liblzma/wasm/liblzma.js';
import { expectError, expectType } from 'tsd';

const options: LZMAOptions = { preset: 6 };

expectType<Promise<void>>(xzFile('input.txt', 'input.txt.xz'));
expectType<Promise<void>>(xzFile('input.txt', 'input.txt.xz', options));
expectType<Promise<void>>(unxzFile('input.txt.xz', 'output.txt'));
expectType<Promise<void>>(unxzFile('input.txt.xz', 'output.txt', options));
expectError(xzFile('input.txt'));
expectError(unxzFile('input.txt.xz', 'output.txt', { preset: '6' }));

expectType<Readonly<PoolMetrics>>(new LZMAPool(10).getMetrics());
expectType<Promise<LZMAModule>>(createLZMA());

declare const native: NativeLZMA;
declare const nativeCallback: NativeLZMACallback;
declare const streamOptions: StreamOptions;
expectType<void>(native.close());
expectType<boolean>(nativeCallback(0, 0, 0));
expectType<LZMAOptions | undefined>(streamOptions.lzma);
expectType<number>(check.CRC64);
expectType<number>(LZMA_FINISH);

expectType<Xz>(
  createXz().on('progress', (info) => {
    expectType<ProgressInfo>(info);
  })
);
expectType<Unxz>(
  createUnxz().on('progress', (info) => {
    expectType<ProgressInfo>(info);
  })
);
expectType<typeof Transform.from>(Xz.from);
expectType<typeof Transform.toWeb>(Unxz.toWeb);

class ConsumerStream extends XzStream {
  override readonly bytesRead = 0;
  override readonly bytesWritten = 0;
  private _closed = false;

  protected override _processChunk(
    chunk: Buffer | null,
    flushFlag: number,
    callback?: (error?: Error) => void
  ): Buffer | undefined {
    if (this._closed) return;
    return super._processChunk(chunk, flushFlag, callback);
  }
}

declare const consumer: ConsumerStream;
declare const transformCallback: (error?: Error) => void;
expectType<ConsumerStream>(consumer.on('progress', () => {}));
expectType<void>(consumer._transform(null, 'utf8', transformCallback));
// @ts-expect-error Chunk processing is a protected subclass hook.
createXz()._processChunk(null, LZMA_FINISH);
