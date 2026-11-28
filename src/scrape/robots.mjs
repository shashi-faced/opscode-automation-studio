// robots.txt: scrapers skip paths a site asks crawlers not to visit, and wait its crawl-delay.
const cache = new Map();

/** Rules for user-agent * (and "opscode"): { allow: [], disallow: [], delayMs }. */
export function parseRobots(text) {
  const groups = [];
  let cur = null;
  let lastWasAgent = false;
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === 'user-agent') {
      if (!cur || !lastWasAgent) { cur = { agents: [], allow: [], disallow: [], delayMs: null }; groups.push(cur); }
      cur.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur) continue;
    if (key === 'disallow' && val) cur.disallow.push(val);
    else if (key === 'allow' && val) cur.allow.push(val);
    else if (key === 'crawl-delay') { const n = Number(val); if (Number.isFinite(n)) cur.delayMs = n * 1000; }
  }
  const mine = groups.filter((g) => g.agents.some((a) => a.includes('opscode')));
  const pick = mine.length ? mine : groups.filter((g) => g.agents.includes('*'));
  return {
    allow: pick.flatMap((g) => g.allow),
    disallow: pick.flatMap((g) => g.disallow),
    delayMs: pick.map((g) => g.delayMs).find((d) => d != null) ?? null,
  };
}

const toRe = (p) => new RegExp(`^${p.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*').replace(/\\\$$/, '$')}`);

/** May a crawler open this path? The longest matching rule wins; allow wins a tie. */
export function allowedBy(rules, pathAndQuery) {
  let best = null;
  for (const [kind, list] of [['allow', rules.allow], ['disallow', rules.disallow]]) {
    for (const p of list) {
      if (!toRe(p).test(pathAndQuery)) continue;
      if (!best || p.length > best.p.length || (p.length === best.p.length && kind === 'allow')) best = { kind, p };
    }
  }
  return !best || best.kind === 'allow';
}

/** The site's rules (cached per origin; none when robots.txt is missing). */
export async function robotsFor(url) {
  const origin = new URL(url).origin;
  if (cache.has(origin)) return cache.get(origin);
  let rules = { allow: [], disallow: [], delayMs: null, found: false };
  try {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 5000);
    const res = await fetch(`${origin}/robots.txt`, { signal: ctl.signal, redirect: 'follow' });
    clearTimeout(t);
    if (res.ok) rules = { ...parseRobots(await res.text()), found: true };
  } catch {}
  cache.set(origin, rules);
  return rules;
}

export async function mayVisit(url) {
  const u = new URL(url);
  const rules = await robotsFor(url);
  return { ok: allowedBy(rules, u.pathname + u.search), delayMs: rules.delayMs };
}
