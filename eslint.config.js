// ESLint flat config for System Pulse.
// Mirrors the central baseline (/opt/data/lint) and project JS conventions.
import js from '@eslint/js';
import globals from 'globals';

export default [
  js.configs.recommended,
  {
    rules: { 'no-unused-vars': 'warn' },
  },
  {
    files: ['desktop/**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    // screenshot harness: browser-side shims + node-side server/capture
    files: ['tools/render-screenshots/**/*.mjs'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'module',
      globals: { ...globals.browser, ...globals.node },
    },
  },
  {
    ignores: ['**/node_modules/**'],
  },
];
