import express, { type Express } from 'express';
// Hosted adapters MUST use shared transactional storage; there is no local fallback.
const app = express();
app.disable('x-powered-by');
let ready: Promise<Express> | undefined;
app.use('/facilitator', async (req, res, next) => {
  const modulePath = process.env.HOSTED_FACILITATOR_MODULE;
  if (!modulePath) {
    res
      .status(503)
      .json({ error: 'hosted_durable_adapter_required', ready: false });
    return;
  }
  try {
    ready ??= import(modulePath).then(
      async (module: { createHostedApp: () => Promise<Express> }) => {
        if (typeof module.createHostedApp !== 'function')
          throw new Error('Missing hosted app factory');
        return module.createHostedApp();
      },
    );
    const handler = await ready;
    handler(req, res, next);
  } catch {
    ready = undefined;
    res.status(503).json({ error: 'hosted_adapter_unavailable', ready: false });
  }
});
export default app;
