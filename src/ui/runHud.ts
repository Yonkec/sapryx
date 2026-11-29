import type { Life } from '../game/lifecycle';

/**
 * The life-cycle HUD: what to do now, the colony's energy, the lineage and its adaptations, the Sporulate
 * button, and the pick-one-of-three card when a spore survives.
 */
export class RunHud {
  private root: HTMLElement;
  private prompt: HTMLElement;
  private bar: HTMLElement;
  private fill: HTMLElement;
  private lineage: HTMLElement;
  private chips: HTMLElement;
  private flow: HTMLElement;
  private harvest: HTMLElement;
  private lastHarvest = '';
  private button: HTMLButtonElement;
  private draft: HTMLElement;
  private shownChoices = '';
  private lastChips = '';

  constructor(ui: HTMLElement, private onPick: (i: number) => void, onSporulate: () => void) {
    this.root = div('run');
    this.prompt = div('run-prompt');
    const row = div('run-row');
    this.lineage = div('run-lineage');
    this.bar = div('run-bar');
    this.fill = div('run-fill');
    this.bar.append(this.fill);
    this.button = document.createElement('button');
    this.button.className = 'run-sporulate';
    this.button.textContent = 'Sporulate (R)';
    this.button.addEventListener('click', onSporulate);
    row.append(this.lineage, this.bar, this.button);
    this.chips = div('run-chips');
    this.flow = div('run-flow');
    this.harvest = div('run-flow run-harvest');
    this.root.append(this.prompt, row, this.flow, this.harvest, this.chips);
    this.draft = div('draft');
    this.draft.style.display = 'none';
    ui.append(this.root, this.draft);
  }

  update(life: Life, scanning: boolean, eating: string, pending: number) {
    const prompts: Record<string, string> = {
      aim: 'Click where you want your spore to land. The line shows its drift in the current; gusts can push it off.',
      drift: life.spore?.fresh ? 'Drifting down…' : `Your spore is drifting. Predators are about (${Math.round(life.sporeSurvival * 100)}% odds).`,
      grow: life.energyFrac < 0.3 ? 'Energy is low. Sporulate soon, or the colony starves.' : 'The colony feeds on its own. Sporulate while it is well fed.',
      fruiting: 'Growing a fruiting body…',
      draft: 'Your spore survived. Choose an adaptation.',
    };
    this.prompt.textContent = scanning ? 'Scanning: the cut follows the colony; lines show what is above.' : prompts[life.mode];
    const alive = life.mode === 'grow' || life.mode === 'fruiting';
    this.fill.style.width = `${(alive ? life.energyFrac : 0) * 100}%`;
    this.fill.dataset.low = String(life.energyFrac < 0.3);
    this.lineage.textContent = `Generation ${life.generation}`;
    // Energy in and out, so it's clear why the bar moves.
    if (life.mode === 'grow') {
      const feeding = life.intake > 0.05;
      const net = life.intake - life.drainRate;
      this.flow.innerHTML = `${feeding ? `Eating ${eating.toLowerCase()} <b class="pos">+${life.intake.toFixed(1)}/s</b>` : '<b class="neg">Not touching food</b>'}`
        + ` · upkeep <b class="neg">−${life.drainRate.toFixed(1)}/s</b> (rises with age)`
        + ` · net <b class="${net >= 0 ? 'pos' : 'neg'}">${net >= 0 ? '+' : '−'}${Math.abs(net).toFixed(1)}/s</b>`;
      this.flow.style.display = '';
    } else this.flow.style.display = 'none';
    // What this life has harvested, and what it's worth depending on how the life ends.
    const holding = life.mode === 'grow' || life.mode === 'fruiting' || (life.mode === 'drift' && !life.spore?.fresh);
    if (holding) {
      this.harvest.style.display = '';
      const p = Math.round(pending);
      const html = `This life: <b>${p}</b> biomass · banks <b class="pos">×${life.bankMul.toFixed(2)}</b> if the spore survives, <b class="neg">×0.5</b> if the lineage ends`;
      if (html !== this.lastHarvest) { this.lastHarvest = html; this.harvest.innerHTML = html; }
    } else this.harvest.style.display = 'none';
    this.button.disabled = life.mode !== 'grow';
    const survive = life.mode === 'grow' ? ` · ${Math.round(life.sporeSurvival * 100)}% survive` : '';
    const label = `Sporulate (R)${survive}`;
    if (this.button.textContent !== label) this.button.textContent = label;

    const chips = life.adaptations.map((a) => a.name).join('|');
    if (chips !== this.lastChips) {
      this.lastChips = chips;
      this.chips.replaceChildren(...life.adaptations.map((a) => { const c = div('run-chip'); c.textContent = a.name; c.title = a.desc; return c; }));
    }

    const key = life.mode === 'draft' ? life.choices.map((c) => c.key).join(',') : '';
    if (key !== this.shownChoices) {
      this.shownChoices = key;
      this.draft.replaceChildren();
      this.draft.style.display = key ? '' : 'none';
      if (key) {
        const title = div('draft-title');
        title.textContent = `Generation ${life.generation}: choose an adaptation`;
        const cards = div('draft-cards');
        life.choices.forEach((c, i) => {
          const b = document.createElement('button');
          b.className = 'draft-card';
          b.innerHTML = `<span class="draft-key">${i + 1}</span><b>${c.name}</b><span>${c.desc}</span>`;
          b.addEventListener('click', () => this.onPick(i));
          cards.append(b);
        });
        this.draft.append(title, cards);
      }
    }
  }
}

function div(cls: string) { const d = document.createElement('div'); d.className = cls; return d; }
