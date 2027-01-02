#!/usr/bin/env node
/**
 * nxz - Node.js XZ compression CLI
 * A portable xz-like command line tool using node-liblzma
 */

import {
  type BigIntStats,
  closeSync,
  constants,
  createReadStream,
  createWriteStream,
  existsSync,
  fstatSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { type FileHandle, open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { pipeline } from 'node:stream/promises';
import { parseArgs } from 'node:util';
import {
  check,
  createUnxz,
  createXz,
  hasThreads,
  isXZ,
  parseFileIndex,
  preset,
  unxzSync,
  versionString,
  xzSync,
} from 'node-liblzma';
import type { TarEntry } from 'tar-xz';
import {
  createFile as tarCreateFile,
  extractFile as tarExtractFile,
  listFile as tarListFile,
} from 'tar-xz/file';

/** CLI options parsed from arguments */
interface CliOptions {
  compress: boolean;
  decompress: boolean;
  list: boolean;
  benchmark: boolean;
  tar: boolean;
  keep: boolean;
  force: boolean;
  stdout: boolean;
  output: string | null;
  verbose: boolean;
  quiet: boolean;
  help: boolean;
  version: boolean;
  preset: number;
  extreme: boolean;
  strip: number;
  files: string[];
  /** Memory limit for decompression in bytes. undefined = no limit. */
  memlimitDecompress?: bigint;
}

import { parseMemlimitSize } from './memlimit.js';
export { parseMemlimitSize };

/** Size threshold for using streams vs sync (1 MB) */
const STREAM_THRESHOLD_BYTES = 1024 * 1024;

/** Exit codes matching xz conventions */
const EXIT_SUCCESS = 0;
const EXIT_ERROR = 1;
const EXIT_SIGNAL = 128;

/** Track current output file for SIGINT cleanup */
let currentOutputFile: string | null = null;
let currentDecodeStage: {
  directory: string;
  abort: AbortController;
  closed?: Promise<void>;
} | null = null;

/** Global quiet flag for warn() function */
let quietMode = false;

/**
 * Print warning message (respects -q flag)
 */
function warn(message: string): void {
  if (!quietMode) {
    console.error(message);
  }
}

/**
 * Setup SIGINT handler for graceful cleanup
 */
function setupSignalHandlers(): void {
  process.once('SIGINT', async () => {
    const stage = currentDecodeStage;
    if (stage) {
      stage.abort.abort();
      await stage.closed;
    }
    cleanupDecodeStage();
    // Cleanup partial output file if exists
    if (currentOutputFile && existsSync(currentOutputFile)) {
      try {
        unlinkSync(currentOutputFile);
      } catch {
        // Ignore cleanup errors
      }
    }
    // Exit with 128 + signal number (SIGINT = 2)
    process.exit(EXIT_SIGNAL + 2);
  });
}

function cleanupDecodeStage(): void {
  if (currentDecodeStage === null) return;
  try {
    rmSync(currentDecodeStage.directory, { recursive: true, force: true });
  } catch {
    // Keep the original error or signal status.
  } finally {
    currentDecodeStage = null;
  }
}

/**
 * Parse command line arguments
 */
function parseCliArgs(args: string[]): CliOptions {
  // Extract preset from args (e.g., -0 through -9)
  let presetLevel = 6; // default
  const filteredArgs: string[] = [];

  for (const arg of args) {
    const presetMatch = arg.match(/^-(\d)$/);
    if (presetMatch) {
      const digit = presetMatch[1];
      presetLevel = digit !== undefined ? Number.parseInt(digit, 10) : 6;
    } else {
      filteredArgs.push(arg);
    }
  }

  const { values, positionals } = parseArgs({
    args: filteredArgs,
    options: {
      compress: { type: 'boolean', short: 'z', default: false },
      decompress: { type: 'boolean', short: 'd', default: false },
      list: { type: 'boolean', short: 'l', default: false },
      benchmark: { type: 'boolean', short: 'B', default: false },
      tar: { type: 'boolean', short: 'T', default: false },
      keep: { type: 'boolean', short: 'k', default: false },
      force: { type: 'boolean', short: 'f', default: false },
      stdout: { type: 'boolean', short: 'c', default: false },
      output: { type: 'string', short: 'o' },
      strip: { type: 'string', default: '0' },
      verbose: { type: 'boolean', short: 'v', default: false },
      quiet: { type: 'boolean', short: 'q', default: false },
      help: { type: 'boolean', short: 'h', default: false },
      version: { type: 'boolean', short: 'V', default: false },
      extreme: { type: 'boolean', short: 'e', default: false },
      'memlimit-decompress': { type: 'string' },
    },
    allowPositionals: true,
    strict: false,
  });

  const rawMemlimit = values['memlimit-decompress'];
  let memlimitDecompress: bigint | undefined;
  if (typeof rawMemlimit === 'string') {
    try {
      memlimitDecompress = parseMemlimitSize(rawMemlimit);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(`nxz: --memlimit-decompress: ${message}`);
      process.exit(1);
    }
  }

  return {
    compress: values.compress === true,
    decompress: values.decompress === true,
    list: values.list === true,
    benchmark: values.benchmark === true,
    tar: values.tar === true,
    keep: values.keep === true,
    force: values.force === true,
    stdout: values.stdout === true,
    output: typeof values.output === 'string' ? values.output : null,
    verbose: values.verbose === true,
    quiet: values.quiet === true,
    help: values.help === true,
    version: values.version === true,
    preset: presetLevel,
    extreme: values.extreme === true,
    strip: Number.parseInt(String(values.strip ?? '0'), 10),
    files: positionals,
    memlimitDecompress,
  };
}

/**
 * Print help message
 */
function printHelp(): void {
  console.log(`nxz - Node.js XZ compression CLI (using node-liblzma)

Usage: nxz [OPTION]... [FILE]...

Compress or decompress FILEs in the .xz format.

Operation mode:
  -z, --compress    force compression
  -d, --decompress  force decompression
  -l, --list        list information about .xz files
  -B, --benchmark   benchmark native vs WASM compression

Archive mode (tar.xz):
  -T, --tar         treat file as tar.xz archive
                    Auto-detected for .tar.xz and .txz files
  --strip=N         strip N leading path components on extract (default: 0)

Operation modifiers:
  -k, --keep        keep (don't delete) input files
  -f, --force       force overwrite of output file
  -c, --stdout      write to standard output and don't delete input files
  -o, --output=FILE write output to FILE (or directory for tar extract)
  --memlimit-decompress=SIZE
                    limit decompressor memory usage (e.g. 256MiB, 1GiB, 512KB,
                    268435456); use 0 or max for no limit
                    (IEC suffixes 1024-based, SI suffixes 1000-based,
                    integer mantissa only)

Compression presets:
  -0 ... -9         compression preset level (default: 6)
  -e, --extreme     use extreme compression (slower)

Other options:
  -v, --verbose     be verbose (show progress)
  -q, --quiet       suppress warnings
  -h, --help        display this help and exit
  -V, --version     display version information and exit

With no FILE, or when FILE is -, read standard input.

Examples:
  nxz file.txt              compress file.txt to file.txt.xz
  nxz -d file.xz            decompress file.xz
  nxz -T -z dir/            create dir.tar.xz from dir/
  nxz -l archive.tar.xz     list contents of archive
  nxz -d archive.tar.xz     extract archive to current directory
  nxz -d -o dest/ arch.txz  extract archive to dest/

Report bugs at: https://github.com/oorabona/node-liblzma/issues`);
}

/**
 * Print version information
 */
function printVersion(): void {
  // Read package.json for nxz version
  const packageJsonPath = new URL('../package.json', import.meta.url);
  let nxzVersion = 'unknown';
  try {
    const pkg = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
    nxzVersion = pkg.version;
  } catch {
    // Ignore error, use 'unknown'
  }

  const threadSupport = hasThreads() ? 'yes' : 'no';
  const year = new Date().getFullYear();
  console.log(`nxz ${nxzVersion}
node-liblzma using liblzma ${versionString()}
Thread support: ${threadSupport}

Copyright (C) ${year} Olivier ORABONA
License: LGPL-3.0-or-later`);
}

/**
 * Check if file is a tar.xz archive based on extension
 */
function isTarXzFile(filename: string): boolean {
  return filename.endsWith('.tar.xz') || filename.endsWith('.txz');
}

/**
 * Determine operation mode based on options and file extension
 */

/**
 * Determine tar sub-mode based on options and filename extension.
 */
function determineTarMode(
  options: CliOptions,
  filename: string
): 'tar-list' | 'tar-create' | 'tar-extract' {
  if (options.list) return 'tar-list';
  if (options.decompress) return 'tar-extract';
  if (options.compress) return 'tar-create';
  // Auto-detect: if file looks like a tar.xz archive, extract; otherwise create
  if (isTarXzFile(filename)) return 'tar-extract';
  return 'tar-create';
}

function determineMode(
  options: CliOptions,
  filename: string
): 'compress' | 'decompress' | 'list' | 'benchmark' | 'tar-list' | 'tar-create' | 'tar-extract' {
  if (options.benchmark) return 'benchmark';

  // Tar mode: explicit -T flag or auto-detected from extension
  if (options.tar || isTarXzFile(filename)) {
    return determineTarMode(options, filename);
  }

  if (options.list) return 'list';
  if (options.decompress) return 'decompress';
  if (options.compress) return 'compress';

  // Auto-detect from extension
  if (filename.endsWith('.xz') || filename.endsWith('.lzma')) {
    return 'decompress';
  }
  return 'compress';
}

/**
 * Get output filename based on operation mode
 */
function getOutputFilename(inputFile: string, mode: 'compress' | 'decompress'): string {
  if (mode === 'compress') {
    return `${inputFile}.xz`;
  }
  // Decompress: remove .xz or .lzma extension
  if (inputFile.endsWith('.xz')) {
    return inputFile.slice(0, -3);
  }
  if (inputFile.endsWith('.lzma')) {
    return inputFile.slice(0, -5);
  }
  return `${inputFile}.out`;
}

/**
 * Format bytes to human-readable string
 */
function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GiB`;
}

/**
 * List information about an XZ file
 */
function listFile(filename: string, options: CliOptions): number {
  try {
    const data = readFileSync(filename);
    const info = parseFileIndex(data);

    const ratio =
      info.compressedSize > 0
        ? ((1 - info.uncompressedSize / info.compressedSize) * -100).toFixed(1)
        : '0.0';

    const checkNames: Record<number, string> = {
      [check.NONE]: 'None',
      [check.CRC32]: 'CRC32',
      [check.CRC64]: 'CRC64',
      [check.SHA256]: 'SHA-256',
    };
    const checkName = checkNames[info.check] ?? `Unknown(${info.check})`;

    if (options.verbose) {
      console.log(`File: ${filename}`);
      console.log(`  Streams:        ${info.streamCount}`);
      console.log(`  Blocks:         ${info.blockCount}`);
      console.log(`  Compressed:     ${formatBytes(info.compressedSize)}`);
      console.log(`  Uncompressed:   ${formatBytes(info.uncompressedSize)}`);
      console.log(`  Ratio:          ${ratio}%`);
      console.log(`  Check:          ${checkName}`);
      console.log(`  Memory needed:  ${formatBytes(info.memoryUsage)}`);
    } else {
      // Compact format similar to xz -l
      console.log('Strms  Blocks   Compressed Uncompressed  Ratio  Check   Filename');
      console.log(
        `    ${info.streamCount}       ${info.blockCount}  ${formatBytes(info.compressedSize).padStart(12)}  ${formatBytes(info.uncompressedSize).padStart(12)}  ${ratio.padStart(5)}%  ${checkName.padEnd(6)}  ${filename}`
      );
    }

    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: ${filename}: ${message}`);
    return EXIT_ERROR;
  }
}

/**
 * Compress a file
 */

/** Resolve output file and check for overwrites. Returns null for stdout mode. */
function resolveOutputFile(
  inputFile: string,
  mode: 'compress' | 'decompress',
  options: CliOptions
): string | null {
  if (options.stdout) return null;
  return options.output ?? getOutputFilename(inputFile, mode);
}

/** Attach verbose progress tracking to a stream. */
function attachProgress(
  stream: {
    on(event: 'progress', cb: (p: { bytesRead: number; bytesWritten: number }) => void): void;
  },
  inputFile: string,
  totalSize: number
): void {
  let lastPercent = -1;
  stream.on('progress', ({ bytesRead, bytesWritten }) => {
    const percent = Math.floor((bytesRead / totalSize) * 100);
    if (percent !== lastPercent) {
      lastPercent = percent;
      process.stderr.write(
        `\r${inputFile}: ${percent}% (${formatBytes(bytesRead)} -> ${formatBytes(bytesWritten)})`
      );
    }
  });
}

/** Clean up a partial output file and reset tracking state. */
function cleanupPartialOutput(outputFile: string | null): void {
  if (outputFile && existsSync(outputFile)) {
    try {
      unlinkSync(outputFile);
    } catch {
      // Ignore cleanup errors
    }
  }
  currentOutputFile = null;
}

/** Read file content using fd-based operations (avoids TOCTOU race). Returns [data, fileSize]. */
function readFileSafe(inputFile: string): { data: Buffer; size: number } {
  const fd = openSync(inputFile, 'r');
  try {
    const size = fstatSync(fd).size;
    const data = readFileSync(fd);
    return { data, size };
  } finally {
    closeSync(fd);
  }
}

/** Write compressed/decompressed output to stdout or file. */
function writeOutput(output: Buffer | Uint8Array, outputFile: string | null): void {
  if (outputFile) {
    writeFileSync(outputFile, output);
  } else {
    process.stdout.write(output);
  }
}

/** Delete the original file after successful compression/decompression. */
function removeOriginalIfNeeded(inputFile: string, options: CliOptions): void {
  if (!options.keep && !options.stdout) {
    unlinkSync(inputFile);
  }
}

async function compressFile(inputFile: string, options: CliOptions): Promise<number> {
  const outputFile = resolveOutputFile(inputFile, 'compress', options);

  if (outputFile && existsSync(outputFile) && !options.force) {
    warn(`nxz: ${outputFile}: File already exists; use -f to overwrite`);
    return EXIT_ERROR;
  }

  currentOutputFile = outputFile;

  try {
    const { data, size } = readFileSafe(inputFile);
    const presetValue = options.extreme ? options.preset | preset.EXTREME : options.preset;

    if (!outputFile || size <= STREAM_THRESHOLD_BYTES) {
      // Stdout or small file: sync compression
      const compressed = xzSync(data, { preset: presetValue });
      writeOutput(compressed, outputFile);
    } else {
      // Large file: stream compression with optional progress
      const compressor = createXz({ preset: presetValue });
      if (options.verbose) {
        attachProgress(compressor, inputFile, size);
      }
      await pipeline(createReadStream(inputFile), compressor, createWriteStream(outputFile));
      if (options.verbose) {
        process.stderr.write('\n');
      }
    }

    removeOriginalIfNeeded(inputFile, options);
    currentOutputFile = null;
    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: ${inputFile}: ${message}`);
    cleanupPartialOutput(outputFile);
    return EXIT_ERROR;
  }
}

function openDecodeDestination(outputFile: string, force: boolean): number {
  if (force) {
    try {
      // Check the opened file before writing. A FIFO must not block this check.
      return openSync(outputFile, constants.O_WRONLY | constants.O_NONBLOCK);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }
  }
  try {
    return openSync(outputFile, 'wx');
  } catch (err) {
    if (!force && (err as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`${outputFile}: File already exists; use -f to overwrite`);
    }
    throw err;
  }
}

function publishDecodedFile(
  outputFile: string,
  force: boolean,
  input: BigIntStats,
  write: (fd: number) => void
): void {
  const fd = openDecodeDestination(outputFile, force);
  try {
    const output = fstatSync(fd, { bigint: true });
    if (!output.isFile()) throw new Error(`${outputFile}: Not a regular file`);
    if (input.dev === output.dev && input.ino === output.ino) {
      throw new Error(`${outputFile}: Input and output are the same file`);
    }
    ftruncateSync(fd, 0);
    write(fd);
  } finally {
    closeSync(fd);
  }
}

function copyDecodedFile(stageFile: string, output: number): void {
  const stage = openSync(stageFile, 'r');
  try {
    const buffer = Buffer.alloc(64 * 1024);
    for (let size = readSync(stage, buffer); size > 0; size = readSync(stage, buffer)) {
      writeFileSync(output, buffer.subarray(0, size));
    }
  } finally {
    closeSync(stage);
  }
}

async function stageDecodedFile(
  source: FileHandle,
  inputFile: string,
  size: number,
  options: CliOptions
): Promise<string> {
  const stage: NonNullable<typeof currentDecodeStage> = {
    directory: mkdtempSync(join(tmpdir(), 'nxz-')),
    abort: new AbortController(),
  };
  currentDecodeStage = stage;
  const stageFile = join(stage.directory, 'output');
  const decompressor = createUnxz({ memlimit: options.memlimitDecompress });
  if (options.verbose) attachProgress(decompressor, inputFile, size);
  const input = source.createReadStream({ autoClose: false, start: 0 });
  const output = createWriteStream(stageFile, { flags: 'wx', mode: 0o600 });
  stage.closed = new Promise((resolve) => {
    output.once('close', resolve);
  });
  try {
    await pipeline(input, decompressor, output, { signal: stage.abort.signal });
  } finally {
    await stage.closed;
  }
  stage.abort.signal.throwIfAborted();
  if (options.verbose) process.stderr.write('\n');
  return stageFile;
}

async function decompressFile(inputFile: string, options: CliOptions): Promise<number> {
  const outputFile = resolveOutputFile(inputFile, 'decompress', options);

  if (outputFile && existsSync(outputFile) && !options.force) {
    warn(`nxz: ${outputFile}: File already exists; use -f to overwrite`);
    return EXIT_ERROR;
  }

  try {
    const source = await open(inputFile, 'r');
    const fd = source.fd;
    try {
      const input = fstatSync(fd, { bigint: true });
      const header = Buffer.alloc(6);
      const headerSize = readSync(fd, header, 0, header.length, 0);
      if (!isXZ(header.subarray(0, headerSize))) {
        warn(`nxz: ${inputFile}: File format not recognized`);
        return EXIT_ERROR;
      }
      if (!outputFile || input.size <= STREAM_THRESHOLD_BYTES) {
        const decompressed = unxzSync(readFileSync(fd), { memlimit: options.memlimitDecompress });
        if (outputFile) {
          publishDecodedFile(outputFile, options.force, input, (output) => {
            writeFileSync(output, decompressed);
          });
        } else {
          process.stdout.write(decompressed);
        }
      } else {
        const stageFile = await stageDecodedFile(source, inputFile, Number(input.size), options);
        publishDecodedFile(outputFile, options.force, input, (output) => {
          copyDecodedFile(stageFile, output);
        });
      }
    } finally {
      await source.close();
    }

    removeOriginalIfNeeded(inputFile, options);
    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: ${inputFile}: ${message}`);
    return EXIT_ERROR;
  } finally {
    cleanupDecodeStage();
  }
}

/**
 * Process a single file
 */

/** Measure execution time of an async function in milliseconds. */
async function measureAsync<T>(fn: () => Promise<T>): Promise<{ result: T; ms: number }> {
  const start = performance.now();
  const result = await fn();
  return { result, ms: performance.now() - start };
}

/** Measure execution time of a sync function in milliseconds. */
function measureSync<T>(fn: () => T): { result: T; ms: number } {
  const start = performance.now();
  const result = fn();
  return { result, ms: performance.now() - start };
}

/** Format milliseconds for display. */
function formatMs(ms: number): string {
  if (ms < 1) return `${(ms * 1000).toFixed(0)} µs`;
  if (ms < 1000) return `${ms.toFixed(1)} ms`;
  return `${(ms / 1000).toFixed(2)} s`;
}

/** Format a ratio as "Nx faster" or "Nx slower". */
function formatSpeedup(baseline: number, candidate: number): string {
  if (candidate === 0 || baseline === 0) return 'N/A';
  const ratio = baseline / candidate;
  if (ratio >= 1) return `${ratio.toFixed(1)}x faster`;
  return `${(1 / ratio).toFixed(1)}x slower`;
}

/**
 * Benchmark native vs WASM compression/decompression on a file.
 */
async function benchmarkFile(inputFile: string, options: CliOptions): Promise<number> {
  // Initialize WASM module with Node.js file-based loader
  const {
    initModule,
    resetModule,
    xzAsync: wasmXzAsync,
    unxzAsync: wasmUnxzAsync,
  } = await import('node-liblzma/wasm');
  const { readFileSync: fsReadFileSync } = await import('node:fs');
  const { fileURLToPath } = await import('node:url');

  const wasmPath = fileURLToPath(import.meta.resolve('node-liblzma/wasm/liblzma.wasm'));

  resetModule();
  await initModule(async () => {
    const { default: createLZMA } = await import('node-liblzma/wasm/liblzma.js');
    const wasmBinary = fsReadFileSync(wasmPath);
    return (await createLZMA({ wasmBinary })) as import('node-liblzma/wasm').LZMAModule;
  });

  const { data, size } = readFileSafe(inputFile);
  const presetValue = options.extreme ? options.preset | preset.EXTREME : options.preset;

  console.error(
    `\nBenchmark: ${inputFile} (${formatBytes(size)}, preset ${options.preset}${options.extreme ? 'e' : ''})\n`
  );

  // --- Compression ---
  const nativeCompress = measureSync(() => xzSync(data, { preset: presetValue }));
  const wasmCompress = await measureAsync(() => wasmXzAsync(data, { preset: presetValue }));

  // --- Decompression ---
  const memlimitOpts =
    options.memlimitDecompress !== undefined ? { memlimit: options.memlimitDecompress } : undefined;
  const nativeDecompress = measureSync(() => unxzSync(nativeCompress.result, memlimitOpts));
  const wasmDecompress = await measureAsync(() => wasmUnxzAsync(wasmCompress.result, memlimitOpts));

  // --- Verify correctness ---
  const nativeOk = Buffer.compare(nativeDecompress.result, data) === 0;
  const wasmOk = Buffer.compare(Buffer.from(wasmDecompress.result), data) === 0;

  // --- Cross-decompression ---
  const crossNativeToWasm = await measureAsync(() =>
    wasmUnxzAsync(nativeCompress.result, memlimitOpts)
  );
  const crossWasmToNative = measureSync(() =>
    unxzSync(Buffer.from(wasmCompress.result), memlimitOpts)
  );
  const crossOk1 = Buffer.compare(Buffer.from(crossNativeToWasm.result), data) === 0;
  const crossOk2 = Buffer.compare(crossWasmToNative.result, data) === 0;

  // --- Output table ---
  const col1 = 22;
  const col2 = 16;
  const col3 = 16;
  const col4 = 18;
  const sep = '-'.repeat(col1 + col2 + col3 + col4 + 7);

  const row = (label: string, native: string, wasm: string, diff: string) =>
    `  ${label.padEnd(col1)} ${native.padStart(col2)} ${wasm.padStart(col3)} ${diff.padStart(col4)}`;

  console.error(sep);
  console.error(row('', 'Native', 'WASM', 'Comparison'));
  console.error(sep);
  console.error(
    row(
      'Compress time',
      formatMs(nativeCompress.ms),
      formatMs(wasmCompress.ms),
      formatSpeedup(wasmCompress.ms, nativeCompress.ms)
    )
  );
  console.error(
    row(
      'Compressed size',
      formatBytes(nativeCompress.result.length),
      formatBytes(wasmCompress.result.length),
      nativeCompress.result.length === wasmCompress.result.length
        ? 'identical'
        : `${((wasmCompress.result.length / nativeCompress.result.length - 1) * 100).toFixed(1)}%`
    )
  );
  console.error(
    row(
      'Decompress time',
      formatMs(nativeDecompress.ms),
      formatMs(wasmDecompress.ms),
      formatSpeedup(wasmDecompress.ms, nativeDecompress.ms)
    )
  );
  console.error(row('Roundtrip OK', nativeOk ? 'YES' : 'FAIL', wasmOk ? 'YES' : 'FAIL', ''));
  console.error(sep);
  console.error(
    row('Cross: Native→WASM', '', formatMs(crossNativeToWasm.ms), crossOk1 ? 'OK' : 'FAIL')
  );
  console.error(
    row('Cross: WASM→Native', formatMs(crossWasmToNative.ms), '', crossOk2 ? 'OK' : 'FAIL')
  );
  console.error(sep);

  const allOk = nativeOk && wasmOk && crossOk1 && crossOk2;
  console.error(
    `\n  Verdict: ${allOk ? 'ALL PASS — Both backends produce valid output' : 'FAIL — Data mismatch detected'}\n`
  );

  // Reset WASM module to not interfere with other operations
  resetModule();

  return allOk ? EXIT_SUCCESS : EXIT_ERROR;
}

/**
 * List contents of a tar.xz archive
 */

/**
 * Format a tar entry for verbose listing output.
 */
function formatTarEntryVerbose(entry: TarEntry): string {
  const typeChar = entry.type === '5' ? 'd' : '-';
  const modeStr = entry.mode?.toString(8).padStart(4, '0') ?? '0644';
  const size = formatBytes(entry.size).padStart(10);
  const date = entry.mtime ? new Date(entry.mtime * 1000).toISOString().slice(0, 16) : '';
  return `${typeChar}${modeStr} ${size} ${date} ${entry.name}`;
}

async function listTarFile(filename: string, options: CliOptions): Promise<number> {
  try {
    const entries: TarEntry[] = await tarListFile(filename);

    if (options.verbose) {
      for (const entry of entries) {
        console.log(formatTarEntryVerbose(entry));
      }
    } else {
      for (const entry of entries) {
        console.log(entry.name);
      }
    }

    if (!options.quiet) {
      console.error(`\nTotal: ${entries.length} entries`);
    }

    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: ${filename}: ${message}`);
    return EXIT_ERROR;
  }
}

/**
 * Create a tar.xz archive from files/directories
 */
function findCommonParent(paths: string[]): string {
  if (paths.length === 0) return process.cwd();
  if (paths.length === 1) {
    const p = paths[0];
    if (p === undefined) return process.cwd();
    return p;
  }
  const parts = paths.map((p) => p.split('/'));
  const common: string[] = [];
  const first = parts[0];
  if (first === undefined) return process.cwd();
  for (let i = 0; i < first.length; i++) {
    const segment = first[i];
    if (segment !== undefined && parts.every((p) => p[i] === segment)) {
      common.push(segment);
    } else {
      break;
    }
  }
  return common.join('/') || '/';
}

/**
 * Resolve the output filename for tar archive creation.
 * Returns the output path, or null if the file exists and -f was not given.
 */
function resolveTarOutput(
  files: string[],
  options: CliOptions,
  pathModule: typeof import('node:path')
): string | null {
  let outputFile = options.output;
  if (!outputFile) {
    // Invariant violation must fail-fast: an empty `files` array would
    // otherwise silently produce an output named `.tar.xz` (just the
    // suffix). Throw with a descriptive message so callers learn the
    // contract instead of inheriting a degenerate output name.
    const firstFile = files[0];
    if (firstFile === undefined) {
      throw new Error(
        'resolveTarOutput requires at least one input file when no output path is provided'
      );
    }
    const base = pathModule.basename(firstFile).replace(/\/$/, '');
    outputFile = `${base}.tar.xz`;
  }

  if (existsSync(outputFile) && !options.force) {
    warn(`nxz: ${outputFile}: File already exists; use -f to overwrite`);
    return null;
  }

  return outputFile;
}

/**
 * Determine the working directory (common parent) for tar archive creation.
 */
function resolveArchiveCwd(
  resolvedFiles: string[],
  pathModule: typeof import('node:path')
): string {
  const firstFile = resolvedFiles[0];
  if (resolvedFiles.length === 1 && firstFile !== undefined && statSync(firstFile).isDirectory()) {
    return firstFile;
  }
  const parents = resolvedFiles.map((f) => (statSync(f).isDirectory() ? f : pathModule.dirname(f)));
  if (parents.length === 1) {
    const parent = parents[0];
    return parent !== undefined ? parent : findCommonParent(resolvedFiles);
  }
  return findCommonParent(parents);
}

/**
 * Collect all files to include in a tar archive, relative to cwd.
 */

/**
 * Build the relative archive path for a directory entry.
 */
function buildEntryPath(
  entry: { parentPath: string; name: string },
  dirAbsPath: string,
  dirRelative: string
): string {
  const entryPath =
    entry.parentPath === dirAbsPath
      ? entry.name
      : `${entry.parentPath.slice(dirAbsPath.length + 1)}/${entry.name}`;
  return dirRelative ? `${dirRelative}/${entryPath}` : entryPath;
}

async function collectArchiveFiles(
  resolvedFiles: string[],
  cwd: string,
  pathModule: typeof import('node:path')
): Promise<string[]> {
  const filesToArchive: string[] = [];
  for (const file of resolvedFiles) {
    if (statSync(file).isDirectory()) {
      const { readdirSync } = await import('node:fs');
      const entries = readdirSync(file, { recursive: true, withFileTypes: true });
      const dirRelative = pathModule.relative(cwd, file);
      for (const entry of entries) {
        if (entry.isFile()) {
          filesToArchive.push(buildEntryPath(entry, file, dirRelative));
        }
      }
    } else {
      filesToArchive.push(pathModule.relative(cwd, file));
    }
  }
  return filesToArchive;
}

async function createTarFile(files: string[], options: CliOptions): Promise<number> {
  try {
    const path = await import('node:path');

    const outputFile = resolveTarOutput(files, options, path);
    if (!outputFile) return EXIT_ERROR;

    currentOutputFile = outputFile;

    // Resolve all files to absolute paths for consistent handling
    const resolvedFiles = files.map((f) => path.resolve(f));
    const cwd = resolveArchiveCwd(resolvedFiles, path);
    const filesToArchive = await collectArchiveFiles(resolvedFiles, cwd, path);

    const presetValue = options.extreme ? options.preset | preset.EXTREME : options.preset;

    if (options.verbose) {
      console.error(`Creating ${outputFile} from ${filesToArchive.length} files...`);
    }

    // Map relative file names to TarSourceFile objects (source = absolute fs path)
    const tarFiles = filesToArchive.map((relPath) => ({
      name: relPath,
      source: path.resolve(cwd, relPath),
    }));

    await tarCreateFile(outputFile, {
      files: tarFiles,
      preset: presetValue,
    });

    if (options.verbose) {
      const stats = statSync(outputFile);
      console.error(`Created ${outputFile} (${formatBytes(stats.size)})`);
    }

    currentOutputFile = null;
    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: ${message}`);
    cleanupPartialOutput(currentOutputFile);
    return EXIT_ERROR;
  }
}

/**
 * Extract a tar.xz archive
 */
async function extractTarFile(filename: string, options: CliOptions): Promise<number> {
  try {
    // Determine output directory
    const outputDir = options.output ?? process.cwd();

    // Create output directory if it doesn't exist
    if (!existsSync(outputDir)) {
      const { mkdirSync } = await import('node:fs');
      mkdirSync(outputDir, { recursive: true });
    }

    if (options.verbose) {
      console.error(`Extracting ${filename} to ${outputDir}...`);
      // List entries first for verbose output (separate pass; list is cheap)
      const entries = await tarListFile(filename);
      for (const entry of entries) {
        console.error(`  ${entry.name}`);
      }
      console.error(`\nExtracting ${entries.length} entries`);
    }

    await tarExtractFile(filename, {
      cwd: outputDir,
      strip: options.strip,
    });

    // Delete original if not keeping
    removeOriginalIfNeeded(filename, options);

    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: ${filename}: ${message}`);
    return EXIT_ERROR;
  }
}

async function processFile(filename: string, options: CliOptions): Promise<number> {
  // Check file exists
  if (!existsSync(filename)) {
    warn(`nxz: ${filename}: No such file or directory`);
    return EXIT_ERROR;
  }

  const isDir = statSync(filename).isDirectory();
  const mode = determineMode(options, filename);

  // Directories are only allowed for tar-create mode
  if (isDir && mode !== 'tar-create') {
    warn(`nxz: ${filename}: Is a directory, skipping`);
    return EXIT_ERROR;
  }

  switch (mode) {
    case 'list':
      return listFile(filename, options);
    case 'benchmark':
      return benchmarkFile(filename, options);
    case 'compress':
      return compressFile(filename, options);
    case 'decompress':
      return decompressFile(filename, options);
    case 'tar-list':
      return listTarFile(filename, options);
    case 'tar-extract':
      return extractTarFile(filename, options);
    case 'tar-create':
      // tar-create is handled separately since it takes multiple files
      return EXIT_SUCCESS;
  }
}

/**
 * Read from stdin and process
 */
async function processStdin(options: CliOptions): Promise<number> {
  const chunks: Buffer[] = [];

  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }

  const input = Buffer.concat(chunks);
  const mode = options.decompress ? 'decompress' : 'compress';
  const decompressOpts =
    options.memlimitDecompress !== undefined ? { memlimit: options.memlimitDecompress } : undefined;

  try {
    if (mode === 'compress') {
      const presetValue = options.extreme ? options.preset | preset.EXTREME : options.preset;
      const compressed = xzSync(input, { preset: presetValue });
      process.stdout.write(compressed);
    } else {
      if (!isXZ(input)) {
        warn('nxz: (stdin): File format not recognized');
        return EXIT_ERROR;
      }
      const decompressed = unxzSync(input, decompressOpts);
      process.stdout.write(decompressed);
    }
    return EXIT_SUCCESS;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warn(`nxz: (stdin): ${message}`);
    return EXIT_ERROR;
  }
}

/**
 * Main entry point
 */

/**
 * Process a list of files sequentially, returning the first non-success exit code (or success).
 */
async function processFileList(files: string[], options: CliOptions): Promise<number> {
  let exitCode = EXIT_SUCCESS;
  for (const file of files) {
    if (file === '-') {
      const code = await processStdin(options);
      if (code !== EXIT_SUCCESS) exitCode = code;
    } else {
      const code = await processFile(file, options);
      if (code !== EXIT_SUCCESS) exitCode = code;
    }
  }
  return exitCode;
}

async function main(): Promise<void> {
  // Setup signal handlers for graceful cleanup
  setupSignalHandlers();

  const options = parseCliArgs(process.argv.slice(2));

  // Set global quiet mode
  quietMode = options.quiet;

  // Handle help and version first
  if (options.help) {
    printHelp();
    process.exit(EXIT_SUCCESS);
  }

  if (options.version) {
    printVersion();
    process.exit(EXIT_SUCCESS);
  }

  // No files: read from stdin
  if (options.files.length === 0 || (options.files.length === 1 && options.files[0] === '-')) {
    const exitCode = await processStdin(options);
    process.exit(exitCode);
  }

  // Check for tar-create mode: -T with files that aren't .tar.xz archives.
  // The stdin check above already exits when files.length === 0, so reaching
  // here means files[0] is defined. Fail-fast on a future invariant breach
  // (e.g. argument-parsing changes) instead of silently dispatching with an
  // empty filename.
  const firstFile = options.files[0];
  if (firstFile === undefined) {
    throw new Error('Internal error: expected at least one input file after stdin handling');
  }
  const mode = determineMode(options, firstFile);
  if (mode === 'tar-create') {
    const exitCode = await createTarFile(options.files, options);
    process.exit(exitCode);
  }

  // Process each file
  const exitCode = await processFileList(options.files, options);
  process.exit(exitCode);
}

// Run main
main().catch((err) => {
  console.error(`nxz: ${err.message}`);
  process.exit(EXIT_ERROR);
});
