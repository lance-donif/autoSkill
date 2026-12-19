// ESLint 10 flat configuration for autoSkill (Node >=24, TypeScript 7.1.2).
// Note: typescript-eslint 8.76.x declares peerDependencies.typescript "<6.1.0" and does
// not yet support TypeScript 7.1.2. Explicit `any`, `@ts-ignore`, `@ts-nocheck`, and
// non-erasable TS syntax are enforced by `npm run lint:ts` (scripts/check-ts-strict.mts)
// alongside `pnpm run typecheck` (tsrs --noEmit).
export default [
  {
    ignores: [
      '**/node_modules/**',
      '.github/landmines/**',
      'plugin/vendor/**',
      'skills/autoskill/app/ui/vendor/**',
      'preview/**',
      'skills/autoskill/examples/todomvc-site/**',
    ],
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
    },
    rules: {
      'no-debugger': 'error',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-var': 'error',
      'prefer-const': 'warn',
      eqeqeq: ['error', 'smart'],
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
    },
  },
];
