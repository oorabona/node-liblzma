# Architecture

This repository is a pnpm workspace with three npm packages.

| Package | Location | Role | Depends on |
|---------|----------|------|------------|
| `node-liblzma` | repository root | XZ compression for Node.js and browsers | liblzma |
| `tar-xz` | `packages/tar-xz` | Create, extract and list `.tar.xz` archives | `node-liblzma` |
| `@oorabona/nxz` | `packages/nxz` | `nxz` command-line tool | `node-liblzma`, `tar-xz` |

Each package has its own version and release. See [RELEASING.md](RELEASING.md).

## Two backends

`node-liblzma` exposes liblzma through two backends, compiled from the same C library.

```text
                 liblzma (C)
                /           \
   C++ addon (Node-API)    Emscripten (WebAssembly)
   src/bindings/           src/wasm/
          |                     |
   src/lzma.ts             src/lzma.browser.ts
   Node.js streams         Web streams
```

The `exports` field of `package.json` selects the backend. There is no runtime switch.

| Import | Resolves to | Backend |
|--------|-------------|---------|
| `node-liblzma` in Node.js | `src/lzma.ts` | Native addon |
| `node-liblzma` under the `browser` condition | `src/lzma.browser.ts` | WebAssembly |
| `node-liblzma/wasm` | `src/wasm/index.ts` | WebAssembly |
| `node-liblzma/inline` | `src/lzma.inline.ts` | WebAssembly, embedded as base64 |

Both backends offer the buffer functions, `createXz()` and `createUnxz()`. The browser build has no synchronous compression, file helpers or Node.js stream classes. See [BROWSER.md](BROWSER.md).

## Native backend

- `src/bindings/node-liblzma.cpp` wraps one liblzma stream and runs asynchronous work on the libuv thread pool. `module.cpp` exports the constants and the utility functions.
- `src/lzma.ts` builds the `Transform` streams, the buffer functions and the file helpers on top of it.
- `src/pool.ts` limits the number of concurrent operations.
- `src/errors.ts` maps liblzma return codes to error classes.

`node-gyp-build` loads a prebuilt binary when one matches the platform: `linux-x64`, `darwin-arm64` or `win32-x64`. Otherwise `binding.gyp` compiles the addon. By default, Linux and macOS use the system liblzma through `pkg-config`; Windows builds liblzma from source with CMake. `scripts/binding_config.py` holds these defaults.

`xz-version.json` pins the bundled XZ version. `scripts/download_xz_from_github.py` downloads it into `deps/`, which git ignores.

The project uses node-gyp because prebuildify, which packages the prebuilt binaries, requires it.

## WebAssembly backend

`src/wasm/build.sh` compiles liblzma with Emscripten into `liblzma.js` and `liblzma.wasm`. Git ignores both. `scripts/generate-wasm-inline.js` produces the base64 module used by `node-liblzma/inline`.

`src/wasm/bindings.ts` holds one module instance, shared by all operations, with a memory limit of 256 MiB. Buffer functions initialize it when needed. Streams and version functions need `initModule()` first.

## tar-xz

`packages/tar-xz/src/tar/` contains the TAR format code shared by both platforms: headers, checksums and PAX attributes.

- **Node.js:** `extract()` and `list()` parse the archive as it is decompressed. `create()` streams its output but reads each source file into memory.
- **Browser:** `create()`, `extract()` and `list()` hold the whole archive in memory.
- **Disk access:** `tar-xz/file` adds `createFile()`, `extractFile()` and `listFile()`, for Node.js only. Path checks are in `src/node/file.ts` and described in [SECURITY.md](../packages/tar-xz/SECURITY.md).

## nxz

`packages/nxz/src/nxz.ts` parses the arguments, chooses a mode from the options and the file extension, then calls `node-liblzma` or `tar-xz/file`. Only `--benchmark` uses the WebAssembly backend.
