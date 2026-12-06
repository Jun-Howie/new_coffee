/* Dedicated single-thread codec worker. libav.js LGPL-2.1-or-later; see LICENSES. */
let av, handle, kind, config;
const signed64 = (lo = 0, hi = 0) => (hi | 0) * 4294967296 + (lo >>> 0);
self.onmessage = async ({ data: m }) => {
  try {
    let result;
    if (m.op === 'init') {
      config = m.config;
      kind = m.kind;
      const mod = await import('./libav-6.10.9.0-xiaoke.mjs');
      av = await mod.default.LibAV({
        noworker: true,
        base: new URL('.', self.location.href).href,
      });
      if (kind === 'encoder') {
        handle = await av.ff_init_encoder(
          config.codec === 'opus'
            ? 'libopus'
            : config.codec === 'mp3'
              ? 'libmp3lame'
              : 'aac',
          {
            ctx: {
              sample_rate: config.sampleRate,
              channel_layout: config.channels === 1 ? 4 : 3,
              channels: config.channels,
              sample_fmt:
                config.codec === 'opus'
                  ? av.AV_SAMPLE_FMT_FLT
                  : av.AV_SAMPLE_FMT_FLTP,
              bit_rate: config.bitrateBps,
              time_base_num: 1,
              time_base_den: config.sampleRate,
            },
            time_base: [1, config.sampleRate],
            options:
              config.codec === 'opus'
                ? { frame_duration: '20', application: 'voip' }
                : config.codec === 'mp3'
                  ? { reservoir: '0' }
                  : {},
          },
        );
        result = { frameSize: handle[4] };
      } else {
        handle = await av.ff_init_decoder(
          config.codec === 'opus'
            ? 'libopus'
            : config.codec === 'mp3'
              ? 'mp3'
              : 'aac',
          {
            codecpar: {
              sample_rate: config.sampleRate,
              channels: config.channels,
              channel_layout: config.channels === 1 ? 4 : 3,
            },
            time_base: [1, config.sampleRate],
          },
        );
        result = {};
      }
    } else if (m.op === 'process' || m.op === 'finish') {
      const fin = m.op === 'finish';
      if (kind === 'encoder') {
        const frames = fin
          ? []
          : [
              {
                data: config.codec === 'opus' ? m.pcm : [m.pcm],
                sample_rate: config.sampleRate,
                channel_layout: config.channels === 1 ? 4 : 3,
                channels: config.channels,
                format:
                  config.codec === 'opus'
                    ? av.AV_SAMPLE_FMT_FLT
                    : av.AV_SAMPLE_FMT_FLTP,
                pts: m.sample >>> 0,
                ptshi: Math.floor(m.sample / 4294967296),
              },
            ];
        const packets = await av.ff_encode_multi(
          handle[1],
          handle[2],
          handle[3],
          frames,
          fin,
        );
        result = packets.map((p) => ({
          bytes: p.data.slice(),
          sample: signed64(p.pts, p.ptshi),
          duration: p.duration,
        }));
      } else {
        const packets = fin
          ? []
          : [
              {
                data: m.bytes,
                pts: m.sample >>> 0,
                ptshi: Math.floor(m.sample / 4294967296),
                dts: m.sample >>> 0,
                dtshi: Math.floor(m.sample / 4294967296),
                time_base_num: 1,
                time_base_den: config.sampleRate,
              },
            ];
        const frames = await av.ff_decode_multi(
          handle[1],
          handle[2],
          handle[3],
          packets,
          fin,
        );
        result = frames.map((f) => {
          const raw = Array.isArray(f.data) ? f.data : [f.data];
          const convert = (x) =>
            x instanceof Float32Array
              ? x
              : Float32Array.from(
                  x,
                  (v) =>
                    v /
                    (x instanceof Int16Array
                      ? 32768
                      : x instanceof Int32Array
                        ? 2147483648
                        : 128),
                );
          let planes;
          if (Array.isArray(f.data)) planes = raw.map(convert);
          else {
            const values = convert(f.data);
            planes = Array.from({ length: f.channels }, (_, ch) =>
              Float32Array.from(
                { length: f.nb_samples },
                (_, i) => values[i * f.channels + ch],
              ),
            );
          }
          return {
            planes: planes.map((plane) => plane.slice()),
            sampleRate: f.sample_rate,
            timestampUs:
              (signed64(f.pts, f.ptshi) * 1000000) / config.sampleRate,
          };
        });
      }
    } else if (m.op === 'close') {
      if (handle)
        await (kind === 'encoder'
          ? av.ff_free_encoder(handle[1], handle[2], handle[3])
          : av.ff_free_decoder(handle[1], handle[2], handle[3]));
      av?.terminate();
    }
    const transfer = [];
    for (const item of Array.isArray(result) ? result : []) {
      if (item.bytes) transfer.push(item.bytes.buffer);
      for (const plane of item.planes ?? []) transfer.push(plane.buffer);
    }
    self.postMessage({ id: m.id, result }, transfer);
  } catch (e) {
    self.postMessage({ id: m.id, error: String(e?.stack || e) });
  }
};
