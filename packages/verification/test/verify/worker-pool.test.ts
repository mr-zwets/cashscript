import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { FrameEmitter, splitSmtChunk, Z3WorkerPool } from '../../src/engine/z3.js';
import { Z3_BIN } from '../support/corpus.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-worker-pool-'));
afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true });
});

function writeStub(name: string, body: string): string {
  const file = path.join(tempDir, `${name}.cjs`);
  fs.writeFileSync(file, body);
  return file;
}

describe('Z3WorkerPool resilience, error recovery, and cleanup (stub solvers)', () => {
  it('kills a hanging worker on timeout, returns unknown, and respawns cleanly on next query', async () => {
    const markerFile = path.join(tempDir, 'hang-once.marker');
    const stub = writeStub(
      'hang-once',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const marker = ${JSON.stringify(markerFile)};
      const shouldHang = !fs.existsSync(marker);
      let armed = false;
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed === '(exit)') process.exit(0);
        if (trimmed === '(check-sat)') {
          if (shouldHang) {
            fs.writeFileSync(marker, '1');
            armed = true;
            return; // hang without printing verdict or sentinel
          }
          console.log('unsat');
          return;
        }
        const m = /^\\(echo "([^"]+)"\\)$/.exec(trimmed);
        if (m && !armed) console.log(m[1]);
      });
      `,
    );
    const pool = new Z3WorkerPool({
      bin: process.execPath,
      prefixArgs: [stub],
      concurrency: 1,
      initTimeoutMs: 5_000,
      idleTimeoutMs: 0,
    });
    try {
      const first = await pool.withSession((s) => s.checkSat(100));
      expect(first.verdict).toBe('unknown');
      // Worker was killed after timeout; next query spawns a fresh worker and succeeds cleanly.
      const second = await pool.withSession((s) => s.checkSat(5_000));
      expect(second.verdict).toBe('unsat');
    } finally {
      await pool.close();
    }
    expect(pool.aliveCount).toBe(0);
  }, 20_000);

  it('rejects error output even if followed by unsat and respawns a clean worker', async () => {
    const markerFile = path.join(tempDir, 'err-once.marker');
    const stub = writeStub(
      'err-once',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const marker = ${JSON.stringify(markerFile)};
      const shouldError = !fs.existsSync(marker);
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed === '(exit)') process.exit(0);
        if (trimmed === '(check-sat)') {
          if (shouldError) {
            fs.writeFileSync(marker, '1');
            console.log('(error "boom")');
            console.log('unsat');
          } else {
            console.log('unsat');
          }
          return;
        }
        const m = /^\\(echo "([^"]+)"\\)$/.exec(trimmed);
        if (m) console.log(m[1]);
      });
      `,
    );
    const pool = new Z3WorkerPool({
      bin: process.execPath,
      prefixArgs: [stub],
      concurrency: 1,
      initTimeoutMs: 5_000,
      idleTimeoutMs: 0,
    });
    try {
      const bad = await pool.withSession((s) => s.checkSat(5_000));
      expect(bad.verdict).toBe('unknown');
      const ok = await pool.withSession((s) => s.checkSat(5_000));
      expect(ok.verdict).toBe('unsat');
    } finally {
      await pool.close();
    }
    expect(pool.aliveCount).toBe(0);
  });

  it('handles an abrupt worker crash mid-query and respawns cleanly', async () => {
    const markerFile = path.join(tempDir, 'crash-once.marker');
    const stub = writeStub(
      'crash-once',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      const marker = ${JSON.stringify(markerFile)};
      const shouldCrash = !fs.existsSync(marker);
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed === '(exit)') process.exit(0);
        if (trimmed === '(check-sat)') {
          if (shouldCrash) {
            fs.writeFileSync(marker, '1');
            process.exit(139);
          }
          console.log('unsat');
          return;
        }
        const m = /^\\(echo "([^"]+)"\\)$/.exec(trimmed);
        if (m) console.log(m[1]);
      });
      `,
    );
    const pool = new Z3WorkerPool({
      bin: process.execPath,
      prefixArgs: [stub],
      concurrency: 1,
      initTimeoutMs: 5_000,
      idleTimeoutMs: 0,
    });
    try {
      const crashed = await pool.withSession((s) => s.checkSat(5_000));
      expect(crashed.verdict).toBe('unknown');
      const recovered = await pool.withSession((s) => s.checkSat(5_000));
      expect(recovered.verdict).toBe('unsat');
    } finally {
      await pool.close();
    }
    expect(pool.aliveCount).toBe(0);
  });

  it('enforces strict concurrency bound without semaphore oversubscription', async () => {
    const stub = writeStub(
      'concurrency-stub',
      `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed === '(exit)') process.exit(0);
        if (trimmed === '(check-sat)') {
          console.log('unsat');
          return;
        }
        const m = /^\\(echo "([^"]+)"\\)$/.exec(trimmed);
        if (m) console.log(m[1]);
      });
      `,
    );
    const concurrency = 2;
    const pool = new Z3WorkerPool({
      bin: process.execPath,
      prefixArgs: [stub],
      concurrency,
      initTimeoutMs: 5_000,
      idleTimeoutMs: 0,
    });
    let inFlight = 0;
    let maxInFlight = 0;
    let maxAlive = 0;
    const runOne = async (): Promise<void> => {
      await pool.withSession(async (session) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        maxAlive = Math.max(maxAlive, pool.aliveCount);
        await new Promise((resolve) => setTimeout(resolve, 15));
        const res = await session.checkSat(5_000);
        expect(res.verdict).toBe('unsat');
        inFlight -= 1;
      });
    };
    try {
      // Launch initial wave and dynamically inject more callers as slots hand off
      const wave1 = Array.from({ length: 8 }, () =>
        runOne().then(() => {
          // Immediately contend with queued waiters on the same tick a slot frees
          return runOne();
        }),
      );
      await Promise.all(wave1);
      expect(maxInFlight).toBeLessThanOrEqual(concurrency);
      expect(maxAlive).toBeLessThanOrEqual(concurrency);
    } finally {
      await pool.close();
    }
    expect(pool.aliveCount).toBe(0);
  });

  it('spawns zero additional workers when close() races with queued callers', async () => {
    const spawnLogFile = path.join(tempDir, 'close-race-spawns.log');
    fs.writeFileSync(spawnLogFile, '');
    const stub = writeStub(
      'close-race-stub',
      `
      const fs = require('node:fs');
      const readline = require('node:readline');
      fs.appendFileSync(${JSON.stringify(spawnLogFile)}, 'spawn\\n');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed === '(exit)') process.exit(0);
        if (trimmed === '(check-sat)') {
          console.log('unsat');
          return;
        }
        const m = /^\\(echo "([^"]+)"\\)$/.exec(trimmed);
        if (m) console.log(m[1]);
      });
      `,
    );
    const pool = new Z3WorkerPool({
      bin: process.execPath,
      prefixArgs: [stub],
      concurrency: 1,
      initTimeoutMs: 5_000,
      idleTimeoutMs: 0,
    });
    let releaseHolder!: () => void;
    let markHolderEntered!: () => void;
    const holderEntered = new Promise<void>((resolve) => {
      markHolderEntered = resolve;
    });
    const holderGate = new Promise<void>((resolve) => {
      releaseHolder = resolve;
    });

    const holder = pool.withSession(async (session) => {
      markHolderEntered();
      await holderGate;
      return session.checkSat(5_000);
    });
    await holderEntered;

    // Queue 5 callers while slot 1 is occupied, then close the pool before releasing holder
    const queued = Array.from({ length: 5 }, () => pool.withSession((s) => s.checkSat(5_000)));
    const closing = pool.close();
    releaseHolder();

    await holder;
    const results = await Promise.allSettled(queued);
    await closing;

    for (const r of results) {
      expect(r.status).toBe('rejected');
      if (r.status === 'rejected') {
        expect((r.reason as Error).message).toContain('Z3WorkerPool is closed');
      }
    }
    const spawns = fs.readFileSync(spawnLogFile, 'utf8').trim().split('\n').filter(Boolean);
    expect(spawns).toHaveLength(1);
    expect(pool.aliveCount).toBe(0);
  });

  it('reports the actual matching (error ...) line when preceded by other output', async () => {
    const stub = writeStub(
      'err-line-stub',
      `
      const readline = require('node:readline');
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        const trimmed = line.trim();
        if (trimmed === '(exit)') process.exit(0);
        if (trimmed === '(check-sat)') {
          console.log('unsat');
          console.log('(error "specific nonlinear violation")');
          return;
        }
        const m = /^\\(echo "([^"]+)"\\)$/.exec(trimmed);
        if (m) console.log(m[1]);
      });
      `,
    );
    const pool = new Z3WorkerPool({
      bin: process.execPath,
      prefixArgs: [stub],
      concurrency: 1,
      initTimeoutMs: 5_000,
      idleTimeoutMs: 0,
    });
    try {
      const res = await pool.withSession((s) => s.checkSat(5_000));
      expect(res.verdict).toBe('unknown');
      if (res.verdict === 'unknown') {
        expect(res.reason).toContain('specific nonlinear violation');
      }
    } finally {
      await pool.close();
    }
  });
});

describe.skipIf(Z3_BIN === undefined)('Z3WorkerPool with real native Z3 (Z3_BIN)', () => {
  it('isolates queries with push/pop, supports incremental refinement, and reaps idle workers cleanly', async () => {
    const baseChunk = splitSmtChunk('(declare-fun x () Int)\n(assert (>= x 0))\n(assert (<= x 10))');
    const pool = new Z3WorkerPool({
      bin: Z3_BIN,
      concurrency: 2,
      logic: 'QF_LIA',
      baseScript: '(declare-fun x () Int)\n(assert (>= x 0))\n(assert (<= x 10))',
      idleTimeoutMs: 150,
    });
    try {
      // Incremental CEGAR-like refinement within a single session: SAT -> add constraint -> UNSAT
      const [r1, r2] = await pool.withSession(async (session) => {
        const emitter = new FrameEmitter(session, new Set(baseChunk.decls.keys()));
        emitter.emitChunk(splitSmtChunk('(declare-fun y () Int)\n(assert (= y (+ x 1)))'));
        const first = await session.checkSat(5_000);
        emitter.emitChunk(splitSmtChunk('(assert (> x 10))'));
        const second = await session.checkSat(5_000);
        return [first, second] as const;
      });
      expect(r1.verdict).toBe('sat');
      expect(r2.verdict).toBe('unsat');

      // Next query on the same warm worker must NOT see `(> x 10)` or `y` from the popped frame!
      const r3 = await pool.withSession(async (session) => {
        const emitter = new FrameEmitter(session, new Set(baseChunk.decls.keys()));
        emitter.emitChunk(splitSmtChunk('(declare-fun y () Int)\n(assert (= x 7))\n(assert (= y 42))'));
        return session.checkSat(5_000);
      });
      expect(r3.verdict).toBe('sat');
      if (r3.verdict === 'sat') {
        expect(r3.model.get('x')).toBe('7');
        expect(r3.model.get('y')).toBe('42');
      }
      expect(pool.aliveCount).toBe(1);

      // Wait for idle reaper to shut down the unused worker automatically (zero lingering processes).
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(pool.aliveCount).toBe(0);
    } finally {
      await pool.close();
    }
    expect(pool.aliveCount).toBe(0);
  });
});
