import type { Session } from '../game/session';
import { TRACK } from '../game/upgrades';
import { UPCOMING } from '../game/tiers';

export const fmt = (n: number) => {
  if (n < 1000) return n.toFixed(n < 10 && n % 1 ? 1 : 0);
  const units = ['k', 'M', 'B', 'T', 'Qa', 'Qi'];
  let u = -1;
  while (n >= 1000 && u < units.length - 1) { n /= 1000; u++; }
  return n.toFixed(n < 10 ? 2 : n < 100 ? 1 : 0) + units[u];
};
export const clock = (t: number) => `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')}`;

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};

/** Writes a value to the DOM only when it changes (the HUD ticks at 10 Hz). */
class Cell<T> {
  private last: T | undefined;
  constructor(private write: (v: T) => void) {}
  set(v: T) { if (v !== this.last) { this.last = v; this.write(v); } }
}

/**
 * All HTML UI: tier progress, biomass, colony stats, material readout, the upgrade path, toasts,
 * the tier-complete card and the F3 stats overlay. Plain DOM, built once.
 */
export class Hud {
  private biomass: Cell<string>;
  private rate: Cell<string>;
  private progressFill: HTMLElement;
  private progressText: Cell<string>;
  private timer: Cell<string>;
  private stats: Cell<string>;
  private mats: { id: number; bar: HTMLElement; pct: Cell<string>; lock: Cell<string>; row: HTMLElement }[] = [];
  private steps: { row: HTMLElement; state: Cell<string>; fill: HTMLElement; cost: Cell<string> }[] = [];
  private toasts: HTMLElement;
  private complete: HTMLElement;
  private perfEl: HTMLElement;
  private rateWindow: { t: number; earned: number }[] = [];

  constructor(root: HTMLElement, private session: Session, onBuy: () => void) {
    const s = session;

    // ---- Top: tier name + consumed bar ----
    const top = el('div', 'tier');
    top.append(el('div', 'tier-name', `Act ${s.tier.act} · ${s.tier.name}`));
    const bar = el('div', 'bar big');
    this.progressFill = el('div', 'fill');
    bar.append(this.progressFill);
    const ptext = el('div', 'tier-sub');
    top.append(bar, ptext);
    this.progressText = new Cell((v) => { ptext.textContent = v; });

    // ---- Right panel ----
    const panel = el('aside', 'panel');
    const res = el('div', 'res');
    const bval = el('span', 'val');
    const brate = el('span', 'rate');
    const blabel = el('span', 'label', 'Biomass');
    const brow = el('div', 'biomass');
    brow.append(blabel, bval, brate);
    const statsEl = el('div', 'colony');
    const timerEl = el('span', 'timer');
    res.append(brow, statsEl);
    this.biomass = new Cell((v) => { bval.textContent = v; });
    this.rate = new Cell((v) => { brate.textContent = v; });
    this.stats = new Cell((v) => { statsEl.innerHTML = v; });
    this.timer = new Cell((v) => { timerEl.textContent = v; });

    const matsEl = el('div', 'mats');
    matsEl.append(el('div', 'section', 'What is left'));
    s.tier.materials.forEach((m, id) => {
      if (!Number.isFinite(m.digestTier)) return;
      const row = el('div', 'mat');
      const sw = el('i');
      sw.style.background = `rgb(${m.particle.map((c) => Math.round(c * 255)).join(',')})`;
      const name = el('span', 'n', m.name);
      const pct = el('span', 'p');
      const lock = el('span', 'lock');
      const b = el('div', 'bar');
      const fill = el('div', 'fill');
      fill.style.background = sw.style.background;
      b.append(fill);
      row.append(sw, name, lock, pct, b);
      matsEl.append(row);
      this.mats.push({ id, row, bar: fill, pct: new Cell((v) => { pct.textContent = v; }), lock: new Cell((v) => { lock.textContent = v; row.classList.toggle('locked', !!v); }) });
    });

    const track = el('div', 'track');
    const head = el('div', 'section', 'Evolution');
    head.append(el('span', 'hint', 'Space to buy'));
    track.append(head);
    const list = el('div', 'steps');
    TRACK.forEach((u) => {
      const row = el('button', 'step');
      const name = el('span', 'n', u.name);
      const desc = el('span', 'd', u.effect.kind === 'divide' ? '' : u.desc);
      const cost = el('span', 'c');
      const b = el('div', 'bar');
      const fill = el('div', 'fill');
      b.append(fill);
      row.append(name, cost, desc, b);
      row.addEventListener('click', onBuy);
      list.append(row);
      this.steps.push({
        row, fill,
        state: new Cell((v) => { row.dataset.state = v; row.disabled = v !== 'next'; }),
        cost: new Cell((v) => { cost.textContent = v; }),
      });
    });
    track.append(list);
    panel.append(res, matsEl, track);

    // ---- Overlays ----
    const help = el('div', 'help');
    help.innerHTML = '<span><b>Hold left mouse</b> send the colony there</span><span><b>Right-drag</b> rotate</span><span><b>Wheel</b> slice deeper or shallower</span><span><b>Shift+wheel</b> zoom</span><span><b>Tab</b> turn the slice</span><span><b>F</b> slice through colony</span><span><b>V</b> slice on/off</span><span><b>Space</b> evolve</span><span><b>F3</b> stats</span>';
    help.append(timerEl);
    this.toasts = el('div', 'toasts');
    this.complete = el('div', 'complete');
    this.perfEl = el('pre', 'perf');
    this.perfEl.hidden = true;
    root.append(top, panel, help, this.toasts, this.complete, this.perfEl);
  }

  update() {
    const s = this.session;
    const now = performance.now();
    this.rateWindow.push({ t: now, earned: s.earned });
    while (this.rateWindow.length > 2 && now - this.rateWindow[0].t > 5000) this.rateWindow.shift();
    const w0 = this.rateWindow[0];
    const rate = now > w0.t + 500 ? ((s.earned - w0.earned) * 1000) / (now - w0.t) : 0;

    this.biomass.set(fmt(Math.floor(s.biomass)));
    this.rate.set(`+${fmt(rate)}/s`);
    const consumed = s.consumed;
    this.progressFill.style.width = `${Math.min(100, (consumed / s.tier.clearAt) * 100).toFixed(1)}%`;
    this.progressText.set(`${(consumed * 100).toFixed(1)}% consumed · clear at ${(s.tier.clearAt * 100).toFixed(0)}%`);
    this.timer.set(clock(s.elapsed));
    const enzymeName = s.enzyme ? TRACK.find((u) => u.effect.kind === 'enzyme' && u.effect.tier === s.enzyme)!.name : 'Lipase';
    this.stats.set(`<span><b>${fmt(s.cells)}</b> ${s.cells === 1 ? 'cell' : 'cells'}</span><span>reach <b>${s.radius.toFixed(1)}</b></span><span>enzyme <b>${enzymeName}</b></span>`);

    for (const m of this.mats) {
      const left = s.remaining(m.id);
      m.bar.style.width = `${(left * 100).toFixed(1)}%`;
      m.pct.set(`${(left * 100).toFixed(0)}%`);
      const tier = s.tier.materials[m.id].digestTier;
      const unlock = TRACK.find((u) => u.effect.kind === 'enzyme' && u.effect.tier === tier);
      m.lock.set(s.canDigest(m.id) ? '' : `needs ${unlock?.name ?? '?'}`);
    }

    TRACK.forEach((u, i) => {
      const st = this.steps[i];
      const state = i < s.next ? 'done' : i === s.next ? (s.biomass >= u.cost ? 'next ready' : 'next') : 'later';
      st.state.set(state.startsWith('next') ? 'next' : state);
      st.row.classList.toggle('ready', state === 'next ready');
      st.cost.set(i < s.next ? '✓' : fmt(u.cost));
      st.fill.style.width = i === s.next ? `${Math.min(100, (s.biomass / u.cost) * 100).toFixed(1)}%` : i < s.next ? '100%' : '0%';
    });
  }

  toast(text: string, kind: 'info' | 'warn' | 'big' = 'info') {
    // Don't stack the same message.
    for (const t of Array.from(this.toasts.children)) if (t.textContent === text) return;
    const t = el('div', `toast ${kind}`, text);
    this.toasts.append(t);
    setTimeout(() => t.classList.add('out'), kind === 'big' ? 3500 : 2200);
    setTimeout(() => t.remove(), kind === 'big' ? 4200 : 2900);
  }

  showComplete(onRestart: () => void, onContinue: () => void) {
    const s = this.session;
    this.complete.innerHTML = '';
    const card = el('div', 'card');
    card.append(
      el('div', 'kicker', `Act ${s.tier.act} · ${s.tier.name}`),
      el('h2', '', 'Consumed'),
      el('p', '', `${(s.consumed * 100).toFixed(1)}% eaten in ${clock(s.completedAt ?? s.elapsed)}, with ${fmt(s.cells)} cells.`),
      el('p', 'next', `Next: ${UPCOMING[0]}. Not in this graybox yet.`),
    );
    const again = el('button', '', 'Start over');
    again.addEventListener('click', onRestart);
    const keep = el('button', 'ghost', 'Keep eating');
    keep.addEventListener('click', () => { this.complete.classList.remove('show'); onContinue(); });
    const row = el('div', 'buttons');
    row.append(again, keep);
    card.append(row);
    this.complete.append(card);
    this.complete.classList.add('show');
  }

  hideComplete() { this.complete.classList.remove('show'); }

  togglePerf() { this.perfEl.hidden = !this.perfEl.hidden; }
  get perfVisible() { return !this.perfEl.hidden; }
  setPerf(text: string) { this.perfEl.textContent = text; }
}
