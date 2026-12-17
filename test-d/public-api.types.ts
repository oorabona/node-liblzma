import {
  createXz,
  type LZMAOptions,
  LZMAPool,
  type PoolMetrics,
  type ProgressInfo,
  unxzFile,
  xzFile,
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
createXz().on('progress', (info) => {
  expectType<ProgressInfo>(info);
});
