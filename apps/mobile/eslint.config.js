// https://docs.expo.dev/guides/using-eslint/
const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  {
    ignores: ['dist/*', '.expo/*', 'android/*', 'ios/*'],
    rules: {
      // The sync engines deliberately keep socket/player/clock state in refs and
      // read them from callbacks rather than from render state. The React
      // Compiler rules flag that pattern structurally, so keep them visible as
      // warnings instead of build-breaking errors until the engines are migrated.
      'react-hooks/refs': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/purity': 'warn',
    },
  },
]);
