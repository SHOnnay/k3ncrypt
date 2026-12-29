process.env.NODE_ENV = 'test';

module.exports = {
  collectCoverage: true,
  collectCoverageFrom: ['**/*.ts'],
  preset: 'ts-jest',
  transform: {
    '^.+\\.(ts|tsx)?$': 'ts-jest',
    '/node_modules/mongodb/lib/runtime_adapters\\.js$': '<rootDir>/scripts/jest-mongodb-os.cjs',
  },
  transformIgnorePatterns: ['/node_modules/(?!mongodb/lib/runtime_adapters\\.js$)'],
  // e2e/*.spec.ts are Playwright specs (run via `npx playwright test`), not
  // Jest tests — they use Playwright's own `test`/`expect` globals and are
  // incompatible with Jest's test runner.
  testPathIgnorePatterns: ['/node_modules/', '<rootDir>/e2e/', '<rootDir>/e2e-prod-stage/', '<rootDir>/.claude/'],
  testRegex: '(/__tests__/.*|(\\.|/)(test|spec))\\.(tsx?)$',
};
