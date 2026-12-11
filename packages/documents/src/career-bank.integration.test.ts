import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import { DocumentsError, createDocuments, type Documents } from './documents';
import { documentsMigrations } from './index';
import { careerItems, careerRevisions } from './schema';

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const UNKNOWN = '00000000-0000-4000-8000-000000000999';
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);

const work = {
  role: 'Koch',
  organisation: 'Muster Küche GmbH',
  start: '2020-03',
  end: null,
  place: null,
};
const defaults = { onRequest: false, usageRule: null, bankTags: [] };
const point = (text: string) => ({ text, skills: ['kochen'] });
const paragraph = { text: 'Ich koche gern.', themes: ['Teamarbeit'], skills: ['kochen'] };
const style = {
  tone: 'sachlich',
  sentenceNotes: 'kurze Sätze',
  wordsUsed: ['gern'],
  wordsAvoided: [],
  salutation: 'Guten Tag',
  signOff: 'Mit freundlichen Grüßen',
};
const contact = {
  name: 'Erika Beispiel',
  address: null,
  phone: null,
  email: 'erika@example.invalid',
  links: [],
  photoFileId: null,
};

describe('Career bank items through the Documents interface', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let docs: Documents;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [documentsMigrations]);
    handle = createDb(container.getConnectionUri());
    docs = createDocuments(handle.db);
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  const add = (
    userId: string,
    itemKind: Parameters<Documents['upsertItem']>[1]['itemKind'],
    value: unknown,
    parentId?: string,
  ) => docs.upsertItem(userId, { itemKind, value, parentId, reason: 'user_edit', actor: 'user' });
  const code = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'resolved';
    } catch (err) {
      return err instanceof DocumentsError ? err.code : 'other error';
    }
  };

  it('adds and edits an Experience point with a revision each time, positions in order', async () => {
    const job = await add(USER, 'work_experience', work);
    const a = await add(USER, 'experience_point', point('erster'), job.id);
    const b = await add(USER, 'experience_point', point('zweiter'), job.id);
    const edited = await docs.upsertItem(USER, {
      itemKind: 'experience_point',
      itemId: a.id,
      value: point('erster, besser'),
      reason: 'coaching',
      actor: 'skill',
    });
    expect(edited).toMatchObject({ id: a.id, parentId: job.id, hidden: false });

    const bank = await docs.getCareerBank(USER);
    const stored = bank.workExperiences.find((w) => w.id === job.id);
    expect(stored?.points.map((p) => [p.id, p.text])).toEqual([
      [a.id, 'erster, besser'],
      [b.id, 'zweiter'],
    ]);
    const history = await docs.listRevisions(USER, a.id);
    expect(history.map((r) => [r.reason, r.actor])).toEqual([
      ['user_edit', 'user'],
      ['coaching', 'skill'],
    ]);
    expect(history[1]).toMatchObject({
      oldValue: point('erster'),
      newValue: point('erster, besser'),
    });
  });

  it('refuses a parent of another user, of the wrong kind or hidden, and a value of the wrong shape', async () => {
    const foreign = await add(OTHER, 'work_experience', work);
    const section = await add(USER, 'outline_section', { name: 'Einstieg' });
    const job = await add(USER, 'work_experience', work);
    expect(await code(add(USER, 'experience_point', point('x'), foreign.id))).toBe('not_found');
    expect(await code(add(USER, 'experience_point', point('x'), UNKNOWN))).toBe('not_found');
    expect(await code(add(USER, 'experience_point', point('x'), section.id))).toBe('not_found');
    expect(await code(add(USER, 'cover_letter_paragraph', paragraph, job.id))).toBe('not_found');
    expect(await code(add(USER, 'experience_point', point('x')))).toBe('invalid_argument');
    expect(await code(add(USER, 'work_experience', work, job.id))).toBe('invalid_argument');
    expect(await code(add(USER, 'experience_point', { text: '', skills: [] }, job.id))).toBe(
      'invalid_argument',
    );
    await docs.hideItem(USER, job.id, 'user');
    expect(await code(add(USER, 'experience_point', point('x'), job.id))).toBe('invalid_argument');
  });

  it('hides with a revision, refuses to hide twice, and restores by unhiding', async () => {
    const entry = await add(USER, 'resume_entry', { kind: 'skill', name: 'HACCP' });
    const hidden = await docs.hideItem(USER, entry.id, 'user');
    expect(hidden.hidden).toBe(true);
    expect(await code(docs.hideItem(USER, entry.id, 'user'))).toBe('invalid_argument');
    expect(await code(docs.restoreItem(USER, UNKNOWN, 'user'))).toBe('not_found');
    const back = await docs.restoreItem(USER, entry.id, 'skill');
    expect(back).toMatchObject({ hidden: false, value: { kind: 'skill', name: 'HACCP' } });
    expect(await code(docs.restoreItem(USER, entry.id, 'skill'))).toBe('invalid_argument');
    expect((await docs.listRevisions(USER, entry.id)).map((r) => r.reason)).toEqual([
      'user_edit',
      'hide',
      'restore',
    ]);
  });

  it('restores earlier text as a new revision and never rewrites history', async () => {
    const section = await add(USER, 'outline_section', { name: 'Motivation' });
    const p = await add(USER, 'cover_letter_paragraph', paragraph, section.id);
    await docs.upsertItem(USER, {
      itemKind: 'cover_letter_paragraph',
      itemId: p.id,
      value: { ...paragraph, text: 'Neuer Text.' },
      reason: 'enrichment',
      actor: 'skill',
    });
    const before = await docs.listRevisions(USER, p.id);
    const first = before[0];
    if (!first) throw new Error('no revision');
    const restored = await docs.restoreItem(USER, p.id, 'user', first.id);
    expect(restored.value).toEqual({ ...paragraph, title: null, isDefault: false, meta: defaults });
    const after = await docs.listRevisions(USER, p.id);
    expect(after).toHaveLength(before.length + 1);
    expect(after.slice(0, before.length)).toEqual(before);
    expect(after[after.length - 1]).toMatchObject({ reason: 'restore', actor: 'user' });

    const otherItem = await add(USER, 'outline_section', { name: 'Schluss' });
    expect(await code(docs.restoreItem(USER, otherItem.id, 'user', first.id))).toBe('not_found');
    expect(await code(docs.restoreItem(OTHER, p.id, 'user', first.id))).toBe('not_found');
  });

  it('keeps one Writing style and one set of contact details per user and refuses to hide them', async () => {
    const s1 = await add(USER, 'writing_style', style);
    const s2 = await add(USER, 'writing_style', { ...style, tone: 'locker' });
    expect(s2.id).toBe(s1.id);
    const c1 = await add(USER, 'contact', contact);
    expect((await docs.getCareerBank(USER)).writingStyle).toMatchObject({
      id: s1.id,
      tone: 'locker',
    });
    expect(await code(docs.hideItem(USER, s1.id, 'user'))).toBe('invalid_argument');
    expect(await code(docs.hideItem(USER, c1.id, 'user'))).toBe('invalid_argument');
    expect((await add(OTHER, 'writing_style', style)).id).not.toBe(s1.id);
  });

  it("checks the photo: the user's own upload of kind photo only", async () => {
    const own = await docs.storeFile(USER, { kind: 'photo', filename: 'a.png', bytes: PNG });
    const foreign = await docs.storeFile(OTHER, { kind: 'photo', filename: 'b.png', bytes: PNG });
    const resume = await docs.storeFile(USER, {
      kind: 'master_resume',
      filename: 'cv.md',
      bytes: Buffer.from('# Lebenslauf'),
    });
    const set = await add(USER, 'contact', { ...contact, photoFileId: own.id });
    expect(set.value.photoFileId).toBe(own.id);
    for (const photoFileId of [foreign.id, resume.id, UNKNOWN]) {
      expect(await code(add(USER, 'contact', { ...contact, photoFileId }))).toBe('not_found');
    }
  });

  it("refuses another user's item on every call", async () => {
    const mine = await add(USER, 'resume_entry', { kind: 'skill', name: 'Backen' });
    expect(await code(docs.hideItem(OTHER, mine.id, 'user'))).toBe('not_found');
    expect(await code(docs.restoreItem(OTHER, mine.id, 'user'))).toBe('not_found');
    expect(await code(docs.listRevisions(OTHER, mine.id))).toBe('not_found');
    expect(
      await code(
        docs.upsertItem(OTHER, {
          itemKind: 'resume_entry',
          itemId: mine.id,
          value: { kind: 'skill', name: 'x' },
          reason: 'user_edit',
          actor: 'user',
        }),
      ),
    ).toBe('not_found');
    expect(
      (await docs.getCareerBank(USER)).resumeEntries.find((e) => e.id === mine.id),
    ).toMatchObject({
      name: 'Backen',
    });
  });

  it('round-trips an Interest: generic import, read, edit, hide, history and restore', async () => {
    const user = '00000000-0000-4000-8000-000000000004';
    const counts = await docs.importCareerBank(
      user,
      {
        workExperiences: [],
        resumeEntries: [],
        coverLetterOutline: [],
        items: [
          { kind: 'interest', value: { text: 'Brot backen' }, children: [] },
          { kind: 'interest', value: { text: 'Wandern im Mittelgebirge' }, children: [] },
        ],
      },
      'skill',
    );
    expect(counts.items).toEqual({ interest: 2 });
    const first = (await docs.getCareerBank(user)).interests;
    expect(first.map((i) => [i.text, i.hidden])).toEqual([
      ['Brot backen', false],
      ['Wandern im Mittelgebirge', false],
    ]);
    const id = first[0]?.id ?? '';
    await docs.upsertItem(user, {
      itemKind: 'interest',
      itemId: id,
      value: { text: 'Sauerteigbrot backen' },
      reason: 'user_edit',
      actor: 'user',
    });
    expect(await code(add(user, 'interest', { text: '' }))).toBe('invalid_argument');
    await docs.hideItem(user, id, 'user');
    expect((await docs.getCareerBank(user)).interests[0]).toMatchObject({
      id,
      text: 'Sauerteigbrot backen',
      hidden: true,
    });
    const history = await docs.listRevisions(user, id);
    expect(history.map((r) => r.reason)).toEqual(['import', 'user_edit', 'hide']);
    await docs.restoreItem(user, id, 'user', history[0]?.id);
    expect((await docs.getCareerBank(user)).interests[0]).toMatchObject({
      text: 'Brot backen',
      hidden: false,
    });
  });

  it('carries On request, Usage rule, Bank tags and skill level and category through import, edit and read', async () => {
    const user = '00000000-0000-4000-8000-000000000005';
    const meta = { onRequest: true, usageRule: 'nur für Küchenjobs', bankTags: ['group:kitchen'] };
    await docs.importCareerBank(
      user,
      {
        workExperiences: [{ ...work, meta, points: [{ ...point('p'), meta }] }],
        resumeEntries: [
          { kind: 'skill', name: 'Messerarbeit', level: 'advanced', category: 'Küche', meta },
          { kind: 'skill', name: 'Spülen' },
        ],
        coverLetterOutline: [],
        items: [{ kind: 'interest', value: { text: 'Pilze sammeln', meta }, children: [] }],
      },
      'skill',
    );
    const bank = await docs.getCareerBank(user);
    expect(bank.workExperiences[0]).toMatchObject({ meta, points: [{ meta }] });
    expect(bank.interests[0]?.meta).toEqual(meta);
    expect(bank.resumeEntries).toMatchObject([
      { name: 'Messerarbeit', level: 'advanced', category: 'Küche', meta },
      { name: 'Spülen', level: null, category: null, meta: defaults },
    ]);
    const id = bank.resumeEntries[1]?.id ?? '';
    await docs.upsertItem(user, {
      itemKind: 'resume_entry',
      itemId: id,
      value: { kind: 'skill', name: 'Spülen', level: 'intermediate', meta: { bankTags: ['x:y'] } },
      reason: 'user_edit',
      actor: 'user',
    });
    expect((await docs.getCareerBank(user)).resumeEntries[1]).toMatchObject({
      level: 'intermediate',
      category: null,
      meta: { onRequest: false, usageRule: null, bankTags: ['x:y'] },
    });
  });

  it('refuses a Bank tag without a type or with spaces or capitals, too many tags, and a skill level outside the list', async () => {
    const skill = (meta: unknown, level: unknown = null) =>
      add(USER, 'resume_entry', { kind: 'skill', name: 'Backen', level, meta });
    for (const tag of ['kitchen', 'group:', ':kitchen', 'group:odd jobs', 'Group:kitchen']) {
      expect(await code(skill({ bankTags: [tag] }))).toBe('invalid_argument');
    }
    const tags = (n: number) => Array.from({ length: n }, (_, i) => `group:g${String(i)}`);
    expect(await code(skill({ bankTags: tags(101) }))).toBe('invalid_argument');
    expect(await code(skill({ bankTags: tags(100) }))).toBe('resolved');
    expect(await code(skill({ usageRule: 'x'.repeat(1001) }))).toBe('invalid_argument');
    expect(await code(skill({}, 'expert'))).toBe('invalid_argument');
  });

  it('reads contact details and an education entry stored before details and links unchanged', async () => {
    const user = '00000000-0000-4000-8000-000000000008';
    const education = {
      kind: 'education',
      institution: 'Musterhochschule',
      degree: 'B.Sc. Beispiel',
      start: '2018',
      end: '2021',
      place: null,
    };
    const rows = await handle.db
      .insert(careerItems)
      .values([
        { userId: user, kind: 'contact', position: 0, value: contact },
        { userId: user, kind: 'resume_entry', position: 0, value: education },
      ])
      .returning({ id: careerItems.id });
    const bank = await docs.getCareerBank(user);
    expect(bank.contact).toEqual({
      id: rows[0]?.id,
      hidden: false,
      ...contact,
      details: [],
      meta: defaults,
    });
    expect(bank.resumeEntries).toEqual([
      { id: rows[1]?.id, hidden: false, ...education, link: null, meta: defaults },
    ]);
  });

  it('keeps contact detail rows and an education link, refuses them over their caps and refuses bare links', async () => {
    const user = '00000000-0000-4000-8000-000000000009';
    const detail = (n: number) => ({
      label: `Weitere E-Mail ${String(n)}`,
      value: `erika${String(n)}@example.invalid`,
      note: n === 0 ? 'für Bewerbungen an Hochschulen' : null,
    });
    const details = Array.from({ length: 30 }, (_, i) => detail(i));
    const saved = await add(user, 'contact', { ...contact, details });
    expect(saved.value.details).toEqual(details);
    expect((await docs.getCareerBank(user)).contact?.details).toEqual(details);

    expect(
      await code(add(user, 'contact', { ...contact, details: [...details, detail(30)] })),
    ).toBe('invalid_argument');
    for (const bad of [
      { ...detail(0), label: 'x'.repeat(201) },
      { ...detail(0), value: 'x'.repeat(201) },
      { ...detail(0), note: 'x'.repeat(1001) },
      { ...detail(0), label: '' },
    ]) {
      expect(await code(add(user, 'contact', { ...contact, details: [bad] }))).toBe(
        'invalid_argument',
      );
    }
    expect(await code(add(user, 'contact', { ...contact, links: ['example.invalid/erika'] }))).toBe(
      'invalid_argument',
    );

    const education = {
      kind: 'education',
      institution: 'Musterhochschule',
      degree: 'M.Sc. Beispiel',
      start: null,
      end: null,
      place: null,
    };
    const linked = await add(user, 'resume_entry', {
      ...education,
      link: 'https://example.invalid/studiengang',
    });
    expect(linked.value).toMatchObject({ link: 'https://example.invalid/studiengang' });
    expect(
      await code(add(user, 'resume_entry', { ...education, link: 'example.invalid/studiengang' })),
    ).toBe('invalid_argument');
  });

  it('reads a row stored before item metadata with defaults, and restores a revision from then with defaults', async () => {
    const user = '00000000-0000-4000-8000-000000000006';
    const [row] = await handle.db
      .insert(careerItems)
      .values({
        userId: user,
        kind: 'resume_entry',
        position: 0,
        value: { kind: 'skill', name: 'Kochen' },
      })
      .returning({ id: careerItems.id });
    const id = row?.id ?? '';
    expect((await docs.getCareerBank(user)).resumeEntries).toEqual([
      {
        id,
        hidden: false,
        kind: 'skill',
        name: 'Kochen',
        level: null,
        category: null,
        meta: defaults,
      },
    ]);
    const [old] = await handle.db
      .insert(careerRevisions)
      .values({
        userId: user,
        itemKind: 'resume_entry',
        itemId: id,
        oldValue: null,
        newValue: { kind: 'skill', name: 'Backen' },
        reason: 'import',
        actor: 'skill',
      })
      .returning({ id: careerRevisions.id });
    const restored = await docs.restoreItem(user, id, 'user', old?.id);
    expect(restored.value).toEqual({
      kind: 'skill',
      name: 'Backen',
      level: null,
      category: null,
      meta: defaults,
    });
  });

  it('round-trips a Project with its points: generic import, read, edit, hide, history and restore', async () => {
    const user = '00000000-0000-4000-8000-000000000007';
    const project = {
      name: 'Rezeptplaner',
      link: 'https://example.invalid/rezepte',
      start: '2025-12',
      end: null,
    };
    const counts = await docs.importCareerBank(
      user,
      {
        items: [
          {
            kind: 'project',
            value: project,
            children: [
              { kind: 'experience_point', value: point('Plante 30 Wochenmenüs') },
              { kind: 'experience_point', value: point('Schrieb die Einkaufsliste') },
            ],
          },
        ],
      },
      'skill',
    );
    expect(counts.items).toEqual({ project: 1, experience_point: 2 });
    const [stored] = (await docs.getCareerBank(user)).projects;
    expect(stored).toMatchObject({ ...project, hidden: false, meta: defaults });
    expect(stored?.points.map((p) => p.text)).toEqual([
      'Plante 30 Wochenmenüs',
      'Schrieb die Einkaufsliste',
    ]);
    const id = stored?.id ?? '';
    const third = await add(user, 'experience_point', point('Teilte Rezepte'), id);
    expect(third.parentId).toBe(id);
    await docs.upsertItem(user, {
      itemKind: 'project',
      itemId: id,
      value: { ...project, end: '2026-06' },
      reason: 'user_edit',
      actor: 'user',
    });
    expect(await code(add(user, 'project', { ...project, link: 'example.invalid' }))).toBe(
      'invalid_argument',
    );
    expect(
      await code(
        docs.importCareerBank(
          user,
          { items: [{ kind: 'experience_point', value: point('lose') }] },
          'skill',
        ),
      ),
    ).toBe('invalid_argument');
    await docs.hideItem(user, id, 'user');
    const hidden = (await docs.getCareerBank(user)).projects[0];
    expect(hidden).toMatchObject({ id, end: '2026-06', hidden: true });
    expect(hidden?.points).toHaveLength(3);
    expect(await code(add(user, 'experience_point', point('unter verstecktem'), id))).toBe(
      'invalid_argument',
    );
    const history = await docs.listRevisions(user, id);
    expect(history.map((r) => r.reason)).toEqual(['import', 'user_edit', 'hide']);
    await docs.restoreItem(user, id, 'user', history[0]?.id);
    expect((await docs.getCareerBank(user)).projects[0]).toMatchObject({
      end: null,
      hidden: false,
    });
  });

  it('keeps a Cover letter paragraph title and default flag and takes text up to 2000 characters', async () => {
    const user = '00000000-0000-4000-8000-000000000008';
    const long = 'a'.repeat(2000);
    await docs.importCareerBank(
      user,
      {
        coverLetterOutline: [
          {
            name: 'Warum jetzt',
            paragraphs: [
              { ...paragraph, text: long, title: 'Ruhiger Einstieg', isDefault: true },
              paragraph,
            ],
          },
        ],
      },
      'skill',
    );
    const [section] = (await docs.getCareerBank(user)).coverLetterOutline;
    expect(section?.paragraphs.map((p) => [p.text.length, p.title, p.isDefault])).toEqual([
      [2000, 'Ruhiger Einstieg', true],
      [paragraph.text.length, null, false],
    ]);
    const sectionId = section?.id ?? '';
    expect(
      await code(
        add(user, 'cover_letter_paragraph', { ...paragraph, text: `${long}a` }, sectionId),
      ),
    ).toBe('invalid_argument');
    expect(
      await code(add(user, 'cover_letter_paragraph', { ...paragraph, title: '' }, sectionId)),
    ).toBe('invalid_argument');
  });

  it('takes 40 outline sections and 300 Resume entries in one import and refuses one more of each', async () => {
    const user = '00000000-0000-4000-8000-00000000000a';
    const sections = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ name: `Abschnitt ${String(i)}`, paragraphs: [] }));
    const skills = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        kind: 'skill' as const,
        name: `Fertigkeit ${String(i)}`,
      }));
    const counts = await docs.importCareerBank(
      user,
      { coverLetterOutline: sections(40), resumeEntries: skills(300) },
      'skill',
    );
    expect([counts.outlineSections, counts.resumeEntries]).toEqual([40, 300]);
    expect(
      await code(docs.importCareerBank(user, { coverLetterOutline: sections(41) }, 'skill')),
    ).toBe('invalid_argument');
    expect(await code(docs.importCareerBank(user, { resumeEntries: skills(301) }, 'skill'))).toBe(
      'invalid_argument',
    );
  });

  it('round-trips the Cover letter guide in order: generic import, read, edit, hide, history and restore', async () => {
    const user = '00000000-0000-4000-8000-000000000009';
    const long = 'b'.repeat(4000);
    const counts = await docs.importCareerBank(
      user,
      {
        items: [
          { kind: 'letter_guide', value: { title: 'Goldene Regeln', text: 'Kurz bleiben.' } },
          { kind: 'letter_guide', value: { title: 'Vorlage A', text: long } },
        ],
      },
      'skill',
    );
    expect(counts.items).toEqual({ letter_guide: 2 });
    const guide = (await docs.getCareerBank(user)).letterGuide;
    expect(guide.map((g) => [g.title, g.text.length, g.hidden])).toEqual([
      ['Goldene Regeln', 13, false],
      ['Vorlage A', 4000, false],
    ]);
    expect(guide[0]?.meta).toEqual(defaults);
    const id = guide[0]?.id ?? '';
    await docs.upsertItem(user, {
      itemKind: 'letter_guide',
      itemId: id,
      value: { title: 'Goldene Regeln', text: 'Kurz und konkret bleiben.' },
      reason: 'user_edit',
      actor: 'user',
    });
    expect(await code(add(user, 'letter_guide', { title: 'Zu lang', text: `${long}b` }))).toBe(
      'invalid_argument',
    );
    expect(await code(add(user, 'letter_guide', { title: '', text: 'ohne Titel' }))).toBe(
      'invalid_argument',
    );
    await docs.hideItem(user, id, 'user');
    expect((await docs.getCareerBank(user)).letterGuide[0]).toMatchObject({
      id,
      text: 'Kurz und konkret bleiben.',
      hidden: true,
    });
    const history = await docs.listRevisions(user, id);
    expect(history.map((r) => r.reason)).toEqual(['import', 'user_edit', 'hide']);
    await docs.restoreItem(user, id, 'user', history[0]?.id);
    expect((await docs.getCareerBank(user)).letterGuide[0]).toMatchObject({
      text: 'Kurz bleiben.',
      hidden: false,
    });
  });

  it('keeps one Section note per section: a second write updates the first and brings it back from hidden', async () => {
    const user = '00000000-0000-4000-8000-00000000000b';
    const note = (section: string, text: string) => ({
      kind: 'section_note' as const,
      value: { section, text },
    });
    const counts = await docs.importCareerBank(
      user,
      { items: [note('skills', 'Erst lesen.'), note('interests', 'Höchstens drei.')] },
      'skill',
    );
    expect(counts.items).toEqual({ section_note: 2 });
    const [skills, interests] = (await docs.getCareerBank(user)).sectionNotes;
    expect(skills).toMatchObject({ section: 'skills', text: 'Erst lesen.', meta: defaults });
    const skillsId = skills?.id ?? '';

    // A second note for the section, through upsert, updates the first in place.
    const updated = await add(user, 'section_note', { section: 'skills', text: 'Zuerst lesen.' });
    expect(updated.id).toBe(skillsId);

    // Hide all, then a second import brings the notes back, updated, without a database error.
    await docs.hideItem(user, skillsId, 'skill');
    await docs.hideItem(user, interests?.id ?? '', 'skill');
    await docs.importCareerBank(
      user,
      { items: [note('skills', 'Neu lesen.'), note('interests', 'Höchstens zwei.')] },
      'skill',
    );
    const notes = (await docs.getCareerBank(user)).sectionNotes;
    expect(notes.map((n) => [n.id, n.section, n.text, n.hidden])).toEqual([
      [skillsId, 'skills', 'Neu lesen.', false],
      [interests?.id, 'interests', 'Höchstens zwei.', false],
    ]);
    expect((await docs.listRevisions(user, skillsId)).map((r) => r.reason)).toEqual([
      'import',
      'user_edit',
      'hide',
      'import',
    ]);

    // Editing a note by id onto a section that already has one is refused, not a database error.
    expect(
      await code(
        docs.upsertItem(user, {
          itemKind: 'section_note',
          itemId: skillsId,
          value: { section: 'interests', text: 'x' },
          reason: 'user_edit',
          actor: 'user',
        }),
      ),
    ).toBe('invalid_argument');
    expect(await code(add(user, 'section_note', { section: 'hobbies', text: 'x' }))).toBe(
      'invalid_argument',
    );
    expect(
      await code(add(user, 'section_note', { section: 'skills', text: 'a'.repeat(2001) })),
    ).toBe('invalid_argument');
    expect(
      (await add(user, 'section_note', { section: 'letter_guide', text: 'a'.repeat(2000) })).value,
    ).toMatchObject({ section: 'letter_guide' });
  });

  it('round-trips Profile statements: generic import, read, edit, hide, history and restore', async () => {
    const user = '00000000-0000-4000-8000-00000000000c';
    const counts = await docs.importCareerBank(
      user,
      {
        items: [
          {
            kind: 'profile_statement',
            value: {
              text: 'Koch mit zehn Jahren Erfahrung.',
              meta: { bankTags: ['group:kitchen'] },
            },
          },
          { kind: 'profile_statement', value: { text: 'a'.repeat(1000) } },
        ],
      },
      'skill',
    );
    expect(counts.items).toEqual({ profile_statement: 2 });
    const statements = (await docs.getCareerBank(user)).profileStatements;
    expect(statements.map((s) => [s.text.length, s.meta.bankTags, s.hidden])).toEqual([
      [31, ['group:kitchen'], false],
      [1000, [], false],
    ]);
    const id = statements[0]?.id ?? '';
    await docs.upsertItem(user, {
      itemKind: 'profile_statement',
      itemId: id,
      value: { text: 'Koch mit zwölf Jahren Erfahrung.' },
      reason: 'user_edit',
      actor: 'user',
    });
    expect(await code(add(user, 'profile_statement', { text: 'a'.repeat(1001) }))).toBe(
      'invalid_argument',
    );
    await docs.hideItem(user, id, 'user');
    expect((await docs.getCareerBank(user)).profileStatements[0]).toMatchObject({
      text: 'Koch mit zwölf Jahren Erfahrung.',
      hidden: true,
    });
    const history = await docs.listRevisions(user, id);
    expect(history.map((r) => r.reason)).toEqual(['import', 'user_edit', 'hide']);
    await docs.restoreItem(user, id, 'user', history[0]?.id);
    expect((await docs.getCareerBank(user)).profileStatements[0]).toMatchObject({
      text: 'Koch mit zehn Jahren Erfahrung.',
      meta: { ...defaults, bankTags: ['group:kitchen'] },
      hidden: false,
    });
  });

  it('round-trips References with email and phone left out: generic import, read, edit, hide, history and restore', async () => {
    const user = '00000000-0000-4000-8000-00000000000d';
    const reference = {
      name: 'Max Muster',
      title: 'Küchenchef',
      organisation: 'Muster Küche GmbH',
      relation: 'früherer Vorgesetzter',
      email: null,
      phone: null,
    };
    const counts = await docs.importCareerBank(
      user,
      { items: [{ kind: 'reference', value: reference }] },
      'skill',
    );
    expect(counts.items).toEqual({ reference: 1 });
    const [stored] = (await docs.getCareerBank(user)).references;
    expect(stored).toMatchObject({ ...reference, meta: defaults, hidden: false });
    const id = stored?.id ?? '';
    await docs.upsertItem(user, {
      itemKind: 'reference',
      itemId: id,
      value: { ...reference, email: 'max@example.invalid', phone: '+49 000 000000' },
      reason: 'user_edit',
      actor: 'user',
    });
    expect((await docs.getCareerBank(user)).references[0]).toMatchObject({
      email: 'max@example.invalid',
      phone: '+49 000 000000',
    });
    expect(await code(add(user, 'reference', { ...reference, name: '' }))).toBe('invalid_argument');
    await docs.hideItem(user, id, 'user');
    expect((await docs.getCareerBank(user)).references[0]?.hidden).toBe(true);
    const history = await docs.listRevisions(user, id);
    expect(history.map((r) => r.reason)).toEqual(['import', 'user_edit', 'hide']);
    await docs.restoreItem(user, id, 'user', history[0]?.id);
    expect((await docs.getCareerBank(user)).references[0]).toMatchObject({
      ...reference,
      hidden: false,
    });
  });

  it('takes 50 Profile statements and 20 References in one import and refuses one more of each', async () => {
    const user = '00000000-0000-4000-8000-00000000000e';
    const statements = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        kind: 'profile_statement' as const,
        value: { text: `Aussage ${String(i)}` },
      }));
    const references = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        kind: 'reference' as const,
        value: {
          name: `Person ${String(i)}`,
          title: 'Küchenchef',
          organisation: 'Muster Küche GmbH',
          relation: 'früherer Vorgesetzter',
          email: null,
          phone: null,
        },
      }));
    const counts = await docs.importCareerBank(
      user,
      { items: [...statements(50), ...references(20)] },
      'skill',
    );
    expect(counts.items).toEqual({ profile_statement: 50, reference: 20 });
    expect(await code(docs.importCareerBank(user, { items: statements(51) }, 'skill'))).toBe(
      'invalid_argument',
    );
    expect(await code(docs.importCareerBank(user, { items: references(21) }, 'skill'))).toBe(
      'invalid_argument',
    );
  });

  it('refuses an import with nothing in it and writes import revisions for every kind', async () => {
    const user = '00000000-0000-4000-8000-000000000003';
    expect(
      await code(
        docs.importCareerBank(
          user,
          { workExperiences: [], resumeEntries: [], coverLetterOutline: [] },
          'skill',
        ),
      ),
    ).toBe('invalid_argument');
    const counts = await docs.importCareerBank(
      user,
      {
        workExperiences: [{ ...work, points: [point('p')] }],
        resumeEntries: [{ kind: 'language', name: 'Deutsch', level: 'C1' }],
        coverLetterOutline: [{ name: 'Einstieg', paragraphs: [paragraph] }],
        writingStyle: style,
        contact,
      },
      'skill',
    );
    expect(counts).toEqual({
      workExperiences: 1,
      experiencePoints: 1,
      resumeEntries: 1,
      outlineSections: 1,
      coverLetterParagraphs: 1,
      writingStyle: true,
      contact: true,
      items: {},
    });
    const bank = await docs.getCareerBank(user);
    for (const id of [
      bank.resumeEntries[0]?.id,
      bank.coverLetterOutline[0]?.paragraphs[0]?.id,
      bank.contact?.id,
    ]) {
      expect((await docs.listRevisions(user, id ?? '')).map((r) => r.reason)).toEqual(['import']);
    }
  });
});
