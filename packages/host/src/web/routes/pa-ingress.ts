import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { PaConnectorError, type PaConnectors } from '../../pa/connectors.js';

// Separate local capability, never grant an integration the Desktop session
// credential. Browser callers use the protected management surface instead.
export function registerPaIngress(app: Hono, connector: PaConnectors) {
  const path = '/integrations/pa/events';
  app.use(path, bodyLimit({ maxSize: 16 * 1024 }));
  app.post(path, async (c) => {
    if (c.req.header('Origin') || c.req.header('Sec-Fetch-Site'))
      return c.json({ error: 'Local adapter required' }, 403);
    if (c.req.header('Content-Type')?.split(';')[0]?.trim() !== 'application/json')
      return c.json({ error: 'Expected JSON' }, 415);
    const auth = c.req.header('Authorization') ?? '';
    let data: unknown;
    try {
      data = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON' }, 400);
    }
    try {
      const receipt = connector.receive(auth.startsWith('Bearer ') ? auth.slice(7) : '', data);
      return c.json(receipt, receipt.duplicate ? 200 : 202);
    } catch (e) {
      if (e instanceof PaConnectorError) return c.json({ error: e.message }, e.status);
      throw e;
    }
  });
}

/** Private Unix socket companion for send helpers. The version selects a local
 * credential file. The bearer still has to pass the ordinary ingress checks. */
export function createSocketIngress(connectors: PaConnectors | null) {
  const app = new Hono();
  if (connectors) {
    registerPaIngress(app, connectors);
    app.get('/integrations/pa/versions/:id', c => {
      const version = connectors.version(c.req.param('id'));
      return version ? c.text(version) : c.notFound();
    });
  }
  return app;
}
