/**
 * Tests for nxz CLI tool
 */

import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isXZ, unxzSync, xzSync } from 'node-liblzma';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const NXZ_PATH = join(import.meta.dirname, '..', 'lib', 'nxz.js');

/**
 * Run nxz CLI and return result
 */
function runNxz(
  args: string[],
  options?: { cwd?: string; input?: Buffer; tempBase?: string }
): {
  stdout: string;
  stderr: string;
  exitCode: number;
} {
  try {
    const result = execFileSync('node', [NXZ_PATH, ...args], {
      cwd: options?.cwd,
      env: options?.tempBase
        ? {
            ...process.env,
            TMPDIR: options.tempBase,
            TMP: options.tempBase,
            TEMP: options.tempBase,
          }
        : process.env,
      input: options?.input,
      encoding: 'buffer',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return {
      stdout: result.toString('utf-8'),
      stderr: '',
      exitCode: 0,
    };
  } catch (err: unknown) {
    const error = err as { stdout?: Buffer; stderr?: Buffer; status?: number };
    return {
      stdout: error.stdout?.toString('utf-8') ?? '',
      stderr: error.stderr?.toString('utf-8') ?? '',
      exitCode: error.status ?? 1,
    };
  }
}

/**
 * Run nxz CLI and capture binary stdout
 */
function runNxzBinary(
  args: string[],
  options?: { cwd?: string; input?: Buffer }
): {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
} {
  try {
    const result = execFileSync('node', [NXZ_PATH, ...args], {
      cwd: options?.cwd,
      input: options?.input,
      encoding: 'buffer',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return {
      stdout: result,
      stderr: '',
      exitCode: 0,
    };
  } catch (err: unknown) {
    const error = err as { stdout?: Buffer; stderr?: Buffer; status?: number };
    return {
      stdout: error.stdout ?? Buffer.alloc(0),
      stderr: error.stderr?.toString('utf-8') ?? '',
      exitCode: error.status ?? 1,
    };
  }
}

describe('nxz CLI', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'nxz-test-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  describe('Help and Version', () => {
    it('should display help with --help', () => {
      // Arrange & Act
      const result = runNxz(['--help']);

      // Assert
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('nxz - Node.js XZ compression CLI');
      expect(result.stdout).toContain('Usage:');
      expect(result.stdout).toContain('--compress');
      expect(result.stdout).toContain('--decompress');
    });

    it('should display help with -h', () => {
      // Arrange & Act
      const result = runNxz(['-h']);

      // Assert
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('nxz - Node.js XZ compression CLI');
    });

    it('lists tar example with derived output name (regression: PR #134)', () => {
      // Regression guard: PR #134 fixed the --help example so that
      // `nxz -T -z dir/` shows `dir.tar.xz` (derived from input) instead
      // of the stale `archive.tar.xz` hardcoded placeholder.
      const result = runNxz(['--help']);

      expect(result.exitCode).toBe(0);
      expect(result.stdout).toContain('nxz -T -z dir/            create dir.tar.xz from dir/');
    });

    it('should display version with --version', () => {
      // Arrange & Act
      const result = runNxz(['--version']);

      // Assert
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/nxz \d+\.\d+\.\d+/);
      expect(result.stdout).toContain('liblzma');
      expect(result.stdout).toMatch(/Thread support: (yes|no)/);
    });

    it('should display version with -V', () => {
      // Arrange & Act
      const result = runNxz(['-V']);

      // Assert
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toMatch(/nxz \d+\.\d+\.\d+/);
    });
  });

  describe('Compression', () => {
    describe('Given a text file', () => {
      describe('When compressing with default settings', () => {
        it('Then creates .xz file and deletes original', () => {
          // Arrange
          const inputPath = join(tempDir, 'test.txt');
          writeFileSync(inputPath, 'Hello World');

          // Act
          const result = runNxz(['test.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(tempDir, 'test.txt.xz'))).toBe(true);
          expect(existsSync(inputPath)).toBe(false);
        });
      });

      describe('When compressing with -k (keep)', () => {
        it('Then creates .xz file and keeps original', () => {
          // Arrange
          const inputPath = join(tempDir, 'test.txt');
          writeFileSync(inputPath, 'Hello World');

          // Act
          const result = runNxz(['-k', 'test.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(tempDir, 'test.txt.xz'))).toBe(true);
          expect(existsSync(inputPath)).toBe(true);
        });
      });

      describe('When compressing with preset', () => {
        it('Then uses specified compression level', () => {
          // Arrange
          const inputPath = join(tempDir, 'test.txt');
          const content = 'A'.repeat(1000);
          writeFileSync(inputPath, content);

          // Act
          const result = runNxz(['-k', '-9', 'test.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(tempDir, 'test.txt.xz'))).toBe(true);
        });
      });

      describe('When compressing with custom output (-o)', () => {
        it('Then creates file at specified path', () => {
          // Arrange
          const inputPath = join(tempDir, 'source.txt');
          const outputPath = join(tempDir, 'subdir', 'output.xz');
          writeFileSync(inputPath, 'Hello World');
          mkdirSync(join(tempDir, 'subdir'));

          // Act
          const result = runNxz(['-k', '-o', outputPath, 'source.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(outputPath)).toBe(true);
          expect(existsSync(inputPath)).toBe(true);
        });
      });

      describe('When compressing to stdout with -c', () => {
        it('Then writes compressed data to stdout and keeps original', () => {
          // Arrange
          const inputPath = join(tempDir, 'test.txt');
          writeFileSync(inputPath, 'Hello World');

          // Act
          const result = runNxzBinary(['-c', 'test.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(isXZ(result.stdout)).toBe(true);
          expect(existsSync(inputPath)).toBe(true);
        });
      });
    });
  });

  describe('Decompression', () => {
    describe('Given an XZ compressed file', () => {
      describe('When decompressing with -d', () => {
        it('Then creates original file and deletes .xz', () => {
          // Arrange
          const originalContent = 'Hello World Decompression Test';
          const xzPath = join(tempDir, 'test.txt.xz');
          writeFileSync(xzPath, xzSync(Buffer.from(originalContent)));

          // Act
          const result = runNxz(['-d', 'test.txt.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(tempDir, 'test.txt'))).toBe(true);
          expect(existsSync(xzPath)).toBe(false);
          expect(readFileSync(join(tempDir, 'test.txt'), 'utf-8')).toBe(originalContent);
        });
      });

      describe('When auto-detecting mode from .xz extension', () => {
        it('Then decompresses without -d flag', () => {
          // Arrange
          const originalContent = 'Auto-detect test';
          const xzPath = join(tempDir, 'auto.txt.xz');
          writeFileSync(xzPath, xzSync(Buffer.from(originalContent)));

          // Act
          const result = runNxz(['auto.txt.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(tempDir, 'auto.txt'))).toBe(true);
          expect(readFileSync(join(tempDir, 'auto.txt'), 'utf-8')).toBe(originalContent);
        });
      });

      describe('When decompressing with custom output (-o)', () => {
        it('Then creates file at specified path', () => {
          // Arrange
          const originalContent = 'Custom output decompression test';
          const xzPath = join(tempDir, 'input.xz');
          const outputPath = join(tempDir, 'custom-output.txt');
          writeFileSync(xzPath, xzSync(Buffer.from(originalContent)));

          // Act
          const result = runNxz(['-d', '-o', outputPath, 'input.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(existsSync(outputPath)).toBe(true);
          expect(readFileSync(outputPath, 'utf-8')).toBe(originalContent);
        });
      });

      describe('When decompressing to stdout with -dc', () => {
        it('Then writes decompressed data to stdout', () => {
          // Arrange
          const originalContent = 'Stdout decompression test';
          const xzPath = join(tempDir, 'stdout.txt.xz');
          writeFileSync(xzPath, xzSync(Buffer.from(originalContent)));

          // Act
          const result = runNxz(['-dc', 'stdout.txt.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(result.stdout).toBe(originalContent);
          expect(existsSync(xzPath)).toBe(true);
        });
      });
    });
  });

  describe('Decompression output', () => {
    it('requires force for an existing file and retains its identity when forced', () => {
      const source = join(tempDir, 'source.xz');
      const target = join(tempDir, 'output');
      writeFileSync(source, xzSync('decoded'));
      writeFileSync(target, 'previous output', { mode: 0o640 });
      const before = statSync(target, { bigint: true });

      const refused = runNxz(['-dk', '-o', target, source]);
      expect(refused.exitCode).toBe(1);
      expect(refused.stderr).toContain('already exists');
      expect(readFileSync(target, 'utf8')).toBe('previous output');

      expect(runNxz(['-dfk', '-o', target, source]).exitCode).toBe(0);
      expect(readFileSync(target, 'utf8')).toBe('decoded');
      expect(statSync(target, { bigint: true })).toMatchObject({
        dev: before.dev,
        ino: before.ino,
        mode: before.mode,
      });
    });

    it('rejects the input file and its hard link as output', () => {
      const source = join(tempDir, 'source.xz');
      const alias = join(tempDir, 'alias');
      const compressed = xzSync('keep the input');
      writeFileSync(source, compressed);
      linkSync(source, alias);
      for (const target of [source, alias]) {
        const result = runNxz(['-df', '-o', target, source]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('Input and output are the same file');
        expect(readFileSync(source)).toEqual(compressed);
        expect(readFileSync(alias)).toEqual(compressed);
      }
    });

    it('keeps the previous destination on a failure after staged stream output', () => {
      const source = join(tempDir, 'source.xz');
      const target = join(tempDir, 'output');
      const tempBase = join(tempDir, 'staging');
      mkdirSync(tempBase);
      const first = randomBytes(1152 * 1024);
      const compressed = Buffer.concat([xzSync(first, { preset: 0 }), xzSync('last member')]);
      expect(compressed.length).toBeGreaterThan(1024 * 1024);
      writeFileSync(source, compressed);
      writeFileSync(target, 'previous output');

      const result = runNxz(['-dfv', '--memlimit-decompress', '1MiB', '-o', target, source], {
        tempBase,
      });
      expect(result.exitCode).toBe(1);
      expect(result.stderr).toMatch(/-> [1-9]/);
      expect(result.stderr).toContain('Memory usage limit was reached');
      expect(readFileSync(target, 'utf8')).toBe('previous output');
      expect(readFileSync(source).equals(compressed)).toBe(true);
      expect(readdirSync(tempBase)).toEqual([]);

      expect(runNxz(['-dfk', '-o', target, source], { tempBase }).exitCode).toBe(0);
      expect(readFileSync(target).equals(Buffer.concat([first, Buffer.from('last member')]))).toBe(
        true
      );
      expect(readdirSync(tempBase)).toEqual([]);
    });

    it('cleans up the private stage after SIGINT during decompression', async () => {
      const source = join(tempDir, 'source.xz');
      const target = join(tempDir, 'output');
      const tempBase = join(tempDir, 'staging');
      mkdirSync(tempBase);
      const compressed = xzSync(randomBytes(8 * 1024 * 1024), { preset: 0 });
      writeFileSync(source, compressed);
      writeFileSync(target, 'previous output');

      // Windows child.kill() terminates the child. Deliver the event inside
      // the CLI there so the same signal handler can close the stage first.
      const windows = process.platform === 'win32';
      const deliverSignal = `
          import { readdirSync, statSync } from 'node:fs';
          import { join } from 'node:path';

          const base = process.env.TMP;
          const check = setInterval(() => {
            const [stage] = readdirSync(base);
            if (stage && (statSync(join(base, stage, 'output'), { throwIfNoEntry: false })?.size ?? 0) > 0) {
              clearInterval(check);
              process.emit('SIGINT');
            }
          }, 2);
          check.unref();
        `;
      const preload = windows
        ? ['--import', `data:text/javascript,${encodeURIComponent(deliverSignal)}`]
        : [];
      const child = spawn(process.execPath, [...preload, NXZ_PATH, '-dfv', '-o', target, source], {
        env: { ...process.env, TMPDIR: tempBase, TMP: tempBase, TEMP: tempBase },
        stdio: ['ignore', 'ignore', 'pipe'],
        timeout: 10_000,
      });
      let signalled = false;
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', () => {
        if (windows || signalled) return;
        const [stage] = readdirSync(tempBase);
        if (
          stage &&
          (statSync(join(tempBase, stage, 'output'), { throwIfNoEntry: false })?.size ?? 0) > 0
        ) {
          signalled = child.kill('SIGINT');
        }
      });

      const [status, signal] = await once(child, 'close');
      if (!windows) expect(signalled).toBe(true);
      expect(status).toBe(130);
      expect(signal).toBeNull();
      expect(readFileSync(source).equals(compressed)).toBe(true);
      expect(readFileSync(target, 'utf8')).toBe('previous output');
      expect(readdirSync(tempBase)).toEqual([]);
    }, 15_000);

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'keeps the completed destination when input removal fails',
      () => {
        const inputDir = join(tempDir, 'readonly');
        const source = join(inputDir, 'source.xz');
        const target = join(tempDir, 'output');
        mkdirSync(inputDir);
        writeFileSync(source, xzSync('decoded'));
        chmodSync(inputDir, 0o500);
        try {
          const result = runNxz(['-d', '-o', target, source]);
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('EACCES');
          expect(readFileSync(target, 'utf8')).toBe('decoded');
          expect(existsSync(source)).toBe(true);
        } finally {
          chmodSync(inputDir, 0o700);
        }
      }
    );
  });

  describe('List', () => {
    describe('Given an XZ file', () => {
      describe('When listing with -l', () => {
        it('Then shows file information', () => {
          // Arrange
          const content = 'A'.repeat(1000);
          const xzPath = join(tempDir, 'info.txt.xz');
          writeFileSync(xzPath, xzSync(Buffer.from(content)));

          // Act
          const result = runNxz(['-l', 'info.txt.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('Strms');
          expect(result.stdout).toContain('Compressed');
          expect(result.stdout).toContain('Uncompressed');
          expect(result.stdout).toContain('info.txt.xz');
        });
      });

      describe('When listing a file made of several streams', () => {
        it('Then it counts every stream', () => {
          const file = Buffer.concat([
            xzSync(Buffer.from('employees')),
            xzSync(Buffer.from('a second stream')),
            Buffer.alloc(4),
          ]);
          writeFileSync(join(tempDir, 'several.xz'), file);

          const result = runNxz(['-lv', 'several.xz'], { cwd: tempDir });

          expect(result.exitCode).toBe(0);
          expect(result.stdout).toMatch(/Streams:\s+2\n/);
          expect(result.stdout).toMatch(new RegExp(`  Compressed:\\s+${file.length} B\\n`));
          expect(result.stdout).toMatch(/Uncompressed:\s+24 B\n/);
        });
      });

      describe('When listing with -lv (verbose)', () => {
        it('Then shows detailed file information', () => {
          // Arrange
          const content = 'B'.repeat(500);
          const xzPath = join(tempDir, 'verbose.txt.xz');
          writeFileSync(xzPath, xzSync(Buffer.from(content)));

          // Act
          const result = runNxz(['-lv', 'verbose.txt.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(result.stdout).toContain('File:');
          expect(result.stdout).toContain('Streams:');
          expect(result.stdout).toContain('Blocks:');
          expect(result.stdout).toContain('Memory needed:');
        });
      });
    });
  });

  describe('Error Handling', () => {
    describe('Given a non-existent file', () => {
      describe('When trying to compress', () => {
        it('Then fails with error message', () => {
          // Arrange & Act
          const result = runNxz(['nonexistent.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('No such file');
        });
      });
    });

    describe('Given a directory', () => {
      describe('When trying to compress', () => {
        it('Then skips with appropriate message', () => {
          // Arrange
          mkdirSync(join(tempDir, 'subdir'));

          // Act
          const result = runNxz(['subdir'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('Is a directory, skipping');
        });
      });
    });

    describe('Given output file exists', () => {
      describe('When compressing without -f', () => {
        it('Then fails with error message', () => {
          // Arrange
          const inputPath = join(tempDir, 'exists.txt');
          const outputPath = join(tempDir, 'exists.txt.xz');
          writeFileSync(inputPath, 'content');
          writeFileSync(outputPath, 'existing');

          // Act
          const result = runNxz(['exists.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('already exists');
        });
      });

      describe('When compressing with -f (force)', () => {
        it('Then overwrites existing file', () => {
          // Arrange
          const inputPath = join(tempDir, 'force.txt');
          const outputPath = join(tempDir, 'force.txt.xz');
          writeFileSync(inputPath, 'new content');
          writeFileSync(outputPath, 'old');

          // Act
          const result = runNxz(['-f', '-k', 'force.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(0);
          const decompressed = unxzSync(readFileSync(outputPath));
          expect(decompressed.toString()).toBe('new content');
        });
      });
    });

    describe('Given an invalid XZ file', () => {
      describe('When trying to decompress', () => {
        it('Then fails with format error', () => {
          // Arrange
          const fakePath = join(tempDir, 'fake.xz');
          writeFileSync(fakePath, 'not xz data');

          // Act
          const result = runNxz(['-d', 'fake.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('File format not recognized');
        });
      });
    });
  });

  describe('Stdin/Stdout', () => {
    describe('Given stdin input', () => {
      describe('When compressing from stdin', () => {
        it('Then writes compressed data to stdout', () => {
          // Arrange
          const input = Buffer.from('stdin test data');

          // Act
          const result = runNxzBinary(['-c'], { input });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(isXZ(result.stdout)).toBe(true);
          const decompressed = unxzSync(result.stdout);
          expect(decompressed.toString()).toBe('stdin test data');
        });
      });

      describe('When decompressing from stdin', () => {
        it('Then writes decompressed data to stdout', () => {
          // Arrange
          const original = 'decompress stdin test';
          const compressed = xzSync(Buffer.from(original));

          // Act
          const result = runNxz(['-d'], { input: compressed });

          // Assert
          expect(result.exitCode).toBe(0);
          expect(result.stdout).toBe(original);
        });
      });
    });
  });

  describe('Quiet Mode', () => {
    describe('Given an error condition', () => {
      describe('When using -q (quiet) flag', () => {
        it('Then suppresses error messages to stderr', () => {
          // Arrange - non-existent file
          // Act
          const result = runNxz(['-q', 'nonexistent.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toBe(''); // stderr should be empty with -q
        });

        it('Then suppresses format errors with -q', () => {
          // Arrange - invalid XZ file
          const fakePath = join(tempDir, 'fake.xz');
          writeFileSync(fakePath, 'not xz data');

          // Act
          const result = runNxz(['-q', '-d', 'fake.xz'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toBe(''); // stderr should be empty with -q
        });
      });

      describe('When NOT using -q flag', () => {
        it('Then shows error messages to stderr', () => {
          // Arrange - non-existent file
          // Act
          const result = runNxz(['nonexistent.txt'], { cwd: tempDir });

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('No such file'); // stderr should have message
        });
      });
    });
  });

  describe('benchmark mode', () => {
    /** Run nxz and capture stderr even on success (runNxz drops stderr on exit 0). */
    function runBenchmark(args: string[], cwd: string) {
      const proc = spawnSync('node', [NXZ_PATH, ...args], {
        cwd,
        stdio: ['pipe', 'pipe', 'pipe'],
        encoding: 'utf-8',
        timeout: 30_000,
      });
      return { stdout: proc.stdout, stderr: proc.stderr, exitCode: proc.status ?? 1 };
    }

    it('should benchmark native vs WASM on a file', () => {
      const inputFile = join(tempDir, 'bench-input.txt');
      writeFileSync(inputFile, 'Benchmark test data. '.repeat(50));

      const result = runBenchmark(['--benchmark', inputFile], tempDir);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('Benchmark:');
      expect(result.stderr).toContain('Native');
      expect(result.stderr).toContain('WASM');
      expect(result.stderr).toContain('Compress time');
      expect(result.stderr).toContain('Decompress time');
      expect(result.stderr).toContain('Roundtrip OK');
      expect(result.stderr).toContain('ALL PASS');
      // Original file should not be deleted
      expect(existsSync(inputFile)).toBe(true);
    });

    it('should accept preset with benchmark', () => {
      const inputFile = join(tempDir, 'bench-preset.txt');
      writeFileSync(inputFile, 'Preset benchmark data. '.repeat(50));

      const result = runBenchmark(['-B', '-3', inputFile], tempDir);

      expect(result.exitCode).toBe(0);
      expect(result.stderr).toContain('preset 3');
      expect(result.stderr).toContain('ALL PASS');
    });
  });

  describe('--memlimit-decompress', () => {
    // Helper: produce a small .xz file in tempDir and return its path
    function makeXzFixture(name: string, content: string): string {
      const xzPath = join(tempDir, name);
      writeFileSync(xzPath, xzSync(Buffer.from(content)));
      return xzPath;
    }

    describe('Flag parsing', () => {
      describe('Given --memlimit-decompress 268435456 (plain bytes)', () => {
        it('Then decompresses successfully (flag accepted)', () => {
          // Arrange
          const xzPath = makeXzFixture('plain-bytes.txt.xz', 'plain bytes test');

          // Act
          const result = runNxz(
            ['-d', '-k', '--memlimit-decompress', '268435456', 'plain-bytes.txt.xz'],
            {
              cwd: tempDir,
            }
          );

          // Assert — flag parsed (bigint 268435456 = 256 MiB exactly), decompression succeeds
          expect(result.exitCode).toBe(0);
          expect(existsSync(join(tempDir, 'plain-bytes.txt'))).toBe(true);
          expect(readFileSync(join(tempDir, 'plain-bytes.txt'), 'utf-8')).toBe('plain bytes test');
          expect(existsSync(xzPath)).toBe(true);
        });
      });

      describe('Given --memlimit-decompress 256MiB (IEC suffix)', () => {
        it('Then parses to the same byte count as 268435456 and decompresses successfully', () => {
          // Arrange — same content, different flag format
          const xzPath = makeXzFixture('iec-mib.txt.xz', 'iec mib test');

          // Act
          const result = runNxz(['-d', '-k', '--memlimit-decompress', '256MiB', 'iec-mib.txt.xz'], {
            cwd: tempDir,
          });

          // Assert — 256MiB = 268435456 bytes; decompression must succeed identically
          expect(result.exitCode).toBe(0);
          expect(readFileSync(join(tempDir, 'iec-mib.txt'), 'utf-8')).toBe('iec mib test');
          expect(existsSync(xzPath)).toBe(true);
        });
      });

      describe('Given --memlimit-decompress 1GB (SI decimal suffix)', () => {
        it('Then decompresses successfully (1 000 000 000 bytes limit)', () => {
          // Arrange
          const xzPath = makeXzFixture('si-gb.txt.xz', 'si gb test');

          // Act
          const result = runNxz(['-d', '-k', '--memlimit-decompress', '1GB', 'si-gb.txt.xz'], {
            cwd: tempDir,
          });

          // Assert — 1GB = 1_000_000_000 bytes, well above any small test file needs
          expect(result.exitCode).toBe(0);
          expect(readFileSync(join(tempDir, 'si-gb.txt'), 'utf-8')).toBe('si gb test');
          expect(existsSync(xzPath)).toBe(true);
        });
      });

      describe('Given --memlimit-decompress max', () => {
        it('Then treats as no limit and decompresses successfully', () => {
          // Arrange
          const xzPath = makeXzFixture('max-limit.txt.xz', 'max limit test');

          // Act
          const result = runNxz(['-d', '-k', '--memlimit-decompress', 'max', 'max-limit.txt.xz'], {
            cwd: tempDir,
          });

          // Assert — "max" means undefined (no limit), identical to omitting the flag
          expect(result.exitCode).toBe(0);
          expect(readFileSync(join(tempDir, 'max-limit.txt'), 'utf-8')).toBe('max limit test');
          expect(existsSync(xzPath)).toBe(true);
        });
      });

      describe('Given --memlimit-decompress with malformed input', () => {
        it('Then exits with code 1 and prints a TypeError message', () => {
          // Arrange — create a valid .xz so we know the failure is flag-parse, not file I/O
          makeXzFixture('bad-limit.txt.xz', 'bad limit test');

          // Act
          const result = runNxz(
            ['-d', '-k', '--memlimit-decompress', 'badinput', 'bad-limit.txt.xz'],
            {
              cwd: tempDir,
            }
          );

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('--memlimit-decompress');
          expect(result.stderr).toContain('badinput');
        });
      });
    });

    describe('Memory limit enforcement', () => {
      describe('Given a memlimit too low for the compressed data', () => {
        it('Then fails with LZMAMemoryLimitError (exit 1, error message in stderr)', () => {
          // Arrange — compress a 1 KiB payload; set limit to 1 byte so the decompressor
          // rejects it immediately before consuming any memory.
          const content = 'A'.repeat(1024);
          makeXzFixture('too-small-limit.txt.xz', content);
          const target = join(tempDir, 'too-small-limit.txt');
          writeFileSync(target, 'previous output');

          // Act — 1 byte is always below any real decompressor overhead
          const result = runNxz(
            ['-d', '-f', '--memlimit-decompress', '1', 'too-small-limit.txt.xz'],
            {
              cwd: tempDir,
            }
          );

          // Assert
          expect(result.exitCode).toBe(1);
          expect(result.stderr).toContain('Memory usage limit was reached');
          expect(readFileSync(target, 'utf8')).toBe('previous output');
          expect(existsSync(join(tempDir, 'too-small-limit.txt.xz'))).toBe(true);
        });
      });

      describe('Given no --memlimit-decompress flag', () => {
        it('Then default behavior is preserved (decompresses without limit)', () => {
          // Arrange
          const content = 'default behavior test content';
          const xzPath = makeXzFixture('default-behavior.txt.xz', content);

          // Act — no memlimit flag at all
          const result = runNxz(['-d', '-k', 'default-behavior.txt.xz'], { cwd: tempDir });

          // Assert — byte-identical to pre-flag behavior
          expect(result.exitCode).toBe(0);
          expect(readFileSync(join(tempDir, 'default-behavior.txt'), 'utf-8')).toBe(content);
          expect(existsSync(xzPath)).toBe(true);
        });
      });
    });
  });
});
