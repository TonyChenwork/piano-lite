import './styles.css';
import { PianoLiteApp } from './app';

const appEl = document.querySelector<HTMLElement>('#app');
if (appEl) {
  new PianoLiteApp(appEl);
}
