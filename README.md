# Sapryx

A 3D physical incremental game: a single cell grows into a colony that digs through and digests layered
materials in bounded voxel volumes. Procedural art only, with a dark bioluminescent deep-sea look.

This is the **Act 1 graybox**: one cell on a fish fall, one upgrade path and a visible sense of progress.
It exists to answer one question: does steering a colony and eating feel good?

## Run

```
npm install
npm run dev        # http://localhost:5173
npm run build      # static build in dist/
npm run sim        # headless pacing sim (see Tuning)
npm run typecheck
```

WebGPU needs a secure context (https or localhost). Without WebGPU, three falls back to WebGL 2.

## Play

- **Hold left mouse** to steer the colony toward the cursor. Let go and it drifts toward nearby food on its own.
- **Right-drag** orbits, **wheel** zooms. The camera follows the colony and pulls back as it grows.
- **Space** (or click) buys the next step on the evolution path.
- **F3** shows stats. While they are open, **T** toggles 4x time and **B** toggles bloom.

The cell count is the real population: it grows about 12x per division, from one cell to roughly 9 trillion
(about what a real fish takes). The drawn cells double instead, so each sprite stands for a clump.

Cells eat what they touch, but only materials their enzymes can digest. Skin, flesh and viscera are food
from the start; cartilage (fins, gill arches) needs Collagenase and bone (spine, ribs, skull) needs Bone borer.
The tier clears at 95% of the fish eaten.

## Layout

```
src/
  engine/          Tier-agnostic tech. Knows nothing about fish or upgrades.
    volume.ts        N^3 density + material volume, sphere dig with per-material rules, raycast
    mesher.ts        Marching cubes over a padded 32^3 chunk, palette-driven vertex colour + glow
    mesher.worker.ts Worker wrapper; buffers are transferred and recycled
    meshPool.ts      Dirty-chunk queue over N-1 workers, main-thread fallback
    chunkMeshes.ts   One persistent mesh per chunk with grow-only GPU buffers
    terrainMaterial.ts  TSL terrain: veins, pulse, feeding glow, "too hard" flash, cursor ring
    stage.ts         WebGPU renderer, scene, lights, follow camera controls, bloom
    particles/       TSL compute: swarm (cells), debris (eaten matter), marine snow
  game/            Simulation. No rendering, no DOM.
    session.ts       Volume + colony + economy for one tier; BALANCE holds every colony tuning knob
    upgrades.ts      The single upgrade path (divisions and enzymes)
    tiers/           Levels as data: size, materials, palette, generator
  ui/hud.ts        Plain DOM HUD, written at 10 Hz with change-only writes
  app.ts           Wires session, renderer, particles, input and HUD
tools/sim.ts       Headless bot that plays a tier with the real Session code
```

### Adding a tier

A tier is a `TierDef` (`src/game/tiers/types.ts`): volume size, a material table (colour, glow, hardness,
value, enzyme tier), a palette and a deterministic generator that fills the volume. Add it to `TIERS` in
`src/game/tiers/index.ts`. The engine takes the material colours as a flat palette, so it needs no changes.

### GPU buffer rule

Chunk attributes are never marked `DynamicDrawUsage`. In three r187's WebGPU backend that re-uploads the whole
attribute every frame. Re-meshing sets an update range and bumps the version, so only changed chunks upload.

## Tuning

Colony stats (`BALANCE` in `src/game/session.ts`), upgrade costs (`src/game/upgrades.ts`) and material values
(the tier file) are the knobs. `npm run sim` plays the tier with a bot that steers to the nearest food when it
runs dry and buys upgrades as soon as it can, then prints when each upgrade lands and when the tier clears.

```
npm run sim -- --seed 2
npm run sim -- --idle                          # never steers
npm run sim -- --balance '{"rate0":20}'        # try overrides without editing code
```

At the current numbers the bot clears the fish in about 12 minutes, with Collagenase at about 0:30 and
Bone borer at about 2:35. A person will be slower than the bot, which lands near the 10 to 15 minute target.

## Not in the graybox

Saving, audio, particle collision with terrain, reaction-diffusion mats, the shark, whale and bone tiers,
prestige, and the Electron or Tauri wrapper.
