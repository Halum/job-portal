import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from '@testcontainers/postgresql';
import { createDb, runMigrationsWithLock, type DbHandle } from '@job-portal/db';
import type { Ai } from '@job-portal/ai';
import { createReview, reviewMigrations, type Review, type ReviewTx } from '@job-portal/review';
import { createMatching, matchingMigrations, type MatchableJob, type Matching } from './index';
import { factsFor } from './testing';

const USER = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';
const J = (n: number): string => `00000000-0000-4000-8000-0000000005${String(n).padStart(2, '0')}`;
const job = (n: number): MatchableJob => ({
  id: J(n),
  title: `Alpha role ${String(n)}`,
  company: 'Beispiel Firma',
  location: 'Köln',
  raw: {},
  recency: new Date(2026, 0, n),
});

describe('AI fit rejections become Review items', () => {
  let container: StartedPostgreSqlContainer;
  let handle: DbHandle;
  let review: Review;
  let matching: Matching;
  let jobs: MatchableJob[] = [];
  /** Whether the fake model's facts for a posting score 65 (below the default threshold of 70) or 100. */
  let lowFor: (prompt: string) => boolean = () => true;
  /** A backend Target: a Job with only a secondary backend family and Germany unknown scores 30 + 10 + 10 + 15. */
  const LOW = factsFor({
    primaryFamily: 'devops_platform',
    secondaryFamilies: ['backend'],
    inGermany: 'unknown',
  });
  let model = 'vendor/model-a';
  let n = 0;

  const ai: Ai = {
    run(_user, _feature, prompt, parse) {
      const text = JSON.stringify(lowFor(prompt) ? LOW : factsFor());
      return Promise.resolve({
        value: parse(text),
        model,
        costUsd: null,
        runner: 'openrouter',
        failed: [],
      });
    },
  };
  const target = async (criteria: object = {}): Promise<string> => {
    n += 1;
    return (
      await matching.upsertTarget(USER, {
        name: `t${String(n)}`,
        criteria: { roleFamilies: ['backend'], ...criteria },
      })
    ).id;
  };
  const pending = async (userId = USER) => (await review.list(userId, { limit: 200 })).items;

  beforeAll(async () => {
    container = await new PostgreSqlContainer('postgres:16-alpine').start();
    await runMigrationsWithLock(container.getConnectionUri(), [
      matchingMigrations,
      reviewMigrations,
    ]);
    handle = createDb(container.getConnectionUri());
    review = createReview(handle.db);
    matching = createMatching(handle.db, {
      loadJobs: (_u, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      ai,
      review,
      defaultAlertThreshold: 70,
    });
  });
  afterAll(async () => {
    await handle.close();
    await container.stop();
  });

  it('a score below the threshold after a classification raises one item with the model; at or above raises none', async () => {
    jobs = [job(1), job(2)];
    lowFor = (p) => p.includes('Alpha role 1');
    model = 'vendor/model-a';
    const id = await target();
    const result = await matching.classify(USER);
    expect(result).toMatchObject({ scored: 2, tagged: 1, rejections: 1 });
    const items = (await pending()).filter((i) => i.subject.targetId === id);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      kind: 'ai_fit_rejection',
      model: 'vendor/model-a',
      status: 'pending',
      subject: { jobId: J(1), targetId: id },
    });
  });

  it('a Target threshold of 0 never rejects, and the Global default applies to a Target that sets none', async () => {
    jobs = [job(3)];
    lowFor = () => true;
    const zero = await target({ alertThreshold: 0 });
    const inherits = await target();
    await matching.updateGlobalDefaults(USER, { alertThreshold: 90 });
    await matching.classify(USER);
    expect((await pending()).filter((i) => i.subject.targetId === zero)).toEqual([]);
    expect((await pending()).filter((i) => i.subject.targetId === inherits)).toHaveLength(1);
    await matching.updateGlobalDefaults(USER, { alertThreshold: null });
  });

  it('a rematch (a Target edit or a new Target) raises no item and never duplicates one', async () => {
    jobs = [job(4)];
    lowFor = () => true;
    const id = await target();
    await matching.classify(USER);
    await matching.classify(USER);
    await matching.upsertTarget(USER, {
      name: `t${String(n)}`,
      criteria: { seniorities: ['mid'] },
    });
    const later = await target();
    expect((await pending()).filter((i) => i.subject.targetId === id)).toHaveLength(1);
    expect((await matching.listScores(USER, J(4))).find((s) => s.targetId === later)).toMatchObject(
      { score: 65, tagged: false },
    );
    expect((await pending()).filter((i) => i.subject.targetId === later)).toEqual([]);
  });

  it('a failed call raises nothing', async () => {
    const failing = createMatching(handle.db, {
      loadJobs: (_u, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      ai: { run: () => Promise.reject(new Error('boom')) },
      review,
    });
    jobs = [job(5)];
    const id = await target();
    expect(await failing.classify(USER)).toMatchObject({ scored: 0, rejections: 0 });
    expect((await pending()).filter((i) => i.subject.targetId === id)).toEqual([]);
  });

  it('a Global defaults rematch raises no item, even when it moves a pair below the threshold', async () => {
    jobs = [job(6)];
    lowFor = () => true;
    await matching.updateGlobalDefaults(USER, { alertThreshold: 0 });
    const id = await target();
    await matching.classify(USER);
    expect((await pending()).filter((i) => i.subject.targetId === id)).toEqual([]);
    // Back to the default threshold (70): the pair scores 65 now, below it.
    await matching.updateGlobalDefaults(USER, { alertThreshold: null });
    expect((await matching.listScores(USER, J(6))).find((s) => s.targetId === id)).toMatchObject({
      score: 65,
      tagged: false,
    });
    expect((await pending()).filter((i) => i.subject.targetId === id)).toEqual([]);
  });

  it('a run over an already classified Job that scores below the threshold raises no item', async () => {
    jobs = [job(7)];
    lowFor = () => true;
    await matching.classify(OTHER); // no Target yet: the facts are stored, nothing is matched
    jobs = [];
    const id = (
      await matching.upsertTarget(OTHER, { name: 'run', criteria: { roleFamilies: ['backend'] } })
    ).id;
    jobs = [job(7)];
    // The Job comes back through a new Posting and becomes a candidate in a plain run.
    expect(await matching.run(OTHER, [J(7)])).toEqual({ candidates: 1, scored: 1, tagged: 0 });
    expect((await pending(OTHER)).filter((i) => i.subject.targetId === id)).toEqual([]);
  });

  it('a Job classified by a pass whose matching failed is matched by the next pass, raising no item', async () => {
    jobs = [job(8)];
    lowFor = () => true;
    const id = (
      await matching.upsertTarget(OTHER, { name: 'heal', criteria: { roleFamilies: ['backend'] } })
    ).id;
    const broken = createMatching(handle.db, {
      loadJobs: (_u, ids) =>
        Promise.resolve(jobs.filter((j) => ids === undefined || ids.includes(j.id))),
      ai,
      review: { ...review, create: () => Promise.reject(new Error('review down')) },
      defaultAlertThreshold: 70,
    });
    // The facts commit per Job, then matching throws while raising the item.
    await expect(broken.classify(OTHER)).rejects.toThrow('review down');
    expect((await matching.listDrops(OTHER, { jobId: J(8) })).map((d) => d.reason)).toEqual([
      'awaiting_facts',
    ]);
    // Nothing is left to classify, but the next pass matches the stuck Job for every active Target (this one
    // and the Target of the test before, whose transaction rolled back too).
    expect(await matching.classify(OTHER)).toMatchObject({
      classified: 0,
      calls: 0,
      candidates: 2,
      scored: 2,
      tagged: 0,
      rejections: 0,
    });
    expect(await matching.listDrops(OTHER, { jobId: J(8) })).toEqual([]);
    expect((await matching.listScores(OTHER, J(8))).find((s) => s.targetId === id)).toMatchObject({
      score: 65,
    });
    expect((await pending(OTHER)).filter((i) => i.subject.targetId === id)).toEqual([]);
  });

  describe('applying a decided item', () => {
    const rejected = async (num: number) => {
      jobs = [job(num)];
      lowFor = () => true;
      const id = await target();
      await matching.classify(USER);
      const item = (await pending()).find((i) => i.subject.targetId === id);
      if (!item) throw new Error('no item');
      return { id, item };
    };
    const tx = (fn: (t: ReviewTx) => Promise<void>): Promise<void> => handle.db.transaction(fn);
    /** The Job's standing with one Target (earlier tests' Targets match the Job too). */
    const standing = async (jobId: string, targetId: string) =>
      (await matching.listScores(USER, jobId)).find((s) => s.targetId === targetId);

    it('a disagreement tags the Job with the Target at once, in listScores and in list_jobs filters; a confirmation changes nothing', async () => {
      const a = await rejected(10);
      const b = await rejected(11);
      expect((await standing(J(10), a.id))?.tagged).toBe(false);
      await tx((t) => matching.applyFitRejection(t, USER, a.item.subject, 'disagree'));
      await tx((t) => matching.applyFitRejection(t, USER, b.item.subject, 'confirm'));
      expect(await standing(J(10), a.id)).toMatchObject({
        score: 65,
        tagged: true,
      });
      expect(await standing(J(11), b.id)).toMatchObject({
        score: 65,
        tagged: false,
      });
      expect(await matching.listJobIds(USER, { targetId: a.id, tagged: true })).toEqual([J(10)]);
      // J11 arrived later and is a candidate of the Target too, rejected by its own item.
      expect(await matching.listJobIds(USER, { targetId: a.id, tagged: false })).toEqual([J(11)]);
      expect(await matching.listJobIds(USER, { targetId: b.id, tagged: false })).toEqual([J(11)]);
    });

    it('applying twice is harmless, and a score is not a prerequisite for a later threshold edit to keep the override', async () => {
      const a = await rejected(12);
      await tx((t) => matching.applyFitRejection(t, USER, a.item.subject, 'disagree'));
      await tx((t) => matching.applyFitRejection(t, USER, a.item.subject, 'disagree'));
      await matching.upsertTarget(USER, {
        name: `t${String(n)}`,
        criteria: { alertThreshold: 90 },
      });
      expect((await standing(J(12), a.id))?.tagged).toBe(true);
    });

    it("refuses another user's item, so it never tags", async () => {
      const a = await rejected(13);
      await expect(
        tx((t) => matching.applyFitRejection(t, OTHER, a.item.subject, 'disagree')),
      ).rejects.toThrow(/not the user/);
      expect((await standing(J(13), a.id))?.tagged).toBe(false);
    });

    it('refuses a subject that is not a Job and Target pair', async () => {
      await expect(
        tx((t) => matching.applyFitRejection(t, USER, { jobId: 'nope' }, 'disagree')),
      ).rejects.toThrow();
    });
  });
});
