/*! Bearista-pinned digital-human-web-sdk 0.2.3-rt261021.0; bundled with @msgpack/msgpack 3.1.3.
Copyright 2019 The MessagePack Community.

Permission to use, copy, modify, and/or distribute this software for any purpose with or without fee is hereby granted, provided that the above copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.

*/

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/utils/utf8.mjs
var sharedTextEncoder = new TextEncoder();
var CHUNK_SIZE = 4096;
function utf8DecodeJs(bytes, inputOffset, byteLength) {
  let offset = inputOffset;
  const end = offset + byteLength;
  const units = [];
  let result = "";
  while (offset < end) {
    const byte1 = bytes[offset++];
    if ((byte1 & 128) === 0) {
      units.push(byte1);
    } else if ((byte1 & 224) === 192) {
      const byte2 = bytes[offset++] & 63;
      units.push((byte1 & 31) << 6 | byte2);
    } else if ((byte1 & 240) === 224) {
      const byte2 = bytes[offset++] & 63;
      const byte3 = bytes[offset++] & 63;
      units.push((byte1 & 31) << 12 | byte2 << 6 | byte3);
    } else if ((byte1 & 248) === 240) {
      const byte2 = bytes[offset++] & 63;
      const byte3 = bytes[offset++] & 63;
      const byte4 = bytes[offset++] & 63;
      let unit = (byte1 & 7) << 18 | byte2 << 12 | byte3 << 6 | byte4;
      if (unit > 65535) {
        unit -= 65536;
        units.push(unit >>> 10 & 1023 | 55296);
        unit = 56320 | unit & 1023;
      }
      units.push(unit);
    } else {
      units.push(byte1);
    }
    if (units.length >= CHUNK_SIZE) {
      result += String.fromCharCode(...units);
      units.length = 0;
    }
  }
  if (units.length > 0) {
    result += String.fromCharCode(...units);
  }
  return result;
}
var sharedTextDecoder = new TextDecoder();
var TEXT_DECODER_THRESHOLD = 200;
function utf8DecodeTD(bytes, inputOffset, byteLength) {
  const stringBytes = bytes.subarray(inputOffset, inputOffset + byteLength);
  return sharedTextDecoder.decode(stringBytes);
}
function utf8Decode(bytes, inputOffset, byteLength) {
  if (byteLength > TEXT_DECODER_THRESHOLD) {
    return utf8DecodeTD(bytes, inputOffset, byteLength);
  } else {
    return utf8DecodeJs(bytes, inputOffset, byteLength);
  }
}

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/ExtData.mjs
var ExtData = class {
  type;
  data;
  constructor(type, data) {
    this.type = type;
    this.data = data;
  }
};

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/DecodeError.mjs
var DecodeError = class _DecodeError extends Error {
  constructor(message) {
    super(message);
    const proto = Object.create(_DecodeError.prototype);
    Object.setPrototypeOf(this, proto);
    Object.defineProperty(this, "name", {
      configurable: true,
      enumerable: false,
      value: _DecodeError.name
    });
  }
};

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/utils/int.mjs
var UINT32_MAX = 4294967295;
function setInt64(view, offset, value) {
  const high = Math.floor(value / 4294967296);
  const low = value;
  view.setUint32(offset, high);
  view.setUint32(offset + 4, low);
}
function getInt64(view, offset) {
  const high = view.getInt32(offset);
  const low = view.getUint32(offset + 4);
  return high * 4294967296 + low;
}
function getUint64(view, offset) {
  const high = view.getUint32(offset);
  const low = view.getUint32(offset + 4);
  return high * 4294967296 + low;
}

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/timestamp.mjs
var EXT_TIMESTAMP = -1;
var TIMESTAMP32_MAX_SEC = 4294967296 - 1;
var TIMESTAMP64_MAX_SEC = 17179869184 - 1;
function encodeTimeSpecToTimestamp({ sec, nsec }) {
  if (sec >= 0 && nsec >= 0 && sec <= TIMESTAMP64_MAX_SEC) {
    if (nsec === 0 && sec <= TIMESTAMP32_MAX_SEC) {
      const rv = new Uint8Array(4);
      const view = new DataView(rv.buffer);
      view.setUint32(0, sec);
      return rv;
    } else {
      const secHigh = sec / 4294967296;
      const secLow = sec & 4294967295;
      const rv = new Uint8Array(8);
      const view = new DataView(rv.buffer);
      view.setUint32(0, nsec << 2 | secHigh & 3);
      view.setUint32(4, secLow);
      return rv;
    }
  } else {
    const rv = new Uint8Array(12);
    const view = new DataView(rv.buffer);
    view.setUint32(0, nsec);
    setInt64(view, 4, sec);
    return rv;
  }
}
function encodeDateToTimeSpec(date) {
  const msec = date.getTime();
  const sec = Math.floor(msec / 1e3);
  const nsec = (msec - sec * 1e3) * 1e6;
  const nsecInSec = Math.floor(nsec / 1e9);
  return {
    sec: sec + nsecInSec,
    nsec: nsec - nsecInSec * 1e9
  };
}
function encodeTimestampExtension(object) {
  if (object instanceof Date) {
    const timeSpec = encodeDateToTimeSpec(object);
    return encodeTimeSpecToTimestamp(timeSpec);
  } else {
    return null;
  }
}
function decodeTimestampToTimeSpec(data) {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  switch (data.byteLength) {
    case 4: {
      const sec = view.getUint32(0);
      const nsec = 0;
      return { sec, nsec };
    }
    case 8: {
      const nsec30AndSecHigh2 = view.getUint32(0);
      const secLow32 = view.getUint32(4);
      const sec = (nsec30AndSecHigh2 & 3) * 4294967296 + secLow32;
      const nsec = nsec30AndSecHigh2 >>> 2;
      return { sec, nsec };
    }
    case 12: {
      const sec = getInt64(view, 4);
      const nsec = view.getUint32(0);
      return { sec, nsec };
    }
    default:
      throw new DecodeError(`Unrecognized data size for timestamp (expected 4, 8, or 12): ${data.length}`);
  }
}
function decodeTimestampExtension(data) {
  const timeSpec = decodeTimestampToTimeSpec(data);
  return new Date(timeSpec.sec * 1e3 + timeSpec.nsec / 1e6);
}
var timestampExtension = {
  type: EXT_TIMESTAMP,
  encode: encodeTimestampExtension,
  decode: decodeTimestampExtension
};

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/ExtensionCodec.mjs
var ExtensionCodec = class _ExtensionCodec {
  static defaultCodec = new _ExtensionCodec();
  // ensures ExtensionCodecType<X> matches ExtensionCodec<X>
  // this will make type errors a lot more clear
  // eslint-disable-next-line @typescript-eslint/naming-convention
  __brand;
  // built-in extensions
  builtInEncoders = [];
  builtInDecoders = [];
  // custom extensions
  encoders = [];
  decoders = [];
  constructor() {
    this.register(timestampExtension);
  }
  register({ type, encode, decode: decode2 }) {
    if (type >= 0) {
      this.encoders[type] = encode;
      this.decoders[type] = decode2;
    } else {
      const index = -1 - type;
      this.builtInEncoders[index] = encode;
      this.builtInDecoders[index] = decode2;
    }
  }
  tryToEncode(object, context) {
    for (let i2 = 0; i2 < this.builtInEncoders.length; i2++) {
      const encodeExt = this.builtInEncoders[i2];
      if (encodeExt != null) {
        const data = encodeExt(object, context);
        if (data != null) {
          const type = -1 - i2;
          return new ExtData(type, data);
        }
      }
    }
    for (let i2 = 0; i2 < this.encoders.length; i2++) {
      const encodeExt = this.encoders[i2];
      if (encodeExt != null) {
        const data = encodeExt(object, context);
        if (data != null) {
          const type = i2;
          return new ExtData(type, data);
        }
      }
    }
    if (object instanceof ExtData) {
      return object;
    }
    return null;
  }
  decode(data, type, context) {
    const decodeExt = type < 0 ? this.builtInDecoders[-1 - type] : this.decoders[type];
    if (decodeExt) {
      return decodeExt(data, type, context);
    } else {
      return new ExtData(type, data);
    }
  }
};

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/utils/typedArrays.mjs
function isArrayBufferLike(buffer) {
  return buffer instanceof ArrayBuffer || typeof SharedArrayBuffer !== "undefined" && buffer instanceof SharedArrayBuffer;
}
function ensureUint8Array(buffer) {
  if (buffer instanceof Uint8Array) {
    return buffer;
  } else if (ArrayBuffer.isView(buffer)) {
    return new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
  } else if (isArrayBufferLike(buffer)) {
    return new Uint8Array(buffer);
  } else {
    return Uint8Array.from(buffer);
  }
}

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/utils/prettyByte.mjs
function prettyByte(byte) {
  return `${byte < 0 ? "-" : ""}0x${Math.abs(byte).toString(16).padStart(2, "0")}`;
}

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/CachedKeyDecoder.mjs
var DEFAULT_MAX_KEY_LENGTH = 16;
var DEFAULT_MAX_LENGTH_PER_KEY = 16;
var CachedKeyDecoder = class {
  hit = 0;
  miss = 0;
  caches;
  maxKeyLength;
  maxLengthPerKey;
  constructor(maxKeyLength = DEFAULT_MAX_KEY_LENGTH, maxLengthPerKey = DEFAULT_MAX_LENGTH_PER_KEY) {
    this.maxKeyLength = maxKeyLength;
    this.maxLengthPerKey = maxLengthPerKey;
    this.caches = [];
    for (let i2 = 0; i2 < this.maxKeyLength; i2++) {
      this.caches.push([]);
    }
  }
  canBeCached(byteLength) {
    return byteLength > 0 && byteLength <= this.maxKeyLength;
  }
  find(bytes, inputOffset, byteLength) {
    const records = this.caches[byteLength - 1];
    FIND_CHUNK: for (const record of records) {
      const recordBytes = record.bytes;
      for (let j2 = 0; j2 < byteLength; j2++) {
        if (recordBytes[j2] !== bytes[inputOffset + j2]) {
          continue FIND_CHUNK;
        }
      }
      return record.str;
    }
    return null;
  }
  store(bytes, value) {
    const records = this.caches[bytes.length - 1];
    const record = { bytes, str: value };
    if (records.length >= this.maxLengthPerKey) {
      records[Math.random() * records.length | 0] = record;
    } else {
      records.push(record);
    }
  }
  decode(bytes, inputOffset, byteLength) {
    const cachedValue = this.find(bytes, inputOffset, byteLength);
    if (cachedValue != null) {
      this.hit++;
      return cachedValue;
    }
    this.miss++;
    const str = utf8DecodeJs(bytes, inputOffset, byteLength);
    const slicedCopyOfBytes = Uint8Array.prototype.slice.call(bytes, inputOffset, inputOffset + byteLength);
    this.store(slicedCopyOfBytes, str);
    return str;
  }
};

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/Decoder.mjs
var STATE_ARRAY = "array";
var STATE_MAP_KEY = "map_key";
var STATE_MAP_VALUE = "map_value";
var mapKeyConverter = (key) => {
  if (typeof key === "string" || typeof key === "number") {
    return key;
  }
  throw new DecodeError("The type of key must be string or number but " + typeof key);
};
var StackPool = class {
  stack = [];
  stackHeadPosition = -1;
  get length() {
    return this.stackHeadPosition + 1;
  }
  top() {
    return this.stack[this.stackHeadPosition];
  }
  pushArrayState(size) {
    const state = this.getUninitializedStateFromPool();
    state.type = STATE_ARRAY;
    state.position = 0;
    state.size = size;
    state.array = new Array(size);
  }
  pushMapState(size) {
    const state = this.getUninitializedStateFromPool();
    state.type = STATE_MAP_KEY;
    state.readCount = 0;
    state.size = size;
    state.map = {};
  }
  getUninitializedStateFromPool() {
    this.stackHeadPosition++;
    if (this.stackHeadPosition === this.stack.length) {
      const partialState = {
        type: void 0,
        size: 0,
        array: void 0,
        position: 0,
        readCount: 0,
        map: void 0,
        key: null
      };
      this.stack.push(partialState);
    }
    return this.stack[this.stackHeadPosition];
  }
  release(state) {
    const topStackState = this.stack[this.stackHeadPosition];
    if (topStackState !== state) {
      throw new Error("Invalid stack state. Released state is not on top of the stack.");
    }
    if (state.type === STATE_ARRAY) {
      const partialState = state;
      partialState.size = 0;
      partialState.array = void 0;
      partialState.position = 0;
      partialState.type = void 0;
    }
    if (state.type === STATE_MAP_KEY || state.type === STATE_MAP_VALUE) {
      const partialState = state;
      partialState.size = 0;
      partialState.map = void 0;
      partialState.readCount = 0;
      partialState.type = void 0;
    }
    this.stackHeadPosition--;
  }
  reset() {
    this.stack.length = 0;
    this.stackHeadPosition = -1;
  }
};
var HEAD_BYTE_REQUIRED = -1;
var EMPTY_VIEW = new DataView(new ArrayBuffer(0));
var EMPTY_BYTES = new Uint8Array(EMPTY_VIEW.buffer);
try {
  EMPTY_VIEW.getInt8(0);
} catch (e) {
  if (!(e instanceof RangeError)) {
    throw new Error("This module is not supported in the current JavaScript engine because DataView does not throw RangeError on out-of-bounds access");
  }
}
var MORE_DATA = new RangeError("Insufficient data");
var sharedCachedKeyDecoder = new CachedKeyDecoder();
var Decoder = class _Decoder {
  extensionCodec;
  context;
  useBigInt64;
  rawStrings;
  maxStrLength;
  maxBinLength;
  maxArrayLength;
  maxMapLength;
  maxExtLength;
  keyDecoder;
  mapKeyConverter;
  totalPos = 0;
  pos = 0;
  view = EMPTY_VIEW;
  bytes = EMPTY_BYTES;
  headByte = HEAD_BYTE_REQUIRED;
  stack = new StackPool();
  entered = false;
  constructor(options) {
    this.extensionCodec = options?.extensionCodec ?? ExtensionCodec.defaultCodec;
    this.context = options?.context;
    this.useBigInt64 = options?.useBigInt64 ?? false;
    this.rawStrings = options?.rawStrings ?? false;
    this.maxStrLength = options?.maxStrLength ?? UINT32_MAX;
    this.maxBinLength = options?.maxBinLength ?? UINT32_MAX;
    this.maxArrayLength = options?.maxArrayLength ?? UINT32_MAX;
    this.maxMapLength = options?.maxMapLength ?? UINT32_MAX;
    this.maxExtLength = options?.maxExtLength ?? UINT32_MAX;
    this.keyDecoder = options?.keyDecoder !== void 0 ? options.keyDecoder : sharedCachedKeyDecoder;
    this.mapKeyConverter = options?.mapKeyConverter ?? mapKeyConverter;
  }
  clone() {
    return new _Decoder({
      extensionCodec: this.extensionCodec,
      context: this.context,
      useBigInt64: this.useBigInt64,
      rawStrings: this.rawStrings,
      maxStrLength: this.maxStrLength,
      maxBinLength: this.maxBinLength,
      maxArrayLength: this.maxArrayLength,
      maxMapLength: this.maxMapLength,
      maxExtLength: this.maxExtLength,
      keyDecoder: this.keyDecoder
    });
  }
  reinitializeState() {
    this.totalPos = 0;
    this.headByte = HEAD_BYTE_REQUIRED;
    this.stack.reset();
  }
  setBuffer(buffer) {
    const bytes = ensureUint8Array(buffer);
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.pos = 0;
  }
  appendBuffer(buffer) {
    if (this.headByte === HEAD_BYTE_REQUIRED && !this.hasRemaining(1)) {
      this.setBuffer(buffer);
    } else {
      const remainingData = this.bytes.subarray(this.pos);
      const newData = ensureUint8Array(buffer);
      const newBuffer = new Uint8Array(remainingData.length + newData.length);
      newBuffer.set(remainingData);
      newBuffer.set(newData, remainingData.length);
      this.setBuffer(newBuffer);
    }
  }
  hasRemaining(size) {
    return this.view.byteLength - this.pos >= size;
  }
  createExtraByteError(posToShow) {
    const { view, pos } = this;
    return new RangeError(`Extra ${view.byteLength - pos} of ${view.byteLength} byte(s) found at buffer[${posToShow}]`);
  }
  /**
   * @throws {@link DecodeError}
   * @throws {@link RangeError}
   */
  decode(buffer) {
    if (this.entered) {
      const instance = this.clone();
      return instance.decode(buffer);
    }
    try {
      this.entered = true;
      this.reinitializeState();
      this.setBuffer(buffer);
      const object = this.doDecodeSync();
      if (this.hasRemaining(1)) {
        throw this.createExtraByteError(this.pos);
      }
      return object;
    } finally {
      this.entered = false;
    }
  }
  *decodeMulti(buffer) {
    if (this.entered) {
      const instance = this.clone();
      yield* instance.decodeMulti(buffer);
      return;
    }
    try {
      this.entered = true;
      this.reinitializeState();
      this.setBuffer(buffer);
      while (this.hasRemaining(1)) {
        yield this.doDecodeSync();
      }
    } finally {
      this.entered = false;
    }
  }
  async decodeAsync(stream) {
    if (this.entered) {
      const instance = this.clone();
      return instance.decodeAsync(stream);
    }
    try {
      this.entered = true;
      let decoded = false;
      let object;
      for await (const buffer of stream) {
        if (decoded) {
          this.entered = false;
          throw this.createExtraByteError(this.totalPos);
        }
        this.appendBuffer(buffer);
        try {
          object = this.doDecodeSync();
          decoded = true;
        } catch (e) {
          if (!(e instanceof RangeError)) {
            throw e;
          }
        }
        this.totalPos += this.pos;
      }
      if (decoded) {
        if (this.hasRemaining(1)) {
          throw this.createExtraByteError(this.totalPos);
        }
        return object;
      }
      const { headByte, pos, totalPos } = this;
      throw new RangeError(`Insufficient data in parsing ${prettyByte(headByte)} at ${totalPos} (${pos} in the current buffer)`);
    } finally {
      this.entered = false;
    }
  }
  decodeArrayStream(stream) {
    return this.decodeMultiAsync(stream, true);
  }
  decodeStream(stream) {
    return this.decodeMultiAsync(stream, false);
  }
  async *decodeMultiAsync(stream, isArray) {
    if (this.entered) {
      const instance = this.clone();
      yield* instance.decodeMultiAsync(stream, isArray);
      return;
    }
    try {
      this.entered = true;
      let isArrayHeaderRequired = isArray;
      let arrayItemsLeft = -1;
      for await (const buffer of stream) {
        if (isArray && arrayItemsLeft === 0) {
          throw this.createExtraByteError(this.totalPos);
        }
        this.appendBuffer(buffer);
        if (isArrayHeaderRequired) {
          arrayItemsLeft = this.readArraySize();
          isArrayHeaderRequired = false;
          this.complete();
        }
        try {
          while (true) {
            yield this.doDecodeSync();
            if (--arrayItemsLeft === 0) {
              break;
            }
          }
        } catch (e) {
          if (!(e instanceof RangeError)) {
            throw e;
          }
        }
        this.totalPos += this.pos;
      }
    } finally {
      this.entered = false;
    }
  }
  doDecodeSync() {
    DECODE: while (true) {
      const headByte = this.readHeadByte();
      let object;
      if (headByte >= 224) {
        object = headByte - 256;
      } else if (headByte < 192) {
        if (headByte < 128) {
          object = headByte;
        } else if (headByte < 144) {
          const size = headByte - 128;
          if (size !== 0) {
            this.pushMapState(size);
            this.complete();
            continue DECODE;
          } else {
            object = {};
          }
        } else if (headByte < 160) {
          const size = headByte - 144;
          if (size !== 0) {
            this.pushArrayState(size);
            this.complete();
            continue DECODE;
          } else {
            object = [];
          }
        } else {
          const byteLength = headByte - 160;
          object = this.decodeString(byteLength, 0);
        }
      } else if (headByte === 192) {
        object = null;
      } else if (headByte === 194) {
        object = false;
      } else if (headByte === 195) {
        object = true;
      } else if (headByte === 202) {
        object = this.readF32();
      } else if (headByte === 203) {
        object = this.readF64();
      } else if (headByte === 204) {
        object = this.readU8();
      } else if (headByte === 205) {
        object = this.readU16();
      } else if (headByte === 206) {
        object = this.readU32();
      } else if (headByte === 207) {
        if (this.useBigInt64) {
          object = this.readU64AsBigInt();
        } else {
          object = this.readU64();
        }
      } else if (headByte === 208) {
        object = this.readI8();
      } else if (headByte === 209) {
        object = this.readI16();
      } else if (headByte === 210) {
        object = this.readI32();
      } else if (headByte === 211) {
        if (this.useBigInt64) {
          object = this.readI64AsBigInt();
        } else {
          object = this.readI64();
        }
      } else if (headByte === 217) {
        const byteLength = this.lookU8();
        object = this.decodeString(byteLength, 1);
      } else if (headByte === 218) {
        const byteLength = this.lookU16();
        object = this.decodeString(byteLength, 2);
      } else if (headByte === 219) {
        const byteLength = this.lookU32();
        object = this.decodeString(byteLength, 4);
      } else if (headByte === 220) {
        const size = this.readU16();
        if (size !== 0) {
          this.pushArrayState(size);
          this.complete();
          continue DECODE;
        } else {
          object = [];
        }
      } else if (headByte === 221) {
        const size = this.readU32();
        if (size !== 0) {
          this.pushArrayState(size);
          this.complete();
          continue DECODE;
        } else {
          object = [];
        }
      } else if (headByte === 222) {
        const size = this.readU16();
        if (size !== 0) {
          this.pushMapState(size);
          this.complete();
          continue DECODE;
        } else {
          object = {};
        }
      } else if (headByte === 223) {
        const size = this.readU32();
        if (size !== 0) {
          this.pushMapState(size);
          this.complete();
          continue DECODE;
        } else {
          object = {};
        }
      } else if (headByte === 196) {
        const size = this.lookU8();
        object = this.decodeBinary(size, 1);
      } else if (headByte === 197) {
        const size = this.lookU16();
        object = this.decodeBinary(size, 2);
      } else if (headByte === 198) {
        const size = this.lookU32();
        object = this.decodeBinary(size, 4);
      } else if (headByte === 212) {
        object = this.decodeExtension(1, 0);
      } else if (headByte === 213) {
        object = this.decodeExtension(2, 0);
      } else if (headByte === 214) {
        object = this.decodeExtension(4, 0);
      } else if (headByte === 215) {
        object = this.decodeExtension(8, 0);
      } else if (headByte === 216) {
        object = this.decodeExtension(16, 0);
      } else if (headByte === 199) {
        const size = this.lookU8();
        object = this.decodeExtension(size, 1);
      } else if (headByte === 200) {
        const size = this.lookU16();
        object = this.decodeExtension(size, 2);
      } else if (headByte === 201) {
        const size = this.lookU32();
        object = this.decodeExtension(size, 4);
      } else {
        throw new DecodeError(`Unrecognized type byte: ${prettyByte(headByte)}`);
      }
      this.complete();
      const stack = this.stack;
      while (stack.length > 0) {
        const state = stack.top();
        if (state.type === STATE_ARRAY) {
          state.array[state.position] = object;
          state.position++;
          if (state.position === state.size) {
            object = state.array;
            stack.release(state);
          } else {
            continue DECODE;
          }
        } else if (state.type === STATE_MAP_KEY) {
          if (object === "__proto__") {
            throw new DecodeError("The key __proto__ is not allowed");
          }
          state.key = this.mapKeyConverter(object);
          state.type = STATE_MAP_VALUE;
          continue DECODE;
        } else {
          state.map[state.key] = object;
          state.readCount++;
          if (state.readCount === state.size) {
            object = state.map;
            stack.release(state);
          } else {
            state.key = null;
            state.type = STATE_MAP_KEY;
            continue DECODE;
          }
        }
      }
      return object;
    }
  }
  readHeadByte() {
    if (this.headByte === HEAD_BYTE_REQUIRED) {
      this.headByte = this.readU8();
    }
    return this.headByte;
  }
  complete() {
    this.headByte = HEAD_BYTE_REQUIRED;
  }
  readArraySize() {
    const headByte = this.readHeadByte();
    switch (headByte) {
      case 220:
        return this.readU16();
      case 221:
        return this.readU32();
      default: {
        if (headByte < 160) {
          return headByte - 144;
        } else {
          throw new DecodeError(`Unrecognized array type byte: ${prettyByte(headByte)}`);
        }
      }
    }
  }
  pushMapState(size) {
    if (size > this.maxMapLength) {
      throw new DecodeError(`Max length exceeded: map length (${size}) > maxMapLengthLength (${this.maxMapLength})`);
    }
    this.stack.pushMapState(size);
  }
  pushArrayState(size) {
    if (size > this.maxArrayLength) {
      throw new DecodeError(`Max length exceeded: array length (${size}) > maxArrayLength (${this.maxArrayLength})`);
    }
    this.stack.pushArrayState(size);
  }
  decodeString(byteLength, headerOffset) {
    if (!this.rawStrings || this.stateIsMapKey()) {
      return this.decodeUtf8String(byteLength, headerOffset);
    }
    return this.decodeBinary(byteLength, headerOffset);
  }
  /**
   * @throws {@link RangeError}
   */
  decodeUtf8String(byteLength, headerOffset) {
    if (byteLength > this.maxStrLength) {
      throw new DecodeError(`Max length exceeded: UTF-8 byte length (${byteLength}) > maxStrLength (${this.maxStrLength})`);
    }
    if (this.bytes.byteLength < this.pos + headerOffset + byteLength) {
      throw MORE_DATA;
    }
    const offset = this.pos + headerOffset;
    let object;
    if (this.stateIsMapKey() && this.keyDecoder?.canBeCached(byteLength)) {
      object = this.keyDecoder.decode(this.bytes, offset, byteLength);
    } else {
      object = utf8Decode(this.bytes, offset, byteLength);
    }
    this.pos += headerOffset + byteLength;
    return object;
  }
  stateIsMapKey() {
    if (this.stack.length > 0) {
      const state = this.stack.top();
      return state.type === STATE_MAP_KEY;
    }
    return false;
  }
  /**
   * @throws {@link RangeError}
   */
  decodeBinary(byteLength, headOffset) {
    if (byteLength > this.maxBinLength) {
      throw new DecodeError(`Max length exceeded: bin length (${byteLength}) > maxBinLength (${this.maxBinLength})`);
    }
    if (!this.hasRemaining(byteLength + headOffset)) {
      throw MORE_DATA;
    }
    const offset = this.pos + headOffset;
    const object = this.bytes.subarray(offset, offset + byteLength);
    this.pos += headOffset + byteLength;
    return object;
  }
  decodeExtension(size, headOffset) {
    if (size > this.maxExtLength) {
      throw new DecodeError(`Max length exceeded: ext length (${size}) > maxExtLength (${this.maxExtLength})`);
    }
    const extType = this.view.getInt8(this.pos + headOffset);
    const data = this.decodeBinary(
      size,
      headOffset + 1
      /* extType */
    );
    return this.extensionCodec.decode(data, extType, this.context);
  }
  lookU8() {
    return this.view.getUint8(this.pos);
  }
  lookU16() {
    return this.view.getUint16(this.pos);
  }
  lookU32() {
    return this.view.getUint32(this.pos);
  }
  readU8() {
    const value = this.view.getUint8(this.pos);
    this.pos++;
    return value;
  }
  readI8() {
    const value = this.view.getInt8(this.pos);
    this.pos++;
    return value;
  }
  readU16() {
    const value = this.view.getUint16(this.pos);
    this.pos += 2;
    return value;
  }
  readI16() {
    const value = this.view.getInt16(this.pos);
    this.pos += 2;
    return value;
  }
  readU32() {
    const value = this.view.getUint32(this.pos);
    this.pos += 4;
    return value;
  }
  readI32() {
    const value = this.view.getInt32(this.pos);
    this.pos += 4;
    return value;
  }
  readU64() {
    const value = getUint64(this.view, this.pos);
    this.pos += 8;
    return value;
  }
  readI64() {
    const value = getInt64(this.view, this.pos);
    this.pos += 8;
    return value;
  }
  readU64AsBigInt() {
    const value = this.view.getBigUint64(this.pos);
    this.pos += 8;
    return value;
  }
  readI64AsBigInt() {
    const value = this.view.getBigInt64(this.pos);
    this.pos += 8;
    return value;
  }
  readF32() {
    const value = this.view.getFloat32(this.pos);
    this.pos += 4;
    return value;
  }
  readF64() {
    const value = this.view.getFloat64(this.pos);
    this.pos += 8;
    return value;
  }
};

// ../../../starbucks/node_modules/@msgpack/msgpack/dist.esm/decode.mjs
function decode(buffer, options) {
  const decoder = new Decoder(options);
  return decoder.decode(buffer);
}

// ../../../starbucks/digital-human-web-sdk-0.2.3-rt261021.0.js
var t = Object.freeze(["rt-261021-b573f6970e5d"]);
var n = class extends Error {
  code = "protocol_unsupported";
  recoverable = false;
  constructor(e = "\u5B9E\u65F6\u670D\u52A1\u534F\u8BAE\u4E0D\u517C\u5BB9\uFF0C\u8BF7\u9009\u62E9\u5BA2\u6237\u7AEF\u652F\u6301\u7684\u534F\u8BAE\u7248\u672C") {
    super(e), this.name = "ProtocolNegotiationError";
  }
};
function r(e) {
  if (e !== void 0) {
    if (typeof e != "string" || !t.some((t2) => t2 === e)) throw new n("\u5BA2\u6237\u7AEF\u4E0D\u652F\u6301\u914D\u7F6E\u7684\u5B9E\u65F6\u534F\u8BAE\u7248\u672C");
    return e;
  }
}
function i(e, t2) {
  let i2 = r(e);
  if (i2 !== void 0 && t2 !== i2) throw new n("\u5B9E\u65F6\u670D\u52A1\u672A\u786E\u8BA4\u8BF7\u6C42\u7684\u534F\u8BAE\u7248\u672C");
  return i2;
}
var a = {
  Idle: "idle",
  Connecting: "connecting",
  Connected: "connected",
  Disconnecting: "disconnecting"
};
var o = {
  Browser: "browser",
  Server: "server",
  Off: "off"
};
var s = {
  Active: "active",
  Sleep: "sleep"
};
var c = {
  User: "user",
  Unauthorized: "unauthorized",
  Displaced: "displaced",
  Server: "server",
  Transport: "transport"
};
var l = {
  SessionProviderFailed: "session_provider_failed",
  TokenProviderFailed: "token_provider_failed",
  MediaAcquisitionFailed: "media_acquisition_failed",
  SignalingFailed: "signaling_failed",
  TransportFailed: "transport_failed",
  ProtocolDecodeFailed: "protocol_decode_failed",
  AudioOutputFailed: "audio_output_failed",
  ServerError: "server_error",
  AuthFailed: "auth_failed"
};
function u(e) {
  if (e === void 0) return o.Browser;
  if (e === o.Browser || e === o.Server || e === o.Off) return e;
  throw TypeError("aecMode \u5FC5\u987B\u662F browser\u3001server \u6216 off");
}
function d(e) {
  if (typeof e != "object" || !e) return false;
  let t2 = e;
  return typeof t2.kind == "string" && typeof t2.stop == "function";
}
function f(e) {
  return e.kind === "audio" && e.readyState !== "ended";
}
function p(e) {
  let t2;
  if (d(e)) {
    if (!f(e)) throw TypeError("aecReference \u5FC5\u987B\u662F\u672A\u7ED3\u675F\u7684\u97F3\u9891 MediaStreamTrack");
    t2 = e;
  } else if (typeof e == "object" && e && typeof e.getAudioTracks == "function") {
    if (t2 = e.getAudioTracks().find(f), !t2) throw TypeError("aecReference MediaStream \u4E0D\u5305\u542B\u53EF\u7528\u7684\u97F3\u9891\u8F68");
  } else throw TypeError("aecReference \u5FC5\u987B\u662F MediaStream \u6216\u97F3\u9891 MediaStreamTrack");
  if (typeof globalThis.MediaStream != "function") throw Error("\u5F53\u524D\u73AF\u5883\u4E0D\u652F\u6301 MediaStream\uFF0C\u65E0\u6CD5\u4F7F\u7528 aecReference");
  return new MediaStream([t2]);
}
var m = "" + new URL("started.wav", import.meta.url).href;
var h = "" + new URL("starting.wav", import.meta.url).href;
var g = 4194304;
var _ = 1e4;
var v = 1e3;
var ee = 1e4;
var te = h;
var ne = m;
function re(e, t2) {
  if (typeof e == "string" && e.trim()) return e.trim();
  if (e instanceof ArrayBuffer) {
    if (e.byteLength > 4194304) throw TypeError(`${t2} \u63D0\u793A\u97F3\u4E0D\u80FD\u8D85\u8FC7 ${g} \u5B57\u8282`);
    return e;
  }
  throw TypeError(`${t2} \u63D0\u793A\u97F3\u5FC5\u987B\u662F\u975E\u7A7A URL \u5B57\u7B26\u4E32\u6216 ArrayBuffer`);
}
function ie(e) {
  if (e !== void 0 && (typeof e != "object" || !e || Array.isArray(e))) throw TypeError("cue \u5FC5\u987B\u662F\u5BF9\u8C61");
  if (e?.enabled !== void 0 && typeof e.enabled != "boolean") throw TypeError("cue.enabled \u5FC5\u987B\u662F boolean");
  return {
    enabled: e?.enabled ?? true,
    starting: e?.starting === void 0 ? te : re(e.starting, "starting"),
    started: e?.started === void 0 ? ne : re(e.started, "started")
  };
}
function y(e) {
  return e.reason ?? new DOMException("\u64CD\u4F5C\u5DF2\u4E2D\u6B62", "AbortError");
}
async function ae(e) {
  let t2 = Number(e.headers.get("Content-Length"));
  if (Number.isFinite(t2) && t2 > 4194304) throw Error("\u63D0\u793A\u97F3\u8D85\u8FC7\u5927\u5C0F\u9650\u5236");
  let n2 = e.body?.getReader();
  if (!n2) {
    let t3 = await e.arrayBuffer();
    if (t3.byteLength > 4194304) throw Error("\u63D0\u793A\u97F3\u8D85\u8FC7\u5927\u5C0F\u9650\u5236");
    return t3;
  }
  let r2 = [], i2 = 0;
  for (; ; ) {
    let { done: e2, value: t3 } = await n2.read();
    if (e2) break;
    if (t3) {
      if (i2 += t3.byteLength, i2 > 4194304) throw await n2.cancel(), Error("\u63D0\u793A\u97F3\u8D85\u8FC7\u5927\u5C0F\u9650\u5236");
      r2.push(t3);
    }
  }
  let a2 = new Uint8Array(i2), o2 = 0;
  for (let e2 of r2) a2.set(e2, o2), o2 += e2.byteLength;
  return a2.buffer;
}
async function oe(e, t2) {
  if (e instanceof ArrayBuffer) return e.slice(0);
  let n2 = await fetch(e, { signal: t2 });
  if (!n2.ok) throw Error(`\u63D0\u793A\u97F3\u8BF7\u6C42\u5931\u8D25 (HTTP ${n2.status})`);
  return ae(n2);
}
var se = class {
  controller = new AbortController();
  parentSignal;
  parentAbort;
  onFailure;
  bus;
  startingBuffer;
  startedBuffer;
  startingTask = null;
  startedTask = null;
  currentSource = null;
  finishCurrent = null;
  constructor(e, t2, n2, r2) {
    if (this.parentSignal = n2, this.onFailure = r2, this.parentAbort = () => this.stop(), n2.addEventListener("abort", this.parentAbort, { once: true }), n2.aborted && this.controller.abort(y(n2)), !t2.enabled) {
      this.bus = null, this.startingBuffer = Promise.resolve(null), this.startedBuffer = Promise.resolve(null);
      return;
    }
    let i2 = null;
    try {
      i2 = e.getCueAudioBus();
    } catch {
      r2({
        phase: "output",
        message: "\u5F53\u524D\u73AF\u5883\u65E0\u6CD5\u51C6\u5907\u8FDE\u63A5\u63D0\u793A\u97F3\u8F93\u51FA"
      });
    }
    this.bus = i2, this.startingBuffer = i2 ? this.loadSafely("starting", t2.starting, i2.context) : Promise.resolve(null), this.startedBuffer = i2 ? this.loadSafely("started", t2.started, i2.context) : Promise.resolve(null);
  }
  get signal() {
    return this.controller.signal;
  }
  startStarting() {
    return this.startingTask ||= this.playSafely("starting", this.startingBuffer), this.startingTask;
  }
  playStarted() {
    return this.startedTask ||= (async () => {
      await this.startStarting(), await this.playSafely("started", this.startedBuffer);
    })(), this.startedTask;
  }
  stop() {
    this.controller.signal.aborted || this.controller.abort(new DOMException("\u4F1A\u8BDD\u5DF2\u7ED3\u675F", "AbortError")), this.parentSignal.removeEventListener("abort", this.parentAbort), this.stopCurrent();
  }
  async loadSafely(e, t2, n2) {
    let r2 = this.controller.signal;
    if (r2.aborted) return null;
    let i2 = new AbortController(), a2 = null, o2 = new Promise((e2, t3) => {
      a2 = t3;
    }), s2 = () => {
      let e2 = y(r2);
      i2.abort(e2), a2?.(e2);
    };
    r2.addEventListener("abort", s2, { once: true });
    let c2 = null;
    try {
      let e2 = new Promise((e3, t3) => {
        c2 = setTimeout(() => {
          i2.abort(/* @__PURE__ */ Error("\u63D0\u793A\u97F3\u52A0\u8F7D\u6216\u89E3\u7801\u8D85\u65F6")), t3(/* @__PURE__ */ Error("\u63D0\u793A\u97F3\u52A0\u8F7D\u6216\u89E3\u7801\u8D85\u65F6"));
        }, _);
      }), r3 = (async () => {
        let e3 = await oe(t2, i2.signal);
        if (e3.byteLength > 4194304) throw Error("\u63D0\u793A\u97F3\u8D85\u8FC7\u5927\u5C0F\u9650\u5236");
        return n2.decodeAudioData(e3.slice(0));
      })();
      return await Promise.race([
        r3,
        e2,
        o2
      ]);
    } catch {
      return r2.aborted || this.onFailure({
        phase: e,
        message: `${e} \u63D0\u793A\u97F3\u52A0\u8F7D\u6216\u89E3\u7801\u5931\u8D25\uFF0C\u5DF2\u8DF3\u8FC7\u8BE5\u6BB5\u97F3\u9891`
      }), null;
    } finally {
      c2 && clearTimeout(c2), a2 = null, r2.removeEventListener("abort", s2);
    }
  }
  async playSafely(e, t2) {
    let n2 = await t2;
    if (!(!n2 || this.signal.aborted || !this.bus)) try {
      await this.play(n2);
    } catch {
      this.signal.aborted || this.onFailure({
        phase: e,
        message: `${e} \u63D0\u793A\u97F3\u64AD\u653E\u5931\u8D25\uFF0C\u5DF2\u8DF3\u8FC7\u8BE5\u6BB5\u97F3\u9891`
      });
    }
  }
  play(e) {
    if (!this.bus || this.signal.aborted) return Promise.resolve();
    this.stopCurrent();
    let t2 = this.bus.context.createBufferSource();
    return t2.buffer = e, t2.connect(this.bus.input), this.currentSource = t2, new Promise((n2, r2) => {
      let i2 = false, a2 = null, o2 = () => {
        if (!i2) {
          i2 = true, a2 && clearTimeout(a2), t2.removeEventListener("ended", s2);
          try {
            t2.disconnect();
          } catch {
          }
          this.currentSource === t2 && (this.currentSource = null), this.finishCurrent === s2 && (this.finishCurrent = null);
        }
      }, s2 = () => {
        o2(), n2();
      }, c2 = (e2) => {
        o2();
        try {
          t2.stop();
        } catch {
        }
        r2(e2);
      };
      this.finishCurrent = s2, t2.addEventListener("ended", s2, { once: true }), a2 = setTimeout(() => c2(/* @__PURE__ */ Error("\u63D0\u793A\u97F3\u64AD\u653E\u8D85\u65F6")), Math.max(0, e.duration * 1e3) + ee);
      try {
        t2.start();
      } catch (e2) {
        c2(e2 instanceof Error ? e2 : /* @__PURE__ */ Error("\u63D0\u793A\u97F3\u64AD\u653E\u5931\u8D25"));
      }
    });
  }
  stopCurrent() {
    let e = this.currentSource, t2 = this.finishCurrent;
    if (this.currentSource = null, this.finishCurrent = null, e) try {
      e.stop();
    } catch {
    }
    t2?.();
  }
};
function ce(e) {
  return e.aborted ? Promise.reject(y(e)) : new Promise((t2, n2) => {
    let r2 = () => {
      clearTimeout(a2), e.removeEventListener("abort", i2);
    }, i2 = () => {
      r2(), n2(y(e));
    }, a2 = setTimeout(() => {
      r2(), t2();
    }, v);
    e.addEventListener("abort", i2, { once: true });
  });
}
var le = 12;
var ue = 8;
var de = 1048576;
var fe = 32768;
function pe(e, t2) {
  if (!e.byteLength) return t2.slice();
  if (!t2.byteLength) return e;
  let n2 = new Uint8Array(e.byteLength + t2.byteLength);
  return n2.set(e), n2.set(t2, e.byteLength), n2;
}
function me(e, t2, n2) {
  return String.fromCharCode(...e.subarray(t2, t2 + n2));
}
var he = class {
  context;
  onAudio;
  pending = /* @__PURE__ */ new Uint8Array();
  header = null;
  blockAlign = null;
  dataSizeOffset = null;
  closed = false;
  constructor(e, t2) {
    this.context = e, this.onAudio = t2;
  }
  async push(e) {
    this.closed || !e.byteLength || (this.pending = pe(this.pending, e), this.header || this.tryParseHeader(), await this.decodeAvailable(false));
  }
  async flush() {
    if (!this.closed) {
      if (!this.header && (this.tryParseHeader(), !this.header)) throw Error("WAV \u6570\u636E\u7ED3\u675F\u524D\u672A\u6536\u5230\u5B8C\u6574\u7684 RIFF/WAVE \u5934");
      if (await this.decodeAvailable(true), this.pending.byteLength) throw Error("WAV \u6570\u636E\u672B\u5C3E\u4E0D\u662F\u5B8C\u6574\u7684 sample frame");
    }
  }
  close() {
    this.closed = true, this.pending = /* @__PURE__ */ new Uint8Array(), this.header = null, this.blockAlign = null, this.dataSizeOffset = null;
  }
  tryParseHeader() {
    let e = this.pending;
    if (e.byteLength < le) return;
    if (me(e, 0, 4) !== "RIFF" || me(e, 8, 4) !== "WAVE") throw Error("WAV \u6570\u636E\u7F3A\u5C11\u6709\u6548\u7684 RIFF/WAVE \u6587\u4EF6\u5934");
    let t2 = le, n2 = null;
    for (; ; ) {
      if (t2 > de) throw Error("WAV \u6587\u4EF6\u5934\u8D85\u8FC7 1 MiB");
      if (t2 + ue > e.byteLength) return;
      let r2 = new DataView(e.buffer, e.byteOffset, e.byteLength), i2 = me(e, t2, 4), a2 = r2.getUint32(t2 + 4, true), o2 = t2 + ue;
      if (i2 === "data") {
        if (n2 === null) throw Error("WAV data chunk \u51FA\u73B0\u5728 fmt chunk \u4E4B\u524D");
        let r3 = o2;
        this.header = e.slice(0, r3), this.blockAlign = n2, this.dataSizeOffset = t2 + 4, this.pending = e.slice(r3);
        return;
      }
      let s2 = a2 + a2 % 2;
      if (o2 + s2 > de) throw Error("WAV \u6587\u4EF6\u5934\u8D85\u8FC7 1 MiB");
      if (o2 + s2 > e.byteLength) return;
      if (i2 === "fmt ") {
        if (a2 < 16) throw Error("WAV fmt chunk \u957F\u5EA6\u4E0D\u8DB3 16 \u5B57\u8282");
        let e2 = r2.getUint16(o2 + 2, true), t3 = r2.getUint16(o2 + 12, true);
        if (!e2 || !t3) throw Error("WAV fmt chunk \u5305\u542B\u975E\u6CD5\u58F0\u9053\u6216\u5757\u5BF9\u9F50");
        n2 = t3;
      }
      t2 = o2 + s2;
    }
  }
  async decodeAvailable(e) {
    let t2 = this.blockAlign;
    if (!(!this.header || !t2)) for (; this.pending.byteLength >= (e ? t2 : fe); ) {
      let n2 = e ? this.pending.byteLength : Math.min(this.pending.byteLength, fe), r2 = Math.floor(n2 / t2) * t2;
      if (!r2) return;
      let i2 = this.pending.slice(0, r2);
      this.pending = this.pending.slice(r2), await this.decodeChunk(i2);
    }
  }
  async decodeChunk(e) {
    let t2 = this.header, n2 = this.dataSizeOffset;
    if (!t2 || n2 === null) throw Error("WAV \u89E3\u7801\u5668\u5C1A\u672A\u51C6\u5907\u597D");
    let r2 = new Uint8Array(t2.byteLength + e.byteLength);
    r2.set(t2), r2.set(e, t2.byteLength);
    let i2 = new DataView(r2.buffer);
    i2.setUint32(4, r2.byteLength - 8, true), i2.setUint32(n2, e.byteLength, true);
    let a2 = await this.context.decodeAudioData(r2.buffer);
    this.closed || this.onAudio(a2);
  }
};
function ge(e, t2) {
  if (!e || e.codec !== t2.codec || e.sampleRate !== t2.sampleRate || e.numberOfChannels !== t2.numberOfChannels || "bitrate" in t2 && (!("bitrate" in e) || e.bitrate !== t2.bitrate)) return false;
  for (let n2 of ["opus", "aac"]) {
    let r2 = t2[n2];
    if (r2) {
      let t3 = e[n2];
      if (!t3 || typeof t3 != "object") return false;
      for (let [e2, n3] of Object.entries(r2)) if (t3[e2] !== n3) return false;
    }
  }
  return true;
}
var _e = [
  96e3,
  88200,
  64e3,
  48e3,
  44100,
  32e3,
  24e3,
  22050,
  16e3,
  12e3,
  11025,
  8e3,
  7350
];
var ve = class {
  codec;
  pending = /* @__PURE__ */ new Uint8Array();
  constructor(e) {
    this.codec = e;
  }
  push(e) {
    if (e.length + this.pending.length > 1048576) throw Error("Audio parser buffer exceeded");
    let t2 = new Uint8Array(this.pending.length + e.length);
    t2.set(this.pending), t2.set(e, this.pending.length), this.pending = t2;
    let n2 = [];
    for (; this.pending.length >= (this.codec === "mp3" ? 4 : 7); ) {
      let e2 = this.pending, t3, r2, i2, a2;
      if (this.codec === "aac-lc") {
        if (e2[0] !== 255 || (e2[1] & 246) != 240) throw Error("Invalid ADTS sync/layer");
        if (e2[2] >> 6 != 1) throw Error("Only AAC-LC is supported");
        if (i2 = _e[e2[2] >> 2 & 15] ?? 0, a2 = (e2[2] & 1) << 2 | e2[3] >> 6, !i2 || a2 !== 1 && a2 !== 2 || e2[6] & 3) throw Error("Unsupported ADTS configuration");
        if (t3 = (e2[3] & 3) << 11 | e2[4] << 3 | e2[5] >> 5, r2 = 1024, t3 <= (e2[1] & 1 ? 7 : 9)) throw Error("Invalid ADTS frame length");
      } else {
        if (e2[0] !== 255 || (e2[1] & 224) != 224) throw Error("Invalid MP3 sync");
        let n3 = e2[1] >> 3 & 3, o2 = e2[1] >> 1 & 3, s2 = e2[2] >> 2 & 3, c2 = e2[2] >> 4;
        if (n3 === 1 || o2 !== 1 || s2 === 3 || c2 === 0 || c2 === 15) throw Error("Invalid MP3 header");
        i2 = [
          44100,
          48e3,
          32e3
        ][s2] / (n3 === 3 ? 1 : n3 === 2 ? 2 : 4);
        let l2 = (n3 === 3 ? [
          0,
          32,
          40,
          48,
          56,
          64,
          80,
          96,
          112,
          128,
          160,
          192,
          224,
          256,
          320
        ] : [
          0,
          8,
          16,
          24,
          32,
          40,
          48,
          56,
          64,
          80,
          96,
          112,
          128,
          144,
          160
        ])[c2] * 1e3;
        r2 = n3 === 3 ? 1152 : 576, a2 = e2[3] >> 6 == 3 ? 1 : 2, t3 = Math.floor((n3 === 3 ? 144 : 72) * l2 / i2) + (e2[2] >> 1 & 1);
      }
      if (e2.length < t3) break;
      n2.push({
        bytes: e2.slice(0, t3),
        samples: r2,
        sampleRate: i2,
        channels: a2
      }), this.pending = e2.slice(t3);
    }
    return n2;
  }
  finish() {
    if (this.pending.length) throw Error("Truncated audio frame");
  }
  clear() {
    this.pending = /* @__PURE__ */ new Uint8Array();
  }
};
function ye(e, t2, n2) {
  let r2 = _e.indexOf(t2), i2 = e.length + 7;
  if (r2 < 0 || n2 !== 1 && n2 !== 2 || e.length === 0 || i2 > 8191) throw Error("Invalid AAC packet");
  let a2 = new Uint8Array(i2);
  return a2.set([
    255,
    241,
    64 | r2 << 2 | n2 >> 2,
    (n2 & 3) << 6 | i2 >> 11,
    i2 >> 3 & 255,
    (i2 & 7) << 5 | 31,
    252
  ]), a2.set(e, 7), a2;
}
function b(e, t2) {
  if (!e.length) throw Error("Empty Opus packet");
  let n2 = e[0], r2 = n2 & 128 ? 2.5 * (1 << (n2 >> 3 & 3)) : (n2 & 96) == 96 ? n2 & 8 ? 20 : 10 : [
    10,
    20,
    40,
    60
  ][n2 >> 3 & 3], i2 = n2 & 3;
  if (i2 === 3 && e.length < 2) throw Error("Truncated Opus frame count");
  let a2 = i2 === 0 ? 1 : i2 === 3 ? e[1] & 63 : 2;
  if (a2 === 0 || a2 * r2 > 120) throw Error("Invalid Opus packet duration");
  return Math.round(t2 * a2 * r2 / 1e3);
}
var be = class {
  worker;
  id = 0;
  closed = false;
  waiting = /* @__PURE__ */ new Map();
  constructor(e) {
    let t2 = new URL(e ?? "./audio-codecs/", import.meta.url);
    if (typeof location < "u" && t2.origin !== location.origin) throw Error("Codec assets must be same-origin");
    this.worker = new Worker(new URL("codec-worker.js", t2), { type: "module" }), this.worker.onmessage = ({ data: e2 }) => {
      let t3 = this.waiting.get(e2.id);
      t3 && (this.waiting.delete(e2.id), clearTimeout(t3.timer), e2.error ? t3.reject(Error(e2.error)) : t3.resolve(e2.result));
    }, this.worker.onmessageerror = () => this.close(/* @__PURE__ */ Error("Audio codec worker message failed")), this.worker.onerror = () => this.close(/* @__PURE__ */ Error("Audio codec worker failed"));
  }
  call(e, t2 = {}) {
    if (this.closed) return Promise.reject(/* @__PURE__ */ Error("Audio codec worker closed"));
    if (this.waiting.size >= 32) return Promise.reject(/* @__PURE__ */ Error("Audio codec worker queue exceeded"));
    let n2 = ++this.id;
    return new Promise((r2, i2) => {
      let a2 = setTimeout(() => {
        this.close(/* @__PURE__ */ Error("Audio codec worker timed out"));
      }, 3e4);
      this.waiting.set(n2, {
        resolve: r2,
        reject: i2,
        timer: a2
      });
      let o2 = {
        id: n2,
        op: e,
        ...t2
      }, s2 = [];
      for (let e2 of ["bytes", "pcm"]) {
        let n3 = t2[e2];
        if (n3 instanceof Uint8Array || n3 instanceof Float32Array) {
          let t3 = n3.slice();
          o2[e2] = t3, s2.push(t3.buffer);
        }
      }
      try {
        this.worker.postMessage(o2, s2);
      } catch (e2) {
        clearTimeout(a2), this.waiting.delete(n2), i2(e2 instanceof Error ? e2 : Error(String(e2)));
      }
    });
  }
  close(e = /* @__PURE__ */ Error("Audio codec closed")) {
    if (!this.closed) {
      this.closed = true, this.worker.terminate();
      for (let t2 of this.waiting.values()) clearTimeout(t2.timer), t2.reject(e);
      this.waiting.clear();
    }
  }
};
async function xe(e) {
  if (![
    "opus",
    "mp3",
    "aac-lc"
  ].includes(e.codec)) throw Error("Unsupported audio codec");
  if (!Number.isFinite(e.sampleRate) || e.sampleRate <= 0 || e.channels !== 1 && e.channels !== 2) throw Error("Invalid audio decoder format");
  let t2 = false, n2 = 0, r2 = Promise.resolve(), i2 = e.codec === "opus" ? null : new ve(e.codec), a2 = {
    codec: e.codec === "aac-lc" ? "mp4a.40.2" : e.codec,
    sampleRate: e.sampleRate,
    numberOfChannels: e.channels
  }, o2, s2;
  if (!e.forceSoftware && typeof AudioDecoder == "function") {
    let n3 = await AudioDecoder.isConfigSupported(a2).catch(() => ({
      supported: false,
      config: a2
    }));
    n3.supported && ge(n3.config, a2) && (o2 = new AudioDecoder({
      output(n4) {
        try {
          if (t2) return;
          let r3 = Array.from({ length: n4.numberOfChannels }, (e2, t3) => {
            let r4 = new Float32Array(n4.numberOfFrames);
            return n4.copyTo(r4, {
              planeIndex: t3,
              format: "f32-planar"
            }), r4;
          });
          e.onPcm({
            planes: r3,
            sampleRate: n4.sampleRate,
            timestampUs: n4.timestamp
          });
        } finally {
          n4.close();
        }
      },
      error: e.onError
    }), o2.configure(a2));
  }
  if (!o2) {
    s2 = new be(e.assetBaseUrl);
    try {
      await s2.call("init", {
        kind: "decoder",
        config: {
          codec: e.codec,
          sampleRate: e.sampleRate,
          channels: e.channels
        }
      });
    } catch (e2) {
      throw s2.close(), e2;
    }
  }
  let c2 = o2 ? "native" : "software", l2 = (n3) => {
    for (let r3 of n3) t2 || e.onPcm(r3);
  }, u2 = (e2) => {
    let n3 = r2.then(() => {
      if (t2) throw Error("Audio decoder closed");
      return e2();
    });
    return r2 = n3.catch(() => {
    }), n3;
  };
  return {
    implementation: c2,
    push(t3, r3) {
      return u2(async () => {
        let a3 = i2 ? i2.push(t3) : [{
          bytes: t3,
          samples: b(t3, e.sampleRate),
          sampleRate: e.sampleRate,
          channels: e.channels
        }];
        for (let t4 of a3) {
          if (t4.sampleRate !== e.sampleRate || t4.channels !== e.channels) throw Error("Audio format changed within stream");
          let a4 = n2 * 1e6 / e.sampleRate;
          o2 ? o2.decode(new EncodedAudioChunk({
            type: "key",
            timestamp: Math.round(i2 ? a4 : r3 ?? a4),
            data: t4.bytes
          })) : l2(await s2.call("process", {
            bytes: t4.bytes,
            sample: n2
          })), n2 += t4.samples;
        }
      });
    },
    finish() {
      return u2(async () => {
        i2?.finish(), o2 ? await o2.flush() : l2(await s2.call("finish"));
      });
    },
    close() {
      t2 || (t2 = true, i2?.clear(), o2 && o2.state !== "closed" && o2.close(), s2?.close());
    }
  };
}
var x = 1e3;
var Se = 100;
var Ce = 67108864;
var we = class extends Error {
  code = "media_queue_overflow";
  constructor() {
    super("Decoded media queue exceeded 64 MiB");
  }
};
function Te(e, t2) {
  if (!e.byteLength) return t2.slice();
  if (!t2.byteLength) return e;
  let n2 = new Uint8Array(e.byteLength + t2.byteLength);
  return n2.set(e), n2.set(t2, e.byteLength), n2;
}
function Ee(e) {
  if (!Number.isFinite(e) || e < 0 || e > x) throw TypeError(`outputDelayMs \u5FC5\u987B\u662F 0..${x} \u4E4B\u95F4\u7684\u6709\u9650\u6570\u5B57`);
  return e;
}
function De() {
  let e = globalThis, t2 = globalThis.AudioContext ?? e.webkitAudioContext;
  if (!t2) throw Error("\u5F53\u524D\u6D4F\u89C8\u5668\u4E0D\u652F\u6301 Web Audio");
  return t2;
}
var Oe = class {
  codecOptions;
  callbacks;
  volume;
  muted = false;
  context = null;
  ttsBus = null;
  outputDelay = null;
  cueBus = null;
  mixBus = null;
  gain = null;
  lipsyncDestination = null;
  aecReferenceDestination = null;
  aecReferenceKeepAlive = null;
  config = null;
  decoder = null;
  wavDecoder = null;
  pcmRemainder = /* @__PURE__ */ new Uint8Array();
  decoderTimestampUs = 0;
  sources = /* @__PURE__ */ new Set();
  pendingPcmBytes = 0;
  pendingEncodedBytes = () => 0;
  nextStartTime = 0;
  streamActive = false;
  streamEnded = false;
  streamOwner = null;
  completionTimer = null;
  operationQueue = Promise.resolve();
  outputDeviceQueue = Promise.resolve();
  outputDeviceId;
  outputDelayMs;
  appliedOutputDeviceId = null;
  generation = 0;
  playbackSequence = 0;
  playbacks = /* @__PURE__ */ new Set();
  receivingPlayback = null;
  playbackTimer = null;
  playbackTimerDueAtMs = 0;
  blocked = false;
  lastOutputStateKey = "";
  contextStateChanged = () => {
    this.context?.state === "running" && (this.blocked = false), this.emitOutputState(), this.context?.state === "closed" && this.streamActive && this.fail(/* @__PURE__ */ Error("AudioContext closed during playback"));
  };
  constructor(e, t2 = 1, n2 = "", r2 = 0, i2 = {}) {
    this.codecOptions = i2, this.callbacks = e, this.volume = Math.min(1, Math.max(0, t2)), this.outputDeviceId = ke(n2), this.outputDelayMs = Ee(r2);
  }
  get queuedPcmBytes() {
    return this.pendingPcmBytes;
  }
  setPendingMediaBytesReader(e) {
    this.pendingEncodedBytes = e;
  }
  assertMediaCapacity(e) {
    if (e + this.pendingPcmBytes + this.pendingEncodedBytes() > Ce) throw new we();
  }
  async prepare() {
    if (!this.context) {
      let e2 = De();
      this.context = new e2(), this.context.addEventListener?.("statechange", this.contextStateChanged), this.ttsBus = this.context.createGain(), this.outputDelay = this.context.createDelay(x / 1e3), this.cueBus = this.context.createGain(), this.mixBus = this.context.createGain(), this.gain = this.context.createGain(), this.outputDelay.delayTime.value = this.outputDelayMs / 1e3, this.applyGain(), this.ttsBus.connect(this.outputDelay), this.outputDelay.connect(this.mixBus), this.cueBus.connect(this.mixBus), this.mixBus.connect(this.gain), this.gain.connect(this.context.destination), this.appliedOutputDeviceId = "";
    }
    let e = this.context;
    this.emitOutputState(), await this.applyPreferredOutputDevice(e), await this.resumeContext(e);
  }
  configure(e) {
    if (!Number.isInteger(e.sampleRate) || e.sampleRate <= 0) throw Error(`\u975E\u6CD5\u97F3\u9891\u91C7\u6837\u7387: ${e.sampleRate}`);
    if (!Number.isInteger(e.channels) || e.channels <= 0) throw Error(`\u975E\u6CD5\u97F3\u9891\u58F0\u9053\u6570: ${e.channels}`);
    if (e.codec === "pcm" && e.dtype !== 16 && e.dtype !== -32) throw Error(`PCM \u4EC5\u652F\u6301 dtype=16 \u6216 dtype=-32\uFF0C\u6536\u5230 dtype=${e.dtype}`);
    if (e.codec === "opus" && (!Number.isFinite(e.frameDurationMs) || e.frameDurationMs <= 0)) throw Error(`\u975E\u6CD5 Opus \u5E27\u65F6\u957F: ${e.frameDurationMs}`);
    this.stop("reset"), this.config = e;
  }
  feed(e, t2, n2 = {}) {
    let r2 = this.generation;
    return this.operationQueue = this.operationQueue.then(async () => {
      if (r2 === this.generation) try {
        if (this.streamActive && this.streamOwner?.token !== n2.owner?.token) throw Error("Concurrent media owners cannot share a decoder");
        if (this.streamOwner = n2.owner ?? null, e.length > 0) {
          let t3 = n2.utteranceId ?? null;
          if (this.receivingPlayback && t3 !== null && this.receivingPlayback.utteranceId !== t3) throw Error("Audio utterance changed without an end boundary");
          if (this.receivingPlayback || (this.receivingPlayback = {
            id: `playback-${++this.playbackSequence}`,
            utteranceId: t3,
            owner: this.streamOwner,
            inputEnded: false,
            sourceCount: 0,
            generation: r2,
            firstStart: null,
            started: false,
            lastProgressAtMs: 0,
            intervals: []
          }, this.playbacks.add(this.receivingPlayback)), this.streamEnded = false, this.streamActive || (this.streamActive = true, this.callbacks.onAudioStart()), await this.decode(e, r2, this.receivingPlayback), r2 !== this.generation) return;
        }
        if (t2 === 2) {
          let e2 = this.receivingPlayback;
          if (e2 && n2.utteranceId && n2.utteranceId !== e2.utteranceId) throw Error("Audio end boundary does not match the receiving utterance");
          if (e2) {
            if (await this.flushDecoder(e2), r2 !== this.generation) return;
            e2.inputEnded = true, this.receivingPlayback = null, this.resetDecoder();
          }
          if (this.streamEnded = true, this.streamActive) this.tryComplete();
          else {
            this.streamEnded = false, this.resetDecoder();
            let e3 = this.streamOwner;
            this.streamOwner = null, e3 || this.callbacks.onSegmentComplete(), this.callbacks.onStreamSettled?.("completed", e3);
          }
        }
      } catch (e2) {
        r2 === this.generation && this.fail(e2);
      }
    }).catch((e2) => {
      r2 === this.generation && this.fail(e2);
    }), this.operationQueue;
  }
  interrupt() {
    this.stop("interrupted");
  }
  setVolume(e) {
    if (!Number.isFinite(e)) throw TypeError("volume \u5FC5\u987B\u662F\u6709\u9650\u6570\u5B57");
    this.volume = Math.min(1, Math.max(0, e)), this.applyGain(), this.emitOutputState(), this.context?.state === "suspended" && this.resumeContext(this.context).catch(() => {
    });
  }
  setMuted(e) {
    this.muted = e, this.applyGain(), this.emitOutputState();
  }
  setOutputDelay(e) {
    this.outputDelayMs = Ee(e), this.outputDelay && (this.outputDelay.delayTime.value = this.outputDelayMs / 1e3), this.emitOutputState(), this.completionTimer && (clearTimeout(this.completionTimer), this.completionTimer = null, this.tryComplete());
  }
  setOutputDevice(e) {
    let t2 = ke(e), n2 = this.outputDeviceQueue.then(async () => {
      let e2 = this.context;
      if (!e2) {
        this.outputDeviceId = t2;
        return;
      }
      if (this.appliedOutputDeviceId === t2) {
        this.outputDeviceId = t2;
        return;
      }
      if (await this.applyOutputDevice(e2, t2), this.outputDeviceId = t2, this.context === e2 && (this.appliedOutputDeviceId = t2), e2.state === "suspended") try {
        await this.resumeContext(e2);
      } catch {
      }
    });
    return this.outputDeviceQueue = n2.catch(() => void 0), n2;
  }
  createAecReferenceStream() {
    let e = this.context, t2 = this.gain;
    if (!e || !t2) throw Error("\u521B\u5EFA AEC reference \u524D\u5FC5\u987B\u5148\u51C6\u5907\u97F3\u9891\u8F93\u51FA");
    if (this.aecReferenceDestination) return this.aecReferenceDestination.stream;
    if (typeof e.createMediaStreamDestination != "function" || typeof e.createConstantSource != "function") throw Error("\u5F53\u524D\u6D4F\u89C8\u5668\u65E0\u6CD5\u521B\u5EFA\u670D\u52A1\u7AEF AEC reference");
    let n2 = e.createMediaStreamDestination(), r2 = null;
    try {
      let i2 = n2.stream.getAudioTracks()[0];
      if (!i2 || i2.readyState === "ended") throw Error("AEC reference \u672A\u751F\u6210\u53EF\u7528\u7684\u97F3\u9891\u8F68");
      return r2 = e.createConstantSource(), r2.offset.value = 0, r2.connect(n2), r2.start(), t2.connect(n2), this.aecReferenceDestination = n2, this.aecReferenceKeepAlive = r2, n2.stream;
    } catch (e2) {
      try {
        t2.disconnect(n2);
      } catch {
      }
      try {
        r2?.stop();
      } catch {
      }
      try {
        r2?.disconnect();
      } catch {
      }
      for (let e3 of n2.stream.getTracks()) e3.stop();
      throw e2;
    }
  }
  createLipsyncTrack() {
    let e = this.context, t2 = this.ttsBus;
    if (!e || !t2) throw Error("\u521B\u5EFA lipsyncTrack \u524D\u5FC5\u987B\u5148\u51C6\u5907\u97F3\u9891\u8F93\u51FA");
    let n2 = this.lipsyncDestination?.stream.getAudioTracks()[0];
    if (n2 && n2.readyState !== "ended") return n2;
    if (this.lipsyncDestination && this.releaseLipsyncTrack(), typeof e.createMediaStreamDestination != "function") return null;
    let r2 = null;
    try {
      r2 = e.createMediaStreamDestination();
      let n3 = r2.stream.getAudioTracks()[0];
      if (!n3 || n3.readyState === "ended") {
        for (let e2 of r2.stream.getTracks()) e2.stop();
        return null;
      }
      return t2.connect(r2), this.lipsyncDestination = r2, n3;
    } catch {
      if (r2) {
        try {
          t2.disconnect(r2);
        } catch {
        }
        for (let e2 of r2.stream.getTracks()) e2.stop();
      }
      return null;
    }
  }
  get lipsyncTrack() {
    let e = this.lipsyncDestination?.stream.getAudioTracks()[0] ?? null;
    return e?.readyState === "ended" ? null : e;
  }
  getCueAudioBus() {
    if (!this.context || !this.cueBus) throw Error("\u83B7\u53D6\u63D0\u793A\u97F3\u603B\u7EBF\u524D\u5FC5\u987B\u5148\u51C6\u5907\u97F3\u9891\u8F93\u51FA");
    return {
      context: this.context,
      input: this.cueBus
    };
  }
  async close() {
    this.stop("reset"), this.config = null;
    let e = this.context;
    if (e?.removeEventListener?.("statechange", this.contextStateChanged), this.releaseLipsyncTrack(), this.releaseAecReference(), this.context = null, this.ttsBus = null, this.outputDelay = null, this.cueBus = null, this.mixBus = null, this.gain = null, this.appliedOutputDeviceId = null, this.blocked = false, this.emitOutputState(), e && e.state !== "closed") try {
      await e.close();
    } catch {
    }
  }
  async decode(e, t2, n2) {
    if (await this.prepare(), t2 !== this.generation) return;
    let r2 = this.context, i2 = this.config;
    if (!r2 || !i2) throw Error("\u5C1A\u672A\u6536\u5230\u6709\u6548\u7684 audio_config");
    if (i2.codec === "pcm") {
      this.decodePcm(r2, i2, e, false, n2);
      return;
    }
    if (i2.codec === "wav") {
      await this.ensureWavDecoder(r2, n2).push(e);
      return;
    }
    let a2 = await this.ensureCompressedDecoder(r2, i2, n2);
    t2 === this.generation && await a2.push(e);
  }
  decodePcm(e, t2, n2, r2, i2) {
    let a2 = t2.dtype === -32 ? 4 : 2, o2 = a2 * t2.channels, s2 = Te(this.pcmRemainder, n2), c2 = Math.floor(s2.byteLength / o2) * o2;
    if (!c2) {
      if (this.pcmRemainder = s2, r2 && s2.byteLength) throw this.pcmRemainder = /* @__PURE__ */ new Uint8Array(), Error("PCM \u6570\u636E\u672B\u5C3E\u4E0D\u662F\u5B8C\u6574\u7684 sample frame");
      return;
    }
    let l2 = c2 / o2;
    this.assertMediaCapacity(l2 * t2.channels * 4);
    let u2 = e.createBuffer(t2.channels, l2, t2.sampleRate), d2 = new DataView(s2.buffer, s2.byteOffset, c2);
    for (let e2 = 0; e2 < t2.channels; e2++) {
      let n3 = u2.getChannelData(e2), r3 = e2 * a2;
      for (let e3 = 0; e3 < l2; e3++) n3[e3] = t2.dtype === -32 ? d2.getFloat32(r3, true) : d2.getInt16(r3, true) / 32768, r3 += o2;
    }
    if (this.pcmRemainder = s2.slice(c2), this.schedule(u2, i2), r2 && this.pcmRemainder.byteLength) throw this.pcmRemainder = /* @__PURE__ */ new Uint8Array(), Error("PCM \u6570\u636E\u672B\u5C3E\u4E0D\u662F\u5B8C\u6574\u7684 sample frame");
  }
  ensureWavDecoder(e, t2) {
    if (!this.wavDecoder) {
      let n2 = this.generation;
      this.wavDecoder = new he(e, (e2) => {
        n2 === this.generation && this.schedule(e2, t2);
      });
    }
    return this.wavDecoder;
  }
  async flushDecoder(e) {
    let t2 = this.context, n2 = this.config;
    if (!t2 || !n2) throw Error("\u5C1A\u672A\u6536\u5230\u6709\u6548\u7684 audio_config");
    if (n2.codec === "pcm") this.decodePcm(t2, n2, /* @__PURE__ */ new Uint8Array(), true, e);
    else if (n2.codec === "wav") {
      if (!this.wavDecoder) throw Error("WAV \u97F3\u9891\u7ED3\u675F\u524D\u672A\u6536\u5230\u6709\u6548\u6570\u636E");
      await this.wavDecoder.flush();
    } else this.decoder && await this.decoder.finish();
  }
  async ensureCompressedDecoder(e, t2, n2) {
    if (this.decoder) return this.decoder;
    let r2 = this.generation;
    if (t2.codec === "pcm" || t2.codec === "wav") throw Error("Expected a compressed codec");
    let i2 = await xe({
      codec: t2.codec,
      sampleRate: t2.sampleRate,
      channels: t2.channels,
      frameDurationMs: t2.frameDurationMs,
      ...this.codecOptions,
      onPcm: (e2) => {
        try {
          if (r2 !== this.generation || !this.context) return;
          this.assertMediaCapacity((e2.planes[0]?.length ?? 0) * e2.planes.length * 4);
          let t3 = this.context.createBuffer(e2.planes.length, e2.planes[0]?.length ?? 0, e2.sampleRate);
          for (let n3 = 0; n3 < e2.planes.length; n3++) t3.copyToChannel(new Float32Array(e2.planes[n3]), n3);
          this.schedule(t3, n2);
        } catch (e3) {
          r2 === this.generation && this.fail(e3);
        }
      },
      onError: (e2) => {
        r2 === this.generation && this.fail(e2);
      }
    });
    if (r2 !== this.generation) throw i2.close(), Error("Audio decoder superseded");
    return this.decoder = i2, i2;
  }
  schedule(e, t2) {
    if (!this.context || !this.ttsBus) return;
    let n2 = (e.length ?? Math.ceil(e.duration * (this.config?.sampleRate ?? 24e3))) * (e.numberOfChannels ?? this.config?.channels ?? 1) * 4;
    this.assertMediaCapacity(n2);
    let r2 = this.context.createBufferSource();
    r2.buffer = e, r2.connect(this.ttsBus);
    let i2 = Math.max(this.context.currentTime, this.nextStartTime);
    this.nextStartTime = i2 + e.duration;
    let a2 = this.generation;
    this.sources.add(r2), this.pendingPcmBytes += n2, t2.sourceCount++, r2.addEventListener("ended", () => {
      this.sources.delete(r2) && (this.pendingPcmBytes -= n2), t2.sourceCount--, r2.disconnect(), a2 === this.generation && this.tryComplete();
    }, { once: true });
    try {
      r2.start(i2), t2.firstStart ??= i2, t2.intervals.push({
        start: i2,
        end: this.nextStartTime
      }), this.observePlayback(false);
    } catch (e2) {
      throw this.sources.delete(r2) && (this.pendingPcmBytes -= n2), t2.sourceCount--, r2.disconnect(), e2;
    }
  }
  tryComplete() {
    let e = this.context;
    if (!e) return;
    this.observePlayback(false);
    let t2 = Infinity;
    for (let n3 of [...this.playbacks]) {
      if (!n3.inputEnded || n3.sourceCount > 0) continue;
      let r2 = n3.intervals.at(-1)?.end;
      if (r2 === void 0) {
        this.fail(/* @__PURE__ */ Error("Audio decoder produced no playable PCM"));
        return;
      }
      let i2 = (r2 - e.currentTime) * 1e3 + this.outputDelayMs;
      i2 <= 1e-3 && e.state === "running" ? this.finishPlayback(n3, "completed") : t2 = Math.min(t2, Math.max(10, Math.min(100, i2)));
    }
    if (Number.isFinite(t2) && !this.completionTimer) {
      let e2 = this.generation;
      this.completionTimer = setTimeout(() => {
        this.completionTimer = null, e2 === this.generation && this.tryComplete();
      }, t2);
    }
    if (!this.streamEnded || !this.streamActive || this.playbacks.size || this.sources.size) return;
    this.streamEnded = false, this.streamActive = false, this.nextStartTime = 0, this.resetDecoder();
    let n2 = this.streamOwner;
    this.streamOwner = null, n2 || this.callbacks.onSegmentComplete(), this.callbacks.onAudioEnd(), this.callbacks.onStreamSettled?.("completed", n2);
  }
  stop(e) {
    let t2 = this.streamActive, n2 = this.streamOwner;
    this.streamOwner = null;
    for (let t3 of [...this.playbacks]) this.finishPlayback(t3, e);
    this.receivingPlayback = null, this.generation++, this.streamActive = false, this.streamEnded = false, this.completionTimer && clearTimeout(this.completionTimer), this.completionTimer = null, this.nextStartTime = 0, this.operationQueue = Promise.resolve(), this.resetDecoder();
    for (let e2 of this.sources) {
      try {
        e2.stop();
      } catch {
      }
      e2.disconnect();
    }
    this.sources.clear(), this.pendingPcmBytes = 0, this.clearDelayTail(), t2 && this.callbacks.onAudioEnd(), (t2 || n2) && this.callbacks.onStreamSettled?.(e, n2);
  }
  fail(e) {
    this.callbacks.onError(e), this.stop("failed");
  }
  getPlaybackSnapshot() {
    let e = this.outputState(), t2 = [...this.playbacks].find((e2) => e2.firstStart !== null);
    return {
      playback: t2 ? this.playbackEvent(t2, e) : null,
      output: e
    };
  }
  outputState() {
    let e = this.context?.state ?? "uninitialized";
    return {
      muted: this.muted,
      volume: this.volume,
      suspended: e === "suspended" || String(e) === "interrupted",
      blocked: this.blocked,
      audible: e === "running" && !this.blocked && !this.muted && this.volume > 0,
      contextState: e,
      audioTimeMs: (this.context?.currentTime ?? 0) * 1e3,
      observedAtMs: performance.now(),
      outputDelayMs: this.outputDelayMs,
      timingSource: "audio-context"
    };
  }
  emitOutputState() {
    let e = this.outputState(), t2 = [
      e.muted,
      e.volume,
      e.contextState,
      e.blocked,
      e.outputDelayMs
    ].join("|");
    t2 !== this.lastOutputStateKey && (this.lastOutputStateKey = t2, this.callbacks.onOutputStateChanged?.(e));
  }
  async resumeContext(e) {
    try {
      e.state === "suspended" && await e.resume(), e === this.context && (this.blocked = e.state !== "running", this.emitOutputState());
    } catch (t2) {
      throw e === this.context && (this.blocked = true, this.emitOutputState()), t2;
    }
  }
  playbackEvent(e, t2 = this.outputState()) {
    let n2 = (e.firstStart ?? t2.audioTimeMs / 1e3) * 1e3, r2 = (t2.audioTimeMs - t2.outputDelayMs) / 1e3, i2 = (e.intervals.at(-1)?.end ?? n2 / 1e3) * 1e3;
    return {
      playbackId: e.id,
      utteranceId: e.utteranceId,
      ...e.owner ? { actionUnitId: e.owner.unitId } : {},
      generation: e.generation,
      audioTimeMs: t2.audioTimeMs,
      observedAtMs: t2.observedAtMs,
      positionMs: Math.max(0, Math.min(i2 - n2, t2.audioTimeMs - n2 - t2.outputDelayMs)),
      outputDelayMs: t2.outputDelayMs,
      timingSource: "audio-context",
      audible: t2.audible && e.started && e.intervals.some(({ start: e2, end: t3 }) => r2 >= e2 && r2 < t3)
    };
  }
  observePlayback(e) {
    if (!this.playbacks.size || !this.context) return;
    this.emitOutputState();
    let t2 = this.context.currentTime, n2 = performance.now(), r2 = Se;
    for (let i2 of this.playbacks) if (i2.firstStart !== null) for (!i2.started && this.context.state === "running" && t2 >= i2.firstStart ? (i2.started = true, i2.lastProgressAtMs = n2, this.callbacks.onPlaybackStarted?.(this.playbackEvent(i2))) : e && i2.started && n2 - i2.lastProgressAtMs >= 99 && (i2.lastProgressAtMs = n2, this.callbacks.onPlaybackProgress?.(this.playbackEvent(i2))), !i2.started && this.context.state === "running" && (r2 = Math.min(r2, Math.max(1, (i2.firstStart - t2) * 1e3))); i2.intervals.length > 1 && i2.intervals[0].end < t2 - this.outputDelayMs / 1e3; ) i2.intervals.shift();
    this.playbackTimer && n2 + r2 < this.playbackTimerDueAtMs - 1 && (clearTimeout(this.playbackTimer), this.playbackTimer = null), !this.playbackTimer && this.playbacks.size && (this.playbackTimerDueAtMs = n2 + r2, this.playbackTimer = setTimeout(() => {
      this.playbackTimer = null, this.observePlayback(true);
    }, r2));
  }
  finishPlayback(e, t2) {
    this.playbacks.delete(e) && (!this.playbacks.size && this.playbackTimer && (clearTimeout(this.playbackTimer), this.playbackTimer = null), this.callbacks.onPlaybackEnded?.({
      ...this.playbackEvent(e),
      audible: false,
      reason: t2
    }));
  }
  clearDelayTail() {
    let e = this.context;
    !e || e.state === "closed" || !this.ttsBus || !this.outputDelay || !this.mixBus || (this.ttsBus.disconnect(this.outputDelay), this.outputDelay.disconnect(), this.outputDelay = e.createDelay(x / 1e3), this.outputDelay.delayTime.value = this.outputDelayMs / 1e3, this.ttsBus.connect(this.outputDelay), this.outputDelay.connect(this.mixBus));
  }
  resetDecoder() {
    if (this.decoder) try {
      this.decoder.close();
    } catch {
    }
    this.decoder = null, this.wavDecoder?.close(), this.wavDecoder = null, this.pcmRemainder = /* @__PURE__ */ new Uint8Array(), this.decoderTimestampUs = 0;
  }
  applyGain() {
    this.gain && (this.gain.gain.value = this.muted ? 0 : this.volume);
  }
  releaseLipsyncTrack() {
    let e = this.lipsyncDestination;
    if (this.lipsyncDestination = null, e) {
      if (this.ttsBus) try {
        this.ttsBus.disconnect(e);
      } catch {
      }
      for (let t2 of e.stream.getTracks()) t2.stop();
    }
  }
  releaseAecReference() {
    let e = this.aecReferenceDestination, t2 = this.aecReferenceKeepAlive;
    if (this.aecReferenceDestination = null, this.aecReferenceKeepAlive = null, e && this.gain) try {
      this.gain.disconnect(e);
    } catch {
    }
    if (t2) {
      try {
        t2.stop();
      } catch {
      }
      try {
        t2.disconnect();
      } catch {
      }
    }
    if (e) for (let t3 of e.stream.getTracks()) t3.stop();
  }
  applyPreferredOutputDevice(e) {
    let t2 = this.outputDeviceQueue.then(async () => {
      this.context === e && this.appliedOutputDeviceId !== this.outputDeviceId && (await this.applyOutputDevice(e, this.outputDeviceId), this.context === e && (this.appliedOutputDeviceId = this.outputDeviceId));
    });
    return this.outputDeviceQueue = t2.catch(() => void 0), t2;
  }
  async applyOutputDevice(e, t2) {
    let n2 = e;
    if (typeof n2.setSinkId != "function") throw Error("\u5F53\u524D\u6D4F\u89C8\u5668\u4E0D\u652F\u6301\u97F3\u9891\u8F93\u51FA\u8BBE\u5907\u5207\u6362");
    await n2.setSinkId(t2);
  }
};
function ke(e) {
  if (typeof e != "string") throw TypeError("outputDeviceId \u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
  return e;
}
var Ae = {
  session: l.SessionProviderFailed,
  token: l.TokenProviderFailed,
  media: l.MediaAcquisitionFailed,
  signaling: l.SignalingFailed,
  transport: l.TransportFailed,
  protocol: l.ProtocolDecodeFailed,
  audio: l.AudioOutputFailed,
  server: l.ServerError,
  auth: l.AuthFailed
};
function S(e) {
  return {
    source: e.source,
    code: e.code ?? Ae[e.source],
    message: e.message,
    recoverable: e.recoverable ?? (e.source === "token" || e.source === "transport" || e.source === "protocol" || e.source === "audio" || e.source === "server" || e.source === "signaling"),
    ...e.cause === void 0 ? {} : { cause: e.cause },
    ...e.serverSource === void 0 ? {} : { serverSource: e.serverSource },
    ...e.recoveryAction === void 0 ? {} : { recoveryAction: e.recoveryAction }
  };
}
function je(e) {
  return e === void 0 ? c.Transport : e >= 4001 && e <= 4004 ? c.Displaced : e === 4401 ? c.Unauthorized : e === 4408 ? c.Transport : e === 1e3 || e === 1001 || e === 4400 || e === 4500 ? c.Server : c.Transport;
}
function Me(e) {
  return e === "server_shutdown" ? c.Server : e === "auth_failed" || e === "unauthorized" || e === "token_expired" ? c.Unauthorized : c.Displaced;
}
function Ne(e) {
  return e === c.User || e === c.Server || e === c.Transport;
}
function Pe(e, t2) {
  return t2 === 4400 || t2 === 4500 ? false : Ne(e);
}
function Fe(e, t2) {
  return t2 === "auth" && e !== "server_shutdown" ? "reauthenticate" : /decode|encoder|aec_unavailable/.test(e) ? "recreate_media" : /config|init_failed|unsupported|bad_|invalid/.test(e) ? "change_configuration" : e === "heartbeat_inactive" || /shutdown|unreachable|unavailable/.test(e) ? "retry_connection" : "none";
}
function Ie(e) {
  if (typeof e != "object" || !e) return false;
  let t2 = e;
  return typeof t2.kind == "string" && typeof t2.stop == "function";
}
function Le(e) {
  if (typeof e != "object" || !e) return false;
  let t2 = e;
  return typeof t2.getAudioTracks == "function" && typeof t2.getTracks == "function";
}
function Re(e) {
  return typeof e == "object" && !!e && e.type === "audio-node";
}
function C(e, t2) {
  if (!Ie(e)) return null;
  if (e.kind !== t2) throw TypeError(`${t2 === "audio" ? "\u97F3\u9891" : "\u89C6\u9891"}\u8F93\u5165\u9700\u8981 kind=${t2} \u7684 MediaStreamTrack\uFF0C\u5B9E\u9645\u4E3A kind=${e.kind}`);
  if (e.readyState === "ended") throw TypeError(`${t2 === "audio" ? "\u97F3\u9891" : "\u89C6\u9891"}\u8F93\u5165\u4E0D\u80FD\u4F7F\u7528\u5DF2\u7ED3\u675F\u7684 MediaStreamTrack`);
  return e;
}
function ze(e) {
  let t2 = e.getAudioTracks();
  if (t2.length !== 1) throw TypeError(`\u97F3\u9891 MediaStream \u5FC5\u987B\u6070\u597D\u5305\u542B\u4E00\u6761\u97F3\u9891\u8F68\uFF0C\u5B9E\u9645\u4E3A ${t2.length} \u6761`);
  let n2 = C(t2[0], "audio");
  if (!n2) throw TypeError("\u97F3\u9891 MediaStream \u6CA1\u6709\u53EF\u7528\u7684\u97F3\u9891\u8F68");
  return { track: n2 };
}
function Be(e) {
  let t2 = e.node;
  if (!t2 || typeof t2.connect != "function" || typeof t2.disconnect != "function") throw TypeError("AudioNodeInput.node \u5FC5\u987B\u662F\u6709\u6548\u7684 AudioNode");
  let n2 = t2.context;
  if (!n2 || typeof n2.createMediaStreamDestination != "function") throw Error("AudioNode \u6240\u5C5E AudioContext \u65E0\u6CD5\u521B\u5EFA MediaStream destination");
  return {
    node: t2,
    context: n2
  };
}
function Ve(e) {
  let { node: t2, context: n2 } = Be(e), r2 = n2.createMediaStreamDestination(), i2 = false;
  try {
    t2.connect(r2), i2 = true;
    let e2 = r2.stream.getAudioTracks();
    if (e2.length !== 1) throw Error(`AudioNode destination \u5FC5\u987B\u751F\u6210\u4E00\u6761\u97F3\u9891\u8F68\uFF0C\u5B9E\u9645\u4E3A ${e2.length} \u6761`);
    let n3 = C(e2[0], "audio");
    if (!n3) throw Error("AudioNode destination \u6CA1\u6709\u751F\u6210\u53EF\u7528\u7684\u97F3\u9891\u8F68");
    let a2 = false;
    return {
      track: n3,
      release: () => {
        if (!a2) {
          a2 = true;
          try {
            t2.disconnect(r2);
          } catch {
          }
          for (let e3 of r2.stream.getTracks()) e3.stop();
        }
      }
    };
  } catch (e2) {
    if (i2) try {
      t2.disconnect(r2);
    } catch {
    }
    for (let e3 of r2.stream.getTracks()) e3.stop();
    throw e2;
  }
}
function He(e) {
  let t2 = C(e, "audio");
  return t2 ? { track: t2 } : Le(e) ? ze(e) : null;
}
function Ue(e, t2, n2) {
  if (e === void 0 || e === false || Ie(e)) return false;
  if (Le(e)) {
    if (t2 === "audio") return false;
    throw TypeError("\u89C6\u9891\u8F93\u5165\u4E0D\u652F\u6301 MediaStream\uFF0C\u8BF7\u63D0\u4F9B\u5176\u4E2D\u4E00\u6761\u89C6\u9891 MediaStreamTrack");
  }
  if (Re(e)) {
    if (t2 === "audio") return false;
    throw TypeError("\u89C6\u9891\u8F93\u5165\u4E0D\u652F\u6301 AudioNodeInput");
  }
  if (e === true) return t2 !== "audio" || { echoCancellation: n2 === "browser" };
  if (typeof e != "object" || !e || Array.isArray(e)) throw TypeError(`${t2 === "audio" ? "\u97F3\u9891" : "\u89C6\u9891"}\u8F93\u5165\u7C7B\u578B\u65E0\u6548`);
  return t2 === "audio" ? {
    echoCancellation: n2 === "browser",
    ...e
  } : e;
}
function We() {
  let e = globalThis.navigator?.mediaDevices;
  if (!e?.getUserMedia) throw Error("\u5F53\u524D\u73AF\u5883\u4E0D\u652F\u6301\u5A92\u4F53\u91C7\u96C6\uFF1B\u8BF7\u5728\u5B89\u5168\u4E0A\u4E0B\u6587\u4E2D\u8FD0\u884C\uFF0C\u6216\u4F20\u5165 MediaStreamTrack");
  return (t2) => e.getUserMedia(t2);
}
function w(e) {
  for (let t2 of e) t2.stop();
}
function Ge(e, t2) {
  let n2 = e[0];
  return !n2 || n2.kind !== t2 || n2.readyState === "ended" ? null : n2;
}
async function Ke(e, t2, n2 = "browser") {
  let r2 = e.audio !== void 0 && e.audio !== false, i2 = e.video !== void 0 && e.video !== false;
  if (!r2 && !i2) throw TypeError("audio \u548C video \u81F3\u5C11\u9700\u8981\u542F\u7528\u4E00\u8DEF\u5A92\u4F53\u8F93\u5165");
  let a2 = i2 ? C(e.video, "video") : null, o2 = r2 && Re(e.audio) ? e.audio : null;
  o2 && Be(o2);
  let s2 = r2 && !o2 ? He(e.audio) : null, c2, l2;
  try {
    c2 = Ue(e.audio, "audio", n2), l2 = Ue(e.video, "video", n2);
  } catch (e2) {
    throw s2?.release?.(), e2;
  }
  if (c2 === false && l2 === false) return o2 && (s2 = Ve(o2)), {
    audioTrack: s2?.track ?? null,
    videoTrack: a2,
    ownedTracks: [],
    ...s2?.release ? { releaseAudioInput: s2.release } : {}
  };
  let u2;
  try {
    u2 = await (t2 ?? We())({
      audio: c2,
      video: l2
    });
  } catch (e2) {
    throw s2?.release?.(), e2;
  }
  let d2 = u2.getTracks(), f2 = c2 === false ? null : Ge(u2.getAudioTracks(), "audio"), p2 = l2 === false ? null : Ge(u2.getVideoTracks(), "video");
  if (c2 !== false && !f2) throw w(d2), s2?.release?.(), Error("\u5A92\u4F53\u91C7\u96C6\u6210\u529F\uFF0C\u4F46\u6CA1\u6709\u5F97\u5230\u53EF\u7528\u7684\u97F3\u9891\u8F68");
  if (l2 !== false && !p2) throw w(d2), s2?.release?.(), Error("\u5A92\u4F53\u91C7\u96C6\u6210\u529F\uFF0C\u4F46\u6CA1\u6709\u5F97\u5230\u53EF\u7528\u7684\u89C6\u9891\u8F68");
  if (o2) try {
    s2 = Ve(o2);
  } catch (e2) {
    throw w(d2), e2;
  }
  let m2 = [f2, p2].filter((e2) => e2 !== null), h2 = new Set(m2);
  for (let e2 of d2) h2.has(e2) || e2.stop();
  return {
    audioTrack: s2?.track ?? f2,
    videoTrack: a2 ?? p2,
    ownedTracks: m2,
    ...s2?.release ? { releaseAudioInput: s2.release } : {}
  };
}
var qe = 33554432;
var Je = new TextDecoder("utf-8", { fatal: true });
var Ye = class {
  onImage;
  onError;
  pending = null;
  constructor(e, t2) {
    this.onImage = e, this.onError = t2;
  }
  push(e) {
    let t2 = e.status;
    if (t2 === 0) {
      this.start(e.data);
      return;
    }
    if (t2 === 1) {
      this.append(e.data);
      return;
    }
    if (t2 === 2) {
      this.finish();
      return;
    }
    this.fail("img_display status \u5FC5\u987B\u4E3A 0\u30011 \u6216 2");
  }
  reset() {
    this.pending = null;
  }
  start(e) {
    this.reset();
    let t2 = Xe(e);
    if (!t2) {
      this.fail("img_display \u56FE\u7247\u5934\u5FC5\u987B\u662F\u4E8C\u8FDB\u5236\u6570\u636E");
      return;
    }
    let n2;
    try {
      n2 = Je.decode(t2);
    } catch {
      this.fail("img_display \u56FE\u7247\u5934\u4E0D\u662F\u6709\u6548\u7684 UTF-8");
      return;
    }
    let r2 = n2.lastIndexOf(":");
    if (!n2.startsWith("HEADER:") || r2 < 7) {
      this.fail("img_display \u56FE\u7247\u5934\u683C\u5F0F\u65E0\u6548");
      return;
    }
    let i2 = n2.slice(7, r2), a2 = n2.slice(r2 + 1);
    if (!i2 || !/^(0|[1-9]\d*)$/.test(a2)) {
      this.fail("img_display \u56FE\u7247\u540D\u79F0\u6216\u58F0\u660E\u5927\u5C0F\u65E0\u6548");
      return;
    }
    let o2 = Number(a2);
    if (!Number.isSafeInteger(o2) || o2 > 33554432) {
      this.fail(`img_display \u56FE\u7247\u5927\u5C0F\u4E0D\u5F97\u8D85\u8FC7 ${qe} \u5B57\u8282`);
      return;
    }
    this.pending = {
      fileName: i2,
      declaredSize: o2,
      receivedSize: 0,
      chunks: []
    };
  }
  append(e) {
    if (!this.pending) {
      this.fail("img_display \u7F3A\u5C11\u56FE\u7247\u5934");
      return;
    }
    let t2 = Xe(e);
    if (!t2) {
      this.fail("img_display \u56FE\u7247\u5206\u7247\u5FC5\u987B\u662F\u4E8C\u8FDB\u5236\u6570\u636E");
      return;
    }
    if (t2.byteLength > this.pending.declaredSize - this.pending.receivedSize) {
      this.fail("img_display \u56FE\u7247\u5206\u7247\u8D85\u8FC7\u58F0\u660E\u5927\u5C0F");
      return;
    }
    let n2 = new Uint8Array(t2);
    this.pending.chunks.push(n2), this.pending.receivedSize += n2.byteLength;
  }
  finish() {
    let e = this.pending;
    if (!e) {
      this.fail("img_display \u7F3A\u5C11\u56FE\u7247\u5934");
      return;
    }
    if (e.receivedSize !== e.declaredSize) {
      this.fail("img_display \u56FE\u7247\u5B9E\u9645\u957F\u5EA6\u4E0E\u58F0\u660E\u5927\u5C0F\u4E0D\u4E00\u81F4");
      return;
    }
    let t2 = Ze(e.chunks, e.receivedSize), n2 = Qe(t2, e.fileName), r2 = {
      blob: new Blob([t2], { type: n2 }),
      fileName: e.fileName
    };
    this.reset(), this.onImage(r2);
  }
  fail(e) {
    this.reset(), this.onError(e);
  }
};
function Xe(e) {
  return e instanceof Uint8Array ? e : e instanceof ArrayBuffer ? new Uint8Array(e) : ArrayBuffer.isView(e) ? new Uint8Array(e.buffer, e.byteOffset, e.byteLength) : null;
}
function Ze(e, t2) {
  let n2 = new Uint8Array(t2), r2 = 0;
  for (let t3 of e) n2.set(t3, r2), r2 += t3.byteLength;
  return n2;
}
function Qe(e, t2) {
  if ($e(e, [
    255,
    216,
    255
  ])) return "image/jpeg";
  if ($e(e, [
    137,
    80,
    78,
    71,
    13,
    10,
    26,
    10
  ])) return "image/png";
  if (T(e, "GIF87a") || T(e, "GIF89a")) return "image/gif";
  if (T(e, "RIFF") && et(e, 8, "WEBP")) return "image/webp";
  if (T(e, "BM")) return "image/bmp";
  switch (t2.match(/\.([^.]+)$/)?.[1]?.toLowerCase()) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "png":
      return "image/png";
    case "gif":
      return "image/gif";
    case "webp":
      return "image/webp";
    case "bmp":
      return "image/bmp";
    default:
      return "application/octet-stream";
  }
}
function $e(e, t2) {
  return t2.every((t3, n2) => e[n2] === t3);
}
function T(e, t2) {
  return et(e, 0, t2);
}
function et(e, t2, n2) {
  if (e.byteLength < t2 + n2.length) return false;
  for (let r2 = 0; r2 < n2.length; r2 += 1) if (e[t2 + r2] !== n2.charCodeAt(r2)) return false;
  return true;
}
function E(e) {
  return typeof e == "object" && e && !Array.isArray(e) ? e : null;
}
function tt(e) {
  let t2 = [], n2 = [];
  for (let r2 of [
    "chat",
    "status",
    "vrma_play",
    "expression_play",
    "img_display",
    "audio"
  ]) {
    if (!(r2 in e)) continue;
    let i2 = E(e[r2]);
    if (r2 === "chat" && Array.isArray(e[r2]) && (i2 = { data: e[r2] }), !i2) {
      n2.push(`sync_data.${r2} must be an object`);
      continue;
    }
    if (r2 === "chat" && !Array.isArray(i2.data)) {
      n2.push("sync_data.chat.data must be an array");
      continue;
    }
    if (r2 === "status") {
      let e2 = E(i2.data)?.ai_status, t3 = i2.ai_status;
      if (t3 !== void 0 && e2 !== void 0 && t3 !== e2) {
        n2.push("sync_data.status has conflicting values");
        continue;
      }
      let r3 = t3 ?? e2;
      if (typeof r3 != "string" || !r3.trim()) {
        n2.push("sync_data.status.ai_status must be a non-empty string");
        continue;
      }
      i2 = { data: { ai_status: r3 } };
    }
    t2.push({
      ...i2,
      type: r2
    });
  }
  return {
    messages: t2,
    errors: n2
  };
}
var nt = 3e4;
var rt = class {
  callbacks;
  queue = [];
  active = null;
  receivingStandalone = null;
  units = /* @__PURE__ */ new Map();
  tombstones = /* @__PURE__ */ new Set();
  sequence = 0;
  serverGeneration = null;
  lastClearGeneration = null;
  bufferedBytes = 0;
  resetting = false;
  closed = false;
  constructor(e) {
    this.callbacks = e;
  }
  get pendingBytes() {
    return this.bufferedBytes;
  }
  audio(e, t2, n2) {
    if (this.closed) return;
    let r2 = this.receivingStandalone;
    if (!r2) {
      if (this.queue.length >= 32) {
        this.overflow();
        return;
      }
      r2 = this.newItem("standalone", `audio-${this.sequence + 1}`, null, {}), this.receivingStandalone = r2, this.queue.push(r2);
    }
    this.addAudio(r2, e, t2, n2) && (t2 === 2 && (r2.ended = true, this.receivingStandalone = null, this.disarm(r2)), this.activate(), this.active === r2 && this.drainAudio(r2));
  }
  unit(e) {
    if (this.closed) return;
    let t2 = e.action_unit_id, n2 = e.status, r2 = e.generation;
    if (typeof t2 != "string" || !t2.trim() || t2.length > 256 || ![
      0,
      1,
      2
    ].includes(n2) || r2 !== void 0 && !it(r2)) {
      this.callbacks.error("action_unit_invalid", "Invalid action unit identity/status/generation");
      return;
    }
    if (!this.acceptGeneration(r2)) return;
    let i2 = typeof r2 == "number" ? r2 : null, a2 = this.key(t2, i2);
    if (this.tombstones.has(a2)) return;
    let o2 = this.units.get(a2);
    if (n2 === 0) {
      if (o2) return;
      if (this.units.size >= 32) {
        this.overflow();
        return;
      }
      o2 = this.newItem("unit", t2, i2, {
        chat: e.chat,
        vrma_play: e.vrma_play,
        expression_play: e.expression_play
      }), o2.hasAudio = "audio" in e, o2.audioDone = !o2.hasAudio, o2.hasImage = "img_display" in e, o2.imageDone = !o2.hasImage, o2.imageEnded = !o2.hasImage, this.units.set(a2, o2), this.queue.push(o2);
    } else if (!o2) {
      this.callbacks.error("action_unit_unknown", "Action unit packet has no start");
      return;
    }
    if (!(!o2 || o2.terminal)) {
      if (o2.ended) {
        n2 !== 2 && this.callbacks.error("action_unit_after_end", "Data received after unit end");
        return;
      }
      if (this.arm(o2), "audio" in e) {
        let t3 = E(e.audio), n3 = at(t3?.data);
        if (!o2.hasAudio || !t3 || ![
          0,
          1,
          2
        ].includes(t3.status) || !n3 && (t3.status !== 2 || t3.data != null)) {
          this.fail(o2, "action_unit_audio_invalid");
          return;
        }
        if (o2.audioEnded) {
          if ((t3.status !== 2 || (n3?.byteLength ?? 0) > 0) && this.fail(o2, "action_unit_audio_after_end"), o2.terminal) return;
        } else if (!this.addAudio(o2, n3 ?? /* @__PURE__ */ new Uint8Array(), t3.status, typeof t3.utterance_id == "string" ? { utteranceId: t3.utterance_id } : void 0)) return;
      }
      if ("img_display" in e) {
        let t3 = E(e.img_display);
        if (!o2.hasImage || !t3 || ![
          0,
          1,
          2
        ].includes(t3.status)) {
          this.fail(o2, "action_unit_image_invalid");
          return;
        }
        if (o2.imageEnded) {
          if (t3.status !== 2 && this.fail(o2, "action_unit_image_after_end"), o2.terminal) return;
        } else {
          let e2 = at(t3.data);
          if (!this.reserve(o2, e2?.byteLength ?? 0)) return;
          o2.imageBytes += e2?.byteLength ?? 0, o2.images.push({
            ...t3,
            ...e2 ? { data: e2.slice() } : {}
          }), t3.status === 2 && (o2.imageEnded = true);
        }
      }
      if (n2 === 2 && (o2.ended = true, this.disarm(o2), o2.hasAudio && !o2.audioEnded || !o2.imageEnded)) {
        this.fail(o2, "action_unit_incomplete");
        return;
      }
      this.activate(), this.active === o2 && this.drain(o2);
    }
  }
  audioSettled(e, t2) {
    let n2 = this.active;
    if (!(!n2 || this.resetting || n2.terminal) && !(t2 ? n2.token !== t2.token : n2.kind !== "standalone")) {
      if (e !== "completed") {
        this.terminate(n2, e, e === "failed" ? "action_unit_audio_failed" : void 0);
        return;
      }
      n2.audioDone = true, this.maybeComplete(n2);
    }
  }
  control(e) {
    if (e.action !== 2) {
      this.callbacks.error("action_unit_control_invalid", "Only stop-and-clear is supported");
      return;
    }
    let t2 = e.generation;
    if (t2 !== void 0 && !it(t2)) {
      this.callbacks.error("action_unit_control_invalid", "Invalid unit generation");
      return;
    }
    if (typeof t2 == "number") {
      if (this.serverGeneration !== null && t2 < this.serverGeneration || this.lastClearGeneration === t2) return;
      this.serverGeneration = t2, this.lastClearGeneration = t2;
    } else if (this.serverGeneration !== null) {
      this.callbacks.error("action_unit_generation_missing", "Generation required after versioned units");
      return;
    }
    this.reset("interrupted", true);
  }
  interrupt() {
    let e = !!this.active;
    this.reset("interrupted"), e || this.callbacks.stopAudio();
  }
  reconfigure() {
    this.reset("reset");
  }
  close() {
    this.closed = true, this.reset("reset");
  }
  acceptGeneration(e) {
    if (e === void 0) return this.serverGeneration === null || (this.callbacks.error("action_unit_generation_missing", "Generation required after versioned units"), false);
    let t2 = e;
    return this.serverGeneration !== null && t2 < this.serverGeneration ? false : (this.serverGeneration !== null && t2 > this.serverGeneration && (this.reset("reset", true), this.lastClearGeneration = t2), this.serverGeneration = t2, true);
  }
  newItem(e, t2, n2, r2) {
    let i2 = {
      token: ++this.sequence,
      kind: e,
      id: t2,
      generation: n2,
      initial: r2,
      ended: false,
      audioEnded: false,
      audioDone: false,
      hasAudio: true,
      hasImage: false,
      imageDone: true,
      imageEnded: true,
      imageBytes: 0,
      audio: [],
      images: [],
      bytes: 0,
      renders: 0,
      controller: new AbortController(),
      timer: null,
      renderTimers: /* @__PURE__ */ new Set(),
      assembler: null,
      terminal: false
    };
    return this.arm(i2), i2;
  }
  addAudio(e, t2, n2, r2) {
    return this.reserve(e, t2.byteLength) ? (e.audio.push({
      data: t2.slice(),
      status: n2,
      ...r2 ? { metadata: r2 } : {}
    }), n2 === 2 && (e.audioEnded = true), this.arm(e), true) : false;
  }
  reserve(e, t2) {
    return this.bufferedBytes += t2, e.bytes += t2, this.bufferedBytes + (this.callbacks.pendingPcmBytes?.() ?? 0) > 67108864 ? (this.overflow(), false) : true;
  }
  activate() {
    if (this.active || this.resetting || this.closed) return;
    let e = this.queue[0];
    if (e) {
      if (this.active = e, e.kind === "unit") {
        let t2 = [E(e.initial.vrma_play)?.parameters, E(e.initial.expression_play)?.parameters];
        if ((e.hasImage || t2.some((e2) => {
          let t3 = E(e2)?.actionName;
          return typeof t3 == "string" && !!t3.trim();
        })) && !this.callbacks.renderer) {
          this.fail(e, "action_unit_renderer_required");
          return;
        }
        if (!this.ack(e, 0)) {
          this.fail(e, "action_unit_ack_failed");
          return;
        }
        this.callbacks.event?.({
          unitId: e.id,
          generation: e.generation,
          state: "started"
        });
        let n2 = E(e.initial.chat)?.data ?? e.initial.chat;
        n2 !== void 0 && this.callbacks.chat(n2);
        let r2 = E(t2[0]);
        typeof r2?.actionName == "string" && r2.actionName.trim() && this.render(e, {
          kind: "action",
          action: r2
        }, r2.loop === true ? "applied" : "finished");
        let i2 = E(t2[1]);
        typeof i2?.actionName == "string" && i2.actionName.trim() && this.render(e, {
          kind: "expression",
          expression: i2
        }, "finished"), e.hasImage && (e.assembler = new Ye((t3) => {
          this.isActive(e) && (e.imageDone = true, this.consume(e, e.imageBytes), e.imageBytes = 0, this.render(e, {
            kind: "image",
            image: t3
          }, "applied"));
        }, () => this.fail(e, "action_unit_image_invalid")));
      }
      this.drain(e);
    }
  }
  drain(e) {
    if (this.isActive(e)) {
      for (; e.images.length && this.isActive(e); ) {
        let t2 = e.images.shift();
        e.imageDone && t2.status === 2 || e.assembler?.push(t2);
      }
      this.drainAudio(e), this.maybeComplete(e);
    }
  }
  drainAudio(e) {
    if (this.isActive(e)) for (; e.audio.length && this.isActive(e); ) {
      let t2 = e.audio.shift(), n2;
      if (e.kind === "unit") {
        if (!t2.data.byteLength && t2.status === 2 && !e.initialAudioStarted) {
          e.audioDone = true;
          continue;
        }
        e.initialAudioStarted = true;
        let r2 = {
          kind: "actionUnit",
          unitId: e.id,
          generation: e.generation,
          token: e.token
        };
        n2 = this.callbacks.feed(t2.data, t2.status, {
          ...t2.metadata,
          owner: r2
        });
      } else n2 = t2.metadata ? this.callbacks.feed(t2.data, t2.status, t2.metadata) : this.callbacks.feed(t2.data, t2.status);
      n2 && typeof n2.then == "function" ? n2.then(() => {
        e.terminal || this.consume(e, t2.data.byteLength);
      }, () => this.fail(e, "action_unit_audio_failed")) : this.consume(e, t2.data.byteLength);
    }
  }
  render(e, t2, n2) {
    if (!this.isActive(e)) return;
    let r2 = this.callbacks.renderer;
    if (!r2) {
      this.fail(e, "action_unit_renderer_required");
      return;
    }
    e.renders++;
    let i2 = setTimeout(() => this.fail(e, "action_unit_renderer_timeout"), nt);
    e.renderTimers.add(i2), Promise.resolve().then(() => {
      if (this.isActive(e)) return r2(t2, {
        unitId: e.id,
        signal: e.controller.signal,
        completion: n2
      });
    }).then(() => {
      clearTimeout(i2), e.renderTimers.delete(i2), this.isActive(e) && (e.renders--, this.maybeComplete(e));
    }, () => {
      clearTimeout(i2), e.renderTimers.delete(i2), this.isActive(e) && this.fail(e, "action_unit_renderer_failed");
    });
  }
  maybeComplete(e) {
    if (!(!this.isActive(e) || !e.ended || !e.audioDone || !e.imageDone || e.renders)) {
      if (e.kind === "unit" && !this.ack(e, 2)) {
        this.fail(e, "action_unit_ack_failed");
        return;
      }
      this.terminate(e, "completed");
    }
  }
  ack(e, t2) {
    return this.callbacks.send({
      type: "action_unit_status",
      status: t2,
      action_unit_id: e.id,
      ...e.generation === null ? {} : { generation: e.generation }
    });
  }
  fail(e, t2) {
    if (e.terminal) return;
    this.callbacks.error(t2, `Media item ${e.id} failed: ${t2}`);
    let n2 = this.active === e;
    this.terminate(e, "failed", t2, false), n2 && this.callbacks.stopAudio(), this.activate();
  }
  terminate(e, t2, n2, r2 = true) {
    if (!e.terminal) {
      e.terminal = true, this.disarm(e);
      for (let t3 of e.renderTimers) clearTimeout(t3);
      if (e.renderTimers.clear(), e.controller.abort(), e.assembler?.reset(), this.bufferedBytes -= e.bytes, e.bytes = 0, e.audio = [], e.images = [], this.queue = this.queue.filter((t3) => t3 !== e), this.active === e && (this.active = null), this.receivingStandalone === e && (this.receivingStandalone = null), e.kind === "unit") {
        let r3 = this.key(e.id, e.generation);
        this.units.delete(r3), this.tombstones.add(r3), this.tombstones.size > 1024 && this.tombstones.delete(this.tombstones.values().next().value), this.callbacks.event?.({
          unitId: e.id,
          generation: e.generation,
          state: t2,
          ...n2 ? { code: n2 } : {}
        });
      }
      r2 && this.activate();
    }
  }
  reset(e, t2 = false) {
    this.resetting = true;
    let n2 = this.active && (!t2 || this.active.kind === "unit");
    for (let n3 of [...this.queue]) (!t2 || n3.kind === "unit") && this.terminate(n3, e, void 0, false);
    n2 && this.callbacks.stopAudio(), this.resetting = false, this.activate();
  }
  overflow() {
    this.callbacks.error("media_queue_overflow", "Media queue exceeded its bounded capacity"), this.closed = true, this.reset("reset"), this.callbacks.fatal?.();
  }
  consume(e, t2) {
    e.bytes -= t2, this.bufferedBytes -= t2;
  }
  key(e, t2) {
    return JSON.stringify([t2, e]);
  }
  isActive(e) {
    return !e.terminal && this.active === e && !this.closed;
  }
  arm(e) {
    this.disarm(e), !(e.ended || e.terminal) && (e.timer = setTimeout(() => this.fail(e, "media_receive_timeout"), nt));
  }
  disarm(e) {
    e.timer && clearTimeout(e.timer), e.timer = null;
  }
};
function it(e) {
  return typeof e == "number" && Number.isSafeInteger(e) && e >= 0;
}
function at(e) {
  return e instanceof Uint8Array ? e : e instanceof ArrayBuffer ? new Uint8Array(e) : null;
}
function D(e) {
  if (typeof e != "object" || !e) return false;
  let t2 = Object.getPrototypeOf(e);
  return t2 === Object.prototype || t2 === null;
}
function O(e) {
  return typeof e == "string" && e.trim().length > 0;
}
function k(e) {
  return typeof e == "string" || typeof e == "number" && Number.isFinite(e);
}
function A(e, t2) {
  return Object.prototype.hasOwnProperty.call(e, t2);
}
function ot(e) {
  return Object.values(e).every((e2) => typeof e2 == "string");
}
function j(e, t2, n2) {
  return {
    kind: "invalid",
    reason: e,
    ...t2 === void 0 ? {} : { server: t2 },
    ...n2 === void 0 ? {} : { id: n2 }
  };
}
function st(e) {
  if (!D(e) || e.type !== "mcp") return j("\u6D88\u606F\u5FC5\u987B\u662F type=mcp \u7684\u666E\u901A\u5BF9\u8C61");
  if (!D(e.data)) return j("MCP \u4FE1\u5C01 data \u5FC5\u987B\u662F\u666E\u901A\u5BF9\u8C61");
  let t2 = e.data, n2 = O(t2.server) ? t2.server : void 0, r2 = D(t2.data) ? t2.data : void 0, i2 = r2 && k(r2.id) ? r2.id : void 0;
  if (n2 === void 0) return j("MCP server \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  if (t2.target !== void 0 && !D(t2.target)) return j("MCP target \u5FC5\u987B\u662F\u666E\u901A\u5BF9\u8C61", n2, i2);
  if (t2.headers !== void 0 && (!D(t2.headers) || !ot(t2.headers))) return j("MCP headers \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u503C\u7684\u666E\u901A\u5BF9\u8C61", n2, i2);
  if (r2 === void 0) return j("MCP data \u5FC5\u987B\u662F\u666E\u901A\u5BF9\u8C61", n2);
  if (r2.jsonrpc !== "2.0") return j("JSON-RPC jsonrpc \u5FC5\u987B\u4E3A 2.0", n2, i2);
  if (!O(r2.method)) return j("JSON-RPC method \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32", n2, i2);
  let a2 = A(r2, "id");
  if (a2 && !k(r2.id)) return j("JSON-RPC id \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6216\u6709\u9650\u6570\u5B57", n2);
  let o2 = {
    server: n2,
    ...t2.target === void 0 ? {} : { target: t2.target },
    ...t2.headers === void 0 ? {} : { headers: t2.headers },
    data: r2
  };
  return a2 ? {
    kind: "request",
    request: o2,
    id: r2.id
  } : {
    kind: "notification",
    request: o2
  };
}
function ct(e) {
  return {
    jsonrpc: "2.0",
    id: e,
    error: {
      code: -32600,
      message: "Invalid Request"
    }
  };
}
function lt(e) {
  return {
    jsonrpc: "2.0",
    id: e,
    error: {
      code: -32603,
      message: "Internal Error"
    }
  };
}
function ut(e, t2) {
  return D(e) ? e.jsonrpc === "2.0" ? !k(e.id) || e.id !== t2 ? {
    valid: false,
    reason: "MCP handler \u54CD\u5E94 id \u4E0E\u8BF7\u6C42\u4E0D\u5339\u914D"
  } : A(e, "result") === A(e, "error") ? {
    valid: false,
    reason: "MCP handler \u54CD\u5E94\u5FC5\u987B\u4E14\u53EA\u80FD\u5305\u542B result \u6216 error"
  } : {
    valid: true,
    response: e
  } : {
    valid: false,
    reason: "MCP handler \u54CD\u5E94 jsonrpc \u5FC5\u987B\u4E3A 2.0"
  } : {
    valid: false,
    reason: "MCP handler \u54CD\u5E94\u5FC5\u987B\u662F\u666E\u901A\u5BF9\u8C61"
  };
}
function M(e, t2) {
  if (!O(e)) throw TypeError("MCP server \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  return {
    type: "mcp",
    data: {
      server: e,
      data: t2
    }
  };
}
function N(e) {
  try {
    let t2 = JSON.stringify(e);
    return t2 === void 0 ? {
      ok: false,
      reason: "not_serializable"
    } : {
      ok: true,
      json: t2,
      byteLength: new TextEncoder().encode(t2).byteLength
    };
  } catch {
    return {
      ok: false,
      reason: "not_serializable"
    };
  }
}
function P(e) {
  return typeof e == "object" && e && !Array.isArray(e) ? e : null;
}
function dt(e) {
  return e instanceof Uint8Array ? e : e instanceof ArrayBuffer ? new Uint8Array(e) : null;
}
var ft = class {
  output;
  callbacks;
  imageAssembler;
  media;
  firstStatusHandled = false;
  constructor(e, t2) {
    this.output = e, this.callbacks = t2, this.imageAssembler = new Ye((e2) => this.callbacks.onImage(e2), (e2) => this.reportProtocolError("image_protocol_error", e2)), this.media = new rt({
      feed: (e2, t3, n2) => n2 ? this.output.feed(e2, t3, n2) : this.output.feed(e2, t3),
      stopAudio: () => this.output.interrupt(),
      send: t2.send,
      chat: (e2) => this.handleChat(e2),
      ...t2.onActionUnit ? { event: t2.onActionUnit } : {},
      ...t2.actionUnitRenderer ? { renderer: t2.actionUnitRenderer } : {},
      error: (e2, t3) => this.reportProtocolError(e2, t3),
      ...t2.onFatal ? { fatal: t2.onFatal } : {},
      pendingPcmBytes: () => this.output.queuedPcmBytes ?? 0
    }), this.output.setPendingMediaBytesReader?.(() => this.media.pendingBytes);
  }
  handle(t2) {
    try {
      let n2 = typeof t2 == "string" ? JSON.parse(t2) : decode(new Uint8Array(t2));
      this.dispatch(P(n2));
    } catch (e) {
      this.callbacks.onError(S({
        source: "protocol",
        message: "\u65E0\u6CD5\u89E3\u6790\u670D\u52A1\u7AEF\u6D88\u606F",
        cause: e
      }));
    }
  }
  close() {
    this.media.close(), this.output.setPendingMediaBytesReader?.(() => 0), this.imageAssembler.reset();
  }
  audioSettled(e, t2) {
    this.media.audioSettled(e, t2);
  }
  dispatch(e) {
    if (!e || typeof e.type != "string" || !e.type.trim()) {
      this.reportProtocolError("protocol_message_invalid", "\u670D\u52A1\u7AEF\u6D88\u606F\u7F3A\u5C11\u6709\u6548 type");
      return;
    }
    switch (e.type) {
      case "audio_config":
        this.handleAudioConfig(e);
        break;
      case "audio":
        this.handleAudio(e);
        break;
      case "chat":
        this.handleChat(e.data);
        break;
      case "audio_control":
        e.action === 2 && this.media.interrupt();
        break;
      case "sync_data": {
        let t2 = tt(e);
        for (let e2 of t2.errors) this.reportProtocolError("sync_data_invalid", e2);
        for (let e2 of t2.messages) this.dispatch(e2);
        break;
      }
      case "action_unit":
        this.media.unit(e);
        break;
      case "action_unit_control":
        this.media.control(e);
        break;
      case "status":
        this.handleStatus(e);
        break;
      case "vrma_play":
      case "vrma_stop":
      case "expression_play":
      case "eye_tracking_target":
        this.handleCharacterAction(e);
        break;
      case "img_display":
        this.imageAssembler.push(e);
        break;
      case "mcp":
        this.handleMcp(e);
        break;
      case "heartbeat.ping":
        this.handleHeartbeat(e);
        break;
      case "heartbeat.pong":
        this.handleHeartbeatPong(e);
        break;
      case "error":
        this.handleServerError(e);
        break;
      default:
        this.callbacks.onUnhandledMessage(e);
    }
  }
  handleAudioConfig(e) {
    let t2 = e.format, n2 = e.encoder ?? "";
    if (t2 !== "pcm" && t2 !== "wav" || ![
      "",
      "opus",
      "mp3",
      "aac-lc"
    ].includes(n2)) {
      this.reportProtocolError("audio_config_invalid", "audio_config \u5305\u542B\u4E0D\u652F\u6301\u7684 format \u6216 encoder \u7EC4\u5408");
      return;
    }
    let r2 = e.dtype;
    if (r2 !== 16 && r2 !== -32) {
      this.reportProtocolError("audio_config_invalid", "audio_config dtype \u4EC5\u652F\u6301 16 \u6216 -32");
      return;
    }
    let i2 = e.sample_rate, a2 = e.channels, o2 = e.frame_duration_ms ?? 20;
    if (!I(i2) || !I(a2) || typeof o2 != "number" || !Number.isFinite(o2) || o2 <= 0) {
      this.reportProtocolError("audio_config_invalid", "audio_config \u5305\u542B\u975E\u6CD5\u97F3\u9891\u53C2\u6570");
      return;
    }
    let s2 = {
      codec: n2 === "opus" || n2 === "mp3" || n2 === "aac-lc" ? n2 : t2,
      sampleRate: i2,
      channels: a2,
      dtype: r2,
      frameDurationMs: o2
    };
    try {
      this.media.reconfigure(), this.output.configure(s2);
    } catch (e2) {
      this.callbacks.onError(S({
        source: "audio",
        message: e2 instanceof Error ? e2.message : String(e2),
        cause: e2
      }));
    }
  }
  handleAudio(e) {
    let t2 = e.status, n2 = dt(e.data);
    if (t2 !== 0 && t2 !== 1 && t2 !== 2 || n2 === null && (t2 !== 2 || e.data != null) || t2 !== 2 && n2?.byteLength === 0) {
      this.reportProtocolError("audio_message_invalid", "audio \u6D88\u606F\u5305\u542B\u975E\u6CD5 data \u6216 status");
      return;
    }
    let r2 = e.utterance_id;
    if (r2 !== void 0 && (typeof r2 != "string" || !r2.trim())) {
      this.reportProtocolError("audio_message_invalid", "audio \u6D88\u606F\u5305\u542B\u975E\u6CD5 utterance_id");
      return;
    }
    let i2 = e.sample_rate, a2 = e.sample_count;
    if (i2 !== void 0 && !I(i2) || a2 !== void 0 && (!Number.isInteger(a2) || a2 < 0)) {
      this.reportProtocolError("audio_message_invalid", "audio \u6D88\u606F\u5305\u542B\u975E\u6CD5 sample \u5143\u6570\u636E");
      return;
    }
    let o2 = {
      ...typeof r2 == "string" ? { utteranceId: r2 } : {},
      ...typeof i2 == "number" ? { sampleRate: i2 } : {},
      ...typeof a2 == "number" ? { sampleCount: a2 } : {}
    };
    this.media.audio(n2 ?? /* @__PURE__ */ new Uint8Array(), t2, Object.keys(o2).length ? o2 : void 0);
  }
  handleChat(e) {
    let t2 = e;
    if (typeof e == "string") try {
      t2 = JSON.parse(e);
    } catch (e2) {
      this.callbacks.onError(S({
        source: "protocol",
        message: "\u65E0\u6CD5\u89E3\u6790 chat \u6D88\u606F",
        cause: e2
      }));
      return;
    }
    let n2 = Array.isArray(t2) ? t2 : [t2], r2 = [];
    for (let e2 of n2) {
      let t3 = P(e2);
      if (!t3 || typeof t3.role != "string" || typeof t3.content != "string" || !t3.role || !t3.content) continue;
      let n3 = t3.message_id ?? t3.id;
      r2.push({
        role: t3.role,
        content: t3.content,
        speakerId: typeof t3.speaker_id == "string" && t3.speaker_id ? t3.speaker_id : "unknown",
        ...typeof n3 == "string" && n3 ? { id: n3 } : {}
      });
    }
    r2.length > 0 && this.callbacks.onChat(r2);
  }
  handleStatus(e) {
    let t2 = P(e.data)?.ai_status;
    if (typeof t2 != "string" || !t2.trim()) {
      typeof e.code == "string" && e.code.trim() ? this.callbacks.onUnhandledMessage({
        ...e,
        type: "status"
      }) : this.reportProtocolError("status_invalid", "status \u6D88\u606F\u7F3A\u5C11\u6709\u6548 ai_status");
      return;
    }
    this.firstStatusHandled || (this.firstStatusHandled = true, this.callbacks.onFirstStatus()), this.callbacks.onStatus({ aiStatus: t2 });
  }
  handleCharacterAction(e) {
    let t2 = e.type === "vrma_stop" && e.parameters == null ? {} : P(e.parameters);
    if (!t2) {
      this.reportProtocolError("character_action_invalid", "\u6570\u5B57\u4EBA\u52A8\u4F5C\u7F3A\u5C11\u6709\u6548 parameters");
      return;
    }
    this.callbacks.onCharacterAction({
      type: e.type,
      parameters: t2
    });
  }
  handleMcp(e) {
    let t2 = st(e);
    if (t2.kind === "invalid") {
      this.reportProtocolError("mcp_invalid_request", "\u6536\u5230\u65E0\u6548\u7684 MCP \u8BF7\u6C42"), t2.server !== void 0 && t2.id !== void 0 && this.sendMcpProtocolResponse(t2.server, ct(t2.id));
      return;
    }
    this.callbacks.onMcpRequest(t2.request, t2.kind === "request" ? t2.id : void 0);
  }
  sendMcpProtocolResponse(e, t2) {
    let n2 = M(e, t2), r2 = N(n2);
    !r2.ok || r2.byteLength > 6e4 || this.callbacks.send(n2) || this.reportProtocolError("mcp_response_send_failed", "\u53D1\u9001 MCP \u9519\u8BEF\u54CD\u5E94\u5931\u8D25");
  }
  handleHeartbeat(e) {
    if (!F(e.seq) || !F(e.ts)) {
      this.reportProtocolError("heartbeat_ping_invalid", "heartbeat.ping \u7F3A\u5C11\u6709\u6548\u7684 seq \u6216 ts");
      return;
    }
    this.callbacks.send({
      type: "heartbeat.pong",
      seq: e.seq,
      ts: e.ts
    });
  }
  handleHeartbeatPong(e) {
    if (!F(e.seq) || !F(e.ts)) {
      this.reportProtocolError("heartbeat_pong_invalid", "heartbeat.pong \u7F3A\u5C11\u6709\u6548\u7684 seq \u6216 ts");
      return;
    }
    this.callbacks.onHeartbeatPong({
      seq: e.seq,
      ts: e.ts
    });
  }
  handleServerError(e) {
    let t2 = e.source === "auth", n2 = typeof e.code == "string" || typeof e.code == "number" ? String(e.code) : t2 ? l.AuthFailed : l.ServerError, r2 = typeof e.source == "string" ? e.source : void 0, i2 = Fe(n2, r2), a2 = S({
      source: t2 ? "auth" : "server",
      message: typeof e.message == "string" ? e.message : "\u670D\u52A1\u7AEF\u8FD4\u56DE\u9519\u8BEF",
      cause: e,
      code: n2,
      recoverable: i2 === "none" || i2 === "retry_connection",
      ...r2 === void 0 ? {} : { serverSource: r2 },
      recoveryAction: i2
    });
    this.callbacks.onError(a2);
  }
  reportProtocolError(e, t2) {
    this.callbacks.onError(S({
      source: "protocol",
      code: e,
      message: t2,
      recoverable: e !== "media_queue_overflow",
      ...e === "media_queue_overflow" ? { recoveryAction: "recreate_media" } : {}
    }));
  }
};
function F(e) {
  return typeof e == "number" && Number.isInteger(e) && e >= 0;
}
function I(e) {
  return typeof e == "number" && Number.isInteger(e) && e > 0;
}
function L(e, t2) {
  if (typeof e != "string" || !e.trim()) throw TypeError(`${t2} \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32\u4E14\u4E0D\u80FD\u53EA\u5305\u542B\u7A7A\u767D`);
  return e;
}
function pt(e, t2) {
  if (typeof e != "number" || !Number.isInteger(e) || e < 0) throw TypeError(`${t2} \u5FC5\u987B\u662F\u975E\u8D1F\u6574\u6570`);
  return e;
}
function mt(e) {
  if (typeof e != "object" || !e || Array.isArray(e)) return false;
  let t2 = Object.getPrototypeOf(e);
  return t2 === Object.prototype || t2 === null;
}
function ht(e) {
  if (!mt(e)) throw TypeError("message \u5FC5\u987B\u662F\u666E\u901A\u5BF9\u8C61");
  if (typeof e.type != "string" || !e.type.trim()) throw TypeError("message.type \u5FC5\u987B\u662F\u975E\u7A7A\u5B57\u7B26\u4E32");
  return e;
}
function gt(e) {
  if (e !== s.Active && e !== s.Sleep) throw TypeError("avatar_control status \u5FC5\u987B\u662F 'active' \u6216 'sleep'");
  return {
    type: "avatar_control",
    status: e
  };
}
function _t(e, t2 = {}) {
  let n2 = L(e, "text");
  if (!t2 || typeof t2 != "object" || Array.isArray(t2)) throw TypeError("options \u5FC5\u987B\u662F\u5BF9\u8C61");
  return t2.inputId === void 0 ? {
    type: "input",
    kind: "text",
    data: n2
  } : {
    type: "input",
    input_id: L(t2.inputId, "inputId"),
    kind: "text",
    data: n2
  };
}
function vt(e) {
  return {
    type: "input",
    input_id: L(e, "inputId"),
    status: 2
  };
}
function yt(e) {
  return {
    type: "platform",
    kind: "text",
    data: L(e, "text")
  };
}
function bt(e) {
  if (!e || typeof e != "object" || Array.isArray(e)) throw TypeError("heartbeat message \u5FC5\u987B\u662F\u5BF9\u8C61");
  return {
    type: "heartbeat.ping",
    seq: pt(e.seq, "seq"),
    ts: pt(e.ts, "ts")
  };
}
var xt = /* @__PURE__ */ new Set([
  "sdp",
  "type",
  "media_protocol",
  "protocol_id",
  "session_config",
  "extra_config",
  "audio",
  "video"
]);
var St = /* @__PURE__ */ new Set([
  "api_key",
  "apikey",
  "authorization",
  "credential_ref",
  "credentialref",
  "provider_secret",
  "providersecret",
  "secret",
  "token",
  "access_token",
  "accesstoken",
  "client_secret",
  "clientsecret"
]);
function Ct(e) {
  return e.trim().toLowerCase().replace(/[_-]/g, "");
}
function R(e, t2 = "$") {
  if (Array.isArray(e)) {
    for (let n2 = 0; n2 < e.length; n2 += 1) {
      let r2 = R(e[n2], `${t2}[${n2}]`);
      if (r2) return r2;
    }
    return null;
  }
  if (e && typeof e == "object") {
    for (let [n2, r2] of Object.entries(e)) {
      let e2 = `${t2}.${n2}`;
      if (St.has(Ct(n2))) return e2;
      let i2 = R(r2, e2);
      if (i2) return i2;
    }
    return null;
  }
  return typeof e == "string" && e.trim().startsWith("sk_") ? t2 : null;
}
function wt(e) {
  if (!e || typeof e != "object" || Array.isArray(e)) throw TypeError("sessionProvider \u5FC5\u987B\u8FD4\u56DE\u4E00\u4E2A\u5BF9\u8C61");
  let t2 = e;
  if (t2.presetName !== void 0 && typeof t2.presetName != "string") throw TypeError("sessionProvider presetName \u5FC5\u987B\u662F\u5B57\u7B26\u4E32");
  for (let e2 of [
    "metadata",
    "sessionConfig",
    "extraConfig",
    "passthrough"
  ]) {
    let n2 = t2[e2];
    if (n2 !== void 0 && (!n2 || typeof n2 != "object" || Array.isArray(n2))) throw TypeError(`sessionProvider ${e2} \u5FC5\u987B\u662F\u5BF9\u8C61`);
    let r2 = R(n2, e2);
    if (r2) throw TypeError(`sessionProvider ${e2} \u4E0D\u5141\u8BB8\u5305\u542B\u654F\u611F\u51ED\u8BC1\u5B57\u6BB5 ${r2}`);
  }
}
function Tt(e) {
  wt(e);
  let t2 = e.passthrough ?? {};
  for (let e2 of xt) if (Object.prototype.hasOwnProperty.call(t2, e2)) throw TypeError(`sessionProvider passthrough \u4E0D\u5141\u8BB8\u8986\u76D6\u534F\u8BAE\u5B57\u6BB5 ${e2}`);
  let n2 = { ...t2 };
  return e.presetName !== void 0 && (n2.preset_name = e.presetName), e.metadata !== void 0 && (n2.metadata = e.metadata), e.sessionConfig !== void 0 && (n2.session_config = e.sessionConfig), e.extraConfig !== void 0 && (n2.extra_config = e.extraConfig), n2;
}
async function Et(e, t2) {
  return e ? Tt(await e(t2)) : {};
}
function Dt(e, t2) {
  let n2;
  try {
    let t3 = {
      presetName: e.preset_name,
      metadata: e.metadata,
      sessionConfig: e.session_config,
      extraConfig: e.extra_config
    };
    n2 = JSON.parse(JSON.stringify(t3));
    for (let [e2, r2] of Object.entries(t3)) if (r2 !== void 0 && !Object.prototype.hasOwnProperty.call(n2, e2)) throw Error("A provided field was omitted during serialization");
  } catch {
    throw TypeError("\u5B9E\u65F6\u4F1A\u8BDD\u914D\u7F6E\u5FC5\u987B\u662F\u53EF\u5E8F\u5217\u5316\u7684 JSON \u5BF9\u8C61");
  }
  return {
    ...Tt(n2),
    protocol_id: t2
  };
}
var Ot = 2e3;
var kt = 15e3;
var At = 1e4;
var z = class extends Error {
  status;
  constructor(e, t2) {
    super(e), this.name = "SignalingError", t2 !== void 0 && (this.status = t2);
  }
};
function B(e) {
  let t2 = e.trim().replace(/\/+$/, "");
  if (!/^https?:\/\//.test(t2)) throw Error("endpoint \u5FC5\u987B\u662F http:// \u6216 https:// \u5F00\u5934\u7684\u7EDD\u5BF9\u5730\u5740");
  return t2;
}
function jt(e, t2 = {}, n2) {
  if (!e.sdp || !e.type) throw new z("\u672C\u5730 SDP \u4E0D\u5B8C\u6574");
  return {
    ...t2,
    sdp: e.sdp,
    type: e.type,
    video_resolution: n2 ? `${n2.size.width}x${n2.size.height}` : "",
    video_frame_rate: n2?.maxFrameRate ?? null,
    audio_codec: "",
    video_codec: ""
  };
}
async function Mt(e, t2) {
  e.iceGatheringState !== "complete" && await new Promise((n2, r2) => {
    let i2 = () => {
      clearTimeout(s2), e.removeEventListener("icegatheringstatechange", a2), t2.removeEventListener("abort", o2);
    }, a2 = () => {
      e.iceGatheringState === "complete" && (i2(), n2());
    }, o2 = () => {
      i2(), r2(t2.reason ?? new DOMException("\u64CD\u4F5C\u5DF2\u4E2D\u6B62", "AbortError"));
    }, s2 = setTimeout(() => {
      i2(), n2();
    }, Ot);
    e.addEventListener("icegatheringstatechange", a2), t2.addEventListener("abort", o2, { once: true });
  });
}
async function Nt(e, t2) {
  if (e.readyState !== "open") {
    if (e.readyState === "closing" || e.readyState === "closed") throw Error(`DataChannel \u5DF2\u5904\u4E8E ${e.readyState} \u72B6\u6001`);
    await new Promise((n2, r2) => {
      let i2 = () => {
        clearTimeout(c2), e.removeEventListener("open", a2), e.removeEventListener("close", o2), t2.removeEventListener("abort", s2);
      }, a2 = () => {
        i2(), n2();
      }, o2 = () => {
        i2(), r2(/* @__PURE__ */ Error("DataChannel \u5728\u5C31\u7EEA\u524D\u5173\u95ED"));
      }, s2 = () => {
        i2(), r2(t2.reason ?? new DOMException("\u64CD\u4F5C\u5DF2\u4E2D\u6B62", "AbortError"));
      }, c2 = setTimeout(() => {
        i2(), r2(/* @__PURE__ */ Error(`\u7B49\u5F85 DataChannel \u5C31\u7EEA\u8D85\u65F6 (${At}ms)`));
      }, At);
      e.addEventListener("open", a2, { once: true }), e.addEventListener("close", o2, { once: true }), t2.addEventListener("abort", s2, { once: true });
    });
  }
}
async function Pt(e, t2, r2, a2) {
  let o2 = new AbortController(), s2 = () => o2.abort(a2.reason);
  a2.addEventListener("abort", s2, { once: true });
  let c2 = setTimeout(() => o2.abort(/* @__PURE__ */ Error("Offer \u8BF7\u6C42\u8D85\u65F6")), kt);
  try {
    let a3 = await fetch(`${e}/offer`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${t2}`
      },
      body: JSON.stringify(r2),
      signal: o2.signal
    });
    if (!a3.ok) {
      let e2 = "";
      try {
        let t3 = await a3.json();
        if (a3.status === 400 && t3.code === "protocol_unsupported") throw new n();
        let r3 = t3.detail ?? t3.error;
        typeof r3 == "string" && (e2 = r3);
      } catch (e3) {
        if (e3 instanceof n) throw e3;
      }
      throw new z(e2 || `Offer \u8BF7\u6C42\u5931\u8D25 (HTTP ${a3.status})`, a3.status);
    }
    let s3 = await a3.json();
    if (i(r2.protocol_id, s3.protocol_id), !s3.sdp || !s3.type) throw new z("Offer \u54CD\u5E94\u7F3A\u5C11 SDP \u6216 type");
    return {
      sdp: s3.sdp,
      type: s3.type,
      ...s3.user_id ? { user_id: s3.user_id } : {},
      ...s3.protocol_id === void 0 ? {} : { protocol_id: s3.protocol_id }
    };
  } catch (e2) {
    throw o2.signal.aborted && !a2.aborted ? new z(`Offer \u8BF7\u6C42\u8D85\u65F6 (${kt}ms)`) : e2;
  } finally {
    clearTimeout(c2), a2.removeEventListener("abort", s2);
  }
}
var Ft = class {
  rtcConfiguration;
  pc = null;
  dc = null;
  audioSender = null;
  videoSender = null;
  currentVideo = null;
  closedByClient = false;
  closeNotified = false;
  constructor(e) {
    e !== void 0 && (this.rtcConfiguration = e);
  }
  async connect(e) {
    if (this.pc) throw Error("WebRTC \u8FDE\u63A5\u5DF2\u7ECF\u5B58\u5728");
    if (globalThis.RTCPeerConnection === void 0 || globalThis.MediaStream === void 0) throw Error("\u5F53\u524D\u73AF\u5883\u4E0D\u652F\u6301 WebRTC");
    this.closedByClient = false, this.closeNotified = false;
    let t2 = B(e.endpoint), n2 = new RTCPeerConnection(this.rtcConfiguration);
    this.pc = n2;
    let r2 = n2.createDataChannel("chat", { ordered: true });
    r2.binaryType = "arraybuffer", this.dc = r2, r2.addEventListener("message", (t3) => {
      (typeof t3.data == "string" || t3.data instanceof ArrayBuffer) && e.callbacks.onMessage(t3.data);
    }), r2.addEventListener("close", () => this.notifyUnexpectedClose(e.callbacks, "DataChannel \u5DF2\u5173\u95ED")), n2.addEventListener("connectionstatechange", () => {
      (n2.connectionState === "failed" || n2.connectionState === "closed") && this.notifyUnexpectedClose(e.callbacks, `PeerConnection ${n2.connectionState}`);
    }), n2.addEventListener("iceconnectionstatechange", () => {
      (n2.iceConnectionState === "failed" || n2.iceConnectionState === "closed") && this.notifyUnexpectedClose(e.callbacks, `ICE ${n2.iceConnectionState}`);
    });
    try {
      let a2 = e.aecReference?.getAudioTracks().find((e2) => e2.readyState !== "ended") ?? null;
      if (e.aecReference && !e.audioTrack) throw new z("AEC reference \u5FC5\u987B\u4E0E\u9EA6\u514B\u98CE\u97F3\u9891\u8F68\u4E00\u8D77\u53D1\u9001");
      if (e.aecReference && !a2) throw new z("AEC reference \u4E0D\u5305\u542B\u53EF\u7528\u7684\u97F3\u9891\u8F68");
      e.audioTrack && (this.audioSender = n2.addTrack(e.audioTrack, new MediaStream([e.audioTrack]))), e.video && (this.videoSender = n2.addTrack(e.video.track, new MediaStream([e.video.track])), await this.applyVideoParameters(this.videoSender, e.video), this.currentVideo = e.video), a2 && e.aecReference && n2.addTrack(a2, e.aecReference);
      let o2 = await n2.createOffer();
      if (await n2.setLocalDescription(o2), await Mt(n2, e.signal), e.signal.aborted || this.pc !== n2) throw e.signal.reason ?? new DOMException("\u64CD\u4F5C\u5DF2\u4E2D\u6B62", "AbortError");
      let s2 = n2.localDescription;
      if (!s2) throw new z("\u672C\u5730 SDP \u7F3A\u5931");
      let c2 = await Pt(t2, e.token, jt(s2, e.sessionPayload, e.video), e.signal);
      if (e.signal.aborted || this.pc !== n2) throw e.signal.reason ?? new DOMException("\u64CD\u4F5C\u5DF2\u4E2D\u6B62", "AbortError");
      let l2 = i(e.sessionPayload.protocol_id, c2.protocol_id);
      return await n2.setRemoteDescription({
        sdp: c2.sdp,
        type: c2.type
      }), await Nt(r2, e.signal), {
        userId: c2.user_id ?? "",
        ...l2 === void 0 ? {} : { protocolId: l2 }
      };
    } catch (e2) {
      throw this.close(), e2;
    }
  }
  send(e) {
    if (!this.dc || this.dc.readyState !== "open") return false;
    try {
      return this.dc.send(JSON.stringify(e)), true;
    } catch {
      return false;
    }
  }
  async replaceAudioTrack(e) {
    return !this.pc || !this.audioSender ? false : (await this.audioSender.replaceTrack(e), true);
  }
  async replaceVideoTrack(e) {
    if (!this.pc || !this.videoSender) return false;
    let t2 = this.videoSender, n2 = this.currentVideo;
    if (e) {
      await this.applyVideoParameters(t2, e);
      try {
        await t2.replaceTrack(e.track);
      } catch (e2) {
        if (n2) try {
          await this.applyVideoParameters(t2, n2);
        } catch (e3) {
          throw new z(`\u66FF\u6362 WebRTC \u89C6\u9891\u8F68\u5931\u8D25\uFF0C\u4E14\u65E0\u6CD5\u6062\u590D\u539F\u7F16\u7801\u53C2\u6570: ${e3 instanceof Error ? e3.message : String(e3)}`);
        }
        throw e2;
      }
      return this.currentVideo = e, true;
    }
    return await t2.replaceTrack(null), this.currentVideo = null, true;
  }
  close() {
    this.closedByClient = true;
    let e = this.dc, t2 = this.pc;
    this.dc = null, this.pc = null, this.audioSender = null, this.videoSender = null, this.currentVideo = null;
    try {
      e?.close();
    } catch {
    }
    try {
      t2?.close();
    } catch {
    }
  }
  async applyVideoParameters(e, t2) {
    let n2 = e.getParameters();
    n2.encodings?.length || (n2.encodings = [{}]);
    let r2 = n2.encodings[0];
    t2.scaleDownBy > 1 ? r2.scaleResolutionDownBy = t2.scaleDownBy : delete r2.scaleResolutionDownBy, r2.maxFramerate = t2.maxFrameRate, t2.maxBitrateBps !== void 0 && (r2.maxBitrate = t2.maxBitrateBps);
    try {
      await e.setParameters(n2);
    } catch (e2) {
      throw new z(`\u8BBE\u7F6E WebRTC \u89C6\u9891\u4E0A\u884C\u53C2\u6570\u5931\u8D25: ${e2 instanceof Error ? e2.message : String(e2)}`);
    }
  }
  notifyUnexpectedClose(e, t2) {
    this.closedByClient || this.closeNotified || (this.closeNotified = true, e.onUnexpectedClose({ reason: t2 }));
  }
};
function V(e = "[digital-human-web-sdk]") {
  return {
    debug: (...t2) => console.debug(e, ...t2),
    log: (...t2) => console.log(e, ...t2),
    warn: (...t2) => console.warn(e, ...t2),
    error: (...t2) => console.error(e, ...t2)
  };
}
var It = class {
  output;
  first = null;
  started = false;
  constructor(e) {
    this.output = e;
  }
  push(e) {
    if (!this.started && !this.first) {
      this.first = e;
      return;
    }
    if (!this.started) {
      let t2 = this.first, n2 = e.sample - t2.sample;
      t2.sample === 0 && n2 > 0 && n2 < t2.duration && (t2.sample = e.sample - t2.duration), this.first = null, this.started = true, this.output(t2);
    }
    this.output(e);
  }
  finish() {
    if (this.first) {
      let e = this.first;
      this.first = null, this.started = true, this.output(e);
    }
  }
};
async function Lt(e) {
  if (![
    "opus",
    "mp3",
    "aac-lc"
  ].includes(e.codec)) throw Error("Unsupported audio codec");
  if (e.sampleRate !== 16e3 || e.channels !== 1) throw Error("WMP2 encoder requires 16kHz mono PCM");
  if (!(e.codec === "opus" ? [24e3] : e.codec === "mp3" ? [32e3, 48e3] : [
    24e3,
    32e3,
    48e3
  ]).includes(e.bitrateBps)) throw Error("Unsupported audio bitrate");
  let t2 = false, n2 = new It((n3) => {
    t2 || e.onPacket(n3);
  }), r2, i2, a2 = e.codec === "opus" ? 320 : e.codec === "mp3" ? 576 : 1024, o2 = e.codec === "mp3" ? new ve("mp3") : null, s2 = {
    codec: e.codec === "aac-lc" ? "mp4a.40.2" : e.codec,
    sampleRate: e.sampleRate,
    numberOfChannels: e.channels,
    bitrate: e.bitrateBps
  };
  if (e.codec === "opus" && Object.assign(s2, { opus: { frameDuration: 2e4 } }), e.codec === "aac-lc" && Object.assign(s2, { aac: { format: "aac" } }), !e.forceSoftware && e.codec !== "mp3" && typeof AudioEncoder == "function" && typeof AudioData == "function") {
    let i3 = await AudioEncoder.isConfigSupported(s2).catch(() => ({
      supported: false,
      config: s2
    }));
    i3.supported && ge(i3.config, s2) && (r2 = new AudioEncoder({
      output(i4, o3) {
        if (t2) return;
        let c3 = o3?.decoderConfig;
        if (c3 && (c3.sampleRate !== void 0 && c3.sampleRate !== e.sampleRate || c3.numberOfChannels !== void 0 && c3.numberOfChannels !== e.channels || c3.codec !== void 0 && c3.codec !== s2.codec)) {
          r2 && r2.state !== "closed" && r2.close(), e.onError(/* @__PURE__ */ Error("Native encoder output format differs from the requested format"));
          return;
        }
        let l2 = new Uint8Array(i4.byteLength);
        i4.copyTo(l2);
        let u2 = e.codec === "opus" ? b(l2, e.sampleRate) : a2;
        if (u2 !== a2) {
          e.onError(/* @__PURE__ */ Error("Native encoder did not honor the requested frame duration"));
          return;
        }
        n2.push({
          bytes: e.codec === "aac-lc" ? ye(l2, e.sampleRate, e.channels) : l2,
          sample: Math.round(i4.timestamp * e.sampleRate / 1e6),
          duration: u2
        });
      },
      error: e.onError
    }), r2.configure(s2));
  }
  if (!r2) {
    i2 = new be(e.assetBaseUrl);
    try {
      let t3 = await i2.call("init", {
        kind: "encoder",
        config: {
          codec: e.codec,
          sampleRate: e.sampleRate,
          channels: e.channels,
          bitrateBps: e.bitrateBps
        }
      });
      if (t3.frameSize !== a2) throw Error(`Unexpected ${e.codec} frame size ${t3.frameSize}`);
    } catch (e2) {
      throw i2.close(), e2;
    }
  }
  let c2 = (n3) => {
    for (let r3 of n3) {
      if (t2) return;
      if (e.codec === "opus" && (r3.duration = b(r3.bytes, e.sampleRate)), e.codec === "aac-lc" && (r3.bytes = ye(r3.bytes, e.sampleRate, e.channels)), o2) {
        let t3 = o2.push(r3.bytes), n4 = r3.sample;
        for (let r4 of t3) e.onPacket({
          bytes: r4.bytes,
          sample: n4,
          duration: r4.samples
        }), n4 += r4.samples;
      } else e.onPacket(r3);
    }
  };
  return {
    implementation: r2 ? "native" : "software",
    frameSize: a2,
    get pendingSamples() {
      return (r2?.encodeQueueSize ?? 0) * a2;
    },
    async encode(n3, o3) {
      if (t2) throw Error("Encoder closed");
      if (n3.length !== a2) throw Error("Incorrect PCM frame size");
      if (r2) {
        let t3 = new AudioData({
          format: "f32",
          sampleRate: e.sampleRate,
          numberOfChannels: e.channels,
          numberOfFrames: n3.length,
          timestamp: Math.round(o3 * 1e6 / e.sampleRate),
          data: n3
        });
        try {
          r2.encode(t3);
        } finally {
          t3.close();
        }
      } else c2(await i2.call("process", {
        pcm: n3,
        sample: o3
      }));
    },
    async finish() {
      t2 || (r2 ? (await r2.flush(), n2.finish()) : c2(await i2.call("finish")), o2?.finish());
    },
    close() {
      t2 || (t2 = true, r2 && r2.state !== "closed" && r2.close(), i2?.close(), o2?.clear());
    }
  };
}
var Rt = class {
  options;
  mic = null;
  ref = null;
  pcm = [];
  refPcm = [];
  timing = [];
  packets = /* @__PURE__ */ new Map();
  nextSample = 0;
  acceptedSamples = 0;
  closed = false;
  chain = Promise.resolve();
  queuedSamples = 0;
  stats = {
    inputFrames: 0,
    refInputFrames: 0,
    micOutputFrames: 0,
    refOutputFrames: 0,
    unmatchedOutputFrames: 0,
    pendingPeak: 0
  };
  get codec() {
    return this.options.codec ?? "opus";
  }
  constructor(e) {
    this.options = e;
  }
  async start() {
    let e = this.options.bitrateBps ?? (this.codec === "mp3" ? 32e3 : 24e3);
    if (!(this.codec === "opus" ? [24e3] : this.codec === "mp3" ? [32e3, 48e3] : [
      24e3,
      32e3,
      48e3
    ]).includes(e)) throw Error("Unsupported WMP2 audio bitrate");
    let t2 = {
      codec: this.codec,
      sampleRate: 16e3,
      channels: 1,
      bitrateBps: e,
      ...this.options.forceSoftware === void 0 ? {} : { forceSoftware: this.options.forceSoftware },
      ...this.options.assetBaseUrl ? { assetBaseUrl: this.options.assetBaseUrl } : {},
      onError: this.options.onError
    };
    this.mic = await Lt({
      ...t2,
      onPacket: (e2) => this.output("mic", e2)
    });
    try {
      this.options.useRef && (this.ref = await Lt({
        ...t2,
        onPacket: (e2) => this.output("ref", e2)
      }));
    } catch (e2) {
      throw this.mic.close(), e2;
    }
    this.closed && (this.mic.close(), this.ref?.close());
  }
  snapshot() {
    return {
      ...this.stats,
      pendingFrames: this.packets.size,
      pendingPeak: this.stats.pendingPeak,
      implementation: this.mic?.implementation ?? null,
      codec: this.codec,
      queueMs: (this.queuedSamples + this.pcm.length + (this.mic?.pendingSamples ?? 0)) / 16
    };
  }
  encode(e, t2, n2, r2, i2) {
    if (this.closed || !this.mic) return false;
    if (e.byteLength !== 640 || t2 && t2.byteLength !== 640) return this.options.onError(/* @__PURE__ */ Error("Capture block must contain 320 s16 samples")), false;
    if (this.queuedSamples + (this.mic.pendingSamples ?? 0) >= 1600 || this.packets.size >= 25 || this.timing.length >= 50) return this.options.onDrop("audio_encoder_queue"), false;
    let a2 = new Int16Array(e), o2 = t2 ? new Int16Array(t2) : /* @__PURE__ */ new Int16Array(320);
    for (this.timing.push({
      sample: this.acceptedSamples,
      captureWallMs: n2,
      mediaTimestampMs: r2,
      refCaptureSkewMs: i2 ?? 0,
      refSilence: this.options.useRef && !t2
    }), this.acceptedSamples += 320, this.pcm.push(...Array.from(a2, (e2) => e2 / 32768)), this.options.useRef && this.refPcm.push(...Array.from(o2, (e2) => e2 / 32768)); this.pcm.length >= this.mic.frameSize; ) {
      let e2 = this.mic.frameSize, t3 = new Float32Array(this.pcm.splice(0, e2)), n3 = this.options.useRef ? new Float32Array(this.refPcm.splice(0, e2)) : null, r3 = this.nextSample;
      this.nextSample += e2, this.queuedSamples += e2, this.chain = this.chain.then(async () => {
        this.closed || (await Promise.all([this.mic.encode(t3, r3), ...n3 ? [this.ref.encode(n3, r3)] : []]), this.stats.inputFrames++, n3 && this.stats.refInputFrames++);
      }).catch((e3) => {
        this.closed || this.options.onError(e3 instanceof Error ? e3 : Error(String(e3)));
      }).finally(() => {
        this.queuedSamples -= e2;
      });
    }
    return true;
  }
  output(e, t2) {
    if (this.closed) return;
    if (e === "mic" ? this.stats.micOutputFrames++ : this.stats.refOutputFrames++, !Number.isFinite(t2.sample) || !Number.isFinite(t2.duration) || t2.duration <= 0) {
      this.options.onError(/* @__PURE__ */ Error("Encoder emitted invalid sample timing"));
      return;
    }
    let n2 = this.packets.get(t2.sample) ?? {};
    if (n2[e]) {
      this.stats.unmatchedOutputFrames++, this.options.onDrop("audio_encoder_duplicate_output");
      return;
    }
    n2[e] = t2, this.packets.set(t2.sample, n2), this.stats.pendingPeak = Math.max(this.stats.pendingPeak, this.packets.size), this.drain();
  }
  drain() {
    for (; this.packets.size; ) {
      let e = Math.min(...this.packets.keys()), t2 = this.packets.get(e);
      if (!t2.mic || this.options.useRef && !t2.ref) return;
      let n2 = t2.mic;
      if (t2.ref && t2.ref.duration !== n2.duration) {
        this.options.onError(/* @__PURE__ */ Error("Reference encoding time window mismatch")), this.packets.delete(e);
        continue;
      }
      this.packets.delete(e);
      let r2 = Math.max(0, e), i2 = this.timing[0];
      for (let e2 of this.timing) {
        if (e2.sample > r2) break;
        i2 = e2;
      }
      if (!i2) {
        this.stats.unmatchedOutputFrames++, this.options.onDrop("audio_encoder_output_unmatched");
        continue;
      }
      let a2 = (e - i2.sample) / 16;
      for (this.options.onFrame({
        mic: n2.bytes,
        ref: t2.ref?.bytes ?? null,
        refSilence: !t2.ref && i2.refSilence,
        refCaptureSkewMs: i2.refCaptureSkewMs,
        captureWallMs: i2.captureWallMs + Math.max(0, a2),
        mediaTimestampMs: i2.mediaTimestampMs + a2,
        durationMs: n2.duration / 16
      }); this.timing.length > 1 && this.timing[1].sample <= r2; ) this.timing.shift();
    }
  }
  async finish() {
    if (await this.chain, !this.closed) {
      if (this.pcm.length && this.mic) {
        let e = this.mic.frameSize, t2 = new Float32Array(e);
        t2.set(this.pcm);
        let n2 = new Float32Array(e);
        n2.set(this.refPcm), await Promise.all([this.mic.encode(t2, this.nextSample), ...this.ref ? [this.ref.encode(n2, this.nextSample)] : []]), this.stats.inputFrames++, this.ref && this.stats.refInputFrames++, this.nextSample += e, this.pcm = [], this.refPcm = [];
      }
      if (await Promise.all([this.mic?.finish(), this.ref?.finish()]), this.packets.size) throw Error("Unmatched audio reference packets at end");
    }
  }
  close() {
    this.closed || (this.closed = true, this.mic?.close(), this.ref?.close(), this.mic = null, this.ref = null, this.packets.clear(), this.timing = [], this.pcm = [], this.refPcm = []);
  }
};
var H = 16e3;
var zt = 24e3;
var Bt = 524288;
var Vt = 3e4;
var Ht = 850;
var Ut = 750;
var Wt = 1e3;
var Gt = 600;
var U = [
  {
    name: "low",
    bitrateBps: 16e4,
    fps: 6
  },
  {
    name: "medium",
    bitrateBps: 4e5,
    fps: 10
  },
  {
    name: "high",
    bitrateBps: 8e5,
    fps: 15
  }
];
function Kt(e, t2) {
  return e === null ? t2 : e + Math.max(-25, Math.min(25, t2 - e));
}
function qt(e, t2) {
  let n2 = !e || e <= 0 ? Ht : Math.min(Wt, Math.max(Ht, e + Gt));
  return Math.round(Math.max(Ut, n2 - (t2 >= 300 ? 150 : t2 >= 180 ? 100 : t2 >= 100 ? 50 : 0)));
}
function Jt(e) {
  let { p95DelayMs: t2, gapDelta: n2, dropDelta: r2, dropRate: i2, dropWindowCount: a2, delayTrendMs: o2, queuedBytes: s2 } = e, c2 = o2 >= 60, l2 = o2 >= 120, u2 = s2 >= 8192, d2 = s2 >= 32768, f2 = `p95=${t2 ?? "-"},trend=${o2},gap+${n2},drop+${r2},rate=${i2},window=${a2},q=${s2}`, p2 = (e2, t3) => e2 !== null && e2 >= t3;
  return r2 >= 10 || n2 >= 2 || a2 >= 50 && i2 >= 0.03 || p2(t2, 900) || p2(t2, 825) && (l2 || d2) ? {
    state: "emergency",
    level: 3,
    reason: f2
  } : r2 > 0 || n2 >= 1 || i2 >= 5e-3 || p2(t2, 800) || p2(t2, 700) && (c2 || u2) || p2(t2, 650) && l2 ? {
    state: "protect",
    level: 2,
    reason: f2
  } : p2(t2, 650) || p2(t2, 550) && (l2 || u2) ? {
    state: "watch",
    level: 1,
    reason: f2
  } : {
    state: "normal",
    level: 0,
    reason: t2 === null ? "no_audio_delay" : f2
  };
}
function W(e) {
  return U.findIndex((t2) => t2.name === e);
}
function Yt(e) {
  return !e || e > 4e5 ? "high" : e > 16e4 ? "medium" : "low";
}
function G(e, t2, n2) {
  let r2 = U[W(e)];
  return {
    ...r2,
    bitrateBps: Math.max(1, Math.min(r2.bitrateBps, t2 ?? r2.bitrateBps)),
    fps: Math.max(1, Math.min(r2.fps, n2 ?? r2.fps, 15))
  };
}
function Xt() {
  return {
    quality: "low",
    pressureLevel: 0,
    stableSinceMs: 0,
    recoverNotBeforeMs: 0,
    hadPressure: false
  };
}
function Zt(e) {
  let { state: t2, limit: n2, nowMs: r2 } = e, i2 = Math.max(e.targetPressureLevel, e.queuePressure ? 2 : 0), a2 = W(t2.quality), o2 = W(n2);
  if (i2 > 0) return i2 >= 2 ? a2 = 0 : t2.pressureLevel === 0 && (a2 = Math.max(0, a2 - 1)), {
    quality: U[Math.min(a2, o2)].name,
    pressureLevel: Math.max(t2.pressureLevel, i2),
    stableSinceMs: 0,
    recoverNotBeforeMs: r2 + 1e4,
    hadPressure: true
  };
  if (t2.pressureLevel > 0) return {
    ...t2,
    pressureLevel: 0,
    stableSinceMs: r2,
    recoverNotBeforeMs: r2 + 1e4
  };
  if (a2 >= o2 || r2 < t2.recoverNotBeforeMs) return t2;
  let s2 = t2.stableSinceMs || r2, c2 = t2.hadPressure ? 1e4 : a2 === 0 ? 3e3 : 5e3;
  return r2 - s2 < c2 ? {
    ...t2,
    stableSinceMs: s2
  } : (a2 = Math.min(o2, a2 + 1), {
    ...t2,
    quality: U[a2].name,
    stableSinceMs: r2
  });
}
function Qt(e, t2) {
  return t2 % (e === "watch" ? 4 : e === "protect" ? 8 : e === "emergency" ? 20 : 1) != 0;
}
var $t = [
  "avc1.42001E",
  "avc1.42E01E",
  "avc1.4D401E",
  "avc1.64001F"
];
var en = 2e3;
var tn = 2;
function nn(e, t2) {
  let n2 = Math.min(1, t2.width / e.width, t2.height / e.height), r2 = Math.min(t2.width, Math.max(1, Math.round(e.width * n2))), i2 = Math.min(t2.height, Math.max(1, Math.round(e.height * n2)));
  return {
    x: (t2.width - r2) / 2,
    y: (t2.height - i2) / 2,
    width: r2,
    height: i2
  };
}
var rn = class {
  options;
  logger;
  video = null;
  canvas = null;
  encoder = null;
  encoderConfig = null;
  timer = null;
  pending = /* @__PURE__ */ new Map();
  profile;
  startedAtPerformanceMs = 0;
  lastKeyFrameTimestampMs = -Infinity;
  trackOperation = Promise.resolve();
  closed = false;
  constructor(e) {
    this.options = e, this.logger = e.logger ?? V(), this.profile = G("low", e.maxBitrateBps, e.maxFps);
  }
  attachTrack(e) {
    return this.enqueueTrackOperation(() => this.attachTrackNow(e));
  }
  async attachTrackNow(e) {
    if (this.stopTimer(), this.pending.clear(), this.lastKeyFrameTimestampMs = -Infinity, !this.closed) {
      this.video || (this.video = document.createElement("video"), this.video.muted = true, this.video.playsInline = true), this.video.srcObject = new MediaStream([e]);
      try {
        await this.video.play();
      } catch (e2) {
        let t2 = e2 instanceof Error ? e2.message : String(e2);
        this.logger.warn(`[WS/WMP2] \u79BB\u5C4F\u89C6\u9891\u5143\u7D20\u64AD\u653E\u5931\u8D25: ${t2}`);
      }
      this.closed || (this.encoder || await this.startEncoder(), this.startTimer());
    }
  }
  async setQuality(e) {
    let t2 = G(e, this.options.maxBitrateBps, this.options.maxFps);
    if (t2.bitrateBps !== this.profile.bitrateBps || t2.fps !== this.profile.fps) {
      if (this.profile = t2, this.encoder?.state === "configured" && this.encoderConfig) {
        this.encoderConfig = {
          ...this.encoderConfig,
          bitrate: t2.bitrateBps,
          framerate: t2.fps
        };
        try {
          this.encoder.configure(this.encoderConfig), this.lastKeyFrameTimestampMs = -Infinity;
        } catch (e2) {
          this.options.onError(e2 instanceof Error ? e2 : Error(String(e2)));
          return;
        }
      }
      this.timer && (this.stopTimer(), this.startTimer());
    }
  }
  snapshot() {
    return {
      profile: { ...this.profile },
      encodeQueueSize: this.encoder?.encodeQueueSize ?? 0,
      codec: this.encoderConfig?.codec ?? null
    };
  }
  async startEncoder() {
    let e = globalThis.VideoEncoder;
    if (typeof e != "function" || typeof globalThis.VideoFrame != "function") throw Error("\u5F53\u524D\u6D4F\u89C8\u5668\u4E0D\u652F\u6301 WebCodecs VideoEncoder\uFF0C\u65E0\u6CD5\u4F7F\u7528 WMP2 H264");
    this.encoderConfig = await this.selectConfig(), !this.closed && (this.encoder = new e({
      output: (e2) => this.handleOutput(e2),
      error: (e2) => this.options.onError(e2)
    }), this.encoder.configure(this.encoderConfig), this.startedAtPerformanceMs = performance.now());
  }
  async selectConfig() {
    let e = {
      width: this.options.size.width,
      height: this.options.size.height,
      bitrate: this.profile.bitrateBps,
      framerate: this.profile.fps,
      latencyMode: "realtime"
    }, t2 = [];
    for (let n2 of $t) {
      let r2 = {
        codec: n2,
        ...e,
        avc: { format: "annexb" }
      };
      try {
        let e2 = await VideoEncoder.isConfigSupported(r2);
        if (e2.supported) return {
          ...e2.config ?? r2,
          avc: { format: "annexb" }
        };
        t2.push(`${n2}: unsupported`);
      } catch (e2) {
        t2.push(`${n2}: ${e2 instanceof Error ? e2.message : String(e2)}`);
      }
    }
    throw Error(`\u5F53\u524D\u6D4F\u89C8\u5668\u4E0D\u652F\u6301 H264 Annex B WebCodecs \u7F16\u7801 (${t2.join("; ")})`);
  }
  startTimer() {
    this.closed || (this.timer = setInterval(() => this.captureFrame(), 1e3 / this.profile.fps));
  }
  captureFrame() {
    let e = this.encoder, t2 = this.video;
    if (this.closed || !e || e.state !== "configured" || !t2 || !this.options.shouldCaptureFrame()) return;
    if (e.encodeQueueSize >= tn) {
      this.options.onDrop("video_encoder_queue");
      return;
    }
    if (t2.readyState < HTMLMediaElement.HAVE_CURRENT_DATA || !t2.videoWidth || !t2.videoHeight) return;
    this.canvas ||= document.createElement("canvas");
    let n2 = this.canvas;
    n2.width !== this.options.size.width && (n2.width = this.options.size.width), n2.height !== this.options.size.height && (n2.height = this.options.size.height);
    let r2 = n2.getContext("2d", { alpha: false });
    if (!r2) return;
    r2.fillStyle = "#000", r2.fillRect(0, 0, n2.width, n2.height);
    let i2 = nn({
      width: t2.videoWidth,
      height: t2.videoHeight
    }, {
      width: n2.width,
      height: n2.height
    });
    r2.drawImage(t2, 0, 0, t2.videoWidth, t2.videoHeight, i2.x, i2.y, i2.width, i2.height);
    let a2 = Math.max(0, performance.now() - this.startedAtPerformanceMs), o2 = Math.round(a2 * 1e3), s2 = 1e3 / this.profile.fps, c2 = a2 - this.lastKeyFrameTimestampMs >= en;
    c2 && (this.lastKeyFrameTimestampMs = a2), this.pending.set(o2, {
      captureWallMs: Date.now(),
      mediaTimestampMs: a2,
      durationMs: s2
    });
    let l2 = new VideoFrame(n2, {
      timestamp: o2,
      duration: Math.round(s2 * 1e3)
    });
    try {
      e.encode(l2, { keyFrame: c2 });
    } catch (e2) {
      this.pending.delete(o2), this.options.onError(e2 instanceof Error ? e2 : Error(String(e2)));
    } finally {
      l2.close();
    }
  }
  handleOutput(e) {
    if (this.closed) return;
    let t2 = this.pending.get(e.timestamp);
    if (!t2) return;
    this.pending.delete(e.timestamp);
    let n2 = new Uint8Array(e.byteLength);
    e.copyTo(n2), this.options.onFrame({
      payload: n2,
      ...t2,
      keyFrame: e.type === "key"
    });
  }
  detachTrack() {
    return this.enqueueTrackOperation(async () => {
      this.stopTimer(), this.pending.clear(), this.video && (this.video.srcObject = null);
    });
  }
  enqueueTrackOperation(e) {
    let t2 = this.trackOperation.then(e);
    return this.trackOperation = t2.catch(() => void 0), t2;
  }
  stopTimer() {
    this.timer && clearInterval(this.timer), this.timer = null;
  }
  close() {
    this.closed = true, this.stopTimer(), this.pending.clear(), this.encoder && this.encoder.state !== "closed" && this.encoder.close(), this.encoder = null, this.video && (this.video.srcObject = null), this.video = null, this.canvas = null;
  }
};
var an = "\n  class FrameSplitter extends AudioWorkletProcessor {\n    constructor(options) {\n      super();\n      this.targetSr  = options.processorOptions.targetSr;\n      this.frameSize = options.processorOptions.frameSize;\n      this.tag       = options.processorOptions.tag;\n      this.ratio     = sampleRate / this.targetSr;\n      this.acc       = new Int16Array(this.frameSize);\n      this.accIdx    = 0;\n      this.phase     = 0;\n    }\n    process(inputs) {\n      const input = inputs[0];\n      if (!input || !input[0]) return true;\n      const ch = input[0];\n      let i = this.phase;\n      while (i < ch.length) {\n        const idx = Math.floor(i);\n        const frac = i - idx;\n        const s0 = ch[idx] || 0;\n        const s1 = idx + 1 < ch.length ? ch[idx + 1] : s0;\n        const s = s0 + (s1 - s0) * frac;\n        let v = Math.max(-1, Math.min(1, s)) * 0x7fff;\n        this.acc[this.accIdx++] = v < 0 ? v - 0.5 : v + 0.5;\n        if (this.accIdx === this.frameSize) {\n          const out = new Int16Array(this.acc);\n          this.port.postMessage({ tag: this.tag, pcm: out.buffer, captureTimeMs: currentTime * 1000 }, [out.buffer]);\n          this.accIdx = 0;\n        }\n        i += this.ratio;\n      }\n      this.phase = i - ch.length;\n      return true;\n    }\n  }\n  registerProcessor('frame-splitter', FrameSplitter);\n";
function on(e, t2, n2) {
  return e - Math.max(0, t2 - n2);
}
var sn = class {
  mode;
  matchToleranceMs;
  mic = null;
  ref = null;
  constructor(e, t2 = 5) {
    this.mode = e, this.matchToleranceMs = t2;
  }
  push(e, t2, n2) {
    let r2 = {
      pcm: t2,
      captureTimeMs: n2
    };
    if (this.mode === "mic-triggered") {
      let t3 = [];
      if (e === "mic" ? (this.mic && t3.push(this.missingRef(this.mic)), this.mic = r2) : this.ref = r2, !this.mic || !this.ref) return t3;
      let n3 = Math.round(this.ref.captureTimeMs - this.mic.captureTimeMs);
      return Math.abs(n3) <= this.matchToleranceMs ? (t3.push({
        mic: this.mic.pcm,
        ref: this.ref.pcm,
        micCaptureTimeMs: this.mic.captureTimeMs,
        refCaptureSkewMs: n3
      }), this.reset()) : n3 < 0 ? this.ref = null : (t3.push(this.missingRef(this.mic)), this.mic = null), t3;
    }
    if (e === "mic" ? this.mic = r2 : this.ref = r2, !this.mic || !this.ref) return [];
    let i2 = {
      mic: this.mic.pcm,
      ref: this.ref.pcm,
      micCaptureTimeMs: this.mic.captureTimeMs,
      refCaptureSkewMs: Math.round(this.ref.captureTimeMs - this.mic.captureTimeMs)
    };
    return this.reset(), [i2];
  }
  missingRef(e) {
    return {
      mic: e.pcm,
      ref: null,
      micCaptureTimeMs: e.captureTimeMs,
      refCaptureSkewMs: null
    };
  }
  reset() {
    this.mic = null, this.ref = null;
  }
};
var cn = class {
  options;
  logger;
  ctx = null;
  workletReady = null;
  micStream = null;
  micSource = null;
  micNode = null;
  refSource = null;
  refNode = null;
  useRef = false;
  pairer;
  closed = false;
  constructor(e) {
    this.options = e, this.logger = e.logger ?? V(), this.pairer = new sn(e.pairingMode ?? "wait-for-pair");
  }
  async ensureContext() {
    if (!this.ctx) {
      let e = window.AudioContext || window.webkitAudioContext;
      this.ctx = new e();
      let t2 = URL.createObjectURL(new Blob([an], { type: "application/javascript" }));
      this.workletReady = this.ctx.audioWorklet.addModule(t2).finally(() => {
        URL.revokeObjectURL(t2);
      });
    }
    return await this.workletReady, this.ctx.state === "suspended" && await this.ctx.resume(), this.ctx;
  }
  createFrameNode(e, t2) {
    let n2 = this.options.sampleRate * this.options.frameDurationMs / 1e3, r2 = new AudioWorkletNode(e, "frame-splitter", { processorOptions: {
      targetSr: this.options.sampleRate,
      frameSize: n2,
      tag: t2
    } });
    return r2.port.onmessage = (e2) => {
      this.onPcmFrame(e2.data.tag, e2.data.pcm, e2.data.captureTimeMs);
    }, r2;
  }
  onPcmFrame(e, t2, n2) {
    if (this.closed) return;
    if (!this.useRef) {
      e === "mic" && this.options.onFrame(t2, null, this.frameTiming(n2, null));
      return;
    }
    let r2 = this.pairer.push(e, t2, n2);
    for (let e2 of r2) this.options.onFrame(e2.mic, e2.ref, this.frameTiming(e2.micCaptureTimeMs, e2.refCaptureSkewMs));
  }
  frameTiming(e, t2) {
    let n2 = (this.ctx?.currentTime ?? e / 1e3) * 1e3;
    return {
      micCaptureTimeMs: e,
      captureWallMs: on(Date.now(), n2, e),
      refCaptureSkewMs: t2
    };
  }
  async attachMicTrack(e) {
    if (this.closed) return;
    let t2 = await this.ensureContext();
    this.closed || (this.micNode ||= this.createFrameNode(t2, "mic"), this.micSource &&= (this.micSource.disconnect(), null), this.micStream = new MediaStream([e]), this.micSource = t2.createMediaStreamSource(this.micStream), this.micSource.connect(this.micNode), this.logger.log("[WS] \u9EA6\u514B\u98CE\u5DF2\u63A5\u5165\u5207\u5E27\u7BA1\u7EBF"));
  }
  detachMicTrack() {
    this.micSource &&= (this.micSource.disconnect(), null), this.micStream = null, this.pairer.reset(), this.logger.log("[WS] \u9EA6\u514B\u98CE\u5DF2\u65AD\u5F00\u5207\u5E27\u7BA1\u7EBF");
  }
  async attachRefStream(e) {
    if (this.closed) return;
    let t2 = await this.ensureContext();
    this.closed || (this.useRef = true, this.refNode ||= this.createFrameNode(t2, "ref"), this.refSource && this.refSource.disconnect(), this.refSource = t2.createMediaStreamSource(e), this.refSource.connect(this.refNode), this.logger.log("[WS] AEC \u53C2\u8003\u6D41\u5DF2\u63A5\u5165\u5207\u5E27\u7BA1\u7EBF"));
  }
  close() {
    this.closed = true, this.micSource?.disconnect(), this.refSource?.disconnect(), this.micNode && (this.micNode.port.onmessage = null, this.micNode.disconnect()), this.refNode && (this.refNode.port.onmessage = null, this.refNode.disconnect()), this.micSource = null, this.refSource = null, this.micNode = null, this.refNode = null, this.micStream = null, this.pairer.reset(), this.ctx &&= (this.ctx.close().catch(() => {
    }), null);
  }
};
var ln = {
  "audio.mic": 1,
  video: 2,
  "audio.pair": 3
};
var un = {
  opus: 1,
  h264: 2,
  mp3: 3,
  "aac-lc": 4
};
var dn = 1;
var fn = 2;
function K(e, t2, n2, r2) {
  if (!Number.isInteger(e) || e < t2 || e > n2) throw RangeError(`${r2} \u8D85\u51FA\u8303\u56F4: ${e}`);
}
function pn(e) {
  return e instanceof ArrayBuffer ? new Uint8Array(e) : new Uint8Array(e.buffer, e.byteOffset, e.byteLength);
}
function mn(e, t2) {
  for (let n2 = 0; n2 < t2.length; n2 += 1) e[n2] = t2.charCodeAt(n2);
}
function hn(e, t2) {
  let n2 = pn(t2);
  if (!n2.byteLength) throw Error("WMP2 payload \u4E0D\u80FD\u4E3A\u7A7A");
  if (K(e.seq, 0, 4294967295, "seq"), K(e.mediaTimestampMs, 0, 4294967295, "mediaTimestampMs"), K(e.deadlineOffsetMs, 0, 65535, "deadlineOffsetMs"), !Number.isFinite(e.captureServerWallMs)) throw RangeError("captureServerWallMs \u5FC5\u987B\u662F\u6709\u9650\u6570\u503C");
  if (!Number.isFinite(e.durationMs) || e.durationMs <= 0) throw RangeError("durationMs \u5FC5\u987B\u5927\u4E8E 0");
  let r2 = new Uint8Array(28 + n2.byteLength);
  mn(r2, "WMP2");
  let i2 = new DataView(r2.buffer);
  return i2.setUint8(4, ln[e.stream]), i2.setUint8(5, un[e.codec]), i2.setUint32(6, e.seq, false), i2.setFloat64(10, e.captureServerWallMs, false), i2.setUint32(18, e.mediaTimestampMs, false), i2.setFloat32(22, e.durationMs, false), i2.setUint16(26, e.deadlineOffsetMs, false), r2.set(n2, 28), r2.buffer;
}
function gn(e, t2, n2 = {}) {
  let r2 = pn(e), i2 = t2 ? pn(t2) : null;
  if (!r2.byteLength) throw Error("APR1 mic payload \u4E0D\u80FD\u4E3A\u7A7A");
  K(r2.byteLength, 1, 65535, "mic payload \u957F\u5EA6"), K(i2?.byteLength ?? 0, 0, 65535, "ref payload \u957F\u5EA6");
  let a2 = n2.refSilence === true;
  if (i2 && a2) throw Error("APR1 ref payload \u4E0E\u663E\u5F0F\u9759\u97F3\u4E0D\u80FD\u540C\u65F6\u5B58\u5728");
  let o2 = Math.round(n2.refCaptureSkewMs ?? 0);
  K(o2, -32768, 32767, "refCaptureSkewMs");
  let s2 = 0;
  i2 && (s2 |= dn), a2 && (s2 |= fn);
  let c2 = new Uint8Array(11 + r2.byteLength + (i2?.byteLength ?? 0));
  mn(c2, "APR1");
  let l2 = new DataView(c2.buffer);
  return l2.setUint8(4, s2), l2.setUint16(5, r2.byteLength, false), l2.setUint16(7, i2?.byteLength ?? 0, false), l2.setInt16(9, o2, false), c2.set(r2, 11), i2 && c2.set(i2, 11 + r2.byteLength), c2.buffer;
}
var _n = 15e3;
var vn = 4011;
function yn(e, t2) {
  let n2 = B(e).replace(/^http/, "ws");
  return t2 === void 0 ? `${n2}/ws` : `${n2}/ws?token=${encodeURIComponent(t2)}`;
}
function bn(e, t2) {
  switch (e) {
    case 4400:
      return "\u63E1\u624B\u6D88\u606F\u683C\u5F0F\u9519\u8BEF";
    case 4401:
      return "\u9274\u6743\u5931\u8D25";
    case 4500:
      return t2 || "\u670D\u52A1\u7AEF\u63E1\u624B\u5904\u7406\u5931\u8D25";
    default:
      return t2 || `WebSocket \u8FDE\u63A5\u5931\u8D25 (code=${e})`;
  }
}
var q = class extends Error {
  closeCode;
  constructor(e, t2) {
    super(e), this.name = "WsHandshakeError", t2 !== void 0 && (this.closeCode = t2);
  }
};
var J = 1;
var Y = 5;
var xn = 2e3;
var Sn = 30;
var Cn = 25e3;
function wn(e) {
  return typeof e == "string" ? new TextEncoder().encode(e).byteLength : e instanceof ArrayBuffer || ArrayBuffer.isView(e) ? e.byteLength : e.size;
}
function Tn(e) {
  return new Promise((t2) => setTimeout(t2, e));
}
function X(e, t2 = 0) {
  return typeof e == "number" && Number.isFinite(e) ? e : t2;
}
function En(e, t2) {
  e[t2] = (e[t2] ?? 0) + 1;
}
function Dn(e) {
  try {
    let t2 = new URL(e);
    return `${t2.protocol}//${t2.host}${t2.pathname}`;
  } catch {
    return "invalid-endpoint";
  }
}
function On() {
  return `wmp2-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
var kn = class {
  options;
  logger;
  ws = null;
  audioCapture = null;
  audioEncoder = null;
  videoCapture = null;
  stopFn = null;
  sessionReady = false;
  mediaStartedAtWallMs = 0;
  audioMediaBaseMs = null;
  videoMediaBaseMs = null;
  audioSeq = 0;
  videoSeq = 0;
  connectionStartedAtWallMs = 0;
  clientTraceId;
  sessionLogId = "pending";
  serverSessionId = null;
  firstStatusLogged = false;
  firstAudioPacketLogged = false;
  firstVideoPacketLogged = false;
  finalSummaryLogged = false;
  sendFailureLogged = false;
  lastFeedbackRedFlagsKey = "";
  serverOffsetMs = null;
  clockRttMs = null;
  clockSyncTimer = null;
  mediaStartupTimer = null;
  clockSyncOwner = null;
  pendingClockSamples = /* @__PURE__ */ new Map();
  lastClockSampleWallMs = null;
  clockSyncCount = 0;
  clockSyncTimeouts = 0;
  adaptiveVideo = Xt();
  videoQualityLimit;
  audioPressure = "normal";
  audioPressureLevel = 0;
  audioPressureReason = "no_feedback";
  audioPressureScore = 0;
  audioRecoverScore = 0;
  lastAudioGapCount = 0;
  lastAudioDropped = 0;
  videoSkipCounter = 0;
  serverVideoReduceUntilMs = 0;
  serverVideoPauseUntilMs = 0;
  bytesSent = 0;
  bufferedAmountPeak = 0;
  audioFramesCaptured = 0;
  audioFramesSent = 0;
  audioFramesDropped = 0;
  audioDropReasons = {};
  refFramesCaptured = 0;
  refFramesSent = 0;
  refSilenceFramesSent = 0;
  refCaptureMissing = 0;
  refFramesDropped = 0;
  videoFramesEncoded = 0;
  videoFramesSent = 0;
  videoFramesDropped = 0;
  videoDropReasons = {};
  feedbackCount = 0;
  messagesReceived = 0;
  bytesReceived = 0;
  lastInboundAt = null;
  latestFeedback = null;
  audioEncodedBytesSent = 0;
  refEncodedBytesSent = 0;
  audioTransportBytesSent = 0;
  videoEncodedBytesSent = 0;
  videoTransportBytesSent = 0;
  audioSendSamples = [];
  refSendSamples = [];
  videoSendSamples = [];
  constructor(e) {
    this.options = e, this.logger = e.logger ?? V(), this.clientTraceId = On(), this.sessionLogId = this.clientTraceId, this.videoQualityLimit = Yt(e.videoMaxBitrateBps);
  }
  isActive() {
    return this.ws !== null;
  }
  snapshot() {
    let e = this.videoCapture?.snapshot() ?? null, t2 = Date.now();
    return {
      readyState: this.ws?.readyState ?? null,
      bufferedAmount: this.ws?.bufferedAmount ?? 0,
      bufferedAmountPeak: this.bufferedAmountPeak,
      bytesSent: this.bytesSent,
      audioFramesCaptured: this.audioFramesCaptured,
      audioFramesSent: this.audioFramesSent,
      audioFramesDropped: this.audioFramesDropped,
      audioDropReasons: { ...this.audioDropReasons },
      audioEncoder: this.audioEncoder?.snapshot() ?? null,
      refFramesCaptured: this.refFramesCaptured,
      refFramesSent: this.refFramesSent,
      refSilenceFramesSent: this.refSilenceFramesSent,
      refCaptureMissing: this.refCaptureMissing,
      refFramesDropped: this.refFramesDropped,
      videoFramesEncoded: this.videoFramesEncoded,
      videoFramesSent: this.videoFramesSent,
      videoFramesDropped: this.videoFramesDropped,
      videoDropReasons: { ...this.videoDropReasons },
      videoQuality: this.adaptiveVideo.quality,
      videoTargetBitrateBps: e?.profile.bitrateBps ?? null,
      videoTargetFps: e?.profile.fps ?? null,
      audioPressure: this.audioPressure,
      audioPressureReason: this.audioPressureReason,
      clockOffsetMs: this.serverOffsetMs,
      clockRttMs: this.clockRttMs,
      clockSyncCount: this.clockSyncCount,
      clockSyncTimeouts: this.clockSyncTimeouts,
      feedbackCount: this.feedbackCount,
      messagesReceived: this.messagesReceived,
      bytesReceived: this.bytesReceived,
      lastInboundAt: this.lastInboundAt,
      latestFeedback: this.latestFeedback,
      audioRates: this.rateSnapshot(this.audioSendSamples, this.audioEncodedBytesSent, this.audioTransportBytesSent, this.audioFramesSent, t2),
      refAverageEncodedKbps: this.averageKbps(this.refEncodedBytesSent, t2),
      refRecentEncodedKbps: this.recentKbps(this.refSendSamples, t2, "encodedBytes"),
      videoRates: this.rateSnapshot(this.videoSendSamples, this.videoEncodedBytesSent, this.videoTransportBytesSent, this.videoFramesSent, t2)
    };
  }
  start() {
    if (this.options.onMediaState?.({ state: "starting" }), this.ws) return Promise.reject(/* @__PURE__ */ Error("WMP2 \u4F1A\u8BDD\u5DF2\u5B58\u5728\uFF0C\u8BF7\u5148 stop()"));
    this.connectionStartedAtWallMs = Date.now();
    let e = new (this.options.websocketCtor ?? this.resolveGlobalWebSocket())(yn(this.options.endpoint, this.options.token));
    return e.binaryType = "arraybuffer", this.ws = e, this.logEvent("connect_start", {
      endpoint: Dn(this.options.endpoint),
      mic: !!this.options.micTrack,
      ref: !!this.options.refStream,
      video: !!this.options.videoTrack,
      video_size: this.options.videoSize ? `${this.options.videoSize.width}x${this.options.videoSize.height}` : null,
      video_max_bitrate_bps: this.options.videoMaxBitrateBps ?? null,
      video_max_fps: this.options.videoMaxFps ?? null
    }), new Promise((t2, r2) => {
      let a2 = false, o2 = false, s2 = false, c2 = null, l2 = setTimeout(() => {
        if (!(a2 || this.ws !== e)) {
          a2 = true, c2 = null, this.logEvent("handshake_timeout", { timeout_ms: _n }, "error"), this.logFinalSummary("handshake_timeout"), this.teardown();
          try {
            e.close();
          } catch {
          }
          r2(new q("WebSocket WMP2 \u63E1\u624B\u8D85\u65F6"));
        }
      }, _n);
      this.stopFn = () => {
        o2 = true, this.stopFn = null, a2 || (a2 = true, c2 = null, clearTimeout(l2), r2(new q("WebSocket WMP2 \u8FDE\u63A5\u5DF2\u505C\u6B62"))), this.logFinalSummary("client_stop"), this.ws === e && this.teardown();
        try {
          e.close(1e3);
        } catch {
        }
      }, e.addEventListener("open", () => {
        this.logEvent("socket_open");
        let t3 = {
          type: "session.init",
          ...this.options.sessionInit
        }, n2 = JSON.stringify(t3), r3 = this.rawSend(e, n2);
        this.logEvent("session_init_sent", {
          sent: r3,
          bytes: new TextEncoder().encode(n2).byteLength,
          audio: this.options.micTrack ? this.options.refStream ? "mic+ref" : "mic" : "off",
          video: this.options.videoTrack ? "h264" : "off"
        });
      }), e.addEventListener("message", (o3) => {
        if (this.ws !== e) return;
        if (this.messagesReceived++, this.lastInboundAt = Date.now(), typeof o3.data == "string" ? this.bytesReceived += new TextEncoder().encode(o3.data).byteLength : o3.data instanceof ArrayBuffer && (this.bytesReceived += o3.data.byteLength), typeof o3.data != "string") {
          this.sessionReady && this.options.onMessage(o3.data);
          return;
        }
        let u2;
        try {
          u2 = JSON.parse(o3.data);
        } catch {
          s2 && this.options.onMessage(o3.data);
          return;
        }
        if (!this.sessionReady && u2.type === "error" && u2.code === "protocol_unsupported") {
          a2 = true, c2 = null, clearTimeout(l2), this.teardown();
          try {
            e.close(4400, "protocol_unsupported");
          } catch {
          }
          r2(new n());
          return;
        }
        if (!this.sessionReady && (u2.type === "heartbeat.ping" || u2.type === "heartbeat.pong")) {
          this.options.onMessage(o3.data);
          return;
        }
        if (u2.type === "clock.sync.ack") {
          this.resolveClockSample(e, u2);
          return;
        }
        if (u2.type === "network.feedback") {
          this.handleFeedback(u2);
          return;
        }
        if (!this.sessionReady && u2.type === "audio_config") {
          c2 = o3.data;
          return;
        }
        if (!this.sessionReady && u2.type === "session.ready") {
          let n2;
          try {
            n2 = i(this.options.sessionInit.protocol_id, u2.protocol_id);
          } catch (t3) {
            a2 = true, c2 = null, clearTimeout(l2), this.logFinalSummary("protocol_rejected"), this.teardown();
            try {
              e.close(4400, "protocol_unsupported");
            } catch {
            }
            r2(t3);
            return;
          }
          if (u2.media_protocol !== "wmp2") {
            let t3 = /* @__PURE__ */ Error(`\u670D\u52A1\u7AEF\u672A\u786E\u8BA4 WMP2 \u534F\u8BAE\uFF0C\u5B9E\u9645\u8FD4\u56DE: ${String(u2.media_protocol ?? "\u672A\u63D0\u4F9B")}`);
            this.logEvent("protocol_rejected", { media_protocol: u2.media_protocol ?? null }, "error"), a2 = true, c2 = null, clearTimeout(l2), this.logFinalSummary("protocol_rejected"), this.teardown();
            try {
              e.close(vn, "wmp2 protocol not confirmed");
            } catch {
            }
            r2(t3);
            return;
          }
          this.sessionReady = true, this.serverSessionId = typeof u2.session_id == "string" ? u2.session_id : typeof u2.user_id == "string" ? u2.user_id : "unknown", this.sessionLogId = this.serverSessionId, s2 = true, a2 = true, clearTimeout(l2), this.logEvent("session_ready_received", {
            media_protocol: u2.media_protocol,
            user_id: typeof u2.user_id == "string" ? u2.user_id : "",
            room_id: typeof u2.room_id == "string" ? u2.room_id : ""
          }), c2 !== null && (this.options.onMessage(c2), c2 = null), t2({
            ...n2 === void 0 ? {} : { protocolId: n2 },
            userId: typeof u2.user_id == "string" ? u2.user_id : "",
            roomId: typeof u2.room_id == "string" ? u2.room_id : ""
          });
          let o4 = this.startMediaStartupWatchdog(e);
          this.finishStartup(e).then(() => this.clearMediaStartupWatchdog(o4), (t3) => {
            this.clearMediaStartupWatchdog(o4), this.ws === e && (this.logEvent("media_startup_failed", { error: t3 instanceof Error ? t3.message : String(t3) }, "error"), this.logFinalSummary("media_startup_failed"), this.closeForMediaFailure(e, "wmp2 media startup failed"));
          });
          return;
        }
        !this.firstStatusLogged && u2.type === "status" && (this.firstStatusLogged = true, this.logEvent("first_status_received")), this.sessionReady && this.options.onMessage(o3.data);
      }), e.addEventListener("close", (t3) => {
        if (this.logEvent("socket_closed", {
          code: t3.code,
          reason: t3.reason || null,
          stopped_by_client: o2,
          ready_reached: s2
        }), this.logFinalSummary(o2 ? "client_stop" : "socket_closed", { close_code: t3.code }), this.ws === e && this.teardown(), c2 = null, !a2) {
          a2 = true, clearTimeout(l2), r2(t3.code === 4400 && t3.reason === "protocol_unsupported" ? new n() : new q(bn(t3.code, t3.reason), t3.code));
          return;
        }
        !o2 && s2 && this.options.onClose({
          code: t3.code,
          reason: t3.reason
        });
      }), e.addEventListener("error", () => this.logEvent("socket_error", {}, "error"));
    });
  }
  send(e) {
    let t2 = this.ws, n2 = !!t2 && t2.readyState === J && this.rawSend(t2, JSON.stringify(e));
    return e.type === "init_audio_play_done" && this.logEvent("init_audio_play_done_sent", { sent: n2 }), n2;
  }
  async replaceTrack(e, t2) {
    if (e === "audio") return this.audioCapture ? (t2 ? await this.audioCapture.attachMicTrack(t2) : this.audioCapture.detachMicTrack(), true) : false;
    if (!this.sessionReady || !this.options.videoSize) return false;
    let n2 = this.videoCapture;
    return n2 ? (t2 ? await n2.attachTrack(t2) : await n2.detachTrack(), this.options.videoTrack = t2, true) : (this.options.videoTrack = t2, true);
  }
  stop() {
    this.stopFn?.();
  }
  async finishStartup(e) {
    let t2 = Date.now();
    if (this.logEvent("clock_sync_start", { sample_count: Y }), await this.syncClock(e, true), this.ws !== e) throw Error("WMP2 \u542F\u52A8\u671F\u95F4\u8FDE\u63A5\u5DF2\u5173\u95ED");
    this.logEvent("clock_sync_ready", {
      duration_ms: Date.now() - t2,
      sync_count: this.clockSyncCount,
      timeouts: this.clockSyncTimeouts,
      rtt_ms: this.clockRttMs,
      offset_ms: this.serverOffsetMs
    }), this.mediaStartedAtWallMs = Date.now();
    let n2 = Date.now();
    if (this.logEvent("media_startup_start"), await this.startCaptures(e), this.ws !== e) throw Error("WMP2 \u5A92\u4F53\u521D\u59CB\u5316\u671F\u95F4\u8FDE\u63A5\u5DF2\u5173\u95ED");
    this.clockSyncTimer = setInterval(() => {
      this.syncClock(e, false).catch((t3) => {
        this.ws === e && this.logEvent("clock_sync_failed", {
          continuing_with_previous_offset: this.serverOffsetMs !== null,
          error: t3 instanceof Error ? t3.message : String(t3)
        }, "warn");
      });
    }, Vt), this.options.onMediaState?.({ state: "ready" }), this.logEvent("media_startup_ready", {
      duration_ms: Date.now() - n2,
      audio: !!this.options.micTrack,
      ref: !!this.options.refStream,
      video: !!this.options.videoSize
    });
  }
  async startCaptures(e) {
    let t2 = () => this.ws === e;
    if (this.options.micTrack) {
      let n2 = new Rt({
        useRef: !!this.options.refStream,
        ...this.options.audioUplink,
        ...this.options.codecOptions,
        onFrame: (e2) => {
          t2() && this.sendAudioFrame(e2);
        },
        onDrop: (e2) => {
          t2() && this.dropAudio(e2);
        },
        onError: (t3) => this.failMedia(e, "\u97F3\u9891\u7F16\u7801\u5931\u8D25", t3),
        logger: this.logger
      });
      try {
        await n2.start();
      } catch (e2) {
        throw n2.close(), e2;
      }
      if (!t2()) {
        n2.close();
        return;
      }
      this.audioEncoder = n2, this.logEvent("opus_encoder_ready", {
        sample_rate: H,
        channels: 1,
        frame_duration_ms: 20,
        bitrate_bps: zt,
        ref: !!this.options.refStream
      });
      let r2 = new cn({
        sampleRate: H,
        frameDurationMs: 20,
        pairingMode: "mic-triggered",
        onFrame: (e2, n3, r3) => {
          t2() && this.captureAudioFrame(e2, n3, r3);
        },
        logger: this.logger
      });
      if (this.audioCapture = r2, this.options.refStream) {
        if (await r2.attachRefStream(this.options.refStream), !t2()) return;
        this.logEvent("ref_capture_ready");
      }
      if (await r2.attachMicTrack(this.options.micTrack), !t2()) return;
      this.logEvent("mic_capture_ready");
    }
    if (t2() && this.options.videoSize) {
      let n2 = new rn({
        size: this.options.videoSize,
        ...this.options.videoMaxBitrateBps === void 0 ? {} : { maxBitrateBps: this.options.videoMaxBitrateBps },
        ...this.options.videoMaxFps === void 0 ? {} : { maxFps: this.options.videoMaxFps },
        shouldCaptureFrame: () => this.shouldCaptureVideoFrame(),
        onFrame: (e2) => {
          t2() && this.sendVideoFrame(e2);
        },
        onDrop: (e2) => {
          t2() && this.dropVideo(e2);
        },
        onError: (t3) => this.failMedia(e, "H264 \u7F16\u7801\u5931\u8D25", t3),
        logger: this.logger
      });
      this.videoCapture = n2;
      let r2 = this.options.videoTrack;
      if (!r2 || (await n2.attachTrack(r2), !t2())) return;
      let i2 = n2.snapshot();
      this.logEvent("h264_capture_ready", {
        size: `${this.options.videoSize.width}x${this.options.videoSize.height}`,
        codec: i2.codec,
        bitrate_bps: i2.profile.bitrateBps,
        fps: i2.profile.fps
      });
    }
  }
  captureAudioFrame(e, t2, n2) {
    this.audioFramesCaptured++, this.options.refStream && (t2 ? this.refFramesCaptured++ : this.refCaptureMissing++), this.audioEncoder?.encode(e, t2, n2.captureWallMs, n2.micCaptureTimeMs, n2.refCaptureSkewMs);
  }
  sendAudioFrame(e) {
    let t2 = this.ws;
    if (!t2 || t2.readyState !== J || this.serverOffsetMs === null) return;
    let n2 = this.options.refStream ? "audio.pair" : "audio.mic", r2 = n2 === "audio.pair" ? gn(e.mic, e.ref, {
      refSilence: e.refSilence,
      refCaptureSkewMs: e.refCaptureSkewMs
    }) : e.mic, i2 = qt(this.clockRttMs, X(this.latestFeedback?.audio?.delay_trend_ms)), a2 = e.captureWallMs + this.serverOffsetMs, o2 = this.relativeTimestamp("audio", e.mediaTimestampMs), s2 = hn({
      stream: n2,
      codec: this.options.audioUplink?.codec ?? "opus",
      seq: this.audioSeq++ >>> 0,
      captureServerWallMs: a2,
      mediaTimestampMs: o2,
      durationMs: e.durationMs,
      deadlineOffsetMs: i2
    }, r2);
    if (Date.now() + this.serverOffsetMs > a2 + i2) {
      this.dropAudio("deadline_before_send");
      return;
    }
    if (t2.bufferedAmount + s2.byteLength > 8192) {
      this.dropAudio("audio_queue_budget");
      return;
    }
    if (this.rawSend(t2, s2)) {
      if (this.audioFramesSent++, this.audioEncodedBytesSent += e.mic.byteLength, this.audioTransportBytesSent += s2.byteLength, this.recordSendSample(this.audioSendSamples, e.mic.byteLength, s2.byteLength), n2 === "audio.pair") {
        e.ref ? this.refFramesSent++ : this.refSilenceFramesSent++;
        let t3 = e.ref?.byteLength ?? 0;
        this.refEncodedBytesSent += t3, this.recordSendSample(this.refSendSamples, t3, 0);
      }
      this.firstAudioPacketLogged || (this.firstAudioPacketLogged = true, this.logEvent("first_audio_packet_sent", {
        stream: n2,
        seq: this.audioSeq - 1 >>> 0,
        packet_bytes: s2.byteLength,
        mic_payload_bytes: e.mic.byteLength,
        ref_payload_bytes: e.ref?.byteLength ?? 0,
        ref_silence: e.refSilence,
        deadline_ms: i2
      }));
    }
  }
  shouldCaptureVideoFrame() {
    let e = this.ws;
    return !e || e.readyState !== J ? false : (this.updateVideoQuality(Date.now()), e.bufferedAmount >= 524288 ? (this.dropVideo("video_queue_budget"), false) : Date.now() < this.serverVideoPauseUntilMs ? (this.dropVideo("server_pause"), false) : (this.videoSkipCounter++, Qt(this.audioPressure, this.videoSkipCounter) ? (this.dropVideo(`audio_${this.audioPressure}`), false) : Date.now() < this.serverVideoReduceUntilMs && this.videoSkipCounter % 2 != 0 ? (this.dropVideo("server_reduce_fps"), false) : true));
  }
  sendVideoFrame(e) {
    let t2 = this.ws;
    if (!t2 || t2.readyState !== J || this.serverOffsetMs === null) return;
    this.videoFramesEncoded++;
    let n2 = e.captureWallMs + this.serverOffsetMs;
    if (Date.now() + this.serverOffsetMs > n2 + 420) {
      this.dropVideo("deadline_before_send");
      return;
    }
    let r2 = hn({
      stream: "video",
      codec: "h264",
      seq: this.videoSeq++ >>> 0,
      captureServerWallMs: n2,
      mediaTimestampMs: this.relativeTimestamp("video", e.mediaTimestampMs),
      durationMs: e.durationMs,
      deadlineOffsetMs: 420
    }, e.payload);
    if (t2.bufferedAmount + r2.byteLength > 524288) {
      this.dropVideo("video_queue_budget");
      return;
    }
    this.rawSend(t2, r2) && (this.videoFramesSent++, this.videoEncodedBytesSent += e.payload.byteLength, this.videoTransportBytesSent += r2.byteLength, this.recordSendSample(this.videoSendSamples, e.payload.byteLength, r2.byteLength), this.firstVideoPacketLogged || (this.firstVideoPacketLogged = true, this.logEvent("first_video_packet_sent", {
      seq: this.videoSeq - 1 >>> 0,
      packet_bytes: r2.byteLength,
      payload_bytes: e.payload.byteLength,
      key_frame: e.keyFrame,
      deadline_ms: 420
    })));
  }
  relativeTimestamp(e, t2) {
    let n2 = e === "audio" ? this.audioMediaBaseMs : this.videoMediaBaseMs;
    return n2 === null ? (e === "audio" ? this.audioMediaBaseMs = t2 : this.videoMediaBaseMs = t2, 0) : Math.max(0, Math.min(4294967295, Math.round(t2 - n2)));
  }
  handleFeedback(e) {
    this.feedbackCount++, this.latestFeedback = e;
    let t2 = e.audio ?? {}, n2 = X(t2.gap_count), r2 = X(t2.dropped), i2 = Jt({
      p95DelayMs: typeof t2.p95_delay_ms == "number" ? t2.p95_delay_ms : null,
      gapDelta: Math.max(0, n2 - this.lastAudioGapCount),
      dropDelta: Math.max(0, r2 - this.lastAudioDropped),
      dropRate: X(t2.drop_rate),
      dropWindowCount: X(t2.drop_window_count),
      delayTrendMs: X(t2.delay_trend_ms),
      queuedBytes: this.ws?.bufferedAmount ?? 0
    });
    if (this.lastAudioGapCount = n2, this.lastAudioDropped = r2, this.applyAudioPressure(i2), this.audioPressureLevel === 0) {
      let t3 = e.recommendation ?? {};
      t3.video === "pause" ? this.serverVideoPauseUntilMs = Date.now() + 4e3 : t3.video === "reduce_fps" && (this.serverVideoReduceUntilMs = Date.now() + 4e3);
    }
    this.updateVideoQuality(Date.now());
    let a2 = this.audioEncoder?.snapshot();
    this.options.onNetworkQuality?.({
      quality: this.audioPressure,
      observedAtMs: performance.now(),
      codec: this.options.audioUplink?.codec ?? "opus",
      ...a2?.implementation ? { implementation: a2.implementation } : {},
      ...a2 ? { audioQueueMs: a2.queueMs } : {},
      ...this.clockRttMs === null ? {} : { clockRttMs: this.clockRttMs },
      referenceMissing: this.refCaptureMissing,
      videoPaused: Date.now() < this.serverVideoPauseUntilMs,
      reason: this.audioPressureReason
    });
    let o2 = Array.isArray(e.red_flags) ? e.red_flags.map(String) : [], s2 = o2.join(",");
    (this.feedbackCount === 1 || this.feedbackCount % 30 == 0 || s2 !== this.lastFeedbackRedFlagsKey) && (this.logEvent("network_feedback", {
      count: this.feedbackCount,
      audio_p95_delay_ms: X(t2.p95_delay_ms, -1),
      audio_drop_rate: X(t2.drop_rate),
      audio_gap_count: X(t2.gap_count),
      audio_delay_trend_ms: X(t2.delay_trend_ms),
      buffered_amount: this.ws?.bufferedAmount ?? 0,
      red_flags: o2
    }), this.lastFeedbackRedFlagsKey = s2);
  }
  applyAudioPressure(e) {
    e.level > this.audioPressureLevel ? (this.audioPressureScore++, this.audioRecoverScore = 0, this.audioPressureScore >= 2 && this.setAudioPressure(e)) : e.level < this.audioPressureLevel ? (this.audioRecoverScore++, this.audioPressureScore = 0, this.audioRecoverScore >= 3 && this.setAudioPressure(e)) : (this.audioPressureScore = 0, this.audioRecoverScore = 0, this.audioPressureReason = e.reason);
  }
  setAudioPressure(e) {
    let t2 = this.audioPressure;
    this.audioPressure = e.state, this.audioPressureLevel = e.level, this.audioPressureReason = e.reason, this.audioPressureScore = 0, this.audioRecoverScore = 0, this.videoSkipCounter = 0, this.logEvent("audio_pressure_changed", {
      from: t2,
      to: e.state,
      reason: e.reason,
      buffered_amount: this.ws?.bufferedAmount ?? 0
    });
  }
  updateVideoQuality(e) {
    let t2 = Zt({
      state: this.adaptiveVideo,
      limit: this.videoQualityLimit,
      targetPressureLevel: this.audioPressureLevel,
      queuePressure: (this.ws?.bufferedAmount ?? 0) > Bt,
      nowMs: e
    });
    if (t2.quality !== this.adaptiveVideo.quality) {
      let e2 = this.adaptiveVideo.quality;
      this.videoCapture?.setQuality(t2.quality);
      let n2 = this.videoCapture?.snapshot().profile ?? null;
      this.logEvent("video_profile_changed", {
        from: e2,
        to: t2.quality,
        reason: t2.quality === "low" || t2.pressureLevel > 0 ? "audio_or_queue_pressure" : "stable_recovery",
        audio_pressure: this.audioPressure,
        buffered_amount: this.ws?.bufferedAmount ?? 0,
        bitrate_bps: n2?.bitrateBps ?? null,
        fps: n2?.fps ?? null
      });
    }
    this.adaptiveVideo = t2;
  }
  async syncClock(e, t2) {
    if (this.ws !== e) throw Error("WMP2 \u65F6\u949F\u540C\u6B65\u6240\u5C5E\u8FDE\u63A5\u5DF2\u5173\u95ED");
    if (this.clockSyncOwner === e) return;
    this.clockSyncOwner = e;
    let n2 = [];
    try {
      for (let t3 = 0; t3 < Y; t3 += 1) {
        if (this.ws !== e) throw Error("WMP2 \u65F6\u949F\u540C\u6B65\u6240\u5C5E\u8FDE\u63A5\u5DF2\u5173\u95ED");
        n2.push(this.requestClockSample(e).then((e2) => ({ sample: e2 }), (e2) => ({ error: e2 }))), t3 + 1 < Y && await Tn(Sn);
      }
      let r2 = await Promise.all(n2);
      if (this.ws !== e) throw Error("WMP2 \u65F6\u949F\u540C\u6B65\u6240\u5C5E\u8FDE\u63A5\u5DF2\u5173\u95ED");
      let i2 = [], a2 = 0, o2 = 0, s2 = "";
      for (let e2 of r2) "error" in e2 ? (this.clockSyncTimeouts++, a2++, s2 = e2.error instanceof Error ? e2.error.message : String(e2.error)) : e2.sample ? i2.push(e2.sample) : o2++;
      if (!i2.length) throw Error(`WMP2 \u65F6\u949F\u540C\u6B65\u65E0\u6709\u6548\u91C7\u6837\uFF0C\u5931\u8D25 ${a2}/${Y}\uFF0C\u8DF3\u8FC7 ${o2}: ${s2}`);
      if (this.ws !== e) throw Error("WMP2 \u65F6\u949F\u540C\u6B65\u6240\u5C5E\u8FDE\u63A5\u5DF2\u5173\u95ED");
      let c2 = i2.reduce((e2, t3) => t3.rttMs < e2.rttMs ? t3 : e2);
      this.serverOffsetMs = Kt(t2 ? null : this.serverOffsetMs, c2.offsetMs), this.clockRttMs = c2.rttMs, this.clockSyncCount++, this.logEvent("clock_sync_completed", {
        initial: t2,
        sync_count: this.clockSyncCount,
        valid_samples: i2.length,
        failed_samples: a2,
        skipped_samples: o2,
        timeout_count: this.clockSyncTimeouts,
        offset_ms: Number(this.serverOffsetMs.toFixed(2)),
        rtt_ms: Number(c2.rttMs.toFixed(2))
      });
    } finally {
      this.clockSyncOwner === e && (this.clockSyncOwner = null);
    }
  }
  requestClockSample(e) {
    if (this.ws !== e || e.readyState !== J) return Promise.reject(/* @__PURE__ */ Error("WebSocket \u672A\u8FDE\u63A5"));
    let t2 = Date.now();
    return !Number.isFinite(t2) || this.lastClockSampleWallMs !== null && t2 <= this.lastClockSampleWallMs ? Promise.resolve(null) : (this.lastClockSampleWallMs = t2, new Promise((n2, r2) => {
      let i2, a2 = setTimeout(() => {
        this.pendingClockSamples.get(t2) === i2 && (this.pendingClockSamples.delete(t2), r2(/* @__PURE__ */ Error("\u7B49\u5F85 clock.sync.ack \u8D85\u65F6")));
      }, xn);
      i2 = {
        socket: e,
        clientSendWallMs: t2,
        timer: a2,
        reject: r2,
        resolve: (e2) => {
          let i3 = Date.now() - t2;
          if (!Number.isFinite(i3) || i3 < 0) {
            r2(/* @__PURE__ */ Error("clock.sync.ack \u672C\u5730\u65F6\u949F\u53D1\u751F\u56DE\u62E8"));
            return;
          }
          n2({
            offsetMs: (e2.server_recv_wall_ms + e2.server_send_wall_ms) / 2 - (t2 + i3 / 2),
            rttMs: i3
          });
        }
      }, this.pendingClockSamples.set(t2, i2), !this.rawSend(e, JSON.stringify({
        type: "clock.sync",
        client_send_wall_ms: t2
      })) && this.pendingClockSamples.get(t2) === i2 && (clearTimeout(a2), this.pendingClockSamples.delete(t2), r2(/* @__PURE__ */ Error("clock.sync \u53D1\u9001\u5931\u8D25")));
    }));
  }
  resolveClockSample(e, t2) {
    let n2 = this.pendingClockSamples.get(t2.client_send_wall_ms);
    if (!(!n2 || n2.socket !== e || t2.client_send_wall_ms !== n2.clientSendWallMs)) {
      if (clearTimeout(n2.timer), this.pendingClockSamples.delete(n2.clientSendWallMs), !Number.isFinite(t2.server_recv_wall_ms) || !Number.isFinite(t2.server_send_wall_ms) || t2.server_send_wall_ms < t2.server_recv_wall_ms) {
        n2.reject(/* @__PURE__ */ Error("clock.sync.ack \u7F3A\u5C11\u6709\u6548\u670D\u52A1\u7AEF\u65F6\u95F4\u6233"));
        return;
      }
      n2.resolve(t2);
    }
  }
  dropAudio(e) {
    this.audioFramesDropped++, this.options.refStream ? (this.refFramesDropped++, En(this.audioDropReasons, `pair:${e}`)) : En(this.audioDropReasons, e);
  }
  dropVideo(e) {
    this.videoFramesDropped++, En(this.videoDropReasons, e);
  }
  failMedia(e, t2, n2) {
    this.ws === e && (this.options.onMediaState?.({
      state: "failed",
      message: t2
    }), this.logEvent("media_pipeline_failed", {
      label: t2,
      error: n2.message
    }, "error"), e.readyState === J && this.closeForMediaFailure(e, t2));
  }
  startMediaStartupWatchdog(e) {
    this.clearMediaStartupWatchdog();
    let t2 = setTimeout(() => {
      if (this.mediaStartupTimer !== t2 || (this.mediaStartupTimer = null, this.ws !== e)) return;
      let n2 = "WMP2 \u5A92\u4F53\u542F\u52A8\u8D85\u65F6";
      this.logEvent("media_startup_timeout", { timeout_ms: Cn }, "error"), this.logFinalSummary("media_startup_timeout"), this.failMedia(e, n2, /* @__PURE__ */ Error(n2));
    }, Cn);
    return this.mediaStartupTimer = t2, t2;
  }
  clearMediaStartupWatchdog(e = this.mediaStartupTimer) {
    e && clearTimeout(e), this.mediaStartupTimer === e && (this.mediaStartupTimer = null);
  }
  closeForMediaFailure(e, t2) {
    try {
      e.close(vn, t2);
    } catch {
    } finally {
      this.ws === e && this.teardown();
    }
  }
  rawSend(e, t2) {
    if (e.readyState !== J) return false;
    try {
      return e.send(t2), this.bytesSent += wn(t2), this.bufferedAmountPeak = Math.max(this.bufferedAmountPeak, e.bufferedAmount), true;
    } catch (e2) {
      return this.sendFailureLogged || (this.sendFailureLogged = true, this.logEvent("send_failed", { error: e2 instanceof Error ? e2.message : String(e2) }, "error")), false;
    }
  }
  recordSendSample(e, t2, n2) {
    let r2 = Date.now();
    for (e.push({
      atMs: r2,
      encodedBytes: t2,
      transportBytes: n2
    }); e.length && e[0].atMs < r2 - 2e3; ) e.shift();
  }
  rateSnapshot(e, t2, n2, r2, i2) {
    let a2 = Math.max(1, i2 - this.mediaStartedAtWallMs), o2 = Math.max(1, Math.min(2e3, a2)), s2 = e.filter((e2) => e2.atMs >= i2 - o2), c2 = (e2) => s2.reduce((t3, n3) => t3 + n3[e2], 0);
    return {
      averageEncodedKbps: Number((t2 * 8 / a2).toFixed(2)),
      recentEncodedKbps: Number((c2("encodedBytes") * 8 / o2).toFixed(2)),
      averageTransportKbps: Number((n2 * 8 / a2).toFixed(2)),
      recentTransportKbps: Number((c2("transportBytes") * 8 / o2).toFixed(2)),
      averageFps: Number((r2 * 1e3 / a2).toFixed(2)),
      recentFps: Number((s2.length * 1e3 / o2).toFixed(2))
    };
  }
  averageKbps(e, t2) {
    let n2 = Math.max(1, t2 - this.mediaStartedAtWallMs);
    return Number((e * 8 / n2).toFixed(2));
  }
  recentKbps(e, t2, n2) {
    let r2 = Math.max(1, t2 - this.mediaStartedAtWallMs), i2 = Math.max(1, Math.min(2e3, r2)), a2 = e.filter((e2) => e2.atMs >= t2 - i2).reduce((e2, t3) => e2 + t3[n2], 0);
    return Number((a2 * 8 / i2).toFixed(2));
  }
  logEvent(e, t2 = {}, n2 = "log") {
    let r2 = this.connectionStartedAtWallMs ? Math.max(0, Date.now() - this.connectionStartedAtWallMs) : 0;
    this.logger[n2](`[WS/WMP2][session=${this.sessionLogId}] ${JSON.stringify({
      stage: e,
      elapsed_ms: r2,
      client_trace_id: this.clientTraceId,
      server_session_id: this.serverSessionId,
      ...t2
    })}`);
  }
  logFinalSummary(e, t2 = {}) {
    this.finalSummaryLogged || (this.finalSummaryLogged = true, this.logEvent("session_summary", {
      trigger: e,
      bytes_sent: this.bytesSent,
      bytes_received: this.bytesReceived,
      messages_received: this.messagesReceived,
      buffered_amount: this.ws?.bufferedAmount ?? 0,
      buffered_amount_peak: this.bufferedAmountPeak,
      audio_captured: this.audioFramesCaptured,
      audio_sent: this.audioFramesSent,
      audio_dropped: this.audioFramesDropped,
      audio_drop_reasons: { ...this.audioDropReasons },
      audio_encoder: this.audioEncoder?.snapshot() ?? null,
      ref_captured: this.refFramesCaptured,
      ref_sent: this.refFramesSent,
      ref_silence_sent: this.refSilenceFramesSent,
      ref_missing: this.refCaptureMissing,
      video_encoded: this.videoFramesEncoded,
      video_sent: this.videoFramesSent,
      video_dropped: this.videoFramesDropped,
      video_drop_reasons: { ...this.videoDropReasons },
      feedback_count: this.feedbackCount,
      clock_sync_count: this.clockSyncCount,
      clock_sync_timeouts: this.clockSyncTimeouts,
      clock_rtt_ms: this.clockRttMs,
      clock_offset_ms: this.serverOffsetMs,
      ...t2
    }));
  }
  teardown() {
    this.clearMediaStartupWatchdog(), this.clockSyncTimer && clearInterval(this.clockSyncTimer), this.clockSyncTimer = null, this.clockSyncOwner = null;
    for (let e of this.pendingClockSamples.values()) clearTimeout(e.timer), e.reject(/* @__PURE__ */ Error("WMP2 \u4F1A\u8BDD\u5DF2\u5173\u95ED"));
    this.pendingClockSamples.clear(), this.lastClockSampleWallMs = null, this.audioCapture?.close(), this.audioEncoder?.close(), this.videoCapture?.close(), this.audioCapture = null, this.audioEncoder = null, this.videoCapture = null, this.ws = null, this.stopFn = null, this.sessionReady = false;
  }
  resolveGlobalWebSocket() {
    let e = globalThis.WebSocket;
    if (!e) throw Error("\u5F53\u524D\u73AF\u5883\u65E0\u5168\u5C40 WebSocket\uFF0C\u8BF7\u7ECF websocketCtor \u6CE8\u5165\u5B9E\u73B0");
    return e;
  }
};
function An(e) {
  let t2 = {
    ...e.sessionInit,
    media_protocol: "wmp2"
  };
  if (e.hasMic && (t2.audio = {
    codec: e.audioUplink?.codec ?? "opus",
    sample_rate: H,
    channels: 1,
    frame_duration_ms: e.audioUplink?.codec === "mp3" ? 36 : e.audioUplink?.codec === "aac-lc" ? 64 : 20,
    bitrate_bps: e.audioUplink?.bitrateBps ?? (e.audioUplink?.codec === "mp3" ? 32e3 : 24e3),
    use_aec_ref: e.hasRef,
    ref_pairing: e.hasRef ? "mic-triggered-atomic" : null
  }), e.videoSize) {
    let n2 = Yt(e.videoMaxBitrateBps), r2 = G("low", e.videoMaxBitrateBps, e.videoMaxFps), i2 = G(n2, e.videoMaxBitrateBps, e.videoMaxFps);
    t2.video = {
      codec: "h264",
      width: e.videoSize.width,
      height: e.videoSize.height,
      fps: r2.fps,
      bitrate_bps: r2.bitrateBps,
      quality_limit: n2,
      max_fps: i2.fps,
      max_bitrate_bps: i2.bitrateBps,
      adaptation: "low-start-audio-pressure-ladder-v2-fair-thresholds"
    };
  }
  return t2;
}
var jn = class {
  options;
  session = null;
  constructor(e = {}) {
    this.options = e;
  }
  async connect(e) {
    if (this.session?.isActive()) throw Error("WMP2 \u4F1A\u8BDD\u5DF2\u7ECF\u5B58\u5728");
    let t2 = e.aecReference === void 0 ? this.options.refStream ?? null : e.aecReference;
    if (t2 && !e.audioTrack) throw Error("AEC reference \u5FC5\u987B\u4E0E\u9EA6\u514B\u98CE\u97F3\u9891\u8F68\u4E00\u8D77\u53D1\u9001");
    let n2 = e.video?.track ?? this.options.videoTrack ?? null, r2 = e.video?.size ?? this.options.videoSize ?? null, i2 = e.video?.maxBitrateBps ?? this.options.videoMaxBitrateBps, a2 = Math.min(e.video?.maxFrameRate ?? this.options.videoMaxFps ?? 15, 15), o2 = new kn({
      endpoint: e.endpoint,
      token: e.token,
      sessionInit: An({
        sessionInit: {
          ...this.options.sessionInit,
          ...e.sessionPayload
        },
        ...e.audioUplink ? { audioUplink: e.audioUplink } : {},
        hasMic: !!e.audioTrack,
        hasRef: !!t2,
        videoSize: r2,
        ...i2 === void 0 ? {} : { videoMaxBitrateBps: i2 },
        videoMaxFps: a2
      }),
      ...e.audioUplink ? { audioUplink: e.audioUplink } : {},
      ...e.codecOptions ? { codecOptions: e.codecOptions } : {},
      ...e.callbacks.onMediaState ? { onMediaState: e.callbacks.onMediaState } : {},
      ...e.callbacks.onNetworkQuality ? { onNetworkQuality: e.callbacks.onNetworkQuality } : {},
      micTrack: e.audioTrack,
      refStream: t2,
      videoTrack: n2,
      videoSize: r2,
      ...i2 === void 0 ? {} : { videoMaxBitrateBps: i2 },
      videoMaxFps: a2,
      ...this.options.websocketCtor ? { websocketCtor: this.options.websocketCtor } : {},
      ...this.options.logger ? { logger: this.options.logger } : {},
      onMessage: e.callbacks.onMessage,
      onClose: (t3) => {
        e.callbacks.onUnexpectedClose({
          ...t3.code === void 0 ? {} : { code: t3.code },
          reason: t3.reason || "WebSocket \u5DF2\u5173\u95ED"
        });
      }
    });
    this.session = o2;
    let s2 = () => o2.stop();
    e.signal.addEventListener("abort", s2, { once: true });
    try {
      let t3 = await o2.start();
      if (e.signal.aborted) throw o2.stop(), e.signal.reason ?? new DOMException("\u64CD\u4F5C\u5DF2\u4E2D\u6B62", "AbortError");
      return {
        userId: t3.userId,
        ...t3.protocolId === void 0 ? {} : { protocolId: t3.protocolId }
      };
    } catch (e2) {
      throw o2.stop(), e2;
    } finally {
      e.signal.removeEventListener("abort", s2);
    }
  }
  send(e) {
    return this.session?.send(e) ?? false;
  }
  async replaceAudioTrack(e) {
    return this.session?.replaceTrack("audio", e) ?? false;
  }
  async replaceVideoTrack(e) {
    return this.session?.replaceTrack("video", e?.track ?? null) ?? false;
  }
  snapshot() {
    return this.session?.snapshot() ?? null;
  }
  close() {
    this.session?.stop(), this.session = null;
  }
};
var Mn = 1e3;
function Nn(e) {
  let t2 = typeof e.getSettings == "function" ? e.getSettings() : {};
  return t2.width && t2.height ? {
    width: t2.width,
    height: t2.height
  } : null;
}
function Pn(e, t2 = Mn) {
  return typeof document > "u" || typeof MediaStream > "u" ? Promise.resolve(null) : new Promise((n2) => {
    let r2 = document.createElement("video");
    r2.muted = true, r2.playsInline = true, r2.srcObject = new MediaStream([e]);
    let i2 = false, a2 = (e2) => {
      if (!i2) {
        i2 = true, clearTimeout(o2);
        try {
          r2.pause();
        } catch {
        }
        r2.srcObject = null, n2(e2);
      }
    }, o2 = setTimeout(() => a2(null), t2);
    r2.addEventListener("loadedmetadata", () => {
      let { videoWidth: e2, videoHeight: t3 } = r2;
      a2(e2 && t3 ? {
        width: e2,
        height: t3
      } : null);
    }, { once: true }), r2.play().catch(() => void 0);
  });
}
function Z(e) {
  let t2 = Math.round(e);
  return t2 % 2 == 0 ? t2 : t2 - 1;
}
function Fn(e, t2) {
  let n2 = Math.round(e), r2 = Math.round(t2);
  for (; r2; ) [n2, r2] = [r2, n2 % r2];
  return n2;
}
function In(e, t2) {
  return {
    width: Math.max(2, Z(e.width / t2)),
    height: Math.max(2, Z(e.height / t2))
  };
}
function Q(e, t2, n2) {
  let r2 = {
    width: Math.max(2, Math.min(Z(e.width), Z(t2.width))),
    height: Math.max(2, Math.min(Z(e.height), Z(t2.height)))
  };
  if (r2.width === t2.width && r2.height === t2.height && Math.floor(e.width / n2) === r2.width && Math.floor(e.height / n2) === r2.height) return {
    size: r2,
    scaleDownBy: n2
  };
  let i2 = Math.min(e.width / r2.width, e.height / r2.height);
  for (let t3 = 0; t3 < 8 && (Math.floor(e.width / i2) < r2.width || Math.floor(e.height / i2) < r2.height); t3 += 1) i2 *= 1 - 2 ** -52;
  return {
    size: r2,
    scaleDownBy: i2 > 1 ? i2 : 1
  };
}
function Ln(e, t2) {
  let n2 = e.width * e.height, r2 = t2.width * t2.height, i2 = n2 > r2 ? Math.sqrt(n2 / r2) : 1;
  if (i2 <= 1) return Q(e, In(e, 1), 1);
  let a2 = 2 * e.width / Fn(e.width, e.height), o2 = e.width / i2, s2 = Math.max(1, Math.round(o2 / a2)) * a2;
  if (s2 >= e.width && (s2 -= a2), s2 < 2) {
    let t3 = In(e, i2);
    return Q(e, t3, e.width / t3.width);
  }
  let c2 = {
    width: s2,
    height: e.height * s2 / e.width
  }, l2 = e.width / s2;
  for (let t3 = 0; t3 < 4 && (Math.floor(e.width / l2) < c2.width || Math.floor(e.height / l2) < c2.height); t3 += 1) l2 *= 1 - 2 ** -52;
  return Q(e, c2, l2);
}
var Rn = {
  width: 768,
  height: 576
};
function zn(e, t2) {
  if (!e || typeof e != "object" || Array.isArray(e)) throw TypeError(`${t2} \u5FC5\u987B\u5305\u542B\u6709\u6548\u7684 width \u548C height`);
  let { width: n2, height: r2 } = e;
  if (typeof n2 != "number" || typeof r2 != "number" || !Number.isInteger(n2) || !Number.isInteger(r2) || n2 < 2 || r2 < 2) throw TypeError(`${t2} \u7684 width \u548C height \u5FC5\u987B\u662F\u5927\u4E8E\u7B49\u4E8E 2 \u7684\u6574\u6570`);
  return {
    width: n2,
    height: r2
  };
}
function Bn(e) {
  if (e !== void 0 && (!e || typeof e != "object" || Array.isArray(e))) throw TypeError("videoUplink \u5FC5\u987B\u662F\u5BF9\u8C61");
  if (e && "transmitSize" in e) throw TypeError("videoUplink.transmitSize \u5DF2\u66F4\u540D\u4E3A referenceResolution\uFF0C\u65E7\u5B57\u6BB5\u4E0D\u4F1A\u88AB\u9759\u9ED8\u4F7F\u7528");
  let t2 = e?.referenceResolution === void 0 ? { ...Rn } : zn(e.referenceResolution, "videoUplink.referenceResolution"), n2 = e?.maxFrameRate ?? 15;
  if (typeof n2 != "number" || !Number.isFinite(n2) || n2 <= 0) throw TypeError("videoUplink.maxFrameRate \u5FC5\u987B\u662F\u5927\u4E8E 0 \u7684\u6709\u9650\u6570\u503C");
  let r2 = e?.maxBitrateBps;
  if (r2 !== void 0 && (typeof r2 != "number" || !Number.isInteger(r2) || r2 <= 0)) throw TypeError("videoUplink.maxBitrateBps \u5FC5\u987B\u662F\u6B63\u6574\u6570");
  return {
    referenceResolution: t2,
    maxFrameRate: n2,
    ...r2 === void 0 ? {} : { maxBitrateBps: r2 }
  };
}
function $() {
  return new DOMException("\u8FDE\u63A5\u5DF2\u4E2D\u6B62", "AbortError");
}
var Vn = class {
  options;
  protocolId;
  listeners = {};
  output;
  videoUplink;
  aecMode;
  cueOptions;
  stateValue = a.Idle;
  transport = null;
  protocol = null;
  cueSession = null;
  connectController = null;
  mcpController = null;
  activeAudioTrack = null;
  ownedAudioTrack = null;
  releaseAudioInput = null;
  activeVideoTrack = null;
  ownedVideoTrack = null;
  videoRouteEnabled = false;
  declaredVideoSize = null;
  inputMuted = false;
  audioReplacement = Promise.resolve();
  videoReplacement = Promise.resolve();
  pendingConnectError = null;
  connectedAtMs = null;
  frozenConnectedDurationMs = 0;
  epoch = 0;
  mediaStateValue = null;
  networkQualityValue = null;
  constructor(e) {
    if (B(e.endpoint), this.protocolId = r(e.protocolId), (e.transport ?? "webrtc") === "webrtc" && e.audioUplink !== void 0) throw TypeError("audioUplink \u4EC5\u9002\u7528\u4E8E websocket\uFF1BWebRTC \u4E0A\u884C\u7F16\u7801\u7531\u5A92\u4F53\u534F\u5546\u51B3\u5B9A");
    this.options = e, this.videoUplink = Bn(e.videoUplink), this.aecMode = u(e.aecMode), this.cueOptions = ie(e.cue), this.output = new Oe({
      onAudioStart: () => this.emit("audioStart", void 0),
      onAudioEnd: () => this.emit("audioEnd", void 0),
      onPlaybackStarted: (e2) => this.emit("playbackStarted", e2),
      onPlaybackProgress: (e2) => this.emit("playbackProgress", e2),
      onPlaybackEnded: (e2) => this.emit("playbackEnded", e2),
      onStreamSettled: (e2, t2) => this.protocol?.audioSettled(e2, t2),
      onOutputStateChanged: (e2) => this.emit("outputStateChanged", e2),
      onSegmentComplete: () => {
        this.transport?.send({
          type: "audio_status",
          status: 2
        }) || this.emitError(S({
          source: "transport",
          message: "\u53D1\u9001\u97F3\u9891\u64AD\u653E\u5B8C\u6210\u56DE\u6267\u5931\u8D25"
        }));
      },
      onError: (e2) => {
        let t2 = e2?.code === "media_queue_overflow", n2 = e2 instanceof Error ? e2.message : String(e2);
        this.mediaStateValue = {
          state: "failed",
          message: n2
        }, this.emit("mediaState", this.mediaStateValue), this.emitError(S({
          source: "audio",
          message: n2,
          cause: e2,
          ...t2 ? {
            code: "media_queue_overflow",
            recoverable: false
          } : {},
          recoveryAction: "recreate_media"
        })), t2 && this.transport && this.handleUnexpectedClose(this.epoch, {
          code: 4500,
          reason: "media_queue_overflow"
        });
      }
    }, e.volume ?? 1, e.outputDeviceId === void 0 ? "" : e.outputDeviceId, e.outputDelayMs ?? 0, e.codecOptions ?? {});
  }
  get state() {
    return this.stateValue;
  }
  get lipsyncTrack() {
    return this.stateValue === a.Connected ? this.output.lipsyncTrack : null;
  }
  getPlaybackSnapshot() {
    return this.output.getPlaybackSnapshot();
  }
  getStats() {
    let e = this.stateValue === a.Connected && this.connectedAtMs !== null ? Math.max(0, performance.now() - this.connectedAtMs) : this.stateValue === a.Disconnecting ? this.frozenConnectedDurationMs : 0;
    return {
      state: this.stateValue,
      transport: this.options.transport ?? "webrtc",
      connectedDurationMs: e,
      ...this.mediaStateValue ? { media: { ...this.mediaStateValue } } : {},
      ...this.networkQualityValue ? { network: { ...this.networkQualityValue } } : {}
    };
  }
  on(e, t2) {
    let n2 = this.listeners[e];
    return n2 || (n2 = /* @__PURE__ */ new Set(), this.listeners[e] = n2), n2.add(t2), () => this.off(e, t2);
  }
  off(e, t2) {
    this.listeners[e]?.delete(t2);
  }
  async connect(e) {
    if (this.stateValue !== a.Idle) throw Error(`connect() \u4EC5\u53EF\u5728 idle \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`);
    let t2 = e.audio !== void 0 && e.audio !== false, n2 = e.video !== void 0 && e.video !== false;
    if (!t2 && !n2) throw TypeError("audio \u548C video \u81F3\u5C11\u9700\u8981\u542F\u7528\u4E00\u8DEF\u5A92\u4F53\u8F93\u5165");
    let r2 = null;
    if (e.aecReference !== void 0) {
      if (this.aecMode !== "server") throw TypeError("aecReference \u4EC5\u53EF\u5728 aecMode=server \u65F6\u63D0\u4F9B");
      if (!t2) throw TypeError("aecReference \u5FC5\u987B\u4E0E\u9EA6\u514B\u98CE\u97F3\u9891\u8F93\u5165\u4E00\u8D77\u4F7F\u7528");
      r2 = p(e.aecReference);
    }
    this.videoReplacement = Promise.resolve();
    let i2 = ++this.epoch, o2 = new AbortController();
    this.connectController = o2, this.mcpController = new AbortController(), this.pendingConnectError = null, this.setState(a.Connecting), this.mediaStateValue = { state: "starting" }, this.networkQualityValue = null, this.emit("mediaState", this.mediaStateValue);
    let s2 = this.output.prepare(), c2 = "session";
    try {
      let t3 = this.options.transport ?? "webrtc", n3 = await Et(this.options.sessionProvider, {
        transport: t3,
        signal: o2.signal
      });
      this.assertEpoch(i2), c2 = "token";
      let l2 = await this.options.tokenProvider({
        signal: o2.signal,
        sessionPayload: n3
      });
      if (this.assertEpoch(i2), !l2 || !l2.trim()) throw Error("tokenProvider \u8FD4\u56DE\u4E86\u7A7A token");
      c2 = "media";
      let u2 = await Ke({
        ...e.audio === void 0 ? {} : { audio: e.audio },
        ...e.video === void 0 ? {} : { video: e.video }
      }, void 0, this.aecMode);
      if (this.epoch !== i2) {
        u2.releaseAudioInput?.();
        for (let e2 of u2.ownedTracks) e2.stop();
        throw $();
      }
      this.releaseAudioInput = u2.releaseAudioInput ?? null, this.activeAudioTrack = u2.audioTrack, this.activeVideoTrack = u2.videoTrack, this.videoRouteEnabled = u2.videoTrack !== null, u2.audioTrack && u2.ownedTracks.includes(u2.audioTrack) && (this.ownedAudioTrack = u2.audioTrack), u2.videoTrack && u2.ownedTracks.includes(u2.videoTrack) && (this.ownedVideoTrack = u2.videoTrack), this.inputMuted = u2.audioTrack ? !u2.audioTrack.enabled : false;
      let d2 = u2.videoTrack ? await this.resolveVideoTransportInput(u2.videoTrack, e.videoSourceSizeHint) : null;
      this.assertEpoch(i2), c2 = "audio", await s2, this.assertEpoch(i2);
      let f2 = new se(this.output, this.cueOptions, o2.signal, (e2) => this.handleCueFailure(i2, e2));
      if (this.epoch !== i2) throw f2.stop(), $();
      this.cueSession = f2, f2.startStarting();
      let p2 = this.output.createLipsyncTrack(), m2 = this.aecMode === "server" && u2.audioTrack ? r2 ?? this.output.createAecReferenceStream() : null;
      this.assertEpoch(i2), c2 = "session";
      let h2 = this.protocolId === void 0 ? {
        ...n3.preset_name === void 0 ? {} : { preset_name: n3.preset_name },
        ...n3.metadata === void 0 ? {} : { metadata: n3.metadata }
      } : Dt(n3, this.protocolId);
      c2 = "transport";
      let g2 = this.options.transport === "websocket" ? this.options.logger ? new jn({ logger: this.options.logger }) : new jn() : new Ft(this.options.rtcConfiguration);
      this.transport = g2, this.protocol = new ft(this.output, {
        send: (e2) => g2.send(e2),
        onFirstStatus: () => void this.handleFirstStatus(i2, g2, f2),
        onChat: (e2) => this.emit("chat", e2),
        onStatus: (e2) => this.emit("status", e2),
        onCharacterAction: (e2) => this.emit("characterAction", e2),
        onImage: (e2) => this.emit("image", e2),
        onActionUnit: (e2) => this.emit("actionUnit", e2),
        ...this.options.actionUnitRenderer ? { actionUnitRenderer: this.options.actionUnitRenderer } : {},
        onFatal: () => void this.handleUnexpectedClose(i2, {
          code: 4500,
          reason: "media_queue_overflow"
        }),
        onHeartbeatPong: (e2) => this.emit("heartbeatPong", e2),
        onMcpRequest: (e2, t4) => void this.handleMcpRequest(i2, e2, t4),
        onUnhandledMessage: (e2) => this.emit("unhandledMessage", e2),
        onError: (e2) => this.handleProtocolError(i2, e2)
      });
      let _2 = await g2.connect({
        endpoint: this.options.endpoint,
        token: l2.trim(),
        ...this.options.audioUplink ? { audioUplink: this.options.audioUplink } : {},
        ...this.options.codecOptions ? { codecOptions: this.options.codecOptions } : {},
        audioTrack: u2.audioTrack,
        aecReference: m2,
        video: d2,
        sessionPayload: h2,
        signal: o2.signal,
        callbacks: {
          onMessage: (e2) => this.protocol?.handle(e2),
          onUnexpectedClose: (e2) => void this.handleUnexpectedClose(i2, e2),
          onMediaState: (e2) => {
            this.epoch === i2 && (this.mediaStateValue = { ...e2 }, this.emit("mediaState", this.mediaStateValue));
          },
          onNetworkQuality: (e2) => {
            this.epoch === i2 && (this.networkQualityValue = { ...e2 }, this.emit("networkQuality", this.networkQualityValue));
          }
        }
      }), v2 = this.pendingErrorForEpoch(i2);
      if (v2) throw Error(v2.message);
      return this.assertEpoch(i2), this.connectController = null, this.pendingConnectError = null, this.declaredVideoSize = d2?.size ?? null, this.setState(a.Connected), this.emit("connected", _2), this.epoch === i2 && (this.options.transport ?? "webrtc") === "webrtc" && (this.mediaStateValue = { state: "ready" }, this.emit("mediaState", this.mediaStateValue)), this.epoch === i2 && p2 && this.emit("lipsyncTrack", { track: p2 }), _2;
    } catch (e2) {
      if (this.epoch !== i2 || o2.signal.aborted) throw $();
      let t3 = this.pendingErrorForEpoch(i2);
      this.pendingConnectError = null;
      let n3 = t3 ?? this.createConnectError(c2, e2);
      throw this.mediaStateValue = {
        state: "failed",
        message: n3.message
      }, this.emit("mediaState", this.mediaStateValue), this.emitError(n3), await this.cleanup(), this.setState(a.Idle), e2;
    }
  }
  async disconnect() {
    if (this.stateValue === a.Idle) return;
    let e = this.stateValue === a.Connected;
    if (this.epoch++, this.connectController?.abort($()), this.setState(a.Disconnecting), await this.cleanup(), e) {
      this.setState(a.Idle), this.emit("closed", {
        reason: c.User,
        byUser: true,
        recoverable: true
      });
      return;
    }
    this.setState(a.Idle);
  }
  setInputMuted(e) {
    if (this.stateValue !== a.Connected || !this.activeAudioTrack) throw Error(`setInputMuted() \u4EC5\u53EF\u5728 connected \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`);
    this.inputMuted = e, this.activeAudioTrack.enabled = !e;
  }
  setOutputMuted(e) {
    this.output.setMuted(e);
  }
  setVolume(e) {
    this.output.setVolume(e);
  }
  setOutputDelay(e) {
    this.output.setOutputDelay(e);
  }
  setOutputDevice(e) {
    return this.output.setOutputDevice(e);
  }
  replaceAudioTrack(e) {
    if (!e || e.kind !== "audio" || typeof e.stop != "function") return Promise.reject(/* @__PURE__ */ TypeError("replaceAudioTrack() \u9700\u8981\u6709\u6548\u7684\u97F3\u9891 MediaStreamTrack"));
    if (e.readyState === "ended") return Promise.reject(/* @__PURE__ */ Error("replaceAudioTrack() \u4E0D\u80FD\u4F7F\u7528\u5DF2\u7ED3\u675F\u7684\u97F3\u9891\u8F68"));
    if (this.stateValue !== a.Connected || !this.transport || !this.activeAudioTrack) return Promise.reject(/* @__PURE__ */ Error(`replaceAudioTrack() \u4EC5\u53EF\u5728 connected \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`));
    let t2 = this.epoch, n2 = this.audioReplacement.then(() => this.performAudioReplacement(e, t2));
    return this.audioReplacement = n2.catch(() => void 0), n2;
  }
  replaceVideoTrack(e, t2) {
    if (t2 !== void 0 && (typeof t2 != "object" || !t2 || Array.isArray(t2))) return Promise.reject(/* @__PURE__ */ TypeError("replaceVideoTrack() options \u5FC5\u987B\u662F\u5BF9\u8C61"));
    if (e === null) {
      if (t2?.sourceSizeHint !== void 0) return Promise.reject(/* @__PURE__ */ TypeError("replaceVideoTrack(null) \u4E0D\u80FD\u63D0\u4F9B sourceSizeHint"));
    } else {
      if (!e || e.kind !== "video" || typeof e.stop != "function") return Promise.reject(/* @__PURE__ */ TypeError("replaceVideoTrack() \u9700\u8981\u6709\u6548\u7684\u89C6\u9891 MediaStreamTrack \u6216 null"));
      if (e.readyState === "ended") return Promise.reject(/* @__PURE__ */ Error("replaceVideoTrack() \u4E0D\u80FD\u4F7F\u7528\u5DF2\u7ED3\u675F\u7684\u89C6\u9891\u8F68"));
    }
    if (this.stateValue !== a.Connected || !this.transport || !this.videoRouteEnabled) return Promise.reject(/* @__PURE__ */ Error(this.stateValue === a.Connected ? "\u5F53\u524D\u4F1A\u8BDD\u5EFA\u8FDE\u65F6\u672A\u542F\u7528\u89C6\u9891\uFF0C\u65E0\u6CD5\u5728\u8FD0\u884C\u4E2D\u65B0\u589E\u89C6\u9891\u7EBF\u8DEF" : `replaceVideoTrack() \u4EC5\u53EF\u5728 connected \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`));
    let n2 = this.epoch, r2 = this.videoReplacement.then(() => this.performVideoReplacement(e, t2, n2));
    return this.videoReplacement = r2.catch(() => void 0), r2;
  }
  sendAvatarControl(e) {
    this.sendPublicMessage("sendAvatarControl", gt(e));
  }
  sendText(e, t2) {
    this.sendPublicMessage("sendText", _t(e, t2));
  }
  finishInput(e) {
    this.sendPublicMessage("finishInput", vt(e));
  }
  sendPlatformText(e) {
    this.sendPublicMessage("sendPlatformText", yt(e));
  }
  sendHeartbeatPing(e) {
    this.sendPublicMessage("sendHeartbeatPing", bt(e));
  }
  sendRawMessage(e) {
    this.sendPublicMessage("sendRawMessage", ht(e));
  }
  async handleUnexpectedClose(e, t2) {
    if (this.epoch !== e || this.stateValue !== a.Connected) return;
    this.epoch++, this.setState(a.Disconnecting), await this.cleanup();
    let n2 = je(t2.code);
    this.setState(a.Idle), this.emit("closed", {
      reason: n2,
      ...t2.code === void 0 ? {} : { code: t2.code },
      ...t2.reason ? { message: t2.reason } : {},
      byUser: false,
      recoverable: Pe(n2, t2.code),
      recoveryAction: t2.code === 4500 || t2.code === 4400 ? "change_configuration" : n2 === c.Unauthorized || n2 === c.Displaced ? "reauthenticate" : "retry_connection"
    });
  }
  handleProtocolError(e, t2) {
    if (this.epoch === e) {
      if (t2.source === "auth") {
        if (this.mcpController?.abort($()), this.stateValue === a.Connecting) {
          this.pendingConnectError = {
            epoch: e,
            error: t2
          }, this.transport?.close();
          return;
        }
        this.handleAuthClose(e, t2);
        return;
      }
      this.emitError(t2);
    }
  }
  async handleAuthClose(e, t2) {
    if (this.epoch !== e || this.stateValue !== a.Connected) return;
    this.epoch++, this.setState(a.Disconnecting), await this.cleanup();
    let n2 = Me(t2.code);
    this.setState(a.Idle), this.emit("closed", {
      reason: n2,
      code: t2.code,
      message: t2.message,
      byUser: false,
      recoverable: Ne(n2),
      recoveryAction: t2.recoveryAction ?? (n2 === c.Server ? "retry_connection" : "reauthenticate")
    });
  }
  async cleanup() {
    this.connectController = null, this.mcpController?.abort($()), this.mcpController = null, this.protocol?.close(), this.protocol = null, this.cueSession?.stop(), this.cueSession = null, this.transport?.close(), this.transport = null, this.activeAudioTrack = null, this.activeVideoTrack = null, this.videoRouteEnabled = false, this.declaredVideoSize = null, this.inputMuted = false, this.mediaStateValue = null, this.networkQualityValue = null, this.releaseAudioInput?.(), this.releaseAudioInput = null, this.ownedAudioTrack &&= (this.ownedAudioTrack.stop(), null), this.ownedVideoTrack &&= (this.ownedVideoTrack.stop(), null), await this.output.close();
  }
  async resolveVideoTransportInput(e, t2) {
    let n2 = t2 === void 0 ? null : zn(t2, "videoSourceSizeHint"), r2 = Nn(e) ?? n2 ?? await Pn(e);
    if (!r2) throw Error("\u65E0\u6CD5\u786E\u5B9A\u89C6\u9891\u6E90\u5C3A\u5BF8\uFF1B\u8BF7\u63D0\u4F9B videoSourceSizeHint \u6216\u4F7F\u7528\u53EF\u62A5\u544A\u5C3A\u5BF8\u7684\u89C6\u9891\u8F68");
    let i2 = Ln(r2, this.videoUplink.referenceResolution);
    return {
      track: e,
      size: i2.size,
      scaleDownBy: i2.scaleDownBy,
      maxFrameRate: this.videoUplink.maxFrameRate,
      ...this.videoUplink.maxBitrateBps === void 0 ? {} : { maxBitrateBps: this.videoUplink.maxBitrateBps }
    };
  }
  sendPublicMessage(e, t2) {
    if (this.stateValue !== a.Connected || !this.transport) throw Error(`${e}() \u4EC5\u53EF\u5728 connected \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`);
    try {
      if (this.transport.send(t2)) return;
    } catch {
    }
    throw Error(`${e}() \u53D1\u9001\u5931\u8D25`);
  }
  async handleFirstStatus(e, t2, n2) {
    try {
      if (await ce(n2.signal), n2.signal.aborted) return;
      await n2.playStarted();
    } catch {
      return;
    }
    if (this.epoch === e && this.transport === t2 && this.cueSession === n2) {
      try {
        if (t2.send({ type: "init_audio_play_done" })) return;
      } catch {
      }
      this.emitError(S({
        source: "transport",
        code: "init_audio_play_done_failed",
        message: "\u53D1\u9001 init_audio_play_done \u5931\u8D25",
        recoverable: true
      }));
    }
  }
  handleCueFailure(e, t2) {
    this.epoch === e && this.emitError(S({
      source: "audio",
      code: `cue_${t2.phase}_failed`,
      message: t2.message,
      recoverable: true
    }));
  }
  async handleMcpRequest(e, t2, n2) {
    let r2 = this.mcpController, i2 = this.transport;
    if (!r2 || !i2 || !this.isMcpSessionActive(e, r2, i2)) return;
    let a2 = this.options.mcpHandler;
    if (!a2) {
      this.reportMcpError(e, "mcp_handler_missing", "\u672A\u914D\u7F6E MCP handler"), n2 !== void 0 && this.sendMcpInternalError(e, r2, i2, t2.server, n2);
      return;
    }
    let o2;
    try {
      o2 = await a2(t2, { signal: r2.signal });
    } catch {
      if (!this.isMcpSessionActive(e, r2, i2)) return;
      this.reportMcpError(e, "mcp_handler_failed", "MCP handler \u6267\u884C\u5931\u8D25"), n2 !== void 0 && this.sendMcpInternalError(e, r2, i2, t2.server, n2);
      return;
    }
    if (!this.isMcpSessionActive(e, r2, i2) || n2 === void 0) return;
    let s2 = ut(o2, n2);
    if (!s2.valid) {
      this.reportMcpError(e, "mcp_invalid_response", "MCP handler \u8FD4\u56DE\u4E86\u65E0\u6548\u54CD\u5E94"), this.sendMcpInternalError(e, r2, i2, t2.server, n2);
      return;
    }
    let c2 = M(t2.server, s2.response), l2 = N(c2);
    if (!l2.ok) {
      this.reportMcpError(e, "mcp_invalid_response", "MCP handler \u54CD\u5E94\u65E0\u6CD5\u5E8F\u5217\u5316"), this.sendMcpInternalError(e, r2, i2, t2.server, n2);
      return;
    }
    if (l2.byteLength > 6e4) {
      this.reportMcpError(e, "mcp_response_too_large", "MCP handler \u54CD\u5E94\u8D85\u8FC7\u5B89\u5168\u4E0A\u9650"), this.sendMcpInternalError(e, r2, i2, t2.server, n2);
      return;
    }
    i2.send(c2) || this.reportMcpError(e, "mcp_response_send_failed", "\u53D1\u9001 MCP \u54CD\u5E94\u5931\u8D25");
  }
  sendMcpInternalError(e, t2, n2, r2, i2) {
    if (!this.isMcpSessionActive(e, t2, n2)) return;
    let a2 = M(r2, lt(i2)), o2 = N(a2);
    !o2.ok || o2.byteLength > 6e4 || n2.send(a2) || this.reportMcpError(e, "mcp_response_send_failed", "\u53D1\u9001 MCP \u9519\u8BEF\u54CD\u5E94\u5931\u8D25");
  }
  isMcpSessionActive(e, t2, n2) {
    return this.epoch === e && this.mcpController === t2 && !t2.signal.aborted && this.transport === n2;
  }
  reportMcpError(e, t2, n2) {
    this.epoch === e && this.emitError(S({
      source: "protocol",
      code: t2,
      message: n2,
      recoverable: true
    }));
  }
  async performAudioReplacement(e, t2) {
    if (this.epoch !== t2 || this.stateValue !== a.Connected || !this.transport || !this.activeAudioTrack) throw Error(`replaceAudioTrack() \u4EC5\u53EF\u5728 connected \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`);
    let n2 = this.transport, r2 = this.activeAudioTrack, i2 = this.ownedAudioTrack === r2, o2 = this.releaseAudioInput, s2 = e.enabled;
    e.enabled = !this.inputMuted;
    try {
      if (!await n2.replaceAudioTrack(e)) throw Error("\u5F53\u524D\u4F20\u8F93\u4E0D\u652F\u6301\u66FF\u6362\u97F3\u9891\u8F68");
      if (this.epoch !== t2 || this.stateValue !== a.Connected) throw $();
    } catch (t3) {
      throw e.enabled = s2, t3;
    }
    e.enabled = !this.inputMuted, this.activeAudioTrack = e, r2 !== e && o2 && (o2(), this.releaseAudioInput = null), r2 !== e && i2 && r2.stop(), this.ownedAudioTrack = r2 === e && i2 ? e : null;
  }
  async performVideoReplacement(e, t2, n2) {
    if (this.epoch !== n2) throw $();
    if (this.stateValue !== a.Connected || !this.transport || !this.videoRouteEnabled) throw Error(this.stateValue === a.Connected ? "\u5F53\u524D\u4F1A\u8BDD\u5EFA\u8FDE\u65F6\u672A\u542F\u7528\u89C6\u9891\uFF0C\u65E0\u6CD5\u5728\u8FD0\u884C\u4E2D\u65B0\u589E\u89C6\u9891\u7EBF\u8DEF" : `replaceVideoTrack() \u4EC5\u53EF\u5728 connected \u72B6\u6001\u8C03\u7528\uFF0C\u5F53\u524D\u72B6\u6001\u4E3A ${this.stateValue}`);
    let r2 = this.transport, i2 = this.activeVideoTrack, o2 = i2 !== null && this.ownedVideoTrack === i2, s2 = e ? await this.resolveVideoTransportInput(e, t2?.sourceSizeHint) : null;
    if (this.epoch !== n2 || this.stateValue !== a.Connected || this.transport !== r2) throw $();
    if (s2) {
      let e2 = this.declaredVideoSize;
      if (!e2 || s2.size.width !== e2.width || s2.size.height !== e2.height) {
        let t3 = `${s2.size.width}x${s2.size.height}`, n3 = e2 ? `${e2.width}x${e2.height}` : "\u672A\u58F0\u660E";
        throw Error(`\u65B0\u89C6\u9891\u8F68\u7684\u53D1\u9001\u76EE\u6807 ${t3} \u4E0E\u5F53\u524D\u4F1A\u8BDD\u5DF2\u58F0\u660E\u7684 ${n3} \u4E0D\u4E00\u81F4\uFF0C\u8BF7\u65AD\u5F00\u540E\u91CD\u65B0\u8FDE\u63A5`);
      }
    }
    if (!await r2.replaceVideoTrack(s2)) throw Error("\u5F53\u524D\u4F20\u8F93\u4E0D\u652F\u6301\u66FF\u6362\u89C6\u9891\u8F68");
    if (this.epoch !== n2 || this.stateValue !== a.Connected || this.transport !== r2) throw $();
    this.activeVideoTrack = e, i2 !== e && o2 && i2.stop(), this.ownedVideoTrack = i2 === e && o2 ? e : null;
  }
  assertEpoch(e) {
    if (this.epoch !== e) throw $();
  }
  setState(e) {
    if (e === this.stateValue) return;
    let t2 = this.stateValue;
    e === a.Connected ? (this.connectedAtMs = performance.now(), this.frozenConnectedDurationMs = 0) : e === a.Disconnecting ? (this.frozenConnectedDurationMs = t2 === a.Connected && this.connectedAtMs !== null ? Math.max(0, performance.now() - this.connectedAtMs) : 0, this.connectedAtMs = null) : (e === a.Idle || e === a.Connecting) && (this.connectedAtMs = null, this.frozenConnectedDurationMs = 0), this.stateValue = e, this.emit("stateChange", {
      from: t2,
      to: e
    });
  }
  emitError(e) {
    this.emit("error", e);
  }
  createConnectError(e, t2) {
    let r2 = t2 instanceof z ? "signaling" : e;
    if (t2 instanceof n) return S({
      source: "protocol",
      code: t2.code,
      message: t2.message,
      recoverable: false,
      recoveryAction: "change_configuration",
      cause: t2
    });
    let i2, a2;
    if (e === "audio" && (a2 = false), t2 instanceof z) t2.status !== void 0 && (i2 = `http_${t2.status}`, a2 = t2.status === 408 || t2.status === 429 || t2.status >= 500, t2.status === 401 && (r2 = "auth"));
    else {
      let e2 = this.closeCodeFromError(t2);
      e2 !== void 0 && (i2 = `ws_${e2}`, e2 === 4401 ? (r2 = "auth", a2 = false) : (e2 === 4400 || e2 === 4500) && (a2 = false));
    }
    return S({
      source: r2,
      message: t2 instanceof Error ? t2.message : String(t2),
      cause: t2,
      ...i2 === void 0 ? {} : { code: i2 },
      ...a2 === void 0 ? {} : { recoverable: a2 },
      ...i2 === "ws_4500" || i2 === "ws_4400" ? { recoveryAction: "change_configuration" } : r2 === "auth" ? { recoveryAction: "reauthenticate" } : {}
    });
  }
  closeCodeFromError(e) {
    if (!e || typeof e != "object") return;
    let t2 = e.closeCode;
    return typeof t2 == "number" ? t2 : void 0;
  }
  pendingErrorForEpoch(e) {
    let t2 = this.pendingConnectError;
    return t2?.epoch === e ? t2.error : null;
  }
  emit(e, t2) {
    let n2 = this.listeners[e];
    if (n2) for (let e2 of [...n2]) e2(t2);
  }
};
function Hn(e) {
  return new Vn(e);
}
export {
  o as AecMode,
  s as AvatarControlStatus,
  l as ClientErrorCode,
  a as ClientState,
  c as DisconnectReason,
  Vn as RealtimeClient,
  t as SUPPORTED_REALTIME_PROTOCOL_IDS,
  Hn as createRealtimeClient
};
