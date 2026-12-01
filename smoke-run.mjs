import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

const directory = await mkdtemp(join(tmpdir(), 'cad-smoke-'));
const python = process.env.CAD_PYTHON ?? 'python';
let server;

async function run(command, args, env = process.env) {
  const child = spawn(command, args, { env, stdio: 'inherit', windowsHide: true });
  const [code] = await once(child, 'exit');
  if (code !== 0) throw new Error(`${args[0]} failed with exit code ${code}.`);
}

try {
  await run(python, ['smoke-fixtures.py', directory]);
  server = spawn(process.execPath, ['serve.mjs'], {
    env: { ...process.env, CAD_PYTHON: python, STEP_VIEWER_PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true,
  });
  const output = createInterface({ input: server.stdout });
  const [url] = await Promise.race([
    once(output, 'line'),
    once(server, 'exit').then(([code]) => { throw new Error(`CAD server exited (${code}).`); }),
  ]);
  const env = {
    ...process.env,
    STEP_VIEWER_TEST_URL: url,
    CAD_SMOKE_MODEL: join(directory, 'assembly.glb'),
    STEP_VIEWER_TEST_STEP: join(directory, 'assembly.step'),
  };
  await run(process.execPath, ['smoke.mjs'], env);
  await run(process.execPath, ['drawing-smoke.mjs'], env);
} finally {
  server?.kill();
  await rm(directory, { recursive: true, force: true });
}
