import type { ActionLine } from '../engine/sandbox.js';
import { h } from './dom.js';

const CLASS: Record<ActionLine['kind'], string> = { cmd: 'cmd', out: '', ok: 'good', err: 'bad' };

const term = h('pre', { class: 'term sb-log', 'data-testid': 'log', tabindex: '0', 'aria-label': 'Activity log', 'aria-live': 'polite' });

export function mount(parent: HTMLElement): void {
  parent.append(
    h(
      'section',
      { class: 'sb-panel sb-logpanel', 'aria-labelledby': 'sb-log-title' },
      h('h2', { id: 'sb-log-title' }, 'Activity log'),
      h('p', { class: 'sim-note' }, "The runner's and the contracts' own output for every action, oldest first."),
      term,
    ),
  );
}

/** Appends lines as printed by the engine; a `cmd` line names who did what. */
export function append(lines: readonly ActionLine[]): void {
  for (const l of lines) {
    term.append(h('span', { class: `line ${CLASS[l.kind]}`.trim() }, l.kind === 'cmd' ? `$ ${l.text}` : l.text), '\n');
  }
  term.scrollTop = term.scrollHeight;
}
