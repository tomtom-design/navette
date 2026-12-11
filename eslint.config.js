// @ts-check
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/coverage/**',
      'docs/**',
      // Owned by the test/remotes agent (docker fake hosts), not linted here.
      'test/remotes/**',
      // Worker worktrees created by the team leads (Agent isolation).
      '.claude/worktrees/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      globals: { ...globals.node },
      parserOptions: {
        projectService: {
          // T130, T141: the renderer-component tests (apps/desktop/test/*.test.tsx). apps/desktop/src/renderer/tsconfig.json
          // reaches them via a relative `include` glob for `tsc`, but ESLint's project service only looks at ancestor tsconfigs.
          allowDefaultProject: ['eslint.config.js', 'apps/desktop/test/*.test.tsx'],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-floating-promises': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      eqeqeq: ['error', 'smart'],
    },
  },
  {
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },
  // T59: an arithmetic/bitwise compound assignment with an awaited right side reads the left side
  // before the await resolves (lost update under concurrency, e.g. Promise.all(...map(async ...))).
  // Logical assignments (??=, ||=, &&=) are excluded: they short-circuit and are the memoization idiom.
  {
    files: ['**/*.{ts,tsx,js,mjs}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            "AssignmentExpression[operator!='='][operator!='??='][operator!='||='][operator!='&&='] AwaitExpression",
          message:
            'Compound assignment with await reads the left side before the await (lost update): await into a const first',
        },
      ],
    },
  },
  {
    files: ['**/test/**/*.ts'],
    rules: {
      '@typescript-eslint/no-non-null-assertion': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
    },
  },
  // apps/desktop renderer (React): hooks rules only (no React Compiler lints yet).
  {
    files: ['apps/desktop/src/renderer/**/*.{ts,tsx}'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
);
