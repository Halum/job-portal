import {
  BANK_SECTIONS,
  CAREER_KINDS,
  TOP_KINDS,
  childKindsOf,
  type BankSection,
  type CareerBank,
  type CareerItemKind,
  type ItemMeta,
} from '@job-portal/documents';

/** One Career bank item as getCareerBank returns it, children under their keys. */
type PageItem = Record<string, unknown> & { hidden: boolean; meta: ItemMeta };

const TITLES: Record<BankSection, string> = {
  contact: 'Contact',
  profile_statements: 'Profile statements',
  experience: 'Experience',
  projects: 'Projects',
  skills: 'Skills',
  soft_skills: 'Soft skills',
  education: 'Education',
  languages: 'Languages',
  interests: 'Interests',
  references: 'References',
  letter_guide: 'Cover letter guide',
  letter_paragraphs: 'Cover letter paragraphs',
};

const ENTITIES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ENTITIES[c] ?? c);

/** The visible items under a bank key: a list, or a singleton's one item or null. */
const shown = (v: unknown): PageItem[] =>
  (Array.isArray(v) ? (v as PageItem[]) : v ? [v as PageItem] : []).filter((n) => !n.hidden);

function value(v: unknown): string {
  if (!Array.isArray(v)) return esc(String(v));
  if (v.every((x) => typeof x !== 'object' || x === null)) return esc(v.join(', '));
  return v.map((x) => `<dl>${fields(x as Record<string, unknown>)}</dl>`).join('');
}

/** Every field with something in it, under its own name, so a new kind or field shows without a change here. */
function fields(v: Record<string, unknown>, skip: ReadonlySet<string> = new Set()): string {
  return Object.entries(v)
    .filter(
      ([k, x]) =>
        !skip.has(k) && x !== null && x !== false && !(Array.isArray(x) && x.length === 0),
    )
    .map(([k, x]) => `<dt>${esc(k)}</dt><dd>${value(x)}</dd>`)
    .join('');
}

function item(kind: CareerItemKind, node: PageItem): string {
  const children = childKindsOf(kind);
  const skip = new Set(['id', 'hidden', 'meta', ...children.map((c) => CAREER_KINDS[c].key)]);
  const { onRequest, usageRule, bankTags } = node.meta;
  const nested = children.flatMap((c) => shown(node[CAREER_KINDS[c].key]).map((n) => item(c, n)));
  return [
    `<li><dl>${fields(node, skip)}</dl>`,
    onRequest ? '<p class="mark">On request</p>' : '',
    usageRule ? `<p class="rule">Usage rule: ${esc(usageRule)}</p>` : '',
    bankTags.length > 0
      ? `<p class="tags">${bankTags.map((t) => `<span>${esc(t)}</span>`).join(' ')}</p>`
      : '',
    nested.length > 0 ? `<ul>${nested.join('')}</ul>` : '',
    '</li>',
  ].join('');
}

const list = (items: string[]) =>
  items.length > 0 ? `<ul>${items.join('')}</ul>` : '<p>Nothing here.</p>';

/** Cover letter sections under each of their group: Bank tags, untagged ones under Other, last. */
function byGroup(entries: { kind: CareerItemKind; node: PageItem }[]): string {
  const groups = new Map<string, string[]>();
  for (const { kind, node } of entries) {
    const tags = node.meta.bankTags.filter((t) => t.startsWith('group:'));
    for (const g of tags.length > 0 ? tags : ['Other']) {
      groups.set(g, [...(groups.get(g) ?? []), item(kind, node)]);
    }
  }
  const other = groups.get('Other');
  groups.delete('Other');
  if (other) groups.set('Other', other);
  if (groups.size === 0) return list([]);
  return [...groups].map(([g, items]) => `<h3>${esc(g)}</h3>${list(items)}`).join('');
}

const STYLE = `body{font:15px/1.45 system-ui,sans-serif;margin:0 auto;max-width:60rem;padding:0 1rem 2rem}
nav{display:flex;flex-wrap:wrap;gap:.25rem;position:sticky;top:0;background:#fff;padding:.5rem 0;border-bottom:1px solid #ccc}
nav a{padding:.3rem .6rem;border:1px solid #ccc;border-radius:4px;text-decoration:none}
main:has(section:target) section:not(:target){display:none}
section{scroll-margin-top:5rem}
ul{padding-left:1rem}
li{list-style:none;margin:.5rem 0;padding:.3rem .6rem;border-left:3px solid #ddd}
dl{display:grid;grid-template-columns:max-content 1fr;gap:.1rem .8rem;margin:.2rem 0}
dt{color:#666}
dd{margin:0;white-space:pre-wrap}
.note{background:#f6f3e4;padding:.5rem;white-space:pre-wrap}
.mark{color:#a40;font-weight:600;margin:.2rem 0}
.rule{margin:.2rem 0;white-space:pre-wrap}
.tags span{background:#e8eaf6;border-radius:3px;padding:0 .3rem}`;

/**
 * The read-only Bank page: one tab per bank section with its Section note, hidden items and their children left out.
 * Plain HTML and CSS (tabs are anchors shown with :target), every text escaped, no JavaScript.
 */
export function bankPage(bank: CareerBank): string {
  const byKey = bank as unknown as Record<string, unknown>;
  const notes = new Map(
    shown(byKey[CAREER_KINDS.section_note.key]).map((n) => [n.section, n.text]),
  );
  const entries = new Map<BankSection, { kind: CareerItemKind; node: PageItem }[]>(
    BANK_SECTIONS.map((s) => [s, []]),
  );
  for (const kind of TOP_KINDS) {
    for (const node of shown(byKey[CAREER_KINDS[kind].key])) {
      const section = CAREER_KINDS[kind].section(node);
      if (section) entries.get(section)?.push({ kind, node });
    }
  }
  const sections = BANK_SECTIONS.map((s) => {
    const note = notes.get(s);
    const items = entries.get(s) ?? [];
    return [
      `<section id="${s}"><h2>${TITLES[s]}</h2>`,
      typeof note === 'string' ? `<p class="note">${esc(note)}</p>` : '',
      s === 'letter_paragraphs' ? byGroup(items) : list(items.map((e) => item(e.kind, e.node))),
      '</section>',
    ].join('');
  });
  const nav = BANK_SECTIONS.map((s) => `<a href="#${s}">${TITLES[s]}</a>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Career bank</title><style>${STYLE}</style></head><body><h1>Career bank</h1><nav>${nav}</nav><main>${sections.join('')}</main></body></html>`;
}
