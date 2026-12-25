import assert from 'node:assert/strict';
import test from 'node:test';
import { applyActivityUpdates } from '../extension/core/activity-bulk-update.js';

const entry = (id, version, overrides = {}) => ({
  id, name: id.toUpperCase(), version, apiVersion: 1, matches: [`https://${id}.example.test/*`], network: [], ...overrides,
});
const installed = (id, version, overrides = {}) => ({ ...entry(id, version), source: { type: 'repository' }, missingFeatures: null, ...overrides });

function fakes({ catalog, records, failDownload = [] }) {
  const downloads = [];
  const installs = [];
  return {
    downloads, installs,
    options: {
      extensionVersion: '2.2.0',
      readCache: async () => ({ catalog, fetchedAt: 1 }),
      download: async (id, fromCatalog) => {
        downloads.push(id);
        if (failDownload.includes(id)) throw new Error('Activity code integrity check failed.');
        return { metadata: fromCatalog.activities.find((item) => item.id === id), source: 'ChudPresence.clear();', sourceType: 'local' };
      },
      manager: {
        listInstalled: async () => structuredClone(records),
        install: async (activityPackage) => {
          installs.push(activityPackage);
          return { id: activityPackage.metadata.id, name: activityPackage.metadata.name, version: activityPackage.metadata.version };
        },
      },
    },
  };
}

test('Update all applies only the requested updates that are still current and need no review', async () => {
  const catalog = { activities: [
    entry('alpha', '1.1.0'),
    entry('beta', '1.1.0', { matches: ['https://beta.example.test/*', 'https://new.example.test/*'] }),
    entry('gamma', '1.2.0'),
    entry('local', '1.1.0'),
    entry('unasked', '1.1.0'),
  ] };
  const records = [installed('alpha', '1.0.0'), installed('beta', '1.0.0'), installed('gamma', '1.0.0'),
    installed('local', '1.0.0', { source: { type: 'local' } }), installed('unasked', '1.0.0')];
  const { downloads, installs, options } = fakes({ catalog, records });
  const result = await applyActivityUpdates([
    { id: 'alpha', version: '1.1.0' }, { id: 'beta', version: '1.1.0' },
    { id: 'gamma', version: '1.1.0' }, { id: 'local', version: '1.1.0' }, { bad: true },
  ], options);
  assert.deepEqual(downloads, ['alpha'], 'beta changes access, gamma moved on to a version not shown, local is a local copy');
  assert.equal(installs[0].sourceType, 'repository');
  assert.deepEqual(result, {
    updated: [{ id: 'alpha', name: 'ALPHA', version: '1.1.0' }],
    failed: [],
    skipped: ['beta', 'gamma', 'local'],
  });
});

test('one failed update does not stop the others, and Update all needs a catalog', async () => {
  const catalog = { activities: [entry('alpha', '1.1.0'), entry('beta', '1.1.0')] };
  const { downloads, options } = fakes({ catalog, records: [installed('alpha', '1.0.0'), installed('beta', '1.0.0')], failDownload: ['alpha'] });
  const result = await applyActivityUpdates([{ id: 'alpha', version: '1.1.0' }, { id: 'beta', version: '1.1.0' }], options);
  assert.deepEqual(downloads, ['alpha', 'beta']);
  assert.deepEqual(result.updated.map(({ id }) => id), ['beta']);
  assert.deepEqual(result.failed, [{ id: 'alpha', name: 'ALPHA', error: 'Activity code integrity check failed.' }]);
  await assert.rejects(applyActivityUpdates([{ id: 'alpha', version: '1.1.0' }], { ...options, readCache: async () => ({ catalog: null }) }),
    /Open the Activity Library/);
});
