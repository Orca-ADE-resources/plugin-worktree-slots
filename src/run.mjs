// Runs a program and resolves { code, stdout } (code null when it could not start or timed out). Never
// throws: callers treat a failed git or tasklist as "not known".
import { execFile } from 'node:child_process';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export function run(command, args, { cwd, timeoutMs } = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { cwd, timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: MAX_OUTPUT_BYTES },
      (err, stdout) => {
        const code = err ? (typeof err.code === 'number' ? err.code : null) : 0;
        resolve({ code, stdout: stdout || '' });
      });
  });
}
