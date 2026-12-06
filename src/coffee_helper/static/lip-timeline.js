/** Sample-clock viseme buffer. Playback acks select the latest unreleased ARKit frame. */
const CHANNELS = 52;

function finiteNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function frameFrom(values) {
  if (!values || values.length !== CHANNELS) return null;
  const frame = new Float32Array(CHANNELS);
  for (let index = 0; index < CHANNELS; index += 1) {
    const sample = finiteNumber(values[index]);
    if (sample == null) return null;
    frame[index] = sample;
  }
  return frame;
}

function framesFrom(event) {
  const offsets = Array.isArray(event.sample_offsets)
    ? event.sample_offsets
    : finiteNumber(event.sample_offset) != null ? [event.sample_offset] : null;
  const raw = event.blendshapes;
  if (!offsets || !offsets.length || raw == null) return null;
  const frames = [];
  const rows = Array.isArray(raw) && raw.length === offsets.length && raw.every(row => row && row.length === CHANNELS);
  if (rows) {
    for (let index = 0; index < offsets.length; index += 1) {
      const offset = finiteNumber(offsets[index]);
      const values = frameFrom(raw[index]);
      if (offset == null || !values) return null;
      frames.push({ offset, values });
    }
  } else if (offsets.length === 1 && raw.length === CHANNELS) {
    const offset = finiteNumber(offsets[0]);
    const values = frameFrom(raw);
    if (offset == null || !values) return null;
    frames.push({ offset, values });
  } else if ((Array.isArray(raw) || ArrayBuffer.isView(raw)) && raw.length === offsets.length * CHANNELS) {
    for (let index = 0; index < offsets.length; index += 1) {
      const offset = finiteNumber(offsets[index]);
      const values = frameFrom(raw.slice(index * CHANNELS, (index + 1) * CHANNELS));
      if (offset == null || !values) return null;
      frames.push({ offset, values });
    }
  } else return null;
  for (let index = 1; index < frames.length; index += 1) {
    if (frames[index].offset < frames[index - 1].offset) return null;
  }
  return frames;
}

export class LipTimeline {
  constructor({ maxUnits = 64, maxFrames = 1500 } = {}) {
    this.maxUnits = Math.max(1, Number(maxUnits) || 1);
    this.maxFrames = Math.max(1, Number(maxFrames) || 1);
    this.units = new Map();
    this.order = [];
  }

  observe(event) {
    if (!event || typeof event !== 'object') return;
    try {
      this.ingest(event);
    } catch {
      // A bad viseme packet must not tear down the live page.
    }
  }

  ingest(event) {
    if (event.type === 'playback.clear') {
      const listed = Array.isArray(event.response_ids) ? event.response_ids.filter(Boolean) : null;
      const single = event.response_id ? [event.response_id] : null;
      const ids = listed?.length ? listed : single;
      if (!ids) this.clear();
      else {
        for (const [utteranceId, unit] of [...this.units]) {
          if (ids.includes(unit.responseId)) this.deleteUnit(utteranceId);
        }
      }
      return;
    }
    if (event.type === 'response.lip.failed' || event.type === 'playback.completed') {
      if (event.utterance_id) this.deleteUnit(event.utterance_id);
      return;
    }
    if (event.type !== 'response.lip.delta') return;
    if (!event.utterance_id || event.layout !== 'mouth-native52') return;
    const frames = framesFrom(event);
    if (!frames) return;
    const unit = this.ensureUnit(event.utterance_id, event.response_id);
    for (const frame of frames) {
      const last = unit.frames.at(-1);
      if (last && frame.offset < last.offset) continue;
      if (last && frame.offset === last.offset) unit.frames[unit.frames.length - 1] = frame;
      else unit.frames.push(frame);
    }
    this.prunePlayed(unit);
    while (unit.frames.length > this.maxFrames) unit.frames.shift();
  }

  ensureUnit(utteranceId, responseId) {
    const existing = this.units.get(utteranceId);
    if (existing) {
      if (responseId) existing.responseId = responseId;
      return existing;
    }
    while (this.units.size >= this.maxUnits && this.order.length) {
      const oldest = this.order.shift();
      this.units.delete(oldest);
    }
    const unit = { responseId: responseId ?? null, frames: [], played: null };
    this.units.set(utteranceId, unit);
    this.order.push(utteranceId);
    return unit;
  }

  deleteUnit(utteranceId) {
    if (!this.units.delete(utteranceId)) return;
    const index = this.order.indexOf(utteranceId);
    if (index >= 0) this.order.splice(index, 1);
  }

  prunePlayed(unit) {
    if (!Number.isFinite(unit.played)) return;
    let hold = -1;
    for (let index = 0; index < unit.frames.length; index += 1) {
      if (unit.frames[index].offset <= unit.played) hold = index;
      else break;
    }
    if (hold > 0) unit.frames.splice(0, hold);
  }

  sample(utteranceId, playedSamples) {
    const unit = this.units.get(utteranceId);
    if (!unit || !Number.isFinite(playedSamples)) return null;
    let hold = -1;
    for (let index = 0; index < unit.frames.length; index += 1) {
      if (unit.frames[index].offset <= playedSamples) hold = index;
      else break;
    }
    if (hold < 0) return null;
    if (hold > 0) unit.frames.splice(0, hold);
    unit.played = playedSamples;
    return unit.frames[0].values.slice();
  }

  clear() {
    this.units.clear();
    this.order = [];
  }
}
