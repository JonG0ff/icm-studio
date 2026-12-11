import { startSubscriptionServer, subscriptionOptionsFromEnv } from './server.js';

try {
  await startSubscriptionServer(subscriptionOptionsFromEnv(process.env));
} catch {
  console.error('Subscription shim failed to start.');
  process.exitCode = 1;
}
