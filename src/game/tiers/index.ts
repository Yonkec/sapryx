import { fishFall } from './fishFall';
import type { TierDef } from './types';

export type { TierDef, MaterialDef, Palette, RGB } from './types';

/** Playable tiers, in order. */
export const TIERS: TierDef[] = [fishFall];

/** Act 1 tiers that are designed but not built yet; shown as what comes next. */
export const UPCOMING = ['Shark fall', 'Whale fall', 'Bone field'];

/** Flat rgb + glow table per material id, as the mesher wants it. */
export function meshPalette(tier: TierDef) {
  const p = new Float32Array(256 * 4);
  tier.materials.forEach((m, i) => { p.set([...m.color, m.glow], i * 4); });
  return p;
}
