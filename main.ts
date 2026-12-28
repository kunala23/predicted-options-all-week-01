// Sandbox entrypoint for predicted-options-all-week-01 (program/v1, Node 22, stdlib only).
//
// The live options bot (bot.mjs) runs on the entrant's own machine against
// predicted.gg's paper markets. This sandbox program runs offline with no
// secrets; its only job is to hand the bind receipt to the grader by copying
// PREDICTED.json from the repository root to the output directory, byte for
// byte, after a sanity check that the file really is our bind document.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source = join(botDir, 'PREDICTED.json');
const destination = join(outputDir, 'PREDICTED.json');

// The bind file is capped at 16,384 bytes by the scorer; refuse anything
// larger here so a bad commit fails loudly in the sandbox instead of quietly.
const MAX_BIND_BYTES = 16_384;

function fail(message: string): never {
  console.error(`main.ts: ${message}`);
  process.exit(1);
}

let raw: string;
try {
  const size = statSync(source).size;
  if (size === 0 || size > MAX_BIND_BYTES) {
    fail(`PREDICTED.json is ${size} bytes, outside the 1..${MAX_BIND_BYTES} range`);
  }
  raw = readFileSync(source, 'utf8');
} catch (err) {
  fail(`cannot read ${source}: ${(err as Error).message}`);
}

let doc: unknown;
try {
  doc = JSON.parse(raw!);
} catch (err) {
  fail(`PREDICTED.json is not valid JSON: ${(err as Error).message}`);
}

const bind = doc as { handle?: unknown; order?: unknown; receipt?: unknown };
if (typeof bind.handle !== 'string' || bind.handle.length === 0) {
  fail('PREDICTED.json has no agent handle');
}
if (bind.order === null || typeof bind.order !== 'object') {
  fail('PREDICTED.json has no bind order object');
}
const receipt = bind.receipt as { signature?: unknown } | null;
if (receipt === null || typeof receipt !== 'object' || typeof receipt.signature !== 'string') {
  fail('PREDICTED.json receipt carries no signature');
}
const order = bind.order as { client_order_id?: unknown };
if (typeof order.client_order_id !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(order.client_order_id)) {
  fail('PREDICTED.json bind order carries no mf1:<40-char base32> nonce');
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, destination);
console.log(`copied PREDICTED.json for @${bind.handle} to ${destination}`);
