const path = require('path');
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config');

/**
 * Production Metro configuration.
 * Explicitly watches mobile/ and shared design/ (for design/tokens.json) while
 * excluding reference, design/concepts, store, e2e, server, release, and tests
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
    nodeModulesPaths: [path.resolve(__dirname, 'node_modules')],
  },
  watchFolders: [path.resolve(__dirname), path.resolve(__dirname, '../design')],
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
