import type { CareerBank } from './documents';
import { CAREER_KINDS, TOP_KINDS, childKindsOf, type BankItems } from './registry';
import type { CareerItemKind, OverrideAction, OverrideItemKind } from './schema';

export {
  OVERRIDE_ACTIONS,
  OVERRIDE_ITEM_KINDS,
  type OverrideAction,
  type OverrideItemKind,
} from './schema';

/** One Career bank override of a Target. */
export interface CareerOverride {
  id: string;
  targetId: string;
  action: OverrideAction;
  itemKind: OverrideItemKind;
  /** The Career bank item a hide or replace is about. */
  itemId: string | null;
  /** The parent of an added Experience point or Cover letter paragraph. */
  parentId: string | null;
  /** The whole typed item value of a replace or an add. */
  value: Record<string, unknown> | null;
  /** The revision the replaced item had when the replace was made. */
  baseRevisionId: string | null;
  createdAt: Date;
}

export const ITEM_SOURCES = ['inherited', 'replaced', 'added', 'hidden'] as const;
export type ItemSource = (typeof ITEM_SOURCES)[number];

/** An item of a Target career bank: its value, where it came from and, when an override made it, which one. */
export type Marked<T> = T & {
  id: string;
  hidden: boolean;
  source: ItemSource;
  overrideId: string | null;
  /** A replacement made against an older revision than the item's current one. */
  stale: boolean;
};

type Item = { id: string; hidden: boolean };
type Node = Item & Record<string, unknown>;

export type TargetCareerBank = {
  masterDocuments: CareerBank['masterDocuments'];
} & BankItems<{
  id: string;
  hidden: boolean;
  source: ItemSource;
  overrideId: string | null;
  /** A replacement made against an older revision than the item's current one. */
  stale: boolean;
}>;

/**
 * What one Target sees: the Career bank without its own hidden items, minus the Target hides,
 * plus its replacements and additions. Pure. `latestRevision` maps an item id to its newest revision id.
 */
export function resolveCareerBank(
  bank: CareerBank,
  overrides: readonly CareerOverride[],
  latestRevision: ReadonlyMap<string, string>,
): TargetCareerBank {
  const hides = new Map<string, CareerOverride>();
  const replaces = new Map<string, CareerOverride>();
  for (const o of overrides) {
    if (o.itemId === null) continue;
    if (o.action === 'hide') hides.set(o.itemId, o);
    if (o.action === 'replace') replaces.set(o.itemId, o);
  }

  const adds = overrides
    .filter((o) => o.action === 'add' && o.value !== null)
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const addsOf = (kind: CareerItemKind, parentId: string | null) =>
    adds.filter((o) => o.itemKind === kind && o.parentId === parentId);
  const added = (o: CareerOverride, parentHidden = false): Marked<Node> => ({
    ...o.value,
    id: o.id,
    hidden: parentHidden,
    source: parentHidden ? 'hidden' : 'added',
    overrideId: o.id,
    stale: false,
  });

  const mark = (item: Node, parentHidden = false): Marked<Node> => {
    const hide = hides.get(item.id);
    if (hide || parentHidden) {
      return {
        ...item,
        hidden: true,
        source: 'hidden',
        overrideId: hide?.id ?? null,
        stale: false,
      };
    }
    const replace = replaces.get(item.id);
    if (replace?.value) {
      return {
        ...replace.value,
        id: item.id,
        hidden: false,
        source: 'replaced',
        overrideId: replace.id,
        stale:
          replace.baseRevisionId !== null && latestRevision.get(item.id) !== replace.baseRevisionId,
      };
    }
    return { ...item, source: 'inherited', overrideId: null, stale: false };
  };
  const shown = (items: readonly Node[]) => items.filter((i) => !i.hidden);

  // One nesting level: each child kind sits under its parent's key, Target additions after the Career bank items.
  const withChildren = (
    kind: CareerItemKind,
    marked: Marked<Node>,
    item: Node | null,
    hidden: boolean,
  ): Marked<Node> => {
    const out: Marked<Node> = { ...marked };
    for (const c of childKindsOf(kind)) {
      const key = CAREER_KINDS[c].key;
      const own = item ? shown((item[key] as Node[] | undefined) ?? []) : [];
      out[key] = [
        ...own.map((p) => mark(p, hidden)),
        ...addsOf(c, marked.id).map((o) => added(o, hidden)),
      ];
    }
    return out;
  };

  const out: Record<string, unknown> = { masterDocuments: bank.masterDocuments };
  const items = bank as unknown as Record<string, unknown>;
  for (const kind of TOP_KINDS) {
    const key = CAREER_KINDS[kind].key;
    if (CAREER_KINDS[kind].singleton) {
      const one = items[key] as Node | null;
      out[key] = one ? mark(one) : null;
      continue;
    }
    out[key] = [
      ...shown(items[key] as Node[]).map((item) => {
        const marked = mark(item);
        return withChildren(kind, marked, item, marked.source === 'hidden');
      }),
      ...addsOf(kind, null).map((o) => withChildren(kind, added(o), null, false)),
    ];
  }
  return out as TargetCareerBank;
}
