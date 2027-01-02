# Contributing

Bug reports, questions and pull requests are welcome. For a large change, open an [issue](https://github.com/oorabona/node-liblzma/issues) first so we can agree on the approach.

## Set up the project

You need Node.js 22 or later, pnpm, Python 3 and a C++ compiler. On Linux and macOS, you also need `pkg-config` and the liblzma development files:

```bash
sudo apt-get install build-essential pkg-config liblzma-dev   # Debian/Ubuntu
brew install pkg-config xz                                    # macOS
```

Then build the library and the workspace packages:

```bash
git clone https://github.com/oorabona/node-liblzma.git
cd node-liblzma
pnpm install
pnpm build
pnpm -r --filter './packages/*' run build
```

The `nxz` tests run the compiled CLI, so they fail without the last command.

### Build the WebAssembly files

The WebAssembly tests need files that are not in git. Install [Emscripten](https://emscripten.org/docs/getting_started/downloads.html) 3.1.51, the version CI uses, then run:

```bash
python3 scripts/download_xz_from_github.py deps/xz.tar.gz deps/
pnpm build:wasm:all
pnpm build
```

Without these files, the WebAssembly tests fail or are skipped, and `pnpm test` stops before the tests of the workspace packages. Run those separately:

```bash
pnpm -r --filter './packages/*' test
```

The two `nxz --benchmark` tests also need the WebAssembly files.

## Test your change

```bash
pnpm test          # all packages
pnpm type-check    # TypeScript types
pnpm check         # lint and formatting
pnpm check:write   # fix lint and formatting
```

`pnpm test:coverage` reports the coverage of the root package. New code needs tests.

## Open a pull request

1. Create a branch named after the change, such as `fix/stream-close` or `docs/browser-guide`.
2. Write commit messages in the [Conventional Commits](https://www.conventionalcommits.org/) format, such as `fix: release the stream on error`. The changelog is generated from them.
3. Update the documentation when behaviour changes.
4. Open the pull request against `master`. CI does not run for changes that only touch documentation.

## Learn the code

[docs/architecture.md](docs/architecture.md) describes the packages and the two backends. Maintainers can find the release steps in [docs/RELEASING.md](docs/RELEASING.md).
