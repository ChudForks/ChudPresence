import { DEFAULT_ACTIVITY_PREFERENCES, isValidActivitySettingValue } from './core/activity-settings.js';
import { renderActivitySites } from './activity-sites-ui.js';

// One settings panel per Activity, shared by the popup and the Activity Library.
// The popup and the Library each keep their own saving, feedback, and rollback;
// this module only draws the controls and reads them back.

const STATUS_FALLBACK_LABELS = Object.freeze({ app: 'Activity name', artist: 'Artist / creator', track: 'Media title' });

/**
 * The options ChudPresence applies to every Activity, described in the same shape as an
 * Activity's own `metadata.settings` so one renderer draws both. The worker enforces these
 * when it builds the presence; Activity code never reads them.
 */
export function builtInActivitySettings(activity) {
  const labels = activity?.settingsUi?.statusLabels || {};
  // Only Activities that write lines for an alternative layout offer the switch, and each
  // one says what its layout shows.
  const alternative = activity?.settingsUi?.alternativeDisplay;
  return withLegacyNotes(activity, [
    { id: 'showPaused', type: 'boolean', label: 'Show while paused', accessibleLabel: 'Show while paused',
      description: 'Keep activity visible when playback stops', default: DEFAULT_ACTIVITY_PREFERENCES.showPaused },
    { id: 'statusDisplay', type: 'select', label: 'Status display', accessibleLabel: 'Status display',
      description: 'Text shown in Discord’s member list', default: DEFAULT_ACTIVITY_PREFERENCES.statusDisplay,
      options: Object.entries(STATUS_FALLBACK_LABELS).map(([value, fallback]) => ({ value, label: labels[value] || fallback })) },
    ...(alternative && typeof alternative === 'object' ? [{
      id: 'alternativeDisplay', type: 'boolean', label: alternative.label?.trim() || 'Alternative display',
      accessibleLabel: alternative.label?.trim() || 'Alternative display',
      description: alternative.description?.trim() || 'Use this Activity’s alternative layout',
      default: DEFAULT_ACTIVITY_PREFERENCES.alternativeDisplay,
    }] : []),
    { id: 'showArtwork', type: 'boolean', label: 'Artwork', accessibleLabel: 'Show artwork',
      description: 'Cover art or thumbnail; off shows the logo', default: DEFAULT_ACTIVITY_PREFERENCES.showArtwork },
    { id: 'showTimestamps', type: 'boolean', label: 'Playback progress', accessibleLabel: 'Show playback progress',
      description: 'Elapsed/remaining; off shows app time', default: DEFAULT_ACTIVITY_PREFERENCES.showTimestamps },
    { id: 'showButtons', type: 'boolean', label: 'Action buttons', accessibleLabel: 'Show action buttons',
      description: 'Add watch, play, or channel buttons', default: DEFAULT_ACTIVITY_PREFERENCES.showButtons },
  ]);
}

/**
 * An Activity written before ChudPresence 2.2.0 can have its own switch for one of these
 * options, such as Show artwork. The worker folds it into the option, so the panel draws the
 * option alone and says it sets the Activity's switch too.
 */
function legacySettingIds(activity) {
  return new Set((Array.isArray(activity?.legacySettings) ? activity.legacySettings : [])
    .map((setting) => setting?.id).filter((id) => typeof id === 'string'));
}

function withLegacyNotes(activity, options) {
  const legacy = Array.isArray(activity?.legacySettings) ? activity.legacySettings : [];
  if (!legacy.length) return options;
  return options.map((option) => {
    const setting = legacy.find((entry) => entry?.id === option.id);
    if (!setting || typeof setting.label !== 'string' || !setting.label.trim()) return option;
    const owner = typeof activity.name === 'string' && activity.name.trim() ? `${activity.name.trim()}’s` : 'this Activity’s';
    return { ...option, description: `${option.description}. Also sets ${owner} own ${setting.label.trim()} switch` };
  });
}

function definitionsFor(activity, kind) {
  if (kind === 'preference') return builtInActivitySettings(activity);
  return Array.isArray(activity?.settings) ? activity.settings : [];
}

/** The saved value of one option, or its default when nothing valid is saved. */
export function activityOptionValue(activity, { kind, id }) {
  const definition = definitionsFor(activity, kind).find((setting) => setting.id === id);
  if (!definition) return undefined;
  const stored = kind === 'preference' ? activity?.preferences?.[id] : activity?.settingValues?.[id];
  return isValidActivitySettingValue(definition, stored) ? stored : definition.default;
}

/** `preference:showPaused` or `setting:displayOrder`, for an option or a control. */
export function activityOptionKey(option) {
  if (!option) return null;
  if (option.kind && option.id) return `${option.kind}:${option.id}`;
  const { activityPreference, activitySetting } = option.dataset || {};
  return activityPreference ? `preference:${activityPreference}` : activitySetting ? `setting:${activitySetting}` : null;
}

/** What a panel control asks to save: its Activity, kind, option ID, and typed value. */
export function readActivityOption(control) {
  const { activityId, activityPreference, activitySetting, settingType } = control?.dataset || {};
  const id = activityPreference || activitySetting;
  if (!activityId || !id) return null;
  const value = settingType === 'boolean' ? control.checked === true
    : settingType === 'number' || settingType === 'range' ? Number(control.value)
      : control.value;
  return { activityId, kind: activityPreference ? 'preference' : 'setting', id, value };
}

/** The worker message that saves an option read from a panel control. */
export function activityOptionMessage({ activityId, kind, id, value }) {
  return kind === 'preference'
    ? { type: 'ACTIVITY_SET_PREFERENCES', id: activityId, preferences: { [id]: value } }
    : { type: 'ACTIVITY_SET_SETTING', id: activityId, settingId: id, value };
}

/** Put a value back into a panel control, including a range's visible number. */
export function writeActivityOption(control, value) {
  if (!control || value === undefined) return;
  if (control.dataset.settingType === 'boolean') control.checked = value === true;
  else control.value = String(value);
  const output = control.closest?.('.activity-setting')?.querySelector?.('output');
  if (output) { output.value = control.value; output.textContent = control.value; }
}

function settingRow(document, activity, kind, definition) {
  const create = (tag, className = '', text) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const row = create('label', 'activity-setting');
  row.dataset.settingType = definition.type;
  const copy = create('span', 'activity-setting-copy');
  copy.append(create('strong', '', definition.label));
  if (definition.description) copy.append(create('small', '', definition.description));
  row.append(copy);

  let control;
  if (definition.type === 'boolean') {
    control = create('input');
    control.type = 'checkbox';
  } else if (definition.type === 'select') {
    control = create('select');
    for (const option of definition.options || []) {
      const choice = create('option', '', option.label);
      choice.value = option.value;
      control.append(choice);
    }
  } else {
    control = create('input');
    if (definition.type === 'number' || definition.type === 'range') {
      control.type = definition.type;
      control.min = String(definition.min);
      control.max = String(definition.max);
      if (definition.step !== undefined) control.step = String(definition.step);
    } else {
      control.type = 'text';
      control.maxLength = definition.maxLength ?? 256;
    }
  }
  control.dataset.activityId = activity.id;
  control.dataset.settingType = definition.type;
  if (kind === 'preference') control.dataset.activityPreference = definition.id;
  else control.dataset.activitySetting = definition.id;
  control.setAttribute('aria-label', definition.accessibleLabel || definition.label);
  const value = activityOptionValue(activity, { kind, id: definition.id });
  if (definition.type === 'range') {
    const output = create('output', 'setting-output', String(value));
    control.addEventListener('input', () => { output.value = control.value; output.textContent = control.value; });
    row.append(output);
  }
  row.append(control);
  writeActivityOption(control, value);
  return { row, control };
}

function settingGroup(document, activity, kind, title, definitions, onChange) {
  const group = document.createElement('fieldset');
  group.className = `activity-settings activity-settings-${kind === 'preference' ? 'presence' : 'activity'}`;
  const legend = document.createElement('legend');
  legend.textContent = title;
  group.append(legend);
  for (const definition of definitions) {
    const { row, control } = settingRow(document, activity, kind, definition);
    if (onChange) control.addEventListener('change', () => onChange(control, readActivityOption(control)));
    group.append(row);
  }
  return group;
}

/**
 * Draw every setting for one Activity: its servers (when it uses them), the options
 * ChudPresence applies to all Activities, then the Activity's own settings.
 *
 * Settings stay editable while the Activity is turned off, so privacy choices can be
 * made before it first runs. Pass `onChange(control, option)` to handle saves on each
 * control; pages that already listen for `change` on an ancestor can omit it.
 * `sites` holds the page-specific arguments for the servers section.
 */
export function renderActivityOptions({ document, activity, sites = null, onChange = null }) {
  const panel = document.createElement('div');
  panel.className = 'activity-options';
  panel.dataset.activityId = activity.id;
  if (sites) {
    const servers = renderActivitySites({ document, activity, ...sites });
    if (servers) panel.append(servers);
  }
  // An Activity can leave out presence options it never uses, such as Show while paused
  // for one that never pauses. Their saved values stay as they are.
  // An option that stands in for a legacy Activity's own switch is always shown.
  const legacy = legacySettingIds(activity);
  const hidden = new Set((Array.isArray(activity.settingsUi?.hiddenOptions) ? activity.settingsUi.hiddenOptions : [])
    .filter((id) => !legacy.has(id)));
  const presence = builtInActivitySettings(activity).filter((setting) => !hidden.has(setting.id));
  if (presence.length) panel.append(settingGroup(document, activity, 'preference', 'Discord presence', presence, onChange));
  if (Array.isArray(activity.settings) && activity.settings.length) {
    panel.append(settingGroup(document, activity, 'setting', `${activity.name} options`, activity.settings, onChange));
  }
  const status = document.createElement('p');
  status.className = 'setting-status';
  status.setAttribute('role', 'status');
  panel.append(status);
  return panel;
}
