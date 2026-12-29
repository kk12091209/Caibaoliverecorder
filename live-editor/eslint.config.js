import vue from 'eslint-plugin-vue';
import globals from 'globals';

const rules = {
  'no-undef': 'error',
  'no-unused-vars': ['error', { args: 'after-used', argsIgnorePattern: '^_', caughtErrors: 'none', ignoreRestSiblings: true }],
  'no-unused-private-class-members': 'error',
  'no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
  'no-unreachable': 'error',
  'no-useless-return': 'error',
  'no-constant-binary-expression': 'error',
  'no-dupe-keys': 'error',
  'no-dupe-class-members': 'error',
  'no-dupe-else-if': 'error',
  'no-duplicate-case': 'error',
  'no-unsafe-finally': 'error',
};

export default [
  { ignores: ['dist/**', 'node_modules/**'] },
  ...vue.configs['flat/base'],
  {
    files: ['src/**/*.vue'],
    languageOptions: {
      globals: globals.browser,
    },
    rules: {
      ...rules,
      'vue/no-undef-properties': 'error',
      'vue/no-unused-components': 'error',
      'vue/no-unused-vars': 'error',
    },
  },
  {
    files: ['src/**/*.js', 'shared/**/*.js'],
    languageOptions: { globals: globals.browser },
    rules,
  },
  {
    files: ['server/**/*.js'],
    languageOptions: { globals: globals.node },
    rules,
  },
];
