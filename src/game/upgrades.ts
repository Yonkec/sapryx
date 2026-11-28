/**
 * The single upgrade path: a fixed sequence bought in order. Divisions double the cell count;
 * enzymes raise the digestion tier, which unlocks harder materials (cartilage, then bone).
 */
export type UpgradeEffect = { kind: 'divide' } | { kind: 'enzyme'; tier: number };

export interface UpgradeDef {
  id: string;
  name: string;
  desc: string;
  cost: number;
  effect: UpgradeEffect;
}

const divide = (id: string, name: string, cost: number): UpgradeDef => ({ id, name, desc: '', cost, effect: { kind: 'divide' } });

export const TRACK: UpgradeDef[] = [
  divide('div1', 'Binary fission', 15),
  divide('div2', 'Daughter cells', 40),
  divide('div3', 'Microcolony', 90),
  { id: 'enz1', name: 'Collagenase', desc: 'Digest cartilage: fins and gill arches', cost: 180, effect: { kind: 'enzyme', tier: 1 } },
  divide('div4', 'Biofilm', 320),
  divide('div5', 'Quorum sensing', 550),
  divide('div6', 'Swarm front', 900),
  divide('div7', 'Mat expansion', 1400),
  { id: 'enz2', name: 'Bone borer', desc: 'Digest bone: the spine, ribs and skull', cost: 2200, effect: { kind: 'enzyme', tier: 2 } },
  divide('div8', 'Bloom', 3300),
  divide('div9', 'Super-colony', 5000),
  divide('div10', 'Carpet', 7500),
  divide('div11', 'Tide', 11000),
  divide('div12', 'Benthic bloom', 16000),
];
