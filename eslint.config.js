import tsParser from '@typescript-eslint/parser';

// §6.6 fence 2: local-vs-cloud must be AWS_ENDPOINT_URL and nothing else.
// Fragment-assembled in the §6.6 grep test (section 10); spelled out here because
// ESLint needs literal identifier names — and because this file sits OUTSIDE that test's
// scan scope (`packages/*/src` + `services/*/src`). Inside the scope the ban extends to
// prose: no file under any `src/` may spell these out even in a comment, since the scan
// reads whole file text. `packages/config/src/aws.ts` describes the rule without naming it.
const BANNED_IDENTIFIERS = [
  'NODE_ENV',
  'isLocal',
  'IS_LOCAL',
  'isProduction',
  'isTest',
  'LOCALSTACK',
];

const IDENTIFIER_SELECTORS = BANNED_IDENTIFIERS.map((name) => ({
  selector: `Identifier[name="${name}"]`,
  message: `"${name}" is banned: AWS_ENDPOINT_URL is the only local/cloud switch (§6.6).`,
}));

const ENV_MESSAGE =
  'process.env is read in exactly one place: packages/config/src/env.ts. Use @app/config.';

// no-restricted-properties only matches the `process.env` member expression. These
// selectors close the two ways around it that a nodenext codebase invites.
const PROCESS_SELECTORS = [
  {
    selector: 'ImportDeclaration[source.value=/^(node:)?process$/]',
    message: ENV_MESSAGE,
  },
  {
    selector: 'VariableDeclarator[init.name="process"] > ObjectPattern',
    message: ENV_MESSAGE,
  },
];

export default [
  {
    ignores: ['node_modules/**', 'coverage/**', '**/dist/**'],
  },
  {
    files: ['**/*.ts', '**/*.js'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 'latest',
      sourceType: 'module',
    },
    // §6.6 fence 1: process.env banned everywhere...
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'process', property: 'env', message: ENV_MESSAGE },
      ],
      'no-restricted-syntax': ['error', ...PROCESS_SELECTORS],
    },
  },
  {
    files: ['packages/**/*.ts', 'services/**/*.ts'],
    rules: {
      // A later `files` block replaces the rule outright, so fence 1's selectors are
      // repeated here rather than merged.
      'no-restricted-syntax': ['error', ...PROCESS_SELECTORS, ...IDENTIFIER_SELECTORS],
      // @app/test-support is dev-only; production code must never import it — by
      // package specifier or by relative path into its source.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: '@app/db',
              importNames: ['setPoolOverride'],
              message:
                'setPoolOverride is the test-schema seam — only @app/test-support may use it.',
            },
            {
              name: '@app/outbox',
              importNames: ['setPublisher'],
              message:
                'setPublisher is the publisher test seam — only @app/test-support may use it.',
            },
          ],
          patterns: [
            {
              group: ['@app/test-support', '@app/test-support/*', '**/test-support/**'],
              message: '@app/test-support is dev-only — import it from tests and infra only.',
            },
          ],
        },
      ],
    },
  },
  // ...with these overrides (§12.5). Fence 2's identifier ban survives them: it is
  // scoped to packages/** + services/** including their tests.
  {
    files: [
      'packages/config/src/env.ts',
      '**/*.test.ts',
      '**/test/**',
      'infra/**',
      'vitest.config.ts',
    ],
    rules: {
      'no-restricted-properties': 'off',
      'no-restricted-syntax': ['error', ...IDENTIFIER_SELECTORS],
    },
  },
  {
    files: ['**/*.test.ts', '**/test/**', 'infra/**'],
    rules: {
      'no-restricted-imports': 'off',
    },
  },
  {
    // Split 09 §9.8: the notifications tier has NO import path to a ledger write, by
    // construction. The role grants enforce it at the database; this enforces it in source.
    files: ['packages/notifications/src/**/*.ts', 'services/notifier/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@app/ledger', '@app/ledger/*'],
              message:
                'the notifications tier is ledger-blind (09 §3.3): no import of @app/ledger, ever.',
            },
          ],
        },
      ],
    },
  },
  {
    // test-support IS the sanctioned holder of the test-schema seam; it may not import
    // itself, so only the setPoolOverride path is lifted here.
    files: ['packages/test-support/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@app/test-support', '@app/test-support/*'],
              message: '@app/test-support must not import itself by package specifier.',
            },
          ],
        },
      ],
    },
  },
];
