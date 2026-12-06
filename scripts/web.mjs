#!/usr/bin/env node
// Amplify Hosting runs `npm install` and `npm run build` at the repo root and ignores amplify.yml,
// then publishes ./dist. This script builds the web app in ./web when it exists and copies its
// output to ./dist. On a branch without the web app it writes a placeholder page so the
// preview still deploys.
import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';

const mode = process.argv[2];
const hasWeb = existsSync('web/package.json');
const run = (cmd) => execSync(cmd, { stdio: 'inherit' });

if (mode === 'install') {
  if (hasWeb) run(existsSync('web/package-lock.json') ? 'npm ci --prefix web' : 'npm install --prefix web');
} else if (mode === 'build') {
  rmSync('dist', { recursive: true, force: true });
  if (hasWeb) {
    run('npm run build --prefix web');
    cpSync('web/dist', 'dist', { recursive: true });
  } else {
    mkdirSync('dist', { recursive: true });
    writeFileSync('dist/index.html', '<!doctype html><meta charset="utf-8"><title>Kinga Retail Security</title><p>Backend branch: the web app is not part of this branch.</p>\n');
  }
} else {
  console.error('usage: web.mjs install|build');
  process.exit(1);
}
