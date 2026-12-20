import { z } from 'zod';

/** Caps on the Career bank: text lengths and list sizes, enforced at the MCP boundary and on import. */
export const CAREER_LIMITS = {
  text: 1000,
  /** A Cover letter paragraph's text. */
  paragraphText: 2000,
  /** A Cover letter guide item's text. */
  long: 4000,
  /** A Section note's text. */
  sectionNote: 2000,
  short: 200,
  labelLength: 60,
  labels: 20,
  points: 50,
  experiences: 50,
  entries: 300,
  sections: 40,
  interests: 50,
  projects: 50,
  profileStatements: 50,
  references: 20,
  paragraphs: 20,
  guideItems: 50,
  words: 50,
  links: 10,
  details: 30,
  bankTags: 100,
};

/** A Bank tag: a typed label written type:value, lowercase, no spaces. Never tightened (ADR agent 0028). */
const bankTag = z
  .string()
  .max(CAREER_LIMITS.short)
  .regex(/^[a-z0-9_-]+:[a-z0-9_-]+$/, 'write a Bank tag as type:value in a-z, 0-9, _ and -');

/** The metadata every Career bank item carries in its value; left out, it reads back with these defaults. */
export const itemMeta = z.object({
  /** Use the item only when the posting asks for it. */
  onRequest: z.boolean().default(false),
  /** The user's instruction for this one item. */
  usageRule: z.string().min(1).max(CAREER_LIMITS.text).nullable().default(null),
  bankTags: z.array(bankTag).max(CAREER_LIMITS.bankTags).default([]),
});
export type ItemMeta = z.infer<typeof itemMeta>;
/** Spread into every value schema, so a value stored without it reads back with the defaults. */
const meta = { meta: itemMeta.prefault({}) };

export const SKILL_LEVELS = ['advanced', 'intermediate'] as const;

const httpLink = z
  .string()
  .regex(/^https?:\/\/\S+$/, 'use an http or https link')
  .max(300);

const partialDate = z
  .string()
  .regex(/^\d{4}(-\d{2}(-\d{2})?)?$/, 'use YYYY, YYYY-MM or YYYY-MM-DD');

/** The stored value of a Work experience. */
export const workExperienceValue = z.object({
  role: z.string().min(1).max(CAREER_LIMITS.short),
  organisation: z.string().min(1).max(CAREER_LIMITS.short),
  start: partialDate,
  end: partialDate.nullable().describe('null while the role is current'),
  place: z.string().max(CAREER_LIMITS.short).nullable(),
  ...meta,
});
export type WorkExperienceValue = z.infer<typeof workExperienceValue>;

/** The stored value of an Experience point; skills are its labels. */
export const experiencePointValue = z.object({
  text: z.string().min(1).max(CAREER_LIMITS.text),
  skills: z.array(z.string().min(1).max(CAREER_LIMITS.labelLength)).max(CAREER_LIMITS.labels),
  ...meta,
});
export type ExperiencePointValue = z.infer<typeof experiencePointValue>;

const short = z.string().min(1).max(CAREER_LIMITS.short);
const label = z.string().min(1).max(CAREER_LIMITS.labelLength);

/** The stored value of a Resume entry; the fields depend on its kind. */
export const resumeEntryValue = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('education'),
    institution: short,
    degree: short,
    start: partialDate.nullable(),
    end: partialDate.nullable(),
    place: short.nullable(),
    /** The programme or university page. */
    link: httpLink.nullable().default(null),
    ...meta,
  }),
  z.object({
    kind: z.literal('skill'),
    name: short,
    level: z.enum(SKILL_LEVELS).nullable().default(null),
    /** The heading the skill is listed under. */
    category: short.nullable().default(null),
    ...meta,
  }),
  z.object({ kind: z.literal('language'), name: short, level: short.nullable(), ...meta }),
  z.object({
    kind: z.literal('certificate'),
    name: short,
    issuer: short.nullable(),
    date: partialDate.nullable(),
    ...meta,
  }),
]);
export type ResumeEntryValue = z.infer<typeof resumeEntryValue>;

/** The stored value of a Cover letter outline section. */
export const outlineSectionValue = z.object({ name: short, ...meta });
export type OutlineSectionValue = z.infer<typeof outlineSectionValue>;

/** The stored value of a Cover letter paragraph; themes and skills are its labels. */
export const coverLetterParagraphValue = z.object({
  text: z.string().min(1).max(CAREER_LIMITS.paragraphText),
  title: short.nullable().default(null),
  /** The paragraph to take for its section when nothing else fits better. */
  isDefault: z.boolean().default(false),
  themes: z.array(label).max(CAREER_LIMITS.labels),
  skills: z.array(label).max(CAREER_LIMITS.labels),
  ...meta,
});
export type CoverLetterParagraphValue = z.infer<typeof coverLetterParagraphValue>;

/** The Writing style profile, one per user. */
export const writingStyleValue = z.object({
  tone: short,
  sentenceNotes: z.string().min(1).max(CAREER_LIMITS.text),
  wordsUsed: z.array(label).max(CAREER_LIMITS.words),
  wordsAvoided: z.array(label).max(CAREER_LIMITS.words),
  salutation: short,
  signOff: short,
  ...meta,
});
export type WritingStyleValue = z.infer<typeof writingStyleValue>;

/** One contact detail row: an alternate email, a personal detail, with a note on when to use it. */
const contactDetail = z.object({
  label: short,
  value: short,
  note: z.string().min(1).max(CAREER_LIMITS.text).nullable(),
});

/** The contact details, one set per user; the photo is an uploaded file id of kind photo. */
export const contactValue = z.object({
  name: short,
  address: short.nullable(),
  phone: short.nullable(),
  email: short.nullable(),
  links: z.array(httpLink).max(CAREER_LIMITS.links),
  photoFileId: z.uuid().nullable(),
  /** Further details beyond the default email and phone, such as another email or a date of birth. */
  details: z.array(contactDetail).max(CAREER_LIMITS.details).default([]),
  ...meta,
});
export type ContactValue = z.infer<typeof contactValue>;

/** The stored value of an Interest: one interest line for the resume. */
export const interestValue = z.object({
  text: z.string().min(1).max(CAREER_LIMITS.text),
  ...meta,
});
export type InterestValue = z.infer<typeof interestValue>;

/** The stored value of a Project: one personal or study project; its Experience points sit under it. */
export const projectValue = z.object({
  name: short,
  link: httpLink.nullable(),
  start: partialDate.nullable(),
  end: partialDate.nullable().describe('null with a start while the project is ongoing'),
  ...meta,
});
export type ProjectValue = z.infer<typeof projectValue>;

/** The stored value of a Profile statement: one line of raw material for the profile summary at the top of a resume. */
export const profileStatementValue = z.object({
  text: z.string().min(1).max(CAREER_LIMITS.text),
  ...meta,
});
export type ProfileStatementValue = z.infer<typeof profileStatementValue>;

/** The stored value of a Reference: one person who can be contacted about the user's work. */
export const referenceValue = z.object({
  name: short,
  title: short,
  organisation: short,
  relation: short,
  email: short.nullable(),
  phone: short.nullable(),
  ...meta,
});
export type ReferenceValue = z.infer<typeof referenceValue>;

/** The stored value of a Cover letter guide item: one section of the user's rules for writing letters. */
export const letterGuideValue = z.object({
  title: short,
  text: z.string().min(1).max(CAREER_LIMITS.long),
  ...meta,
});
export type LetterGuideValue = z.infer<typeof letterGuideValue>;

/** The bank sections, in the order the Bank page shows them; a Section note names one. Only ever added to (ADR agent 0028). */
export const BANK_SECTIONS = [
  'contact',
  'profile_statements',
  'experience',
  'projects',
  'skills',
  'soft_skills',
  'education',
  'languages',
  'interests',
  'references',
  'letter_guide',
  'letter_paragraphs',
] as const;

/** The stored value of a Section note: the user's instructions for one whole bank section, one per section. */
export const sectionNoteValue = z.object({
  section: z.enum(BANK_SECTIONS),
  text: z.string().min(1).max(CAREER_LIMITS.sectionNote),
  ...meta,
});
export type SectionNoteValue = z.infer<typeof sectionNoteValue>;
export type BankSection = (typeof BANK_SECTIONS)[number];

/** A Resume entry's section by its kind: a certificate shows under education, a skill in category "Soft skills" under soft skills. */
const resumeEntrySection = (value: Record<string, unknown>): BankSection => {
  if (value.kind === 'skill') return value.category === 'Soft skills' ? 'soft_skills' : 'skills';
  return value.kind === 'language' ? 'languages' : 'education';
};

/** What every Career bank kind is: the registry the kind lists, check constraints, bank types, walks and tool descriptions derive from (ADR agent 0028). */
interface KindSpec {
  /** The zod schema of the stored value: the import, every edit, a restore and the read parse with it. */
  schema: z.ZodType;
  /** The kinds its parent item may be; empty for a top-level kind. One nesting level only. */
  parents: readonly string[];
  /** One item per user: a write updates it, and it cannot be hidden. */
  singleton: boolean;
  /** A Target may hide, replace or add it (a Career bank override). */
  overridable: boolean;
  /** The most items of the kind one import takes (per parent for a child kind). */
  cap: number;
  /** The key it appears under in get_career_bank: on the bank for a top-level kind, on its parent for a child kind. */
  key: string;
  /** Its glossary name, for messages and tool descriptions. */
  label: string;
  /** Its value in one line, for the tool descriptions. */
  description: string;
  /** The bank section its items show under on the Bank page; null for a child kind (shown under its parent) or a kind the page leaves out. */
  section: (value: Record<string, unknown>) => BankSection | null;
}

export const CAREER_KINDS = {
  work_experience: {
    schema: workExperienceValue,
    parents: [],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.experiences,
    key: 'workExperiences',
    section: () => 'experience',
    label: 'Work experience',
    description: '{role, organisation, start, end|null, place|null}',
  },
  experience_point: {
    schema: experiencePointValue,
    parents: ['work_experience', 'project'],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.points,
    key: 'points',
    section: () => null,
    label: 'Experience point',
    description: '{text, skills}',
  },
  resume_entry: {
    schema: resumeEntryValue,
    parents: [],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.entries,
    key: 'resumeEntries',
    section: resumeEntrySection,
    label: 'Resume entry',
    description:
      '{kind: education|skill|language|certificate, ...fields of that kind; a skill also takes level advanced|intermediate|null and category|null; an education entry also takes link|null, the programme or university page}',
  },
  outline_section: {
    schema: outlineSectionValue,
    parents: [],
    singleton: false,
    overridable: false,
    cap: CAREER_LIMITS.sections,
    key: 'coverLetterOutline',
    section: () => 'letter_paragraphs',
    label: 'Cover letter outline section',
    description: '{name}',
  },
  cover_letter_paragraph: {
    schema: coverLetterParagraphValue,
    parents: ['outline_section'],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.paragraphs,
    key: 'paragraphs',
    section: () => null,
    label: 'Cover letter paragraph',
    description:
      '{text (up to 2000 characters, markers such as {slot} kept as written), themes, skills, title|null, isDefault: the paragraph to take for its section when nothing fits better (default false)}',
  },
  writing_style: {
    schema: writingStyleValue,
    parents: [],
    singleton: true,
    overridable: false,
    cap: 1,
    key: 'writingStyle',
    section: () => null,
    label: 'Writing style',
    description: '{tone, sentenceNotes, wordsUsed, wordsAvoided, salutation, signOff}',
  },
  contact: {
    schema: contactValue,
    parents: [],
    singleton: true,
    overridable: false,
    cap: 1,
    key: 'contact',
    section: () => 'contact',
    label: 'contact details',
    description:
      '{name, address, phone, email (the default ones), links, photoFileId: an uploaded photo or null, details: up to 30 {label, value, note|null} rows such as another email or a personal detail}',
  },
  interest: {
    schema: interestValue,
    parents: [],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.interests,
    key: 'interests',
    section: () => 'interests',
    label: 'Interest',
    description: '{text}',
  },
  project: {
    schema: projectValue,
    parents: [],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.projects,
    key: 'projects',
    section: () => 'projects',
    label: 'Project',
    description: '{name, link|null, start|null, end|null: null with a start while ongoing}',
  },
  letter_guide: {
    schema: letterGuideValue,
    parents: [],
    singleton: false,
    overridable: false,
    cap: CAREER_LIMITS.guideItems,
    key: 'letterGuide',
    section: () => 'letter_guide',
    label: 'Cover letter guide item',
    description: '{title, text: up to 4000 characters}, one per guide section, in order',
  },
  section_note: {
    schema: sectionNoteValue,
    parents: [],
    singleton: false,
    overridable: false,
    cap: BANK_SECTIONS.length,
    key: 'sectionNotes',
    section: () => null,
    label: 'Section note',
    description: `{section: one of ${BANK_SECTIONS.join('|')}, text: up to 2000 characters}, one per section: a write to a section that has a note updates it and unhides it`,
  },
  profile_statement: {
    schema: profileStatementValue,
    parents: [],
    singleton: false,
    overridable: true,
    cap: CAREER_LIMITS.profileStatements,
    key: 'profileStatements',
    section: () => 'profile_statements',
    label: 'Profile statement',
    description: '{text}: one line of raw material for the profile summary',
  },
  reference: {
    schema: referenceValue,
    parents: [],
    singleton: false,
    overridable: false,
    cap: CAREER_LIMITS.references,
    key: 'references',
    section: () => 'references',
    label: 'Reference',
    description: '{name, title, organisation, relation, email|null, phone|null}',
  },
} as const satisfies Record<string, KindSpec>;

type Registry = typeof CAREER_KINDS;
export type CareerItemKind = keyof Registry;
type Spec<K extends CareerItemKind> = Registry[K];
type Where<P extends keyof KindSpec, V> = {
  [K in CareerItemKind]: Spec<K>[P] extends V ? K : never;
}[CareerItemKind];

/** The value of one kind, as stored and read. */
export type CareerValue<K extends CareerItemKind> = z.infer<Spec<K>['schema']>;
type TopKind = Where<'parents', readonly []>;
type ChildKind<P extends CareerItemKind> = {
  [K in CareerItemKind]: P extends Spec<K>['parents'][number] ? K : never;
}[CareerItemKind];
export type SingletonKind = Where<'singleton', true>;
export type OverrideItemKind = Where<'overridable', true>;

/** One item with the fields X adds (id and hidden, or a Target's markers), its children under their keys. */
export type BankNode<K extends CareerItemKind, X> = CareerValue<K> &
  X & { [C in ChildKind<K> as Spec<C>['key']]: (CareerValue<C> & X)[] };

/** The Career bank items, one key per top-level kind: a list, or the one item or null for a singleton. */
export type BankItems<X> = {
  -readonly [K in TopKind as Spec<K>['key']]: Spec<K>['singleton'] extends true
    ? BankNode<K, X> | null
    : BankNode<K, X>[];
};

type NonEmpty<T> = readonly [T, ...T[]];
const kinds = Object.keys(CAREER_KINDS) as unknown as NonEmpty<CareerItemKind>;
const which = <K extends CareerItemKind>(test: (k: CareerItemKind) => boolean) =>
  kinds.filter(test) as unknown as NonEmpty<K>;

export const CAREER_ITEM_KINDS = kinds;
/** Kinds with exactly one item per user: a write to them updates it. */
export const SINGLETON_KINDS = which<SingletonKind>((k) => CAREER_KINDS[k].singleton);
export const OVERRIDE_ITEM_KINDS = which<OverrideItemKind>((k) => CAREER_KINDS[k].overridable);

/** The kinds a kind's parent may be; typed here so a misspelt parent fails the type check. */
export const parentsOf = (kind: CareerItemKind): readonly CareerItemKind[] =>
  CAREER_KINDS[kind].parents;
/** Kinds with no parent, in registry order. */
export const TOP_KINDS = kinds.filter((k) => parentsOf(k).length === 0);
/** The kinds whose items sit under an item of this kind. */
export const childKindsOf = (kind: CareerItemKind): CareerItemKind[] =>
  kinds.filter((k) => parentsOf(k).includes(kind));
