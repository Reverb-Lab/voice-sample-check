// wav-codec.js — 16bit/24bit WAVファイルの読み込み・書き出しと、外部ファイル不要のリアルなデモ音声生成を行うモジュール

/**
 * 音声配列を標準的な PCM WAV ファイル（バイナリ）に組み立てる。
 * channels: Float32Arrayの配列, sampleRate: サンプルレート(Hz), bitDepth: 16 または 24 → 戻り値: ArrayBuffer
 */
export function encodeWav(channels, sampleRate, bitDepth = 16) {
  const numChannels = channels.length;
  const numFrames = channels[0].length;
  const bytesPerSample = bitDepth === 24 ? 3 : 2;
  const blockAlign = numChannels * bytesPerSample;
  const byteRate = sampleRate * blockAlign;
  const dataSize = numFrames * blockAlign;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  // WAVファイルの先頭44バイト（名札となるRIFFヘッダ）をルール通りに書き込む
  writeAscii(view, 0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, "WAVE");
  writeAscii(view, 12, "fmt ");
  view.setUint32(16, 16, true);           // PCM形式のサイズ
  view.setUint16(20, 1, true);            // 非圧縮PCM = 1
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitDepth, true);
  writeAscii(view, 36, "data");
  view.setUint32(40, dataSize, true);

  let offset = 44;
  // 音の粒を1つずつ -1.0〜+1.0 の範囲に収めて整数へ変換し書き並べる
  for (let i = 0; i < numFrames; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      const clamped = Math.max(-1, Math.min(1, channels[ch][i]));
      if (bitDepth === 24) {
        const val = clamped < 0 ? Math.round(clamped * 8388608) : Math.round(clamped * 8388607);
        const signed = Math.max(-8388608, Math.min(8388607, val));
        view.setUint8(offset, signed & 0xff);
        view.setUint8(offset + 1, (signed >> 8) & 0xff);
        view.setUint8(offset + 2, (signed >> 16) & 0xff);
        offset += 3;
      } else {
        const val = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767);
        view.setInt16(offset, Math.max(-32768, Math.min(32767, val)), true);
        offset += 2;
      }
    }
  }

  return buffer;
}

/**
 * 16bit / 24bit PCM WAV の ArrayBuffer を波形配列に読み戻す（高速読み込み・テスト兼用）。
 * arrayBuffer: WAVファイル全体のバイナリ → 戻り値: { sampleRate, bitDepth, channels }
 */
export function decodeWav(arrayBuffer) {
  const view = new DataView(arrayBuffer);
  if (readAscii(view, 0, 4) !== "RIFF" || readAscii(view, 8, 4) !== "WAVE") {
    throw new Error("有効なWAVファイルではありません。");
  }

  let offset = 12;
  let numChannels = 1;
  let sampleRate = 48000;
  let bitDepth = 16;
  let audioFormat = 1;
  let dataOffset = -1;
  let dataSize = 0;

  // チャンク（情報の小部屋）を順に辿って fmt と data の位置を探す
  while (offset + 8 <= view.byteLength) {
    const id = readAscii(view, offset, 4);
    const size = view.getUint32(offset + 4, true);
    const bodyStart = offset + 8;

    if (id === "fmt ") {
      audioFormat = view.getUint16(bodyStart, true);
      numChannels = view.getUint16(bodyStart + 2, true);
      sampleRate = view.getUint32(bodyStart + 4, true);
      bitDepth = view.getUint16(bodyStart + 14, true);
    } else if (id === "data") {
      dataOffset = bodyStart;
      dataSize = size;
      break;
    }
    offset = bodyStart + size + (size % 2);
  }

  if (dataOffset < 0 || (audioFormat !== 1 && audioFormat !== 3)) {
    throw new Error("非対応のWAV形式です（標準PCM WAVをご利用ください）。");
  }

  const bytesPerSample = bitDepth / 8;
  const numFrames = Math.floor(Math.min(dataSize, view.byteLength - dataOffset) / (numChannels * bytesPerSample));
  const channels = Array.from({ length: numChannels }, () => new Float32Array(numFrames));

  let pos = dataOffset;
  for (let i = 0; i < numFrames; i += 1) {
    for (let ch = 0; ch < numChannels; ch += 1) {
      let sample = 0;
      if (audioFormat === 3 && bitDepth === 32) {
        sample = view.getFloat32(pos, true);
      } else if (bitDepth === 24) {
        const b0 = view.getUint8(pos);
        const b1 = view.getUint8(pos + 1);
        const b2 = view.getUint8(pos + 2);
        let raw = b0 | (b1 << 8) | (b2 << 16);
        if (raw & 0x800000) raw |= ~0xffffff;
        sample = raw / 8388608;
      } else if (bitDepth === 16) {
        sample = view.getInt16(pos, true) / 32768;
      } else if (bitDepth === 8) {
        sample = (view.getUint8(pos) - 128) / 128;
      }
      channels[ch][i] = sample;
      pos += bytesPerSample;
    }
  }

  return { sampleRate, bitDepth, channels };
}

/**
 * 外部ファイルなしで3秒体験できる「声優宅録デモ音源（約7.2秒）」をプログラム内で合成生成する。
 * あえて軽微なヒスノイズ・冒頭長無音・歯擦音・破裂音・リップノイズ疑いを含め、改善の凄さが一目で分かるようにしている。
 * sampleRate: サンプルレート(Hz) → 戻り値: { sampleRate, channels, fileName }
 */
export function generateDemoSample(sampleRate = 48000) {
  const durationSec = 7.2;
  const length = Math.round(durationSec * sampleRate);
  const mono = new Float32Array(length);

  // 決定的（毎回同じ音が出る）擬似乱数生成器
  let seed = 20261212;
  const nextRand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 4294967296) * 2 - 1;
  };

  // 1. 部屋全体の軽微なヒスノイズ（約 -52 dBFS 相当の「サーッ」音）を全体に敷く
  let lastNoise = 0;
  for (let i = 0; i < length; i += 1) {
    const white = nextRand();
    // 少し高域寄りのサーッ音を作る
    const hiss = white - 0.35 * lastNoise;
    lastNoise = white;
    mono[i] = hiss * 0.0026;
  }

  // 2. 冒頭1.15秒の少し長い無音を空けたあと、自然な抑揚を持つ3つのセリフ風フレーズを合成する
  const phrases = [
    { start: 1.15, end: 2.85, baseHz: 155, endHz: 175 },
    { start: 3.25, end: 4.85, baseHz: 172, endHz: 148 },
    { start: 5.25, end: 6.55, baseHz: 162, endHz: 185 }
  ];

  for (const p of phrases) {
    const sIdx = Math.round(p.start * sampleRate);
    const eIdx = Math.round(p.end * sampleRate);
    let phase = 0;
    for (let i = sIdx; i < eIdx; i += 1) {
      const progress = (i - sIdx) / (eIdx - sIdx);
      const t = i / sampleRate;
      const f0 = p.baseHz + (p.endHz - p.baseHz) * progress + Math.sin(t * 28) * 3.5;
      phase += (2 * Math.PI * f0) / sampleRate;

      // 音節のような強弱（しゃべっている抑揚）を作る
      const syllableEnv = Math.pow(0.5 + 0.5 * Math.sin(progress * Math.PI * 7), 0.7);
      const edgeFade = Math.min(1, (i - sIdx) / (sampleRate * 0.04)) * Math.min(1, (eIdx - i) / (sampleRate * 0.06));
      const amp = 0.45 * syllableEnv * edgeFade;

      // 声帯の倍音とフォルマント（母音の響き：520Hz, 1380Hz, 2600Hz）を重ねる
      const voice =
        0.52 * Math.sin(phase) +
        0.34 * Math.sin(phase * 3.2) +
        0.22 * Math.sin(phase * 8.4) +
        0.10 * Math.sin(phase * 15.8);
      mono[i] += voice * amp;
    }
  }

  // 3. あえて「サ行の強い歯擦音」を2箇所（2.15s / 5.75s）に仕込む
  for (const sibTime of [2.15, 5.75]) {
    const sIdx = Math.round(sibTime * sampleRate);
    const len = Math.round(0.095 * sampleRate);
    for (let k = 0; k < len && sIdx + k < length; k += 1) {
      const env = Math.sin((Math.PI * k) / len);
      const t = k / sampleRate;
      const carrier = Math.sin(2 * Math.PI * 6850 * t) * 0.65 + nextRand() * 0.35;
      mono[sIdx + k] += carrier * 0.115 * env;
    }
  }

  // 4. あえて「パ行の吹かれ（破裂音 68Hz）」を1箇所（3.45s）に仕込む
  const ploStart = Math.round(3.45 * sampleRate);
  const ploLen = Math.round(0.075 * sampleRate);
  for (let k = 0; k < ploLen && ploStart + k < length; k += 1) {
    const env = Math.sin((Math.PI * k) / ploLen);
    const t = k / sampleRate;
    mono[ploStart + k] += Math.sin(2 * Math.PI * 68 * t) * 0.38 * env;
  }

  // 5. あえて「リップノイズ疑い」の極短クリックを1箇所（4.98s のポーズ中）に仕込む
  const clkIdx = Math.round(4.98 * sampleRate);
  const clkLen = Math.round(0.0038 * sampleRate);
  for (let k = 0; k < clkLen && clkIdx + k < length; k += 1) {
    const env = Math.sin((Math.PI * k) / clkLen);
    mono[clkIdx + k] += Math.sin(2 * Math.PI * 3200 * (k / sampleRate)) * 0.22 * env;
  }

  return {
    sampleRate,
    channels: [mono],
    fileName: "tachibana_demo_sample_raw.wav"
  };
}

function writeAscii(view, offset, text) {
  for (let i = 0; i < text.length; i += 1) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function readAscii(view, offset, len) {
  let out = "";
  for (let i = 0; i < len; i += 1) {
    out += String.fromCharCode(view.getUint8(offset + i));
  }
  return out;
}
