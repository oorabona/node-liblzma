import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import nodeGypBuild from 'node-gyp-build';
import ts from 'typescript';

const root = process.cwd();

function prepareConsumer(stage) {
  const [packed] = JSON.parse(
    execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', stage], {
      encoding: 'utf8',
    })
  );
  const modules = join(stage, 'node_modules');
  const packageDir = join(modules, packed.name);
  mkdirSync(packageDir, { recursive: true });
  execFileSync('tar', [
    '-xzf',
    join(stage, packed.filename),
    '--strip-components=1',
    '-C',
    packageDir,
  ]);

  const manifest = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8'));
  assert.equal(
    resolve(packageDir, manifest.types),
    resolve(packageDir, manifest.exports['.'].types),
    'legacy and Node export resolution must use the same root declaration'
  );
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    const target = join(modules, dependency);
    mkdirSync(dirname(target), { recursive: true });
    symlinkSync(realpathSync(join(root, 'node_modules', dependency)), target);
  }

  // CI builds the native addon before packing declarations. Release archives carry prebuilds.
  if (!existsSync(join(packageDir, 'prebuilds', `${process.platform}-${process.arch}`))) {
    const native = nodeGypBuild.path(root);
    const build = join(packageDir, 'build', 'Release');
    mkdirSync(build, { recursive: true });
    copyFileSync(native, join(build, basename(native)));
  }

  return Object.entries(manifest.exports)
    .filter(([, target]) => typeof target !== 'string' || !target.endsWith('.wasm'))
    .map(([entry]) => (entry === '.' ? manifest.name : `${manifest.name}${entry.slice(1)}`));
}

function runtimeExports(stage, specifiers, conditions) {
  const code = `
    const entries = await Promise.all(process.argv.slice(1).map(async (name) =>
      [name, Object.keys(await import(name)).sort()]));
    console.log(JSON.stringify(Object.fromEntries(entries)));
  `;
  return JSON.parse(
    execFileSync(
      process.execPath,
      [
        ...conditions.map((name) => `--conditions=${name}`),
        '--input-type=module',
        '--eval',
        code,
        '--',
        ...specifiers,
      ],
      { cwd: stage, encoding: 'utf8' }
    )
  );
}

test('packed declarations match runtime exports', async (context) => {
  const stage = mkdtempSync(join(tmpdir(), 'node-liblzma-types-'));
  context.after(() => rmSync(stage, { recursive: true, force: true }));
  const specifiers = prepareConsumer(stage);
  assert.notEqual(specifiers.length, 0, 'the package must expose JavaScript entry points');

  const consumer = join(stage, 'consumer.mts');
  writeFileSync(
    consumer,
    specifiers
      .map((name, index) => `import * as entry${index} from ${JSON.stringify(name)};`)
      .join('\n')
  );

  for (const [mode, conditions] of [
    ['Node', []],
    ['browser', ['browser']],
  ]) {
    await context.test(mode, async (profile) => {
      const program = ts.createProgram([consumer], {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.NodeNext,
        customConditions: conditions,
        strict: true,
        skipLibCheck: false,
        noEmit: true,
        types: ['node'],
        typeRoots: [resolve(root, 'node_modules', '@types')],
      });
      const checker = program.getTypeChecker();
      const imports = program.getSourceFile(consumer).statements;
      const runtime = runtimeExports(stage, specifiers, conditions);

      for (const [index, specifier] of specifiers.entries()) {
        await profile.test(specifier, () => {
          const namespace = imports[index].importClause.namedBindings.name;
          const declared = checker.getPropertiesOfType(checker.getTypeAtLocation(namespace));
          assert.deepEqual(declared.map((symbol) => symbol.getName()).sort(), runtime[specifier]);
        });
      }

      await profile.test('declarations compile', () => {
        const diagnostics = ts.getPreEmitDiagnostics(program);
        assert.equal(
          diagnostics.length,
          0,
          ts.formatDiagnostics(diagnostics, {
            getCanonicalFileName: (file) => file,
            getCurrentDirectory: () => stage,
            getNewLine: () => '\n',
          })
        );
      });
    });
  }
});
