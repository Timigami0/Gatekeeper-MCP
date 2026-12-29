import { defineConfig } from 'eslint/config';
import tseslint from 'typescript-eslint';

const CHILD_PROCESS = '/^(node:)?child_process$/';
const STDOUT_MESSAGE = 'stdout belongs to the stdio transport. Use src/log/logger.ts.';
const CHILD_MESSAGE = 'child_process is banned in src/.';
const LOADER_MESSAGE = 'Only static imports and literal dynamic imports are allowed in src/.';
const EVAL_MESSAGE = 'Dynamic code evaluation is banned in src/.';

const ban = (message, ...selectors) => selectors.map((selector) => ({ selector, message }));

const commonBans = [
  ...ban(
    CHILD_MESSAGE,
    `ImportDeclaration[source.value=${CHILD_PROCESS}]`,
    `ExportNamedDeclaration[source.value=${CHILD_PROCESS}]`,
    `ExportAllDeclaration[source.value=${CHILD_PROCESS}]`,
    `ImportExpression[source.value=${CHILD_PROCESS}]`,
    `TSExternalModuleReference[expression.value=${CHILD_PROCESS}]`,
  ),
  ...ban(
    LOADER_MESSAGE,
    'ImportExpression:not([source.type="Literal"])',
    'Identifier[name="require"]',
    'Identifier[name="createRequire"]',
    'MemberExpression[property.name=/^(getBuiltinModule|binding|mainModule)$/]',
  ),
  ...ban(
    EVAL_MESSAGE,
    'Identifier[name="eval"]',
    'Identifier[name="Function"]:not(TSTypeReference > Identifier)',
  ),
];

// Not applied to src/transports/stdio.ts, the only file that may write to stdout.
const stdoutBans = ban(
  STDOUT_MESSAGE,
  'MemberExpression[object.name="process"][property.name="stdout"]',
  'MemberExpression[property.name="process"]',
  'MemberExpression[object.name="process"][computed=true]',
  'VariableDeclarator[init.name="process"]',
  'AssignmentExpression[right.name="process"]',
  'CallExpression > Identifier.arguments[name="process"]',
  'ImportDeclaration[source.value=/^(node:)?process$/]',
  'ImportExpression[source.value=/^(node:)?process$/]',
  'CallExpression[callee.property.name=/^(write|writeSync|writeFile|writeFileSync)$/][arguments.0.value=1]',
  'Literal[value=/^\\u002Fdev\\u002Fstdout$|^\\u002Fproc\\u002Fself\\u002Ffd\\u002F1$/]',
);

export default defineConfig(
  { ignores: ['node_modules/**', 'dist/**', 'coverage/**'] },
  tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,mts,cts,js,mjs,cjs}'],
    // Inline disable comments must not be able to lift a boundary ban.
    linterOptions: { noInlineConfig: true },
    rules: {
      // Every console method is banned, which also covers aliases and destructuring.
      'no-restricted-globals': ['error', { name: 'console', message: STDOUT_MESSAGE }],
      'no-restricted-properties': ['error', { property: 'console', message: STDOUT_MESSAGE }],
      'no-restricted-syntax': ['error', ...commonBans, ...stdoutBans],
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  },
  {
    files: ['src/transports/stdio.ts'],
    rules: { 'no-restricted-syntax': ['error', ...commonBans] },
  },
);
