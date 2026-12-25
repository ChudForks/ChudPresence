// Update all, as the popup offers it. The worker runs it, so closing the popup does not stop it.
import { downloadActivity, readCatalogCache } from './activity-repository.js';
import { availableActivityUpdates, updateReviewReason } from './activity-updates.js';

/**
 * Apply the updates a person chose with Update all. `requested` lists them as the popup showed
 * them, `[{ id, version }]`. Each is applied only while that version is still the catalog's
 * update, this ChudPresence can install it, and it needs no review in the Activity Library:
 * an update that changes access, replaces a local package, or turns off a feature is left for
 * the Library, where the person sees what changes first. Updates run one at a time, and one
 * that fails leaves the others to finish.
 */
export async function applyActivityUpdates(requested, {
  manager, extensionVersion, readCache = readCatalogCache, download = downloadActivity,
}) {
  const wanted = new Map((Array.isArray(requested) ? requested : [])
    .filter((item) => typeof item?.id === 'string' && typeof item?.version === 'string')
    .map((item) => [item.id, item.version]));
  const { catalog } = await readCache();
  if (!catalog) throw new Error('Open the Activity Library to check for Activity updates.');
  const installed = await manager.listInstalled();
  const ready = availableActivityUpdates(catalog, installed, extensionVersion)
    .filter(({ entry, record }) => wanted.get(entry.id) === entry.version && !updateReviewReason(record, entry, extensionVersion))
    .map(({ entry }) => entry);
  const updated = [];
  const failed = [];
  for (const entry of ready) {
    try {
      const activityPackage = await download(entry.id, catalog);
      const result = await manager.install({ ...activityPackage, sourceType: 'repository' });
      updated.push({ id: result.id, name: result.name, version: result.version });
    } catch (error) {
      failed.push({ id: entry.id, name: entry.name, error: error?.message || 'Could not update this Activity.' });
    }
  }
  const skipped = [...wanted.keys()].filter((id) => !ready.some((entry) => entry.id === id));
  return { updated, failed, skipped };
}
