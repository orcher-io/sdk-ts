/** @type {import('jest').Config} */
module.exports = {
  displayName: '@orcher/otel',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: {
    '^.+\\.ts$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.json', isolatedModules: true }],
  },
  moduleFileExtensions: ['ts', 'js', 'json'],
  // The SDK's own source, so these tests need no build of it.
  moduleNameMapper: { '^@orcher/sdk$': '<rootDir>/../sdk/src/index.ts' },
  testTimeout: 10000,
};
