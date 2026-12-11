import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import * as native from 'node-liblzma';
import * as inline from 'node-liblzma/inline';
import * as wasm from 'node-liblzma/wasm';

const expectedVersion = process.env.XZ_VERSION;

test('the packed native entry loads the pinned XZ and preserves the preset sentinel', () => {
  assert.equal(`v${native.versionString()}`, expectedVersion);
  assert.equal(native.easyEncoderMemusage(99), 4294967295);
  const defaultUsage = native.easyEncoderMemusage(6);
  assert.ok(defaultUsage > 0 && defaultUsage < 4294967295);
});

test('the packed WASM entries load independently from the same binary', async () => {
  const standalone = await wasm.initModule();
  assert.equal(`v${wasm.versionString()}`, expectedVersion);

  // Both entry points share a module cache. Clear it to exercise the inline loader.
  wasm.resetModule();
  const embedded = await inline.ensureInlineInit();
  assert.notStrictEqual(embedded, standalone);
  assert.equal(`v${inline.versionString()}`, expectedVersion);

  const wasmUrl = new URL(import.meta.resolve('node-liblzma/wasm/liblzma.wasm'));
  const { WASM_BASE64 } = await import(new URL('liblzma.inline.js', wasmUrl).href);
  const binary = await readFile(wasmUrl);
  assert.deepEqual(Buffer.from(WASM_BASE64, 'base64'), binary);
});
