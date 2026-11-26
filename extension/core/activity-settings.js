export const DEFAULT_ACTIVITY_PREFERENCES = Object.freeze({
  showPaused: true,
  statusDisplay: 'app',
  showArtwork: true,
  showTimestamps: true,
  showButtons: true,
  alternativeDisplay: false,
});

const BOOLEAN_PREFERENCES = new Set([
  'showPaused',
  'showArtwork',
  'showTimestamps',
  'showButtons',
  'alternativeDisplay',
]);
const STATUS_DISPLAY_VALUES = new Set(['app', 'artist', 'track']);
const ACTIVITY_SETTING_ID = /^[a-z][A-Za-z0-9_-]{0,63}$/;
const MAX_ACTIVITY_SETTINGS = 32;
const MAX_SETTING_OPTIONS = 32;

function settingError(message) {
  throw new TypeError(message);
}

function isSettingObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null));
}

function validSettingValue(setting, value) {
  switch (setting.type) {
    case 'boolean':
      return typeof value === 'boolean';
    case 'select':
      return setting.options.some((option) => option.value === value);
    case 'string':
      return typeof value === 'string' && value.length <= (setting.maxLength ?? 256);
    case 'number':
    case 'range': {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < setting.min || value > setting.max) return false;
      if (setting.step === undefined) return true;
      const steps = (value - setting.min) / setting.step;
      return Math.abs(steps - Math.round(steps)) < 1e-8;
    }
    default:
      return false;
  }
}

export function validateActivitySettingDefinitions(definitions = []) {
  if (!Array.isArray(definitions) || definitions.length > MAX_ACTIVITY_SETTINGS) {
    settingError(`Activity settings must contain at most ${MAX_ACTIVITY_SETTINGS} definitions.`);
  }
  const ids = new Set();
  return definitions.map((input) => {
    if (!isSettingObject(input)) settingError('Activity setting definitions must be objects.');
    const { id, type, label, default: defaultValue } = input;
    if (typeof id !== 'string' || !ACTIVITY_SETTING_ID.test(id) || ids.has(id)) {
      settingError('Activity setting IDs must be unique lowercase identifiers.');
    }
    ids.add(id);
    if (!['boolean', 'select', 'string', 'number', 'range'].includes(type)) {
      settingError(`Activity setting ${id} has an unsupported type.`);
    }
    if (typeof label !== 'string' || !label.trim() || label.length > 80) {
      settingError(`Activity setting ${id} needs a label up to 80 characters.`);
    }
    const allowedFields = new Set(['id', 'type', 'label', 'default']);
    const normalized = { id, type, label: label.trim() };
    if (type === 'boolean') {
      if (typeof defaultValue !== 'boolean') settingError(`Activity setting ${id} must have a boolean default.`);
      normalized.default = defaultValue;
    } else if (type === 'select') {
      allowedFields.add('options');
      if (!Array.isArray(input.options) || input.options.length < 1 || input.options.length > MAX_SETTING_OPTIONS) {
        settingError(`Activity setting ${id} must have between 1 and ${MAX_SETTING_OPTIONS} select options.`);
      }
      const optionValues = new Set();
      normalized.options = input.options.map((option) => {
        if (!isSettingObject(option) || Object.keys(option).some((key) => !['label', 'value'].includes(key)) ||
            typeof option.label !== 'string' || !option.label.trim() || option.label.length > 80 ||
            typeof option.value !== 'string' || option.value.length > 128 || optionValues.has(option.value)) {
          settingError(`Activity setting ${id} has an invalid or duplicate select option.`);
        }
        optionValues.add(option.value);
        return { label: option.label.trim(), value: option.value };
      });
      if (typeof defaultValue !== 'string' || !optionValues.has(defaultValue)) {
        settingError(`Activity setting ${id} default must match one of its option values.`);
      }
      normalized.default = defaultValue;
    } else if (type === 'string') {
      allowedFields.add('maxLength');
      if (typeof defaultValue !== 'string') settingError(`Activity setting ${id} must have a string default.`);
      const maxLength = input.maxLength === undefined ? 256 : input.maxLength;
      if (!Number.isInteger(maxLength) || maxLength < 1 || maxLength > 256 || defaultValue.length > maxLength) {
        settingError(`Activity setting ${id} maxLength must be from 1 to 256 and include its default.`);
      }
      normalized.default = defaultValue;
      normalized.maxLength = maxLength;
    } else {
      allowedFields.add('min');
      allowedFields.add('max');
      allowedFields.add('step');
      if (typeof input.min !== 'number' || !Number.isFinite(input.min) ||
          typeof input.max !== 'number' || !Number.isFinite(input.max) || input.min >= input.max ||
          typeof defaultValue !== 'number' || !Number.isFinite(defaultValue) ||
          (input.step !== undefined && (typeof input.step !== 'number' || !Number.isFinite(input.step) || input.step <= 0))) {
        settingError(`Activity setting ${id} needs finite min, max, default, and a positive optional step.`);
      }
      normalized.min = input.min;
      normalized.max = input.max;
      if (input.step !== undefined) normalized.step = input.step;
      normalized.default = defaultValue;
    }
    if (Object.keys(input).some((key) => !allowedFields.has(key))) {
      settingError(`Activity setting ${id} contains an unsupported field.`);
    }
    if (!validSettingValue(normalized, normalized.default)) {
      settingError(`Activity setting ${id} default is outside its allowed values.`);
    }
    return normalized;
  });
}

export function isValidActivitySettingValue(setting, value) {
  return validSettingValue(setting, value);
}

export function normalizeActivitySettings(definitions = [], values = {}) {
  const settings = {};
  const source = isSettingObject(values) ? values : {};
  for (const setting of definitions) {
    settings[setting.id] = validSettingValue(setting, source[setting.id])
      ? source[setting.id]
      : setting.default;
  }
  return settings;
}

export function mergeActivitySetting(definitions, current, id, value) {
  const setting = definitions.find((definition) => definition.id === id);
  if (!setting) settingError(`Unknown Activity setting ${String(id)}.`);
  if (!validSettingValue(setting, value)) settingError(`Value for Activity setting ${id} is invalid.`);
  return { ...normalizeActivitySettings(definitions, current), [id]: value };
}

export function normalizeActivityPreferences(value = {}) {
  const normalized = { ...DEFAULT_ACTIVITY_PREFERENCES };
  if (!value || typeof value !== 'object' || Array.isArray(value)) return normalized;
  for (const key of BOOLEAN_PREFERENCES) {
    if (typeof value[key] === 'boolean') normalized[key] = value[key];
  }
  if (STATUS_DISPLAY_VALUES.has(value.statusDisplay)) normalized.statusDisplay = value.statusDisplay;
  return normalized;
}

/**
 * Presence option IDs an Activity's own settings may not reuse. ChudPresence shows these
 * options for every Activity, so a package setting with the same name only repeats one.
 */
export const RESERVED_ACTIVITY_SETTING_IDS = Object.freeze(Object.keys(DEFAULT_ACTIVITY_PREFERENCES));

/**
 * Presence options an Activity may leave out with `settingsUi.hiddenOptions`. Alternative
 * display is not one: it only appears for Activities that declare an alternative layout.
 */
export const HIDEABLE_PRESENCE_OPTIONS = Object.freeze(
  RESERVED_ACTIVITY_SETTING_IDS.filter((id) => id !== 'alternativeDisplay'));

// The shape a presence option ID takes, for one named by a later version.
const PRESENCE_OPTION_ID = /^[a-z][A-Za-z0-9]{0,63}$/;
const SETTINGS_UI_FIELDS = ['statusLabels', 'hiddenOptions', 'alternativeDisplay'];
const STATUS_LABEL_FIELDS = ['app', 'artist', 'track'];

/**
 * `settingsUi.hiddenOptions`: presence options an Activity never uses, each named once. A
 * lenient check also accepts IDs a later version added, which are kept and hide nothing here.
 */
export function isValidHiddenOptions(value, { lenient = false } = {}) {
  return Array.isArray(value) && value.length <= 32 && new Set(value).size === value.length &&
    value.every((id) => HIDEABLE_PRESENCE_OPTIONS.includes(id) ||
      (lenient && typeof id === 'string' && PRESENCE_OPTION_ID.test(id)));
}

/**
 * `settingsUi.alternativeDisplay`: an Activity that sends `alternativeDisplay` lines with its
 * reports declares it here, so its settings offer the switch. The label and description
 * say what this Activity's alternative layout shows. A lenient check ignores fields a later
 * version added.
 */
export function isValidAlternativeDisplayUi(value, { lenient = false } = {}) {
  if (!isSettingObject(value) ||
      (!lenient && Object.keys(value).some((key) => !['label', 'description'].includes(key)))) return false;
  const text = (entry, max) => entry === undefined ||
    (typeof entry === 'string' && entry.trim().length > 0 && entry.length <= max);
  return text(value.label, 80) && text(value.description, 120);
}

/**
 * What is wrong with an Activity's `settingsUi`, or '' when nothing is. It only changes how the
 * Activity's settings look, so a lenient check, which the running extension uses, ignores
 * fields, labels, and hidden option IDs a later version added instead of refusing them. Known
 * fields are checked either way.
 */
export function settingsUiProblem(ui, { lenient = false } = {}) {
  if (!isSettingObject(ui) || (!lenient && Object.keys(ui).some((key) => !SETTINGS_UI_FIELDS.includes(key)))) {
    return 'Activity settingsUi may contain only statusLabels, hiddenOptions, and alternativeDisplay.';
  }
  if (ui.hiddenOptions !== undefined && !isValidHiddenOptions(ui.hiddenOptions, { lenient })) {
    return `Activity settingsUi.hiddenOptions may list each of ${HIDEABLE_PRESENCE_OPTIONS.join(', ')} once.`;
  }
  if (ui.alternativeDisplay !== undefined && !isValidAlternativeDisplayUi(ui.alternativeDisplay, { lenient })) {
    return 'Activity settingsUi.alternativeDisplay may contain only a label up to 80 characters and a description up to 120.';
  }
  const labels = ui.statusLabels;
  if (labels !== undefined && (!isSettingObject(labels) || Object.entries(labels).some(([key, value]) =>
    STATUS_LABEL_FIELDS.includes(key)
      ? typeof value !== 'string' || !value.trim() || value.length > 80
      : !lenient))) {
    return 'Activity settingsUi.statusLabels must contain only app, artist, and track labels up to 80 characters.';
  }
  return '';
}

/**
 * Checked when a package is installed or updated. Packages already stored with such a
 * setting keep loading, so they keep working until an update replaces them.
 */
export function rejectReservedActivitySettings(definitions = []) {
  const reserved = (Array.isArray(definitions) ? definitions : [])
    .find((setting) => RESERVED_ACTIVITY_SETTING_IDS.includes(setting?.id));
  if (reserved) {
    settingError(`Activity setting ${reserved.id} repeats a presence option ChudPresence already shows for every Activity. Remove it from the package.`);
  }
}

/**
 * An update can drop a package setting that repeated a built-in on/off option, such as an
 * Activity's own showArtwork. Keep what it did: when its value (saved, or its default) was
 * off, the built-in option is turned off. Returns the preferences to store.
 */
export function adoptDroppedPresenceSettings(preferences, previousDefinitions = [], previousValues = {}, nextDefinitions = []) {
  const next = normalizeActivityPreferences(preferences);
  const before = Array.isArray(previousDefinitions) ? previousDefinitions : [];
  const after = Array.isArray(nextDefinitions) ? nextDefinitions : [];
  const values = normalizeActivitySettings(before, previousValues);
  for (const id of BOOLEAN_PREFERENCES) {
    const dropped = before.some((setting) => setting?.id === id && setting.type === 'boolean') &&
      !after.some((setting) => setting?.id === id);
    if (dropped && values[id] === false) next[id] = false;
  }
  return next;
}

export function mergeActivityPreferences(current, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    throw new TypeError('Activity preferences must be an object.');
  }
  const next = normalizeActivityPreferences(current);
  for (const [key, value] of Object.entries(patch)) {
    if (BOOLEAN_PREFERENCES.has(key)) {
      if (typeof value !== 'boolean') throw new TypeError(`${key} must be a boolean.`);
      next[key] = value;
      continue;
    }
    if (key === 'statusDisplay') {
      if (!STATUS_DISPLAY_VALUES.has(value)) {
        throw new TypeError('statusDisplay must be app, artist, or track.');
      }
      next.statusDisplay = value;
      continue;
    }
    throw new TypeError(`Unsupported Activity preference ${key}.`);
  }
  return next;
}
