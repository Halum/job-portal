import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAREER_ITEM_KINDS } from '@job-portal/documents';

// The skill parses the bank and picks items by kind, so every Career bank kind must be named in it.
describe('the job-hunter skill file', () => {
  it('names every Career bank kind of the registry', () => {
    const skill = readFileSync(
      new URL('../../../skills/job-hunter/SKILL.md', import.meta.url),
      'utf8',
    );
    expect(CAREER_ITEM_KINDS.filter((kind) => !skill.includes(`\`${kind}\``))).toEqual([]);
  });
});
