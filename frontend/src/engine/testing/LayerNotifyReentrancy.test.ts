/**
 * A listener that changes a layer while being notified (the engine turning Terrain back off when it cannot load) must
 * not leave later listeners (the Explore layer tree) on the stale state. Seen in Chrome: Terrain row "on" (Hide
 * Terrain Relief) while terrain was off, so clicking it did nothing.
 */
import { describe, expect, it } from 'vitest';
import { LayerManager } from '../layers/LayerManager';

describe('LayerManager notifications', () => {
  it('every listener ends on the final state when a listener changes a layer during notify', () => {
    const lm = new LayerManager();
    const terrainNow = () => lm.isVisible('terrain');
    // 1st listener: the engine, which refuses terrain (offline / no token)
    lm.onChange(layers => { if (layers.find(l => l.id === 'terrain')?.visible) lm.setVisibility('terrain', false); });
    // 2nd listener: the UI, which keeps the last list it was given
    let uiSeen: boolean | undefined;
    lm.onChange(layers => { uiSeen = layers.find(l => l.id === 'terrain')?.visible; });
    lm.setVisibility('terrain', false);
    lm.setVisibility('terrain', true);
    expect(terrainNow()).toBe(false);
    expect(uiSeen).toBe(false);
  });

  it('a plain change still reaches every listener once', () => {
    const lm = new LayerManager();
    const calls: boolean[] = [];
    lm.onChange(layers => calls.push(!!layers.find(l => l.id === 'satellite')?.visible));
    const before = lm.isVisible('satellite');
    lm.setVisibility('satellite', !before);
    expect(calls).toEqual([!before]);
  });
});
