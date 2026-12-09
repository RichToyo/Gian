import { expect, it, vi } from 'vitest';
import { createProductionController } from '../src/controller/create.js';

vi.mock('../src/controller/create.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/controller/create.js')>(),
  createProductionController: vi.fn(),
}));
vi.mock('react-dom/client', () => ({ createRoot: () => ({ render: vi.fn() }) }));

it('offers the channel to the paired Host using the production Server bootstrap', async () => {
  window.__GIAN_REMOTE__ = { publicOrigin: window.location.origin, buildId: 'test' };
  await import('../src/main.js');
  expect(createProductionController).toHaveBeenCalledWith(expect.objectContaining({ botChannelV1: true, channelsV1: true }));
  delete window.__GIAN_REMOTE__;
});
