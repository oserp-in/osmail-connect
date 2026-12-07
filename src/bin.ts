#!/usr/bin/env node
import { readSecretFromTerminal, run } from './cli.js';

const stop = new AbortController();
process.once('SIGINT', () => stop.abort());
process.once('SIGTERM', () => stop.abort());

run(process.argv.slice(2), {
  env: process.env,
  out: (l) => process.stdout.write(`${l}\n`),
  err: (l) => process.stderr.write(`${l}\n`),
  readSecret: readSecretFromTerminal,
  stdin: process.stdin,
  signal: stop.signal,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    process.stderr.write(`osmail: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exitCode = 1;
  },
);
