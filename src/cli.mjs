#!/usr/bin/env node
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { initStore, openStore, databasePath } from './store.mjs';

const [command, ...args] = process.argv.slice(2);
const root = resolve(args.find((arg) => !arg.startsWith('-')) ?? process.cwd());

function usage() {
  console.log(`Weavex — local code graph snapshots

Usage:
  weavex init [directory]
  weavex status [directory]
  weavex revisions [directory]`);
}

try {
  if (command === 'init') {
    initStore(root);
    console.log(`Initialized Weavex in ${root}`);
  } else if (command === 'status') {
    if (!existsSync(databasePath(root))) {
      console.log(`Weavex is not initialized in ${root}`);
      process.exitCode = 1;
    } else {
      const store = openStore(root);
      try {
        const revisions = store.list();
        console.log(`Weavex is initialized in ${root}`);
        console.log(`${revisions.length} saved revision${revisions.length === 1 ? '' : 's'}`);
      } finally {
        store.close();
      }
    }
  } else if (command === 'revisions') {
    const store = openStore(root);
    try {
      for (const revision of store.list()) console.log(revision);
    } finally {
      store.close();
    }
  } else {
    usage();
    if (command) process.exitCode = 1;
  }
} catch (error) {
  console.error(`weavex: ${error.message}`);
  process.exitCode = 1;
}
