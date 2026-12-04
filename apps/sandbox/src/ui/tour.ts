import { h, panel } from './dom.js';

export interface TourStep {
  /** The button label, naming the role: "Issuer · Mint …". */
  button: string;
  /** What happens and what to look for. */
  text: string;
  /** Runs the action; false when it failed unexpectedly (the step is then not marked done). */
  run: () => Promise<boolean>;
}

const list = h('ol', { class: 'steps sb-tour-steps' });
let items: HTMLLIElement[] = [];

function markCurrent() {
  const next = items.find((li) => li.dataset.done !== 'true');
  for (const li of items) li.dataset.current = String(li === next);
}

export function mount(parent: HTMLElement, steps: readonly TourStep[]): void {
  items = steps.map((s) => {
    const button = h('button', { type: 'button' }, s.button);
    const li = h('li', { 'data-done': 'false' }, h('p', {}, s.text), button);
    button.addEventListener('click', async () => {
      if (await s.run()) {
        li.dataset.done = 'true';
        markCurrent();
      }
    });
    return li;
  });
  list.replaceChildren(...items);
  markCurrent();
  parent.append(panel('tour', 'Tour', h('p', { class: 'sim-note' }, 'Eleven steps through the whole story. Each button says who acts.'), list));
}

/** After a reset: every step back to not done. */
export function reset(): void {
  for (const li of items) li.dataset.done = 'false';
  markCurrent();
}
