import { meshChunk } from './mesher';

// Protocol: one { type: 'palette' } message (and again whenever the tier changes), then jobs.
// Output buffers are recycled: the main thread sends back the ones it has finished copying,
// so steady-state digging allocates nothing per chunk (avoids GC pauses).
let palette = new Float32Array(256 * 4);

self.onmessage = (ev: MessageEvent) => {
  if (ev.data.type === 'palette') { palette = ev.data.palette; return; }
  const { id, d, m, CS, origin, recycle } = ev.data;
  const r = meshChunk(d, m, CS, origin, palette);
  const n = r.vertexCount;
  const fit = (buf: ArrayBuffer | undefined, floats: number) =>
    buf && buf.byteLength >= floats * 4 ? new Float32Array(buf) : new Float32Array(Math.ceil(floats * 1.25) + 64);
  const p = fit(recycle?.p, n * 3), nn = fit(recycle?.n, n * 3), c = fit(recycle?.c, n * 4);
  p.set(r.positions); nn.set(r.normals); c.set(r.colors);
  (self as unknown as Worker).postMessage(
    { id, vertexCount: n, positions: p, normals: nn, colors: c, ms: r.ms, d, m },
    [p.buffer, nn.buffer, c.buffer, d.buffer, m.buffer],
  );
};
