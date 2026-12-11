// Trusted client. Repository code never sees the broker socket or the app volume.
import { createConnection } from 'node:net';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

const LIMIT = 55 * 1024 * 1024;
const excluded = new Set(['.git', '.npmrc', 'node_modules', '.a2z-deps']);

async function workspaceFiles(root) {
  const files = Object.create(null);
  let bytes = 0;
  async function visit(relative) {
    for (const entry of await readdir(join(root, relative), { withFileTypes: true })) {
      if (excluded.has(entry.name) || entry.name.startsWith('.env')) continue;
      const path = join(relative, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) {
        const data = await readFile(join(root, path));
        bytes += data.length;
        if (bytes > LIMIT) throw new Error('Development workspace exceeds sandbox size limit.');
        files[path] = data.toString('base64');
      } else throw new Error('Development workspace contains an unsupported file type.');
    }
  }
  await visit('');
  return files;
}

export async function sandboxValidate(root, commands, { timeoutMs, socketPath = '/run/a2z-dev/broker.sock' }) {
  const files = await workspaceFiles(root);
  const request = JSON.stringify({ files, commands, timeoutMs }) + '\n';
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: socketPath });
    let response = '';
    socket.setTimeout(timeoutMs + 10000, () => socket.destroy(new Error('Development sandbox timed out.')));
    socket.once('connect', () => socket.write(request));
    socket.on('data', chunk => {
      response += chunk;
      if (response.length > 250000) socket.destroy(new Error('Invalid development sandbox response.'));
    });
    socket.once('error', error => reject(Object.assign(new Error('Development sandbox unavailable.'), { cause: error })));
    socket.once('end', () => {
      try {
        const payload = JSON.parse(response);
        if (payload.error || !Array.isArray(payload.results)) throw new Error(payload.error || 'Invalid development sandbox response.');
        resolve(payload.results);
      } catch (error) { reject(error); }
    });
  });
}
