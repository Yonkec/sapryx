import { App } from './app';
import { TIERS } from './game/tiers';
import './ui/style.css';

const loading = document.getElementById('loading')!;
const app = new App(document.body, TIERS[0]);
app.start().catch((e) => {
  console.error(e);
  loading.textContent = 'Failed to start: ' + (e?.message ?? e);
});
(window as any).__sapryx = app;
