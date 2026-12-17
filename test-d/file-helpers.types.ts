import { type LZMAOptions, unxzFile, xzFile } from 'node-liblzma';
import { expectError, expectType } from 'tsd';

const options: LZMAOptions = { preset: 6 };

expectType<Promise<void>>(xzFile('input.txt', 'input.txt.xz'));
expectType<Promise<void>>(xzFile('input.txt', 'input.txt.xz', options));
expectType<Promise<void>>(unxzFile('input.txt.xz', 'output.txt'));
expectType<Promise<void>>(unxzFile('input.txt.xz', 'output.txt', options));
expectError(xzFile('input.txt'));
expectError(unxzFile('input.txt.xz', 'output.txt', { preset: '6' }));
