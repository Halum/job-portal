import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ModuleMigrations } from '@job-portal/db';

export * from './criteria';
export * from './filters';
export * from './matching';
export {
  ROLE_FAMILY_DEFINITIONS,
  buildJobFactsPrompt,
  jobFactsAnswerSchema,
  parseJobFacts,
  type JobFacts,
  type JobFactsAnswer,
} from './job-facts';
export {
  CEFR,
  EMPLOYMENT_TYPES,
  IN_GERMANY,
  LANGUAGE_CAP,
  ROLE_FAMILIES,
  ROLE_MATCHES,
  SENIORITIES,
  WORK_MODES,
  MAX_POSTING_CHARS,
  WEIGHTS,
  assessmentSchema,
  buildPrompt,
  detectPostingLanguage,
  judgeLanguage,
  parseAssessment,
  postingDescription,
  scoreAssessment,
  type Assessment,
  type LanguageRequirement,
  type PostingLanguage,
  type RoleFamily,
  type ScoreFacts,
  type ScoreOutcome,
} from './scoring';
export { createPlaceTable, germanPlaces, distanceKm, type Place, type PlaceTable } from './places';

export const matchingMigrations: ModuleMigrations = {
  name: 'matching',
  folder: path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'drizzle'),
};
