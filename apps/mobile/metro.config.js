const path = require('path');
const { getDefaultConfig } = require('expo/metro-config');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');
const config = getDefaultConfig(projectRoot);

config.watchFolders = [workspaceRoot];
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];
// Keep hierarchical lookup on: hoisted workspace packages may have nested deps
// (for example reanimated's own semver@7).
config.resolver.extraNodeModules = {
  ...config.resolver.extraNodeModules,
  '@jamsync/core': path.resolve(workspaceRoot, 'packages/core'),
  '@': path.resolve(projectRoot, 'src'),
};

module.exports = config;
