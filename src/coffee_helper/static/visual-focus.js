const STORAGE_KEY = 'new_coffee.stage_visual_focus.v1';

export function normalizedVisualFocus(value) {
  if (!Array.isArray(value) || value.length !== 4 || !value.every(Number.isFinite)) return null;
  const [x, y, width, height] = value;
  if (x < 0 || y < 0 || width < .05 || height < .05 ||
      x + width > 1.000001 || y + height > 1.000001) return null;
  return [x, y, width, height];
}

function browserStorage(storage) {
  if (storage) return storage;
  try { return globalThis.localStorage; }
  catch (_) { return null; }
}

export function loadStageVisualFocus(storage = null) {
  try {
    const store = browserStorage(storage);
    if (!store) return null;
    return normalizedVisualFocus(JSON.parse(store.getItem(STORAGE_KEY)));
  } catch (_) { return null; }
}

export function saveStageVisualFocus(value, storage = null) {
  const focus = normalizedVisualFocus(value);
  try {
    const store = browserStorage(storage);
    if (!store) return focus;
    if (focus) store.setItem(STORAGE_KEY, JSON.stringify(focus));
    else store.removeItem(STORAGE_KEY);
  } catch (_) { /* A blocked localStorage must not stop a live session. */ }
  return focus;
}

export function restoreStageVisualFocus(target, storage = null) {
  const focus = loadStageVisualFocus(storage);
  if (focus) target?.setVideoRoi?.(focus);
  return focus;
}

export {STORAGE_KEY as STAGE_VISUAL_FOCUS_KEY};
