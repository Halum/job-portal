import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, secretValues } from './config';

const valid = {
  DATABASE_URL: 'postgres://u:p@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  MCP_BEARER_TOKEN: 'a-long-enough-placeholder-token',
};

describe('loadConfig', () => {
  it('applies defaults for optional settings', () => {
    expect(loadConfig(valid)).toEqual({
      databaseUrl: valid.DATABASE_URL,
      redisUrl: valid.REDIS_URL,
      mcpBearerToken: valid.MCP_BEARER_TOKEN,
      seedUserEmail: 'user@example.invalid',
      host: '127.0.0.1',
      port: 3000,
      logLevel: 'info',
      sources: {
        bundesagentur: null,
        bambase: null,
        greenhouse: null,
        lever: null,
        ashby: null,
        jsearch: null,
      },
      prerankTopN: 20,
      boardRequestsPerSecond: 2,
      ai: null,
      aiBackup: null,
      aiMaxCallsPerRun: 50,
      aiMergeJaccard: 0.6,
      aiMergeMaxCallsPerRun: 20,
      alertThreshold: 70,
      notifications: null,
      gmail: null,
      aiMailMaxCallsPerRun: 20,
      gmailMaxReadFailures: 3,
      goneColdIntervalMinutes: 1440,
    });
  });

  describe('gone cold check', () => {
    it('runs daily by default and reads an override', () => {
      expect(loadConfig({ ...valid, GONE_COLD_INTERVAL_MINUTES: '' }).goneColdIntervalMinutes).toBe(
        1440,
      );
      expect(
        loadConfig({ ...valid, GONE_COLD_INTERVAL_MINUTES: '60' }).goneColdIntervalMinutes,
      ).toBe(60);
    });

    it.each(['0', '-5', '1.5', 'abc'])('rejects the interval %j', (value) => {
      expect(() => loadConfig({ ...valid, GONE_COLD_INTERVAL_MINUTES: value })).toThrow(
        'GONE_COLD_INTERVAL_MINUTES',
      );
    });
  });

  it('reads overrides, coercing the port', () => {
    const config = loadConfig({
      ...valid,
      HOST: '0.0.0.0',
      PORT: '8080',
      LOG_LEVEL: 'debug',
      SEED_USER_EMAIL: 'me@example.invalid',
    });
    expect(config).toMatchObject({
      host: '0.0.0.0',
      port: 8080,
      logLevel: 'debug',
      seedUserEmail: 'me@example.invalid',
    });
  });

  it.each(['DATABASE_URL', 'REDIS_URL', 'MCP_BEARER_TOKEN'])('fails when %s is missing', (key) => {
    const env = { ...valid, [key]: undefined };
    expect(() => loadConfig(env)).toThrow(ConfigError);
    expect(() => loadConfig(env)).toThrow(key);
  });

  it('rejects a short bearer token and a bad port', () => {
    expect(() => loadConfig({ ...valid, MCP_BEARER_TOKEN: 'short' })).toThrow(ConfigError);
    expect(() => loadConfig({ ...valid, PORT: '0' })).toThrow(ConfigError);
  });

  describe('bundesagentur source', () => {
    it('is not scheduled until its interval is set, and an empty value counts as unset', () => {
      expect(loadConfig(valid).sources.bundesagentur).toBeNull();
      expect(
        loadConfig({ ...valid, BUNDESAGENTUR_INTERVAL_MINUTES: '' }).sources.bundesagentur,
      ).toBeNull();
    });

    it('reads the interval in minutes and no longer reads a query from the environment', () => {
      const env = { ...valid, BUNDESAGENTUR_INTERVAL_MINUTES: '15', BUNDESAGENTUR_QUERY: 'wo=x' };
      expect(loadConfig(env).sources.bundesagentur).toEqual({ intervalMinutes: 15 });
    });

    it.each(['0', '-5', '1.5', 'abc'])('rejects the interval %j', (value) => {
      const env = { ...valid, BUNDESAGENTUR_INTERVAL_MINUTES: value };
      expect(() => loadConfig(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow('BUNDESAGENTUR_INTERVAL_MINUTES');
    });
  });

  describe('jsearch source', () => {
    const on = { OPENWEBNINJA_API_KEYS: 'test-key-1', JSEARCH_INTERVAL_MINUTES: '720' };

    it('is off without an interval or without a key, and empty values count as unset', () => {
      expect(loadConfig(valid).sources.jsearch).toBeNull();
      expect(
        loadConfig({ ...valid, OPENWEBNINJA_API_KEYS: 'test-key-1' }).sources.jsearch,
      ).toBeNull();
      expect(loadConfig({ ...valid, JSEARCH_INTERVAL_MINUTES: '720' }).sources.jsearch).toBeNull();
      expect(
        loadConfig({ ...valid, OPENWEBNINJA_API_KEYS: ' , ', JSEARCH_INTERVAL_MINUTES: '720' })
          .sources.jsearch,
      ).toBeNull();
      expect(
        loadConfig({ ...valid, OPENWEBNINJA_API_KEYS: 'test-key-1', JSEARCH_INTERVAL_MINUTES: '' })
          .sources.jsearch,
      ).toBeNull();
    });

    it('defaults to linkedin and indeed, country de and no language', () => {
      expect(loadConfig({ ...valid, ...on }).sources.jsearch).toEqual({
        intervalMinutes: 720,
        apiKeys: ['test-key-1'],
        publishers: ['linkedin', 'indeed'],
        country: 'de',
        language: null,
      });
    });

    it('reads several keys trimmed with empty entries dropped, publishers, country and language', () => {
      expect(
        loadConfig({
          ...valid,
          JSEARCH_INTERVAL_MINUTES: '60',
          OPENWEBNINJA_API_KEYS: ' test-key-1, ,test-key-2 ,',
          JSEARCH_PUBLISHERS: 'LinkedIn, glassdoor',
          JSEARCH_COUNTRY: 'AT',
          JSEARCH_LANGUAGE: 'de',
        }).sources.jsearch,
      ).toEqual({
        intervalMinutes: 60,
        apiKeys: ['test-key-1', 'test-key-2'],
        publishers: ['linkedin', 'glassdoor'],
        country: 'at',
        language: 'de',
      });
    });

    it('treats the value any as no publisher filter and an empty language as unset', () => {
      const jsearch = loadConfig({
        ...valid,
        ...on,
        JSEARCH_PUBLISHERS: 'any',
        JSEARCH_LANGUAGE: '',
      }).sources.jsearch;
      expect(jsearch?.publishers).toEqual([]);
      expect(jsearch?.language).toBeNull();
    });

    it('refuses any mixed with other publishers', () => {
      for (const value of ['any,linkedin', 'linkedin, ANY']) {
        expect(() => loadConfig({ ...valid, ...on, JSEARCH_PUBLISHERS: value })).toThrow(
          'JSEARCH_PUBLISHERS',
        );
      }
    });

    it.each(['', ' ', ',', ' , '])('refuses the empty publisher list %j', (value) => {
      expect(() => loadConfig({ ...valid, ...on, JSEARCH_PUBLISHERS: value })).toThrow(ConfigError);
      expect(() => loadConfig({ ...valid, ...on, JSEARCH_PUBLISHERS: value })).toThrow(
        'JSEARCH_PUBLISHERS',
      );
    });

    it.each([
      ['JSEARCH_INTERVAL_MINUTES', '0'],
      ['JSEARCH_COUNTRY', 'deu'],
      ['JSEARCH_LANGUAGE', 'german'],
    ])('rejects %s=%s', (name, value) => {
      expect(() => loadConfig({ ...valid, ...on, [name]: value })).toThrow(name);
    });

    it('never echoes a key in an error', () => {
      const secret = 'test-key-secret-9';
      try {
        loadConfig({
          ...valid,
          OPENWEBNINJA_API_KEYS: secret,
          JSEARCH_INTERVAL_MINUTES: '0',
          JSEARCH_PUBLISHERS: '',
        });
        expect.unreachable();
      } catch (err) {
        expect(String(err)).not.toContain(secret);
      }
    });
  });

  describe('prerank default', () => {
    it('defaults to 20, reads an override, and needs an integer of at least 1', () => {
      expect(loadConfig(valid).prerankTopN).toBe(20);
      expect(loadConfig({ ...valid, PRERANK_TOP_N: '5' }).prerankTopN).toBe(5);
      for (const bad of ['0', '-1', '1.5', 'abc']) {
        expect(() => loadConfig({ ...valid, PRERANK_TOP_N: bad })).toThrow('PRERANK_TOP_N');
      }
    });
  });

  describe('bambase source', () => {
    it('is not scheduled until its interval is set, and an empty value counts as unset', () => {
      expect(loadConfig(valid).sources.bambase).toBeNull();
      expect(loadConfig({ ...valid, BAMBASE_INTERVAL_MINUTES: '' }).sources.bambase).toBeNull();
    });

    it('reads the interval in minutes, independent of the other sources', () => {
      const env = {
        ...valid,
        BAMBASE_INTERVAL_MINUTES: '30',
        BUNDESAGENTUR_INTERVAL_MINUTES: '60',
      };
      expect(loadConfig(env).sources).toEqual({
        bundesagentur: { intervalMinutes: 60 },
        bambase: { intervalMinutes: 30 },
        greenhouse: null,
        lever: null,
        ashby: null,
        jsearch: null,
      });
    });

    it.each(['0', '-5', '1.5', 'abc'])('rejects the interval %j', (value) => {
      const env = { ...valid, BAMBASE_INTERVAL_MINUTES: value };
      expect(() => loadConfig(env)).toThrow(ConfigError);
      expect(() => loadConfig(env)).toThrow('BAMBASE_INTERVAL_MINUTES');
    });
  });

  describe('company board sources', () => {
    it.each([
      ['greenhouse', 'GREENHOUSE_INTERVAL_MINUTES'],
      ['lever', 'LEVER_INTERVAL_MINUTES'],
      ['ashby', 'ASHBY_INTERVAL_MINUTES'],
    ] as const)('%s is scheduled only when its interval is set', (name, key) => {
      expect(loadConfig(valid).sources[name]).toBeNull();
      expect(loadConfig({ ...valid, [key]: '' }).sources[name]).toBeNull();
      expect(loadConfig({ ...valid, [key]: '45' }).sources[name]).toEqual({ intervalMinutes: 45 });
      expect(() => loadConfig({ ...valid, [key]: '0' })).toThrow(key);
    });

    it('reads the request rate per host, which must be above zero', () => {
      expect(
        loadConfig({ ...valid, BOARD_REQUESTS_PER_SECOND: '0.5' }).boardRequestsPerSecond,
      ).toBe(0.5);
      for (const bad of ['0', '-1', 'abc']) {
        expect(() => loadConfig({ ...valid, BOARD_REQUESTS_PER_SECOND: bad })).toThrow(
          'BOARD_REQUESTS_PER_SECOND',
        );
      }
    });
  });

  describe('AI runner', () => {
    it('is off until AI_RUNNER is set, and an empty value counts as unset', () => {
      expect(loadConfig(valid).ai).toBeNull();
      expect(loadConfig({ ...valid, AI_RUNNER: '' }).ai).toBeNull();
    });

    it('reads the OpenRouter runner with its key and model', () => {
      const env = {
        ...valid,
        AI_RUNNER: 'openrouter',
        OPENROUTER_API_KEY: 'placeholder-key',
        OPENROUTER_MODEL: 'vendor/model',
      };
      expect(loadConfig(env).ai).toEqual({
        runner: 'openrouter',
        apiKey: 'placeholder-key',
        model: 'vendor/model',
        featureModels: {},
      });
    });

    it('reads the Token Harbor runner with its key and model', () => {
      const env = {
        ...valid,
        AI_RUNNER: 'tokenharbor',
        TOKENHARBOR_API_KEY: 'placeholder-key',
        TOKENHARBOR_MODEL: 'vendor/model',
      };
      expect(loadConfig(env).ai).toEqual({
        runner: 'tokenharbor',
        apiKey: 'placeholder-key',
        model: 'vendor/model',
        featureModels: {},
      });
    });

    it('never echoes the Token Harbor key in an error', () => {
      const env = {
        ...valid,
        AI_RUNNER: 'tokenharbor',
        TOKENHARBOR_API_KEY: 'placeholder-secret-key',
      };
      expect(() => loadConfig(env)).toThrow('TOKENHARBOR_MODEL');
      expect(() => loadConfig(env)).not.toThrow('placeholder-secret-key');
    });

    describe('AI_FEATURE_MODELS', () => {
      const th = {
        ...valid,
        AI_RUNNER: 'tokenharbor',
        TOKENHARBOR_API_KEY: 'placeholder-key',
        TOKENHARBOR_MODEL: 'vendor/model',
      };

      it('reads feature=model pairs for a chat completions runner, spaces trimmed', () => {
        expect(
          loadConfig({ ...th, AI_FEATURE_MODELS: 'fit_score=vendor/a, mail_classify = vendor/b' })
            .ai,
        ).toMatchObject({ featureModels: { fit_score: 'vendor/a', mail_classify: 'vendor/b' } });
        const or = {
          ...valid,
          AI_RUNNER: 'openrouter',
          OPENROUTER_API_KEY: 'k',
          OPENROUTER_MODEL: 'm',
          AI_FEATURE_MODELS: 'ai_merge=vendor/c',
        };
        expect(loadConfig(or).ai).toMatchObject({ featureModels: { ai_merge: 'vendor/c' } });
      });

      it('unset or empty means no per-feature models', () => {
        expect(loadConfig(th).ai).toMatchObject({ featureModels: {} });
        expect(loadConfig({ ...th, AI_FEATURE_MODELS: '' }).ai).toMatchObject({
          featureModels: {},
        });
      });

      it.each(['fit_scor=vendor/a', 'fit_score', 'fit_score=', 'fit_score=a,fit_score=b'])(
        'rejects %s, naming the entry',
        (bad) => {
          expect(() => loadConfig({ ...th, AI_FEATURE_MODELS: bad })).toThrow(
            /AI_FEATURE_MODELS: .*fit_scor/,
          );
        },
      );

      it('is refused with the claude runner', () => {
        const env = {
          ...valid,
          AI_RUNNER: 'claude',
          CLAUDE_MODEL: 'sonnet',
          AI_FEATURE_MODELS: 'fit_score=opus',
        };
        expect(() => loadConfig(env)).toThrow(
          'AI_FEATURE_MODELS: not supported when AI_RUNNER is claude',
        );
      });
    });

    it('reads the claude runner with binary path (default claude), model and effort (default low)', () => {
      expect(loadConfig({ ...valid, AI_RUNNER: 'claude', CLAUDE_MODEL: 'sonnet' }).ai).toEqual({
        runner: 'claude',
        binaryPath: 'claude',
        model: 'sonnet',
        effort: 'low',
      });
      const env = {
        ...valid,
        AI_RUNNER: 'claude',
        CLAUDE_MODEL: 'opus',
        CLAUDE_BINARY_PATH: '/opt/claude',
        CLAUDE_EFFORT: 'high',
      };
      expect(loadConfig(env).ai).toEqual({
        runner: 'claude',
        binaryPath: '/opt/claude',
        model: 'opus',
        effort: 'high',
      });
    });

    it('does not need the settings of the other runner', () => {
      const env = { ...valid, AI_RUNNER: 'claude', CLAUDE_MODEL: 'sonnet', OPENROUTER_API_KEY: '' };
      expect(loadConfig(env).ai?.runner).toBe('claude');
    });

    it.each([
      [{ AI_RUNNER: 'openrouter', OPENROUTER_MODEL: 'm' }, 'OPENROUTER_API_KEY'],
      [{ AI_RUNNER: 'openrouter', OPENROUTER_API_KEY: 'k' }, 'OPENROUTER_MODEL'],
      [{ AI_RUNNER: 'tokenharbor', TOKENHARBOR_MODEL: 'm' }, 'TOKENHARBOR_API_KEY'],
      [{ AI_RUNNER: 'tokenharbor', TOKENHARBOR_API_KEY: 'k' }, 'TOKENHARBOR_MODEL'],
      [
        { AI_RUNNER: 'openrouter', OPENROUTER_MODEL: 'm', TOKENHARBOR_API_KEY: 'k' },
        'OPENROUTER_API_KEY',
      ],
      [{ AI_RUNNER: 'claude' }, 'CLAUDE_MODEL'],
      [{ AI_RUNNER: 'claude', CLAUDE_MODEL: 'm', CLAUDE_EFFORT: 'huge' }, 'CLAUDE_EFFORT'],
      [{ AI_RUNNER: 'gpt' }, 'AI_RUNNER'],
    ])('rejects %j, naming %s', (extra, name) => {
      expect(() => loadConfig({ ...valid, ...extra })).toThrow(name);
    });
  });

  describe('backup AI runner', () => {
    const th = {
      ...valid,
      AI_RUNNER: 'tokenharbor',
      TOKENHARBOR_API_KEY: 'k',
      TOKENHARBOR_MODEL: 'm',
    };

    it('is off until its key and model are set', () => {
      expect(loadConfig(th).aiBackup).toBeNull();
      expect(
        loadConfig({ ...th, AI_BACKUP_OPENROUTER_API_KEY: '', AI_BACKUP_OPENROUTER_MODEL: '' })
          .aiBackup,
      ).toBeNull();
    });

    it('reads an OpenRouter backup with its own key and model', () => {
      const config = loadConfig({
        ...th,
        AI_BACKUP_OPENROUTER_API_KEY: 'placeholder-backup-key',
        AI_BACKUP_OPENROUTER_MODEL: 'vendor/backup',
        AI_FEATURE_MODELS: 'ai_merge=vendor/feature',
      });
      expect(config.aiBackup).toEqual({ apiKey: 'placeholder-backup-key', model: 'vendor/backup' });
    });

    it.each([
      [{ AI_BACKUP_OPENROUTER_API_KEY: 'placeholder-backup-key' }, 'AI_BACKUP_OPENROUTER_MODEL'],
      [{ AI_BACKUP_OPENROUTER_MODEL: 'vendor/backup' }, 'AI_BACKUP_OPENROUTER_API_KEY'],
    ])('needs both: %j fails naming %s', (extra, name) => {
      expect(() => loadConfig({ ...th, ...extra })).toThrow(name);
      expect(() => loadConfig({ ...th, ...extra })).not.toThrow('placeholder-backup-key');
    });

    it('is refused without AI_RUNNER', () => {
      expect(() =>
        loadConfig({
          ...valid,
          AI_BACKUP_OPENROUTER_API_KEY: 'placeholder-backup-key',
          AI_BACKUP_OPENROUTER_MODEL: 'vendor/backup',
        }),
      ).toThrow('AI_BACKUP_OPENROUTER_API_KEY: only with AI_RUNNER set');
    });
  });

  describe('AI call cap per run', () => {
    it('defaults to 50, reads an override and needs an integer of at least 1', () => {
      expect(loadConfig(valid).aiMaxCallsPerRun).toBe(50);
      expect(loadConfig({ ...valid, AI_MAX_CALLS_PER_RUN: '5' }).aiMaxCallsPerRun).toBe(5);
      for (const bad of ['0', '-1', '1.5', 'abc']) {
        expect(() => loadConfig({ ...valid, AI_MAX_CALLS_PER_RUN: bad })).toThrow(
          'AI_MAX_CALLS_PER_RUN',
        );
      }
    });
  });

  describe('notifications', () => {
    const hook = {
      NOTIFY_WEBHOOK_URL: 'https://hooks.example.invalid/webhook/placeholder',
      NOTIFY_TOPIC_ID: 'topic-placeholder',
    };

    it('is off when neither the webhook URL nor the topic id is set, empty counts as unset', () => {
      expect(loadConfig(valid).notifications).toBeNull();
      expect(
        loadConfig({ ...valid, NOTIFY_WEBHOOK_URL: '', NOTIFY_TOPIC_ID: '' }).notifications,
      ).toBeNull();
    });

    it('reads both settings with send defaults of 3 attempts and a 1000 ms backoff', () => {
      expect(loadConfig({ ...valid, ...hook }).notifications).toEqual({
        webhookUrl: hook.NOTIFY_WEBHOOK_URL,
        topicId: hook.NOTIFY_TOPIC_ID,
        maxAttempts: 3,
        backoffMs: 1000,
      });
    });

    it('reads the retry overrides and needs integers (attempts at least 1, backoff 0 or more)', () => {
      const n = loadConfig({
        ...valid,
        ...hook,
        NOTIFY_MAX_ATTEMPTS: '5',
        NOTIFY_BACKOFF_MS: '0',
      }).notifications;
      expect(n).toMatchObject({ maxAttempts: 5, backoffMs: 0 });
      for (const bad of ['0', '-1', '1.5', 'abc'])
        expect(() => loadConfig({ ...valid, ...hook, NOTIFY_MAX_ATTEMPTS: bad })).toThrow(
          'NOTIFY_MAX_ATTEMPTS',
        );
      expect(() => loadConfig({ ...valid, ...hook, NOTIFY_BACKOFF_MS: '-1' })).toThrow(
        'NOTIFY_BACKOFF_MS',
      );
    });

    it('needs the webhook URL and the topic id together', () => {
      expect(() => loadConfig({ ...valid, NOTIFY_WEBHOOK_URL: hook.NOTIFY_WEBHOOK_URL })).toThrow(
        'NOTIFY_TOPIC_ID',
      );
      expect(() => loadConfig({ ...valid, NOTIFY_TOPIC_ID: hook.NOTIFY_TOPIC_ID })).toThrow(
        'NOTIFY_WEBHOOK_URL',
      );
    });

    it('accepts only an http or https URL, and the error never echoes the URL', () => {
      for (const bad of ['not a url', 'ftp://hooks.example.invalid/x', 'file:///etc/passwd']) {
        let message = '';
        try {
          loadConfig({ ...valid, ...hook, NOTIFY_WEBHOOK_URL: bad });
        } catch (err) {
          message = err instanceof Error ? err.message : '';
        }
        expect(message).toContain('NOTIFY_WEBHOOK_URL');
        expect(message).not.toContain(bad);
      }
    });
  });

  describe('AI merge', () => {
    it('defaults to 0.6 overlap and 20 checks a run, and validates both', () => {
      expect(loadConfig(valid).aiMergeJaccard).toBe(0.6);
      expect(loadConfig(valid).aiMergeMaxCallsPerRun).toBe(20);
      expect(loadConfig({ ...valid, AI_MERGE_JACCARD: '1' }).aiMergeJaccard).toBe(1);
      expect(loadConfig({ ...valid, AI_MERGE_MAX_CALLS_PER_RUN: '3' }).aiMergeMaxCallsPerRun).toBe(
        3,
      );
      expect(loadConfig({ ...valid, AI_MERGE_JACCARD: '0' }).aiMergeJaccard).toBe(0);
      for (const bad of ['1.1', '-1', 'abc']) {
        expect(() => loadConfig({ ...valid, AI_MERGE_JACCARD: bad })).toThrow('AI_MERGE_JACCARD');
      }
      for (const bad of ['0', '1.5', 'abc']) {
        expect(() => loadConfig({ ...valid, AI_MERGE_MAX_CALLS_PER_RUN: bad })).toThrow(
          'AI_MERGE_MAX_CALLS_PER_RUN',
        );
      }
    });
  });

  describe('Gmail', () => {
    const creds = {
      GMAIL_CLIENT_ID: 'client-id-placeholder',
      GMAIL_CLIENT_SECRET: 'client-secret-placeholder',
      GMAIL_REFRESH_TOKEN: 'refresh-token-placeholder',
    };

    it('is off when unset or empty, and on with all three secrets, a 15 minute default and no start date', () => {
      expect(loadConfig(valid).gmail).toBeNull();
      expect(
        loadConfig({
          ...valid,
          GMAIL_CLIENT_ID: '',
          GMAIL_CLIENT_SECRET: '',
          GMAIL_REFRESH_TOKEN: '',
        }).gmail,
      ).toBeNull();
      expect(loadConfig({ ...valid, ...creds }).gmail).toEqual({
        clientId: creds.GMAIL_CLIENT_ID,
        clientSecret: creds.GMAIL_CLIENT_SECRET,
        refreshToken: creds.GMAIL_REFRESH_TOKEN,
        intervalMinutes: 15,
        startDate: null,
      });
    });

    it('reads the interval and a start date, and the mail AI cap', () => {
      const gmail = loadConfig({
        ...valid,
        ...creds,
        GMAIL_INTERVAL_MINUTES: '5',
        GMAIL_START_DATE: '2026-11-01',
        AI_MAIL_MAX_CALLS_PER_RUN: '3',
        GMAIL_MAX_READ_FAILURES: '5',
      });
      expect(gmail.gmail).toMatchObject({
        intervalMinutes: 5,
        startDate: new Date('2026-11-01T00:00:00Z'),
      });
      expect(gmail.aiMailMaxCallsPerRun).toBe(3);
      expect(gmail.gmailMaxReadFailures).toBe(5);
      expect(() => loadConfig({ ...valid, ...creds, GMAIL_INTERVAL_MINUTES: '0' })).toThrow(
        'GMAIL_INTERVAL_MINUTES',
      );
      expect(() => loadConfig({ ...valid, ...creds, GMAIL_START_DATE: 'soon' })).toThrow(
        'GMAIL_START_DATE',
      );
      expect(() => loadConfig({ ...valid, AI_MAIL_MAX_CALLS_PER_RUN: '0' })).toThrow(
        'AI_MAIL_MAX_CALLS_PER_RUN',
      );
    });

    it('needs all three secrets together, and the error never echoes one', () => {
      let message = '';
      try {
        loadConfig({ ...valid, GMAIL_CLIENT_ID: creds.GMAIL_CLIENT_ID });
      } catch (err) {
        message = err instanceof Error ? err.message : '';
      }
      expect(message).toContain('GMAIL_CLIENT_SECRET');
      expect(message).toContain('GMAIL_REFRESH_TOKEN');
      expect(message).not.toContain(creds.GMAIL_CLIENT_ID);
    });
  });

  describe('alert threshold default', () => {
    it('defaults to 70, reads 0 to 100 and rejects the rest', () => {
      expect(loadConfig(valid).alertThreshold).toBe(70);
      expect(loadConfig({ ...valid, ALERT_THRESHOLD: '0' }).alertThreshold).toBe(0);
      expect(loadConfig({ ...valid, ALERT_THRESHOLD: '100' }).alertThreshold).toBe(100);
      for (const bad of ['101', '-1', '1.5', 'abc']) {
        expect(() => loadConfig({ ...valid, ALERT_THRESHOLD: bad })).toThrow('ALERT_THRESHOLD');
      }
    });
  });
});

describe('secretValues', () => {
  it('lists every key, token and secret URL of the configuration, and the seed email', () => {
    const config = loadConfig({
      ...valid,
      SEED_USER_EMAIL: 'owner@example.invalid',
      AI_RUNNER: 'openrouter',
      OPENROUTER_API_KEY: 'placeholder-ai-key',
      OPENROUTER_MODEL: 'vendor/model',
      AI_BACKUP_OPENROUTER_API_KEY: 'placeholder-backup-key',
      AI_BACKUP_OPENROUTER_MODEL: 'vendor/backup',
      JSEARCH_INTERVAL_MINUTES: '60',
      OPENWEBNINJA_API_KEYS: 'test-key-1,test-key-2',
      GMAIL_CLIENT_ID: 'placeholder-client-id',
      GMAIL_CLIENT_SECRET: 'placeholder-client-secret',
      GMAIL_REFRESH_TOKEN: 'placeholder-refresh-token',
      NOTIFY_WEBHOOK_URL: 'https://hook.example.invalid/placeholder',
      NOTIFY_TOPIC_ID: '42',
    });
    expect(secretValues(config).sort()).toEqual(
      [
        valid.DATABASE_URL,
        valid.REDIS_URL,
        valid.MCP_BEARER_TOKEN,
        'owner@example.invalid',
        'placeholder-ai-key',
        'placeholder-backup-key',
        'test-key-1',
        'test-key-2',
        'placeholder-client-id',
        'placeholder-client-secret',
        'placeholder-refresh-token',
        'https://hook.example.invalid/placeholder',
        '42',
      ].sort(),
    );
  });
});
