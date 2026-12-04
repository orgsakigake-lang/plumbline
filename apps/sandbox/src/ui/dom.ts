type Child = Node | string | null | undefined | false;
type Attrs = Record<string, string | boolean | undefined>;

/** A small element builder: string attrs are set, `true` sets an empty attribute, false/undefined skip it. */
export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Attrs = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of children) if (c !== null && c !== undefined && c !== false) el.append(c);
  return el;
}

/** A panel: a titled section the app places in the grid. */
export function panel(id: string, title: string, ...children: Child[]): HTMLElement {
  return h('section', { class: `sb-panel sb-${id}`, 'aria-labelledby': `sb-${id}-title` }, h('h2', { id: `sb-${id}-title` }, title), ...children);
}
