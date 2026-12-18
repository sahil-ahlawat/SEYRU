const path = require('path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Production Metro configuration.
 * Explicitly excludes seyru/reference, design/concepts, store, and test fixtures
 * from production application bundles per AGENTS.md.
 */
const config = {
  resolver: {
    blockList: [
      /.*[/\\]reference[/\\].*/,
      /.*[/\\]design[/\\]concepts[/\\].*/,
      /.*[/\\]store[/\\].*/,
      /.*[/\\]e2e[/\\].*/,
      /.*[/\\]server[/\\].*/,
      /.*[/\\]release[/\\].*/,
      /.*[/\\]__tests__[/\\].*/,
    ],
  },
  watchFolders: [path.resolve(__dirname)],
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
