import type { Experience } from './experience.js';
import { mountWind } from './wind-experience.js';
import { mountRain } from './rain.js';
import { mountFire } from './fire.js';
import './style.css';

const gallery = document.querySelector<HTMLElement>('#gallery')!;
const work = document.querySelector<HTMLElement>('#work')!;
const exit = document.querySelector<HTMLButtonElement>('#exit')!;
const initialTitle = document.title;
const mounts = { rain: mountRain, fire: mountFire, wind: mountWind };
let active: Experience | undefined;
let selected: HTMLButtonElement | undefined;

function leave() {
  active?.dispose();
  active = undefined;
  work.replaceChildren();
  work.hidden = true;
  gallery.hidden = false;
  exit.hidden = true;
  document.title = initialTitle;
  selected?.focus();
}

gallery.querySelectorAll<HTMLButtonElement>('[data-work]').forEach((button) => {
  button.addEventListener('click', () => {
    const name = button.dataset.work as keyof typeof mounts;
    selected = button;
    const template = document.querySelector<HTMLTemplateElement>(`#work-${name}`)!;
    work.replaceChildren(template.content.cloneNode(true));
    gallery.hidden = true;
    work.hidden = false;
    exit.hidden = false;
    document.title = `언어의 물성 — ${name.toUpperCase()}`;
    try {
      active = mounts[name](work);
    } catch {
      work.querySelector('[role=status]')!.textContent = '이 브라우저에서는 작품 화면을 열 수 없어요.';
      work.querySelectorAll('button').forEach((control) => { control.disabled = true; });
    }
    work.querySelector<HTMLElement>('h1')?.focus();
  });
});

exit.addEventListener('click', leave);
window.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !work.hidden) leave();
});
document.addEventListener('visibilitychange', () => {
  if (document.hidden) active?.pause();
});
window.addEventListener('pagehide', () => active?.pause());
