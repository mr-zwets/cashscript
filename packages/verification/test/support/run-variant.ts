// Child process entry for the solver suites: verify one kinds file and write the result as JSON. Each system is
// verified in its own process, because the z3 wasm build used to construct terms never frees its memory.
import fs from 'node:fs';
import { verify } from '../../src/index.js';

const [kindsFile, out, inputs, outputs, timeout, concurrency] = process.argv.slice(2);
const started = Date.now();
try {
  const result = await verify(kindsFile, {
    inputs: Number(inputs),
    outputs: Number(outputs),
    timeoutSeconds: Number(timeout),
    concurrency: Number(concurrency),
  });
  fs.writeFileSync(out, JSON.stringify(result));
} catch (error) {
  fs.writeFileSync(out, JSON.stringify({ error: String((error as Error).stack ?? error), ms: Date.now() - started }));
}
process.exit(0);
