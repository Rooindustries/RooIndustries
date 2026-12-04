import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import { appendNodeOption } from '../../scripts/lib/node-options.mjs';
import { paymentWebhookEnv } from './payment-webhooks.mjs';

if (process.argv[1]?.endsWith('/scripts/test-tooling-sweep-server.mjs') && process.env.TOOLING_PAYMENT_WEBHOOKS) {
  const providers = fileURLToPath(new URL('./payment-webhook-providers.mjs', import.meta.url));
  const providerEnv = paymentWebhookEnv(process.env.TOOLING_PAYMENT_WEBHOOKS);
  const spawn = childProcess.spawn;
  childProcess.spawn = (command, args, options = {}) => spawn(command, args, {
    ...options,
    env: { ...options.env, ...providerEnv, NODE_OPTIONS: appendNodeOption(options.env?.NODE_OPTIONS, '--import', providers) },
  });
  syncBuiltinESMExports();
}
