import { compareActivityVersions } from './activity-validator.js';
import { normalizeActivityPreferences, normalizeActivitySettings } from './activity-settings.js';

/**
 * Legacy handoff for Activities written before ChudPresence 2.2.0.
 *
 * Before 2.2.0 an Activity could declare its own on/off switch for a presence option, such
 * as Show artwork, beside ChudPresence's. ChudPresence now shows those options for every
 * Activity, so a switch like that only repeats one. The Activities published before 2.2.0
 * still declare theirs until their updates are published, and until then they install and
 * work:
 *
 * - The Activity's switch folds into the presence option. The settings panel shows the
 *   presence option alone, and the Activity's code reads the presence option's value under
 *   its own setting ID, so one switch controls both.
 * - Folding keeps what the user chose. A switch that was off, saved or by default, turns
 *   the presence option off, just as it kept the artwork hidden before.
 * - From then on the two values are equal, so an update that drops the switch has nothing
 *   to carry over (see adoptDroppedPresenceSettings).
 *
 * Only boolean settings named like an on/off presence option fold, and only in packages
 * that still run on ChudPresence older than 2.2.0. A package that requires 2.2.0 or newer was
 * written with the presence options in view, so repeating one there is refused as before.
 */
export const LEGACY_SETTINGS_BEFORE_VERSION = '2.2.0';
export const FOLDABLE_PRESENCE_SETTING_IDS = Object.freeze(['showPaused', 'showArtwork', 'showTimestamps', 'showButtons']);

/** Whether a package still runs on a ChudPresence older than 2.2.0. */
export function isLegacyActivity(metadata) {
  const minimum = metadata?.minExtensionVersion;
  return !minimum || compareActivityVersions(minimum, LEGACY_SETTINGS_BEFORE_VERSION) < 0;
}

/** The package's own setting definitions that fold into a presence option, if any. */
export function legacyPresenceSettings(metadata) {
  if (!Array.isArray(metadata?.settings) || !isLegacyActivity(metadata)) return [];
  return metadata.settings.filter((setting) =>
    setting?.type === 'boolean' && FOLDABLE_PRESENCE_SETTING_IDS.includes(setting.id));
}

/**
 * Make each folded setting equal its presence option. Returns new preferences and setting
 * values. Once they are equal, folding again changes nothing.
 */
export function foldLegacyPresenceSettings(metadata, preferences, settingValues) {
  const nextPreferences = normalizeActivityPreferences(preferences);
  const nextValues = normalizeActivitySettings(metadata?.settings || [], settingValues);
  for (const { id } of legacyPresenceSettings(metadata)) {
    if (nextValues[id] === false) nextPreferences[id] = false;
    nextValues[id] = nextPreferences[id];
  }
  return { preferences: nextPreferences, settingValues: nextValues };
}

/**
 * Fold the settings of stored legacy Activities in place, such as one installed by 2.1 whose
 * own Show artwork switch was off. Records are written back with the next save; until then
 * the same fold gives the same result on every load. Returns how many records changed.
 */
export function foldStoredLegacySettings(records) {
  let changed = 0;
  for (const record of Object.values(records || {})) {
    if (!record?.metadata || !legacyPresenceSettings(record.metadata).length) continue;
    const before = {
      preferences: normalizeActivityPreferences(record.preferences),
      settingValues: normalizeActivitySettings(record.metadata.settings, record.settingValues),
    };
    const after = foldLegacyPresenceSettings(record.metadata, before.preferences, before.settingValues);
    if (JSON.stringify(after) === JSON.stringify(before)) continue;
    record.preferences = after.preferences;
    record.settingValues = after.settingValues;
    changed += 1;
  }
  return changed;
}
