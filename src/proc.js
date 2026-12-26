// Runs one program for one turn and hands back its output line by line.
import { spawn } from 'node:child_process';

/** Not readline: it also splits on U+2028, which JSON leaves as it is inside strings. */
export function eachLine(stream, fn) {
  let rest = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    const lines = chunk.split('\n');
    lines[0] = rest + lines[0];
    rest = lines.pop();
    lines.forEach(fn);
  });
  stream.on('end', () => rest && fn(rest));
}

export function runTurn({ bin, args = [], cwd, env = process.env, input = '', onLine = () => {}, log = () => {}, signal }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stop = () => child.kill();
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) stop();

    let err = '';
    child.stderr.on('data', (d) => {
      err = (err + d).slice(-4000);
      log(String(d));
    });
    eachLine(child.stdout, (line) => {
      log(`${line}\n`);
      onLine(line);
    });

    child.on('error', reject);
    child.on('close', (code) => {
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) reject(new Error('Stopped.'));
      else if (code === 0) resolve();
      else reject(new Error(err.trim().split('\n').slice(-5).join('\n') || `It exited with code ${code}.`));
    });
    child.stdin.on('error', () => {}); // it exited before reading; 'close' says why
    child.stdin.end(input);
  });
}
