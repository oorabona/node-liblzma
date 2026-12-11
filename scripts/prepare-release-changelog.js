import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { extractUnreleasedBlock } from '@oorabona/release-it-preset/scripts/annotate-changelog';
import { populateChangelog } from '@oorabona/release-it-preset/scripts/populate-unreleased-changelog';
import { republishChangelog } from '@oorabona/release-it-preset/scripts/republish-changelog';

const emptyNotes = 'No changes yet.';

// The preset matches headings, separators and reference links without Markdown context.
function protectCodeFences(markdown, markerPrefix) {
  const lines = [];
  const blocks = new Map();
  let fence;
  let block;

  for (const line of markdown.split('\n')) {
    const delimiter = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)/.exec(line);
    if (fence) {
      block.push(line);
      if (
        delimiter?.[1][0] === fence[0] &&
        delimiter[1].length >= fence.length &&
        !delimiter[2].trim()
      ) {
        fence = undefined;
      }
    } else if (delimiter && (delimiter[1][0] === '~' || !delimiter[2].includes('`'))) {
      fence = delimiter[1];
      block = [line];
      const marker = `${markerPrefix}:code:${blocks.size} -->`;
      blocks.set(marker, block);
      lines.push(marker);
    } else {
      lines.push(line);
    }
  }

  return {
    text: lines.join('\n'),
    restore(text) {
      return text
        .split('\n')
        .map((line) => blocks.get(line)?.join('\n') ?? line)
        .join('\n');
    },
  };
}

function noteSections(notes) {
  const [intro, ...parts] = notes.split(/^(### [^\r\n]+)\r?\n/gm);
  const sections = [{ heading: '', body: intro }];
  for (let index = 0; index < parts.length; index += 2) {
    sections.push({ heading: parts[index], body: parts[index + 1] });
  }
  return sections;
}

function mergeNotes(manual, generated) {
  const sections = noteSections(manual);
  if (generated.trim() !== emptyNotes) {
    for (const addition of noteSections(generated)) {
      const additions = addition.body.trim();
      if (!additions) continue;

      const section = sections.find(({ heading }) => heading.trim() === addition.heading.trim());
      if (!section) {
        sections.push(addition);
        continue;
      }

      const existing = new Set(section.body.split(/\r?\n/).map((line) => line.trimEnd()));
      const newLines = additions.split(/\r?\n/).filter((line) => !existing.has(line.trimEnd()));
      if (newLines.length) section.body = `${section.body.trimEnd()}\n\n${newLines.join('\n')}`;
    }
  }
  return sections
    .map(
      ({ heading, body }) =>
        `${heading ? `${heading}\n` : ''}${body.replace(/^(?:[ \t]*\r?\n)+/, '').trimEnd()}`
    )
    .filter(Boolean)
    .join('\n\n');
}

const changelogPath = resolve(process.env.CHANGELOG_FILE || 'CHANGELOG.md');
const markerPrefix = `<!-- release-changelog:${randomUUID()}`;
const protectedChangelog = protectCodeFences(readFileSync(changelogPath, 'utf8'), markerPrefix);
let changelog = protectedChangelog.text;
const unreleased = /^## \[Unreleased\]/m.test(changelog) ? extractUnreleasedBlock(changelog) : null;
const manualNotes = unreleased?.body ?? '';
// Run the generator on an empty Unreleased block, keeping authored Markdown out of its parser.
if (unreleased) changelog = `${unreleased.prefix}\n${unreleased.suffix}`;

// Let both preset operations work in memory. Persist only the complete version entry.
const deps = {
  execSync,
  readFileSync(path, options) {
    return resolve(path) === changelogPath ? changelog : readFileSync(path, options);
  },
  writeFileSync(_path, content) {
    changelog = content;
  },
  getEnv: (key) => process.env[key],
  getCwd: () => process.cwd(),
  getDate: () => new Date().toISOString().slice(0, 10),
  log: console.log,
  warn: console.warn,
  error: console.error,
};

populateChangelog(deps);
const { version } = JSON.parse(readFileSync('package.json', 'utf8'));
if (manualNotes.trim() && manualNotes.trim() !== emptyNotes) {
  const { prefix, body, suffix } = extractUnreleasedBlock(changelog);
  const notes = mergeNotes(manualNotes, body);
  // Move an opaque marker so separators or headings in the notes cannot end the entry early.
  const marker = `${markerPrefix}:notes -->`;
  changelog = `${prefix}\n${marker}\n\n${suffix}`;
  republishChangelog(version, deps);
  if (!changelog.includes(marker))
    throw new Error('Release changelog did not preserve the notes marker');
  changelog = changelog.replace(marker, () => notes);
} else {
  republishChangelog(version, deps);
}
writeFileSync(changelogPath, protectedChangelog.restore(changelog));
