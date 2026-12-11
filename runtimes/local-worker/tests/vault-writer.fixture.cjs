const { lstatSync } = require('node:fs');

process.on('message', (message) => {
  if (message === 'cancel') {
    process.exitCode = 1;
    process.disconnect();
    return;
  }
  const { ino, dev } = lstatSync('.');
  if (message.ino !== ino || message.dev !== dev || process.env.ICM_WORKER_TOKEN) {
    process.exitCode = 1;
    process.disconnect();
    return;
  }
  if (message.kind === 'raw') process.send('verified', () => process.disconnect());
});
