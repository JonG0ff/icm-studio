import { archiveRequest, writePinnedArchive } from './vault-files.js';

const abort = new AbortController();
let running = false;
process.once('disconnect', () => abort.abort());
process.on('message', async (message) => {
  if (message === 'cancel') {
    abort.abort();
    return;
  }
  if (running) return;
  running = true;
  try {
    await writePinnedArchive('.', archiveRequest.parse(message), abort.signal);
    await new Promise<void>((resolve, reject) => {
      process.send?.('verified', (error) => error ? reject(error) : resolve());
    });
  } catch {
    process.exitCode = 1;
  } finally {
    if (process.connected) process.disconnect();
  }
});
