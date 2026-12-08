import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_REQUEST_TIMEOUT_MS, RequestTimeoutError, SERVER_UNREACHABLE, apiDelete, apiGet, apiPost,
  connectionState, pendingWrites, trackedFetch,
} from '../../lib/api';
import { ScenarioManager, BASE_SCENARIO_ID } from '../scenarios/ScenarioManager';
import { planningApi } from '../planning/planningApi';

describe('B8 request timeouts, cancellation, and error handling', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    connectionState.set('online');
  });

  it('resolves successful requests and resets connectionState from offline to online', async () => {
    connectionState.set('offline');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 })));
    const data = await apiGet<{ ok: boolean }>('/api/sim/status');
    expect(data).toEqual({ ok: true });
    expect(connectionState.current).toBe('online');
  });

  it('aborts hung requests after timeoutMs, throws RequestTimeoutError, and clears pendingWrites', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          });
        })),
    );

    const p = apiPost('/api/objects', { id: 'o1' }, { timeoutMs: 250 });
    const check = expect(p).rejects.toBeInstanceOf(RequestTimeoutError);
    expect(pendingWrites()).toBe(1);
    await vi.advanceTimersByTimeAsync(260);
    await check;
    expect(pendingWrites()).toBe(0);
    // Timeout should not falsely mark backend as permanently offline
    expect(connectionState.current).toBe('online');

    // Same timeout protection applies to trackedFetch used by feature clients
    const tf = trackedFetch('http://localhost:8000/api/coordination/projects-summary', { timeoutMs: 150 });
    const tfCheck = expect(tf).rejects.toMatchObject({ name: 'TimeoutError' });
    await vi.advanceTimersByTimeAsync(160);
    await tfCheck;
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBeGreaterThan(0);
  });

  it('supports caller AbortSignal cancellation without marking backend offline', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('Cancelled by caller'), { name: 'AbortError' }));
          });
        })),
    );
    const ac = new AbortController();
    const p = apiGet('/api/objects', { signal: ac.signal, timeoutMs: 10_000 });
    ac.abort();
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
    expect(connectionState.current).toBe('online');
  });

  it('marks backend offline with neutral message when network fails', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    vi.stubGlobal('navigator', { onLine: true });
    await expect(apiGet('/api/objects')).rejects.toThrow(SERVER_UNREACHABLE);
    expect(connectionState.current).toBe('offline');
  });
});

describe('B8 duplicate delete prevention and base protection', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    connectionState.set('online');
  });

  it('refuses base scenario deletion and deduplicates concurrent scenario deletions', async () => {
    const sm = new ScenarioManager();
    await expect(sm.deleteScenario(BASE_SCENARIO_ID)).rejects.toThrow(/base city/i);

    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return Promise.resolve(new Response('{}', { status: 200 }));
      if (init?.method === 'DELETE' && url.includes('/api/scenarios/')) {
        return new Promise<Response>(r => { resolveFetch = r; });
      }
      return Promise.resolve(new Response('[]', { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const created = await sm.createScenario({ name: 'Prop A', year: 2030 });
    const first = sm.deleteScenario(created.id);
    const second = sm.deleteScenario(created.id);
    await expect(second).rejects.toThrow(/already in progress/i);
    resolveFetch(new Response('{}', { status: 200 }));
    await first;
    // Only one DELETE request reached the network
    const deletes = fetchMock.mock.calls.filter(c => c[1]?.method === 'DELETE');
    expect(deletes).toHaveLength(1);
    expect(sm.get(created.id)).toBeUndefined();
  });

  it('deduplicates concurrent project deletion requests and never triggers base deletes on error', async () => {
    let resolveDel!: (res: Response) => void;
    const fetchMock = vi.fn(() => new Promise<Response>(r => { resolveDel = r; }));
    vi.stubGlobal('fetch', fetchMock);

    const first = planningApi.remove('proj_1', 'A. Planner', 'My Project');
    const second = planningApi.remove('proj_1', 'A. Planner', 'My Project');
    await expect(second).rejects.toThrow(/already in progress/i);
    resolveDel(new Response(JSON.stringify({ status: 'deleted', elements: 0, runs: 0, findings: 0 }), { status: 200 }));
    await expect(first).resolves.toMatchObject({ status: 'deleted' });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Calling apiDelete passes through backend 409 clearly without retry storm
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: 'Base city objects cannot be deleted directly' }), { status: 409 })));
    await expect(apiDelete('/api/objects/base_road_1')).rejects.toMatchObject({ status: 409 });
  });
});