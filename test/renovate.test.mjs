import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import test, { describe } from 'node:test';
import { pathToFileURL } from 'node:url';

// Use the exact lockfile installation for both the schema and behavior checks.
const require = createRequire(import.meta.url);
const renovatePackage = require.resolve('renovate/package.json');
const renovateDirectory = join(dirname(renovatePackage), 'dist');
const JSON5 = createRequire(renovatePackage)('json5');

// Renovate has no public rule-evaluation API. Isolate its internal adapter
// here so the tests exercise real defaults, presets, matching and precedence.
const { init } = await import(pathToFileURL(join(renovateDirectory, 'logger/index.js')));
await init();
const { getConfig } = await import(pathToFileURL(join(renovateDirectory, 'config/defaults.js')));
const { resolveConfigPresets } = await import(pathToFileURL(join(renovateDirectory, 'config/presets/index.js')));
const { mergeChildConfig } = await import(pathToFileURL(join(renovateDirectory, 'config/utils.js')));
const { applyPackageRules } = await import(pathToFileURL(join(renovateDirectory, 'util/package-rules/index.js')));
const source = JSON5.parse(readFileSync(new URL('../renovate.json5', import.meta.url), 'utf8'));
const { extends: repositoryPresets, ...repositoryRules } = JSON.parse(readFileSync(new URL('../renovate.json', import.meta.url), 'utf8'));
const aggressive = JSON5.parse(readFileSync(new URL('../aggressive.json5', import.meta.url), 'utf8'));

// This repository is the only one that matches the repository-scoped rule.
const thisRepository = 'stanlemon/javascript';

async function resolvePolicy(policy) {
  const { config: resolved } = await resolveConfigPresets(policy);
  return mergeChildConfig(getConfig(), resolved);
}

const baselineConfig = await resolvePolicy(source);
// Apply renovate.json on top of the local shared configuration, not the published one.
const repositoryConfig = await resolvePolicy(mergeChildConfig(source, repositoryRules));
const aggressiveConfig = await resolvePolicy(mergeChildConfig(source, aggressive));

// Evaluate one update against a resolved policy. The default repository is a
// consumer of the presets, not this repository.
function evaluatePolicy(config, overrides = {}) {
  return applyPackageRules({
    ...structuredClone(config),
    repository: 'example/consumer',
    manager: 'npm', datasource: 'npm', depType: 'dependencies',
    depName: 'example-package', packageName: 'example-package',
    currentVersion: '2.0.0', updateType: 'minor', ...overrides,
  });
}

function assertCiGate(result) {
  assert.equal(result.ignoreTests, false, 'CI failures must block automerge');
  assert.equal(result.internalChecksAsSuccess, false, 'release age alone must not enable automerge');
  assert.equal(result.platformAutomerge, false, 'Renovate must enforce these rules');
}

const majorDependencies = [
  { manager: 'npm', datasource: 'npm', packageName: '@testing-library/jest-dom', depType: 'devDependencies' },
  { manager: 'npm', datasource: 'npm', packageName: 'react' },
  { manager: 'maven', datasource: 'maven', packageName: 'com.google.guava:guava' },
  { manager: 'github-actions', datasource: 'github-tags', packageName: 'actions/checkout' },
  { manager: 'pip_requirements', datasource: 'pypi', packageName: 'spacy' },
];

const renovateTool = {
  manager: 'npm', datasource: 'npm', depType: 'devDependencies',
  depName: 'renovate', packageName: 'renovate', currentVersion: '44.260.0',
};

for (const [name, config, isAggressive] of [
  ['baseline', baselineConfig, false],
  ['aggressive', aggressiveConfig, true],
]) {
  describe(name, () => {
    const evaluate = (overrides) => evaluatePolicy(config, overrides);

    for (const dependency of majorDependencies) {
      test(`${dependency.packageName} majors ${isAggressive ? 'merge after the soak' : 'require manual review'}`, async () => {
        const result = await evaluate({ ...dependency, depName: dependency.packageName, updateType: 'major' });
        assert.equal(result.automerge, isAggressive);
        assert.equal(result.automergeType, 'pr');
        // The baseline npm preset contributes a three-day soak.
        assert.equal(result.minimumReleaseAge, isAggressive ? '21 days' : dependency.datasource === 'npm' ? '3 days' : '7 days');
        if (isAggressive) {
          assert.equal(result.minimumReleaseAgeBehaviour, 'timestamp-required');
          assert.equal(result.rebaseWhen, 'behind-base-branch');
        }
        assertCiGate(result);
      });
    }

    for (const updateType of ['minor', 'patch']) {
      test(`stable ${updateType} updates use the three-day branch fast path`, async () => {
        const result = await evaluate({ updateType });
        assert.equal(result.automerge, true);
        assert.equal(result.automergeType, 'branch');
        assert.equal(result.minimumReleaseAge, '3 days');
        assert.deepEqual(result.schedule, ['on monday']);
        assertCiGate(result);
      });
      test(`pre-1.0 ${updateType} updates remain manual`, async () => {
        const result = await evaluate({ currentVersion: '0.5.0', updateType });
        assert.equal(result.automerge, false);
        assert.equal(result.groupSlug, 'pre-1-updates');
        assertCiGate(result);
      });
    }

    test('Node runtime majors require review after seven months', async () => {
      const result = await evaluate({ manager: 'nvm', datasource: 'node-version', depName: 'node', packageName: 'node', currentVersion: '24.0.0', updateType: 'major' });
      assert.equal(result.automerge, false);
      assert.equal(result.minimumReleaseAge, '7 months');
      assert.equal(result.groupSlug, 'node-major-updates');
      assertCiGate(result);
    });

    test('peer dependency updates stay disabled', async () => {
      for (const updateType of ['major', 'minor', 'patch']) {
        const result = await evaluate({ depType: 'peerDependencies', updateType });
        assert.equal(result.enabled, false, updateType);
      }
    });

    for (const updateType of ['digest', 'pin', 'pinDigest']) {
      test(`${updateType} maintenance uses the three-day branch fast path`, async () => {
        const result = await evaluate({ updateType });
        assert.equal(result.automerge, true);
        assert.equal(result.automergeType, 'branch');
        assert.equal(result.minimumReleaseAge, '3 days');
        assertCiGate(result);
      });
    }

    test('lockfile maintenance has no release delay and stays monthly', async () => {
      const result = await evaluate({ updateType: 'lockFileMaintenance' });
      assert.equal(result.automerge, true);
      assert.equal(result.automergeType, 'branch');
      assert.equal(result.minimumReleaseAge, null);
      assert.deepEqual(result.schedule, ['* * 1 * *']);
      assertCiGate(result);
    });

    test('replacement updates require manual review', async () => {
      const result = await evaluate({ updateType: 'replacement' });
      assert.equal(result.automerge, false);
      assert.equal(result.groupSlug, 'review-maintenance');
      assertCiGate(result);
    });

    test('security major fixes bypass the soak but keep the CI gate', async () => {
      const result = await evaluate({ updateType: 'major', isVulnerabilityAlert: true, force: config.vulnerabilityAlerts });
      assert.equal(result.automerge, true);
      assert.equal(result.automergeType, 'branch');
      assert.equal(result.minimumReleaseAge, null);
      assert.equal(result.vulnerabilityFixStrategy, 'lowest');
      assertCiGate(result);
    });
  });
}

describe('stanlemon/javascript repository', () => {
  const evaluate = (overrides) => evaluatePolicy(repositoryConfig, { repository: thisRepository, ...overrides });

  test('renovate.json extends only the shared configuration', () => {
    assert.deepEqual(repositoryPresets, ['github>stanlemon/javascript:renovate.json5']);
  });

  for (const dependency of majorDependencies) {
    test(`${dependency.packageName} majors follow the aggressive preset`, async () => {
      const update = { ...dependency, depName: dependency.packageName, updateType: 'major' };
      const result = await evaluate(update);
      const expected = await evaluatePolicy(aggressiveConfig, update);
      for (const key of ['automerge', 'automergeType', 'minimumReleaseAge', 'minimumReleaseAgeBehaviour', 'rebaseWhen', 'schedule']) {
        assert.deepEqual(result[key], expected[key], key);
      }
      assert.equal(result.automerge, true);
      assertCiGate(result);
    });
  }

  test('Node runtime majors still require review after seven months', async () => {
    const result = await evaluate({ manager: 'nvm', datasource: 'node-version', depName: 'node', packageName: 'node', currentVersion: '24.0.0', updateType: 'major' });
    assert.equal(result.automerge, false);
    assert.equal(result.minimumReleaseAge, '7 months');
    assertCiGate(result);
  });

  for (const updateType of ['major', 'minor', 'patch']) {
    test(`Renovate tool ${updateType} updates merge without a PR three days after release`, async () => {
      const result = await evaluate({ ...renovateTool, updateType });
      assert.equal(result.automerge, true);
      assert.equal(result.automergeType, 'branch');
      assert.equal(result.minimumReleaseAge, '3 days');
      assert.equal(result.internalChecksFilter, 'strict', 'no branch before the release age passes');
      assert.deepEqual(result.schedule, ['at any time']);
      assert.equal(result.groupName, null, 'the tool must not wait on a shared group');
      assertCiGate(result);
    });
  }

  test('the shared configuration has no rule for the Renovate tool', () => {
    for (const rule of [...source.packageRules, ...aggressive.packageRules]) {
      assert.ok(!rule.matchPackageNames?.includes('renovate'), rule.description);
    }
  });

  test('other repositories keep the baseline review for Renovate tool majors', async () => {
    const result = await evaluatePolicy(baselineConfig, { ...renovateTool, updateType: 'major' });
    assert.equal(result.automerge, false);
    assert.equal(result.minimumReleaseAge, '3 days');
  });
});
