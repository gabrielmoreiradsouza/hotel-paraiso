import { afterEach, describe, expect, it, vi } from 'vitest';
import { isInstanceConnected } from '../lib/evolution-messages';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const responde = (body: unknown, status = 200) =>
  vi.stubGlobal('fetch', async () => new Response(JSON.stringify(body), { status }));

describe('isInstanceConnected', () => {
  it('só "open" conta como conectada', async () => {
    responde({ instance: { state: 'open' } });
    expect(await isInstanceConnected()).toBe(true);
    responde({ instance: { state: 'close' } });
    expect(await isInstanceConnected()).toBe(false);
  });

  it('erro ou formato inesperado conta como desconectada', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    responde({}, 500);
    expect(await isInstanceConnected()).toBe(false);
    responde({ outro: 1 });
    expect(await isInstanceConnected()).toBe(false);
  });
});
