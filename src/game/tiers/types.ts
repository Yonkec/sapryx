import type { Volume } from '../../engine/volume';

export type RGB = [number, number, number];

/**
 * A material in a tier's volume. Material ids are the index into TierDef.materials; id 0 is always empty space.
 */
export interface MaterialDef {
  key: string;
  name: string;
  /** Surface albedo (linear-ish). */
  color: RGB;
  /** Emissive strength baked per vertex. */
  glow: number;
  /** Debris colour when this material is digested. */
  particle: RGB;
  /** Dig-rate divisor. */
  hardness: number;
  /** Biomass per fully digested voxel. */
  value: number;
  /** Enzyme tier the colony needs to digest this. Infinity means not edible in this tier (scenery). */
  digestTier: number;
}

export interface Palette {
  background: number;
  /** Exponential fog density, in 1/voxels. */
  fog: number;
  hemiSky: number;
  hemiGround: number;
  key: number;
  /** Colour of the bioluminescent veins on surfaces. */
  vein: RGB;
  /** Colour of the colony's cells and light. */
  colony: RGB;
}

export interface Generated {
  /** Where the first cell starts, in voxel space. */
  spawn: [number, number, number];
}

/**
 * One level of the game: a bounded volume, its materials, its look and its scale. Everything an act needs is
 * here, so new acts come from new data rather than new engine code.
 */
export interface TierDef {
  id: string;
  act: number;
  name: string;
  blurb: string;
  /** Volume edge in voxels (multiple of the chunk size). */
  size: number;
  materials: MaterialDef[];
  palette: Palette;
  /** Fraction of edible voxels that must be consumed to finish the tier. */
  clearAt: number;
  /** Fills the volume's density and material arrays. Deterministic for a given seed. */
  generate(vol: Volume, seed: number): Generated;
}
