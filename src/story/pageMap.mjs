// Page map (0.10.0): what a page offers, with a ready target for each thing, so the agent can turn
// a user story ("a customer can reorder a past order") into recorded steps without guessing.

/** Runs in the page: headings, forms with their fields, buttons, links, tables and messages. */
export function pageMapInPage() {
  const vis = (el) => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const txt = (el) => (el?.innerText || el?.textContent || '').replace(/\s+/g, ' ').trim();
  const nameOf = (el) => el.getAttribute('aria-label') || txt(el) || el.getAttribute('title') || el.value || '';
  const labelOf = (el) => {
    if (el.labels && el.labels[0]) return txt(el.labels[0]);
    const by = el.getAttribute('aria-labelledby');
    if (by) return by.split(/\s+/).map((id) => txt(document.getElementById(id))).join(' ').trim();
    return el.getAttribute('aria-label') || '';
  };
  const fieldTarget = (el) => {
    const l = labelOf(el);
    if (l) return `label=${l}`;
    if (el.placeholder) return `placeholder=${el.placeholder}`;
    if (el.id && !/^\d|^(mat|react|ember|:r)/.test(el.id)) return `#${el.id}`;
    if (el.name) return `[name="${el.name}"]`;
    return null;
  };
  const fields = (root) => [...root.querySelectorAll('input, select, textarea, [role=combobox], [contenteditable=true]')]
    .filter((e) => vis(e) && !['hidden', 'submit', 'button', 'reset', 'image'].includes(e.type))
    .slice(0, 30)
    .map((e) => ({
      label: labelOf(e) || e.placeholder || e.name || e.id || '',
      type: e.tagName === 'SELECT' ? 'select' : e.tagName === 'TEXTAREA' ? 'textarea' : e.getAttribute('role') === 'combobox' ? 'combobox' : e.type || 'text',
      required: !!(e.required || e.getAttribute('aria-required') === 'true'),
      options: e.tagName === 'SELECT' ? [...e.options].map((o) => o.text.trim()).filter(Boolean).slice(0, 12) : undefined,
      value: e.type === 'password' ? undefined : (e.value || '').slice(0, 40) || undefined,
      target: fieldTarget(e),
    }));
  const buttons = [...document.querySelectorAll('button, [role=button], input[type=submit], input[type=button], a[role=button]')]
    .filter(vis).map((b) => nameOf(b)).filter(Boolean)
    .filter((n, i, a) => a.indexOf(n) === i).slice(0, 40)
    .map((n) => ({ name: n.slice(0, 60), target: `role=button[name=${JSON.stringify(n.slice(0, 60))}]` }));
  const links = [...document.querySelectorAll('a[href]')].filter(vis)
    .map((a) => ({ text: txt(a).slice(0, 60), href: a.href }))
    .filter((l) => l.text && !l.href.startsWith('javascript:'))
    .filter((l, i, arr) => arr.findIndex((x) => x.text === l.text) === i).slice(0, 60)
    .map((l) => ({ ...l, target: `text=${l.text}` }));
  const forms = [...document.forms].filter(vis).slice(0, 10).map((f) => ({
    name: f.getAttribute('aria-label') || f.getAttribute('name') || txt(f.querySelector('legend, h1, h2, h3')) || '',
    fields: fields(f),
    submit: nameOf(f.querySelector('button[type=submit], button:not([type]), input[type=submit]') || document.createElement('i')) || null,
  }));
  const loose = fields(document).filter((x) => !forms.some((f) => f.fields.some((y) => y.target === x.target)));
  if (loose.length) forms.push({ name: '(fields outside a form)', fields: loose, submit: null });
  return {
    url: location.href,
    title: document.title,
    headings: [...document.querySelectorAll('h1, h2, h3')].filter(vis).map(txt).filter(Boolean).slice(0, 15),
    forms,
    buttons,
    links,
    tables: [...document.querySelectorAll('table')].filter(vis).slice(0, 5).map((t) => ({ headers: [...t.querySelectorAll('th')].map(txt).slice(0, 10), rows: t.querySelectorAll('tbody tr').length })),
    messages: [...document.querySelectorAll('[role=alert], [role=status], .error, .alert, .toast')].filter(vis).map(txt).filter(Boolean).slice(0, 5),
    text: txt(document.body).slice(0, 600),
  };
}

/** The map as short text for the agent. */
export function pageMapText(m) {
  const lines = [`${m.title || '(no title)'} — ${m.url}`];
  if (m.headings.length) lines.push(`Headings: ${m.headings.join(' | ')}`);
  for (const f of m.forms) {
    lines.push(`Form ${f.name ? `"${f.name}"` : ''}${f.submit ? ` (submit: ${f.submit})` : ''}:`);
    for (const x of f.fields) lines.push(`  - ${x.label || '(no label)'} [${x.type}${x.required ? ', required' : ''}]${x.options ? ` options: ${x.options.join(', ')}` : ''} → target ${x.target || '(none: use a CSS selector)'}`);
  }
  if (m.buttons.length) lines.push(`Buttons: ${m.buttons.map((b) => `"${b.name}"`).join(', ')}`);
  if (m.links.length) lines.push(`Links: ${m.links.slice(0, 30).map((l) => `"${l.text}"`).join(', ')}`);
  for (const t of m.tables) lines.push(`Table: ${t.headers.join(', ')} (${t.rows} rows)`);
  if (m.messages.length) lines.push(`Messages: ${m.messages.join(' | ')}`);
  return lines.join('\n');
}
