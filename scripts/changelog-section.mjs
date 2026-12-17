#!/usr/bin/env bun
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const version = process.argv[2]?.trim();
if (!version) {
  console.error('Usage: bun scripts/changelog-section.mjs <semver>');
  process.exit(1);
}

const changelog = readFileSync(
  fileURLToPath(new URL('../CHANGELOG.md', import.meta.url)),
  'utf8',
);
const heading = `## [${version}]`;
const lines = changelog.split('\n');
const start = lines.findIndex((line) => line.startsWith(heading));
if (start < 0) {
  console.error(`No CHANGELOG section for ${version}`);
  process.exit(1);
}
let end = start + 1;
while (end < lines.length && !lines[end].startsWith('## [')) end += 1;
process.stdout.write(`${lines.slice(start, end).join('\n').trim()}\n`);
