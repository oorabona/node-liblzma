# tar-xz Security Notes

`extractFile` assumes that no other process modifies the destination directory during extraction. Within that assumption, it checks each entry before writing it. Entries extracted before a rejected one stay on disk.

## Checks on every platform

- The resolved destination must stay inside `cwd`. This rejects absolute paths and `..` sequences that leave it.
- A parent directory that is a symbolic link is rejected.
- An existing symbolic link at the destination is rejected, unless the entry is itself a symbolic link; that link is then replaced.
- A hard link source must stay inside `cwd` and must not be, or pass through, a symbolic link.
- Setuid, setgid and sticky bits are removed.

Symbolic link targets are not restricted: an archive can create a link that points outside `cwd`. Later entries cannot write through it.

## Linux and macOS

Regular files are opened with `O_NOFOLLOW`, so the system refuses a symbolic link as the last path component. Content, permissions and timestamps are then written through the open file.

`O_NOFOLLOW` does not cover parent directories. They are checked before the file is opened, and another process could replace one in between.

## Windows symlink-swap TOCTOU

`O_NOFOLLOW` is not available on Windows. Regular files are created with `open(target, 'wx')`, which fails if anything already exists at that path:

1. If the path is free, the file is created.
2. If it is occupied (`EEXIST`), the existing object is unlinked and the creation is tried once more.
3. If it is occupied again, extraction stops with a security error and writes nothing for that entry. Another process created something there in between, whether a link or an ordinary file.

Content, permissions and timestamps are written through the open file, so replacing the path afterwards does not redirect them. Permission and timestamp errors are ignored on Windows. Directories and links are created by path.

### Junctions and other reparse points

The symbolic link checks rely on `lstat().isSymbolicLink()`. Node.js reports NTFS junctions as symbolic links, so they are rejected in the same way. Other reparse points, such as cloud file placeholders, may not be reported. If one occupies the destination, step 2 applies: it is unlinked, not written through.

### Names containing ":"

Names containing `:` are not rejected. On Windows, extracting `name:stream` writes to an NTFS alternate data stream of `name`, which does not appear in a directory listing. See [#278](https://github.com/oorabona/node-liblzma/issues/278).

## Extracting untrusted archives

- Extract into a new directory that only your process can write to. Avoid shared and temporary directories.
- On Windows, restrict that directory with an access control list, or extract under WSL to use the Linux behaviour.
