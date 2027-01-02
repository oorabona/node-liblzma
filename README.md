Node-liblzma
==========

[![NPM Version](https://img.shields.io/npm/v/node-liblzma.svg)](https://npmjs.org/package/node-liblzma)
[![NPM Downloads](https://img.shields.io/npm/dm/node-liblzma.svg)](https://npmjs.org/package/node-liblzma)
[![CI Status](https://github.com/oorabona/node-liblzma/actions/workflows/ci.yml/badge.svg)](https://github.com/oorabona/node-liblzma/actions/workflows/ci.yml)
[![Documentation](https://img.shields.io/badge/docs-TypeDoc-blue.svg)](https://oorabona.github.io/node-liblzma/)
[![License](https://img.shields.io/npm/l/node-liblzma.svg)](https://github.com/oorabona/node-liblzma/blob/master/LICENSE)
[![Node Version](https://img.shields.io/node/v/node-liblzma.svg)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-6.x-blue.svg)](https://www.typescriptlang.org/)
[![npm provenance](https://img.shields.io/badge/npm-provenance-green.svg)](https://docs.npmjs.com/generating-provenance-statements)
[![codecov](https://codecov.io/gh/oorabona/node-liblzma/graph/badge.svg)](https://codecov.io/gh/oorabona/node-liblzma)
[![code style: biome](https://img.shields.io/badge/code_style-biome-60a5fa.svg)](https://biomejs.dev)

Native Node.js bindings for liblzma — XZ/LZMA2 compression with **browser support via WebAssembly**.

## Table of Contents

- [Quick Start](#quick-start)
- [What's New](#whats-new)
  - [v5.0.0 — TypeScript 6 & Node 22](#v500--typescript-6--node-22)
  - [v4.0.0 — API Cleanup](#v400--api-cleanup)
  - [v3.0.0 — Browser & WASM Support](#v300--browser--wasm-support)
  - [v2.0.0 — TypeScript Modernization](#v200--typescript-modernization)
- [Browser Usage](#browser-usage)
- [CLI Tool (nxz)](#cli-tool-nxz)
- [Ecosystem Packages](#ecosystem-packages)
  - [tar-xz — tar.xz archives](#tar-xz--tarxz-archives-v6)
  - [nxz — standalone CLI](#nxz--standalone-cli)
- [API Reference](#api-reference)
  - [API Comparison with Zlib](#api-comparison-with-zlib)
  - [Options](#options)
- [Advanced Configuration](#advanced-configuration)
  - [Thread Support](#thread-support)
  - [Progress Monitoring](#progress-monitoring)
  - [Concurrency Control (LZMAPool)](#concurrency-control-with-lzmapool)
  - [File Compression Helpers](#file-compression-helpers)
  - [Error Handling](#error-handling)
- [Benchmark](#benchmark)
- [Installation](#installation)
- [Testing](#testing)
- [Migration Guide](#migration-guide)
  - [v4.x → v5.0](#v4x--v50)
  - [v3.x → v4.0](#v3x--v40)
  - [v1.x → v2.0](#v1x--v20)
- [Contributing](#contributing)
  - [Releasing](#releasing)
- [Troubleshooting](#troubleshooting)
- [Using node-liblzma?](#using-node-liblzma)
- [Bugs](#bugs)
- [Acknowledgements](#acknowledgements)
- [License](#license)

## What is liblzma/XZ?

[XZ](https://tukaani.org/xz/xz-file-format.txt) is a container for compressed archives. It offers one of the best compression ratios available, with a good balance between compression time and decompression speed/memory.

> Only LZMA2 is supported for compression output.
> Decompression reads `.xz` files. Legacy `.lzma` files are not supported.

> Builds that bundle **XZ Utils 5.8.5** include upstream security fixes. Call `versionString()` to check which liblzma version your installation loaded, including when you build against a system liblzma. [XZ Utils 5.8.5 release notes](https://github.com/tukaani-project/xz/releases/tag/v5.8.5)
>
> The native `easyEncoderMemusage()` converts the preset to an unsigned 32-bit integer and returns **`4294967295` (`UINT32_MAX`)** if liblzma rejects that value. Earlier documentation listed `0`, but the published native package already returned `4294967295` in 5.1.3. The XZ update preserves that value.

## Quick Start

```bash
npm install node-liblzma
```

```typescript
import { xzAsync, unxzAsync, createXz, createUnxz } from 'node-liblzma';

// Simple: Compress a buffer
const compressed = await xzAsync(Buffer.from('Hello, World!'));
const decompressed = await unxzAsync(compressed);

// Streaming: Compress a file
import { createReadStream, createWriteStream } from 'fs';

createReadStream('input.txt')
  .pipe(createXz())
  .pipe(createWriteStream('output.xz'));

// With progress monitoring
const compressor = createXz();
compressor.on('progress', ({ bytesRead, bytesWritten }) => {
  console.log(`${bytesRead} bytes in → ${bytesWritten} bytes out`);
});
createReadStream('input.txt').pipe(compressor).pipe(createWriteStream('progress.xz'));
```

<details>
<summary><strong>Promise style (with .then())</strong></summary>

```typescript
import { xzAsync, unxzAsync } from 'node-liblzma';

xzAsync(Buffer.from('Hello, World!'))
  .then(compressed => {
    console.log('Compressed size:', compressed.length);
    return unxzAsync(compressed);
  })
  .then(decompressed => {
    console.log('Decompressed:', decompressed.toString());
  })
  .catch(err => {
    console.error('Compression failed:', err);
  });
```

</details>

<details>
<summary><strong>Callback style (Node.js traditional)</strong></summary>

```typescript
import { xz, unxz } from 'node-liblzma';

xz(Buffer.from('Hello, World!'), (err, compressed) => {
  if (err) throw err;
  unxz(compressed, (err, decompressed) => {
    if (err) throw err;
    console.log('Decompressed:', decompressed.toString());
  });
});
```

</details>

📖 **Full API documentation**: [oorabona.github.io/node-liblzma](https://oorabona.github.io/node-liblzma/)

## What's New

### v5.0.0 — TypeScript 6 & Node 22

- **Node.js >= 22 required** — Node 20 reached EOL in April 2026
- **TypeScript 6** — Upgraded from TS 5.x; explicit `types` declarations in workspace tsconfigs
- **CI matrix updated** — Tests now run on Node 22, 24, and 26 (was 20 + 22)
- **XZ Utils 5.8.3** — Updated from 5.8.2

### v4.0.0 — API Cleanup

- **Default export removed** — Use named imports instead (see [migration guide](#v3x--v40))
- **Type definitions consolidated** — All types now live in `src/types.ts` as single source of truth; `index.d.ts` re-exports from compiled output instead of duplicating definitions
- **`PresetType` broadened** — Was `6 | 9`, now `number` (accepts all valid preset values 0-9 + extreme flag)
- **Internal cleanup** — Orphaned JSDoc removed, test helpers deduplicated, code health verified across all packages

### v3.0.0 — Browser & WASM Support

> **[Live Demo](https://oorabona.github.io/node-liblzma/demo/)** — Try XZ compression in your browser.

- **Browser/WASM support**: Full XZ compression and decompression via WebAssembly
  - Same API as Node.js (`xzAsync`, `unxzAsync`, `createXz`, `createUnxz`)
  - WASM binary: ~52KB gzipped (under 100KB budget)
  - Web Streams API for streaming compression/decompression
  - Zero-config inline mode: `import from 'node-liblzma/inline'`
- **CLI tool (nxz)**: Portable xz-like command line tool
  - Full xz compatibility: `-z`, `-d`, `-l`, `-k`, `-f`, `-c`, `-o`, `-v`, `-q`
  - Compression presets 0-9 with extreme mode (`-e`)
  - tar.xz archive support: create, list, extract (compatible with system `tar`)
  - Progress display, stdin/stdout piping, benchmarking (`-B`)
- **tar-xz package**: Create/extract `.tar.xz` archives — Node.js streaming + browser WASM
- **Progress events**: Monitor compression/decompression in real-time
- **XZ Utils 5.8.x**: Updated to latest stable version
- **100% code coverage**: Comprehensive test suite across all packages

### v2.0.0 — TypeScript Modernization

- **Full TypeScript migration**: Complete rewrite from CoffeeScript
- **Promise-based APIs**: `xzAsync()` and `unxzAsync()`
- **Modern tooling**: Vitest, Biome, pnpm, pre-commit hooks
- **Node.js >= 16** required (updated from >= 12; bumped to >= 20 in v3.2.0, >= 22 in v5.0.0)

<details>
<summary><strong>Legacy (N-API migration)</strong></summary>

In previous versions, [N-API](https://nodejs.org/api/n-api.html) replaced [nan](https://github.com/nodejs/nan) as the stable ABI for native modules.

Tested on: Linux x64, macOS (x64/arm64), Raspberry Pi 2/3/4, Windows.

**Prebuilt binaries** are bundled for: Linux x64, macOS arm64, Windows x64.

| Flag | Description | Default | Values |
|------|-------------|---------|--------|
| `USE_GLOBAL` | Use system liblzma library | `true` (`false` on Windows) | `true`, `false` |
| `RUNTIME_LINK` | Static or shared linking | `shared` (`static` on Windows) | `static`, `shared` |
| `ENABLE_THREAD_SUPPORT` | Enable thread support | `yes` | `yes`, `no` |

If no prebuilt binary matches your platform, `node-gyp` will compile from source automatically.

</details>

## Browser Usage

> **[Live Demo](https://oorabona.github.io/node-liblzma/demo/)** — Try XZ compression in your browser right now.

node-liblzma v3.0.0+ supports XZ compression in the browser via WebAssembly. The main functions have the same names in Node.js and browsers, and bundlers (Vite, Webpack, esbuild) automatically resolve the WASM-backed implementation. In browsers, results are `Uint8Array` rather than `Buffer`: use `TextDecoder` to read them as text.

### Basic Usage

```typescript
// Bundlers auto-resolve to WASM in browser, native in Node.js
import { xzAsync, unxzAsync, isXZ } from 'node-liblzma';

// Compress
const compressed = await xzAsync('Hello, browser!');

// Decompress
const original = await unxzAsync(compressed);

console.log(new TextDecoder().decode(original)); // "Hello, browser!"

// Check whether data starts with the XZ signature
console.log(isXZ(compressed)); // true
```

### Streaming with Web Streams API

```typescript
import { initModule, createXz, createUnxz } from 'node-liblzma';

// Streams need the WASM module to be loaded first
await initModule();

// Compress a fetch response
const response = await fetch('/large-file.bin');
const compressed = response.body.pipeThrough(createXz({ preset: 6 }));

// Decompress
const decompressed = compressed.pipeThrough(createUnxz());
```

### Import Modes

| Import | When to use |
|--------|-------------|
| `node-liblzma` | Standard — bundler resolves to WASM (browser) or native (Node.js) |
| `node-liblzma/wasm` | Explicit WASM — **zero-config on Node & Deno** (auto-loads the sibling `.wasm`, no native addon); browser resolved by your bundler |
| `node-liblzma/inline` | Zero-config everywhere — WASM embedded as base64 (no external file to serve) |

```typescript
// Explicit WASM — zero-config on Node & Deno (auto-loads the sibling .wasm), no native build
import { xzAsync } from 'node-liblzma/wasm';
const compressed = await xzAsync(data);
```

```typescript
// Inline mode (larger bundle, but no WASM file to configure)
import { ensureInlineInit, xzAsync } from 'node-liblzma/inline';
await ensureInlineInit(); // Decodes embedded base64 WASM
const compressed = await xzAsync(data);
```

### Browser Limitations

- **No sync APIs**: `xzSync()` / `unxzSync()` throw `LZMAError` in browsers
- **Presets 0-6 only**: Presets 7-9 require more memory than WASM's 256MB limit
- **No filesystem**: `xzFile()` / `unxzFile()` are not available
- **No Node Streams**: Use `createXz()` / `createUnxz()` (Web TransformStream) instead of `Xz` / `Unxz` classes

### Bundle Size

| Component | Raw | Gzipped |
|-----------|-----|---------|
| liblzma.wasm | ~107KB | ~52KB |
| Glue code (liblzma.js) | ~6KB | ~2KB |
| **Total** | **~113KB** | **~54KB** |

For detailed browser setup instructions, see [docs/BROWSER.md](docs/BROWSER.md).

## CLI Tool (nxz)

`nxz` is a portable xz-like CLI tool that works on any platform with Node.js. It is published separately as [`@oorabona/nxz`](https://www.npmjs.com/package/@oorabona/nxz).

### Installation

```bash
# Global installation (recommended for CLI usage)
npm install -g @oorabona/nxz

# Then use directly
nxz --help
```

### Quick Examples

```bash
# Compress a file (creates file.txt.xz, deletes original)
nxz file.txt

# Decompress (auto-detected from .xz extension)
nxz file.txt.xz

# Keep original file (-k)
nxz -k file.txt

# Maximum compression (-9) with extreme mode (-e)
nxz -9 -e large-file.bin

# Compress to stdout (-c) for piping
nxz -c file.txt > file.txt.xz

# List archive info (-l / -lv for verbose)
nxz -l file.txt.xz

# Benchmark native vs WASM performance (-B)
nxz -B file.txt
```

### tar.xz Archives

nxz can create, list, and extract `.tar.xz` archives — auto-detected from file extension:

```bash
# Create a tar.xz archive from files/directories
nxz -T src/ lib/ README.md -o project.tar.xz

# List archive contents
nxz -Tl project.tar.xz

# Extract archive to a directory
nxz -Td project.tar.xz -o output/

# Extract with path stripping (like tar --strip-components)
nxz -Td project.tar.xz --strip=1 -o output/
```

Archives created by nxz are fully compatible with system `tar -xJf`.

### All Options

| Option | Long | Description |
|--------|------|-------------|
| `-z` | `--compress` | Force compression mode |
| `-d` | `--decompress` | Force decompression mode |
| `-l` | `--list` | List archive information |
| `-T` | `--tar` | Treat file as tar.xz archive (auto-detected for .tar.xz/.txz) |
| `-B` | `--benchmark` | Benchmark native vs WASM performance |
| `-k` | `--keep` | Keep original file (don't delete) |
| `-f` | `--force` | Overwrite existing output file. Archive extraction does not check it yet and always replaces existing files ([#274](https://github.com/oorabona/node-liblzma/issues/274)) |
| `-c` | `--stdout` | Write to stdout, keep original file |
| `-o` | `--output=FILE` | Write output to specified file (or directory for tar extract) |
| `-v` | `--verbose` | Show progress for large files |
| `-q` | `--quiet` | Suppress warning messages |
| `-0`..`-9` | | Compression level (default: 6) |
| `-e` | `--extreme` | Extreme compression (slower) |
| | `--strip=N` | Strip N leading path components on tar extract |
| | `--memlimit-decompress=SIZE` | Limit memory when decompressing a `.xz` file, e.g. `256MiB` |
| `-h` | `--help` | Show help |
| `-V` | `--version` | Show version |

<details>
<summary><strong>One-shot usage (without global install)</strong></summary>

```bash
npx @oorabona/nxz --help
pnpm dlx @oorabona/nxz --help
```

</details>

### Exit Codes

| Code | Meaning |
|------|---------|
| 0 | Success |
| 1 | Error (file not found, format error, etc.) |
| 130 | Interrupted (SIGINT/Ctrl+C) |

## Ecosystem Packages

node-liblzma powers a family of focused packages:

| Package | Description | Install |
|---------|-------------|---------|
| [`node-liblzma`](https://www.npmjs.com/package/node-liblzma) | Core XZ library — Node.js native + browser WASM | `npm i node-liblzma` |
| [`tar-xz`](https://www.npmjs.com/package/tar-xz) | Create/extract .tar.xz archives — stream-first, Node + browser, same API (v6) | `npm i tar-xz` |
| [`@oorabona/nxz`](https://www.npmjs.com/package/@oorabona/nxz) | Standalone CLI — `npx @oorabona/nxz file.txt` | `npx @oorabona/nxz` |

### tar-xz — tar.xz archives (v6)

> **[Live Demo](https://oorabona.github.io/node-liblzma/tar-xz/)** — Create and extract tar.xz archives in your browser.

> **v6 redesign** — unified stream-first API, same function names in Node and browser.
> See [packages/tar-xz/README.md](packages/tar-xz/README.md) for full docs and migration guide.

A library for working with `.tar.xz` archives. Fills the gap left by
[node-tar](https://github.com/isaacs/node-tar) which does not support `.tar.xz`.

```typescript
// Same import works in Node.js AND browser (bundler resolves WASM automatically)
import { create, extract, list } from 'tar-xz';

// CREATE — returns AsyncIterable<Uint8Array>, which can be read only once
const text = new TextEncoder();
const archive: Uint8Array[] = [];
for await (const chunk of create({
  files: [
    { name: 'hello.txt', source: text.encode('Hello!') },
    { name: 'data.json', source: text.encode('{}') },
  ],
  preset: 6,
})) {
  archive.push(chunk);
}

// EXTRACT — returns AsyncIterable<TarEntryWithData>
for await (const entry of extract(archive)) {
  if (entry.type === '0') console.log(entry.name, await entry.text());
}

// LIST — returns AsyncIterable<TarEntry>
for await (const entry of list(archive)) {
  console.log(entry.name, entry.size);
}

// File helpers (Node only, tar-xz/file subpath)
import { createFile, extractFile, listFile } from 'tar-xz/file';
await createFile('archive.tar.xz', { files: [{ name: 'a.txt', source: 'a.txt' }] });
await extractFile('archive.tar.xz', { cwd: './output', strip: 1 });
const entries = await listFile('archive.tar.xz');
```

### nxz — standalone CLI

The package that provides the `nxz` command. It installs `node-liblzma` and `tar-xz` as dependencies:

```bash
# No install needed
npx @oorabona/nxz file.txt              # compress
npx @oorabona/nxz -d file.txt.xz        # decompress
npx @oorabona/nxz -T src/ -o app.tar.xz # create tar.xz archive

# Or install globally
npm install -g @oorabona/nxz
```

## API Reference

### API Comparison with Zlib

The API mirrors Node.js Zlib for easy adoption:

```js
// CommonJS
var lzma = require('node-liblzma');

// TypeScript / ES6 modules
import * as lzma from 'node-liblzma';
```

| Zlib | node-liblzma | Arguments |
|------|--------------|-----------|
| `createGzip` | `createXz` | `([options])` |
| `createGunzip` | `createUnxz` | `([options])` |
| `gzip` | `xz` | `(buf, [options], callback)` |
| `gunzip` | `unxz` | `(buf, [options], callback)` |
| `gzipSync` | `xzSync` | `(buf, [options])` |
| `gunzipSync` | `unxzSync` | `(buf, [options])` |
| - | `xzAsync` | `(buf, [options])` → `Promise<Buffer>` |
| - | `unxzAsync` | `(buf, [options])` → `Promise<Buffer>` |
| - | `xzFile` | `(input, output, [options])` → `Promise<void>` |
| - | `unxzFile` | `(input, output, [options])` → `Promise<void>` |

### Options

| Attribute | Type | Description | Values |
|-----------|------|-------------|--------|
| `check` | number | Integrity check | `check.NONE`, `check.CRC32`, `check.CRC64`, `check.SHA256` |
| `preset` | number | Compression level `0` to `9`, default `preset.DEFAULT` (6). Combine with the extreme flag: `9 \| preset.EXTREME`. Alone, `preset.EXTREME` means level 0 |
| `mode` | number | Compression mode | `mode.FAST`, `mode.NORMAL` |
| `threads` | number | Thread count | `0` = auto (all cores), `1` = single-threaded, `N` = N threads |
| `filters` | array | Filter chain | `filter.LZMA2`, `filter.X86`, `filter.ARM`, etc. |
| `chunkSize` | number | Processing chunk size | Default: 64KB |

For further information, see the [XZ SDK documentation](http://7-zip.org/sdk.html).

## Advanced Configuration

### Thread Support

Multi-threaded compression is available when built with `ENABLE_THREAD_SUPPORT=yes` (default).

| Value | Behavior |
|-------|----------|
| `0` | **Auto-detect**: use all available CPU cores |
| `1` | Single-threaded (default) |
| `N` | Use exactly N threads |

```typescript
import { createXz, hasThreads } from 'node-liblzma';

if (hasThreads()) {
  const compressor = createXz({ threads: 0 }); // auto-detect
}
```

> **Note**: Threads only apply to compression, not decompression.

### Progress Monitoring

Track compression and decompression progress in real-time:

```typescript
import { createXz, createUnxz } from 'node-liblzma';

const compressor = createXz({ preset: 6 });

compressor.on('progress', ({ bytesRead, bytesWritten }) => {
  const ratio = bytesWritten / bytesRead;
  console.log(`Progress: ${bytesRead} in, ${bytesWritten} out (ratio: ${ratio.toFixed(2)})`);
});

inputStream.pipe(compressor).pipe(outputStream);
```

A progress event fires each time the stream produces output, so several input chunks can pass without one. Works with streams, not buffer APIs.

### Concurrency Control with LZMAPool

For production environments with high concurrency needs:

```typescript
import { LZMAPool } from 'node-liblzma';

const pool = new LZMAPool(10); // Max 10 concurrent operations

pool.on('metrics', (metrics) => {
  console.log(`Active: ${metrics.active}, Queued: ${metrics.queued}`);
});

const compressed = await pool.compress(buffer);
const decompressed = await pool.decompress(compressed);
```

### File Compression Helpers

```typescript
import { xzFile, unxzFile } from 'node-liblzma';

await xzFile('input.txt', 'output.txt.xz');
await unxzFile('output.txt.xz', 'restored.txt');

// With options
await xzFile('large-file.bin', 'compressed.xz', { preset: 9, threads: 4 });
```

Handles files > 512MB automatically via streams with lower memory footprint.

### Error Handling

Native decompression succeeds after liblzma confirms the end of the XZ stream. An incomplete stream can report `LZMABufferError` (`errno` 10). `createUnxz()` and `unxzFile()` can deliver decoded bytes before the final error, so wait for successful completion before using streamed output as a complete file.

Typed error classes for precise error handling:

```typescript
import {
  xzAsync, LZMAError, LZMAMemoryError, LZMADataError, LZMAFormatError
} from 'node-liblzma';

try {
  const compressed = await xzAsync(buffer);
} catch (error) {
  if (error instanceof LZMAMemoryError) {
    console.error('Out of memory:', error.message);
  } else if (error instanceof LZMADataError) {
    console.error('Corrupt data:', error.message);
  } else if (error instanceof LZMAFormatError) {
    console.error('Invalid format:', error.message);
  }
}
```

**Available error classes**: `LZMAError` (base), `LZMAMemoryError`, `LZMAMemoryLimitError`, `LZMAFormatError`, `LZMAOptionsError`, `LZMADataError`, `LZMABufferError`, `LZMAProgrammingError`.

### Buffer Size Optimization

```typescript
const stream = createXz({
  preset: lzma.preset.DEFAULT,
  chunkSize: 256 * 1024  // 256KB chunks (default: 64KB)
});
```

| File Size | Recommended chunkSize |
|-----------|-----------------------|
| < 1MB | 64KB (default) |
| 1-10MB | 128-256KB |
| > 10MB | 512KB-1MB |

The native buffer functions reject an input larger than 512 MiB with a `RangeError`. For larger files, use the streaming APIs.

### Async Callback Contract (errno-based)

The low-level native callback follows an errno-style contract matching liblzma behavior:

- **Signature**: `(errno: number, availInAfter: number, availOutAfter: number)`
- **Success**: `errno` is `LZMA_OK` or `LZMA_STREAM_END`
- **Error**: any other `errno` value

High-level APIs remain ergonomic — Promise functions resolve to `Buffer` or reject with `Error`, stream users listen to `error` events.

## Benchmark

All three backends use liblzma. With the same settings, their compressed sizes differ by a few bytes at most. The timings below are examples from one machine.

### Full Comparison (246 KB source code, preset 6)

| Backend | Compress | Decompress | Size | Environment |
|---------|----------|------------|------|-------------|
| **System `xz` 5.8** | 81 ms | 4 ms | 76.7 KB | C binary |
| **nxz native** | 90 ms | 3.4 ms | 76.7 KB | Node.js + C++ addon |
| **nxz WASM** | 86 ms | 7.9 ms | 76.7 KB | Node.js + Emscripten |

### Native vs WASM (nxz -B, preset 6)

| Data | Compress | Decompress | Notes |
|------|----------|------------|-------|
| 1 KB text | WASM 2.8x slower | WASM 4.9x slower | Startup overhead dominates |
| 135 KB binary | ~1:1 | WASM 2x slower | Compression near-parity |
| 246 KB source | ~1:1 | WASM 2.3x slower | Realistic workload |
| 1 MB random | ~1:1 | WASM 1.6x slower | Gap narrows with size |

<details>
<summary><strong>Running benchmarks</strong></summary>

```bash
# Compare nxz (native) vs system xz across file sizes, from a built checkout
./scripts/benchmark.sh
./scripts/benchmark.sh -s 1,50,200 -p 6,9         # custom sizes/presets
./scripts/benchmark.sh -o csv > results.csv        # export as CSV/JSON

# Compare native addon vs WASM backend
nxz --benchmark file.txt
nxz -B -3 large-file.bin                           # with preset 3
```

</details>

### When to Use What

| Scenario | Recommended |
|----------|-------------|
| Browser | WASM (only option) |
| Node.js, performance-critical | Native addon |
| Node.js, no C++ toolchain available | WASM (`node-liblzma/wasm`) |
| Cross-platform scripts | nxz CLI |
| Batch processing many files | System xz |
| CI/CD with Node.js already installed | nxz CLI |

## Installation

```bash
npm install node-liblzma
# or
pnpm add node-liblzma
```

### Node.js support

Requires **Node.js >= 22**. CI builds and tests on **Node 22, 24, and 26** across Linux, macOS, and Windows.

The `>= 22` floor is deliberate and tracks the active Node.js release line:

- Node 20 reached **end-of-life in April 2026** and was dropped in v5.0.0.
- Native builds use **node-gyp 13**, required for the Node 26 Windows toolchain — it drops Node < 22.22.2, so supporting Node 20 and Node 26-on-Windows in a single toolchain isn't possible.

Prebuilt N-API binaries ship for `linux-x64`, `darwin-arm64`, and `win32-x64`; other platforms build from source (see below).

### System Libraries

If prebuilt binaries don't match your platform, install system development libraries:

```bash
# Debian/Ubuntu
sudo apt-get install pkg-config liblzma-dev

# macOS
brew install pkg-config xz

# Windows (automatic download and build)
npm install node-liblzma --build-from-source
```

### Build from Source

```bash
# Force rebuild with default options
npm install node-liblzma --build-from-source

# Disable thread support
ENABLE_THREAD_SUPPORT=no npm install node-liblzma --build-from-source
```

<details>
<summary><strong>Custom XZ installation</strong></summary>

If you compiled XZ outside of node-liblzma:

```bash
export PKG_CONFIG_PATH=$HOME/path/to/lib/pkgconfig   # contains liblzma.pc
export LD_LIBRARY_PATH=$HOME/path/to/lib:$LD_LIBRARY_PATH
npm install
```

</details>

## Testing

```bash
pnpm test              # Run the test suites of all packages
pnpm test:watch        # Watch mode
pnpm test:coverage     # Coverage report of the root package
pnpm type-check        # TypeScript type checking
```

Tests use [Vitest](https://vitest.dev/). The project aims for 100% coverage of the measured code. Generated code, the inline WASM entry point and the `nxz` entry point, which tests run as a separate process, are not measured. Build the project first: see [CONTRIBUTING.md](CONTRIBUTING.md).

## Migration Guide

### v4.x → v5.0

#### Breaking Changes

1. **Node.js >= 22 required** — Node 20 reached end-of-life in April 2026. If you must support Node 20, stay on v4.x.

2. **TypeScript 6** — If your project uses TypeScript, you'll need TS 6.x to compile with this version's type definitions.

#### No API Changes

The JavaScript/TypeScript API is identical to v4.x — `xzAsync`, `unxzAsync`, `createXz`, `createUnxz`, and all other functions work the same way. This is a toolchain-only breaking change.

### v3.x → v4.0

#### Breaking Changes

1. **Default export removed** — The deprecated CommonJS compatibility export is gone

```typescript
// v3.x (deprecated, now removed)
import lzma from 'node-liblzma';

// v4.x (use named imports)
import * as lzma from 'node-liblzma';
// or import individual functions
import { xzAsync, unxzAsync, createXz } from 'node-liblzma';
```

2. **`FlagType` removed** — Use `number` directly for stream flags

```typescript
// v3.x
const flags: FlagType = ...;

// v4.x
const flags: number = ...;
```

#### Non-Breaking Improvements

- Types (`LZMAOptions`, `ProgressInfo`, `XZFileIndex`, etc.) are now re-exported from `src/types.ts` — import paths unchanged
- `PresetType` accepts all preset values (was restricted to `6 | 9`)

### v1.x → v2.0

<details>
<summary><strong>Breaking changes and new features</strong></summary>

#### Breaking Changes

1. **Node.js >= 16** required (was >= 12)
2. **ESM module format** (`import` instead of `require`)
3. **TypeScript source** (CoffeeScript removed)

#### New Features

```typescript
// Promise-based APIs (recommended)
const compressed = await xzAsync(buffer);

// Typed error classes
import { LZMAMemoryError, LZMADataError } from 'node-liblzma';

// Concurrency control
const pool = new LZMAPool(10);
const results = await Promise.all(files.map(f => pool.compress(f)));

// File helpers
await xzFile('input.txt', 'output.txt.xz');
```

#### Tooling Changes

- **Linter**: Biome (replaces ESLint + Prettier)
- **Tests**: Vitest (replaces Mocha)
- **Package Manager**: pnpm recommended

</details>

## Contributing

We welcome contributions! [CONTRIBUTING.md](CONTRIBUTING.md) explains how to build the project, run the tests and open a pull request. [docs/architecture.md](docs/architecture.md) describes how the code is organized.

### Releasing

For maintainers: see [docs/RELEASING.md](docs/RELEASING.md) for the release process (version bump, changelog, npm publish).

## Troubleshooting

<details>
<summary><strong>Build issues</strong></summary>

**"Cannot find liblzma library"** — Install system dev package:
```bash
sudo apt-get install pkg-config liblzma-dev    # Debian/Ubuntu
brew install pkg-config xz                     # macOS
```

**"node-gyp rebuild failed"** — Install build tools:
```bash
sudo apt-get install build-essential python3    # Linux
xcode-select --install                          # macOS
npm install --global windows-build-tools        # Windows
```

**"Prebuilt binary not found"** — Build from source:
```bash
npm install node-liblzma --build-from-source
```

</details>

<details>
<summary><strong>Runtime issues</strong></summary>

**RangeError: Input buffer exceeds maximum size** — The input is larger than 512 MiB. Use streaming:
```typescript
createReadStream('large.bin').pipe(createXz()).pipe(createWriteStream('large.xz'));
```

**LZMAMemoryError** — liblzma could not allocate memory. Use a lower preset.

**LZMAFormatError** — The input is not an `.xz` file.

**LZMADataError** — The compressed data is corrupted. Verify with `file compressed.xz` or `xz -t compressed.xz`.

**Slow on multi-core** — Enable threads: `createXz({ threads: 0 })` (auto-detect cores).

**High memory with concurrency** — Use `LZMAPool` to limit simultaneous operations.

</details>

<details>
<summary><strong>Windows-specific</strong></summary>

**Build fails** — Install Visual Studio Build Tools and set Python:
```powershell
npm install --global windows-build-tools
npm config set python python3
```

**Path issues** — Use `path.join()` instead of hardcoded separators.

</details>

## Related Projects

- [tar-xz](https://www.npmjs.com/package/tar-xz) — Create/extract tar.xz archives (powered by node-liblzma)
- [@oorabona/nxz](https://www.npmjs.com/package/@oorabona/nxz) — Standalone CLI for XZ compression
- [lzma-purejs](https://github.com/cscott/lzma-purejs) — Pure JavaScript LZMA implementation
- [node-xz](https://github.com/robey/node-xz) — Node binding of XZ library
- [lzma-native](https://github.com/addaleax/lzma-native) — Complete XZ library bindings

## Using node-liblzma?

We'd love to hear from you! If you're using node-liblzma in production, a side project, or an interesting use case, feel free to [open a discussion](https://github.com/oorabona/node-liblzma/discussions) or drop a comment on [this thread](https://github.com/oorabona/node-liblzma/issues/94). It helps us understand how the library is used and prioritize features.

## Bugs

If you find one, feel free to contribute and post a new [issue](https://github.com/oorabona/node-liblzma/issues)!
PRs are accepted as well :)

If you compile with threads, you may see warnings about `-Wmissing-field-initializers`.
This is normal and does not prevent threading from being active and working.

## Acknowledgements

Kudos to [addaleax](https://github.com/addaleax) for helping out with C++ stuff!

## License

This software is released under [LGPL-3.0-or-later](LICENSE).
