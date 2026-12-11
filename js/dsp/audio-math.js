// audio-math.js — 音声の音量（LUFS）・音割れ（True Peak）・ノイズ・無音長をブラウザ内で正確に測るための数学計算モジュール

/**
 * 複数の音チャンネル（ステレオ左右など）を1本のモノラル配列にまとめる。
 * channels: Float32Arrayの配列（各チャンネルの音の波形データ） → 戻り値: モノラル化されたFloat32Array
 */
export function mixToMono(channels) {
  if (!channels || channels.length === 0) {
    return new Float32Array(0);
  }
  if (channels.length === 1) {
    return channels[0];
  }
  const length = channels[0].length;
  const mono = new Float32Array(length);
  const scale = 1 / channels.length;

  // 左右の音を足し合わせてチャンネル数で割り、1本の真ん中の音に平均化している
  for (let i = 0; i < length; i += 1) {
    let sum = 0;
    for (let ch = 0; ch < channels.length; ch += 1) {
      sum += channels[ch][i];
    }
    mono[i] = sum * scale;
  }
  return mono;
}

/**
 * 振幅（波の高さ 0.0〜1.0）を dB（デシベル：音の大きさを表す目盛り）に変換する。
 * amplitude: 0以上の振幅値、floorDb: 無音のときの下限値 → 戻り値: dB単位の数値
 */
export function ampToDb(amplitude, floorDb = -120) {
  if (!(amplitude > 0)) {
    return floorDb;
  }
  const db = 20 * Math.log10(amplitude);
  return db < floorDb ? floorDb : db;
}

/**
 * dB（デシベル）を元の倍率（振幅）に戻す。
 * db: dB単位の数値 → 戻り値: 倍率（例: -6dB なら約 0.501 倍）
 */
export function dbToAmp(db) {
  return Math.pow(10, db / 20);
}

/**
 * 2次IIRフィルタ（Biquadフィルタ：特定の音の高さだけを通したり抑えたりするデジタル計算器）の係数を作る。
 * type: フィルタ種類('lowpass'|'highpass'|'bandpass'|'highshelf'|'peaking'), sampleRate: 周波数(Hz), freq: 基準周波数(Hz), q: 鋭さ, gainDb: 増減(dB) → 戻り値: フィルタ係数オブジェクト
 */
export function createBiquadCoeffs(type, sampleRate, freq, q = Math.SQRT1_2, gainDb = 0) {
  // ナイキスト周波数（表現できる限界の半分）を超えないよう安全に丸める
  const safeFreq = Math.max(10, Math.min(freq, sampleRate * 0.48));
  const w0 = (2 * Math.PI * safeFreq) / sampleRate;
  const cosW0 = Math.cos(w0);
  const sinW0 = Math.sin(w0);
  const alpha = sinW0 / (2 * Math.max(0.05, q));
  const A = Math.pow(10, gainDb / 40);

  let b0 = 1;
  let b1 = 0;
  let b2 = 0;
  let a0 = 1;
  let a1 = 0;
  let a2 = 0;

  // 種類ごとに音の通過・遮断カーブを決める係数（料理のふるいの目の細かさ）を組み立てる
  if (type === "lowpass") {
    b0 = (1 - cosW0) / 2;
    b1 = 1 - cosW0;
    b2 = (1 - cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (type === "highpass") {
    b0 = (1 + cosW0) / 2;
    b1 = -(1 + cosW0);
    b2 = (1 + cosW0) / 2;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (type === "bandpass") {
    b0 = alpha;
    b1 = 0;
    b2 = -alpha;
    a0 = 1 + alpha;
    a1 = -2 * cosW0;
    a2 = 1 - alpha;
  } else if (type === "highshelf") {
    const beta = 2 * Math.sqrt(A) * alpha;
    b0 = A * ((A + 1) + (A - 1) * cosW0 + beta);
    b1 = -2 * A * ((A - 1) + (A + 1) * cosW0);
    b2 = A * ((A + 1) + (A - 1) * cosW0 - beta);
    a0 = (A + 1) - (A - 1) * cosW0 + beta;
    a1 = 2 * ((A - 1) - (A + 1) * cosW0);
    a2 = (A + 1) - (A - 1) * cosW0 - beta;
  } else if (type === "peaking") {
    b0 = 1 + alpha * A;
    b1 = -2 * cosW0;
    b2 = 1 - alpha * A;
    a0 = 1 + alpha / A;
    a1 = -2 * cosW0;
    a2 = 1 - alpha / A;
  }

  return {
    b0: b0 / a0,
    b1: b1 / a0,
    b2: b2 / a0,
    a1: a1 / a0,
    a2: a2 / a0
  };
}

/**
 * 音声データにBiquadフィルタを1回かけて新しい波形配列を返す。
 * samples: 入力波形(Float32Array), coeffs: createBiquadCoeffsで作った係数 → 戻り値: フィルタ後のFloat32Array
 */
export function applyBiquad(samples, coeffs) {
  const out = new Float32Array(samples.length);
  const { b0, b1, b2, a1, a2 } = coeffs;
  let z1 = 0;
  let z2 = 0;

  // Direct Form II Transposed方式で、音の粒を1サンプルずつ順番にふるいに通していく
  for (let i = 0; i < samples.length; i += 1) {
    const x = samples[i];
    const y = b0 * x + z1;
    z1 = b1 * x - a1 * y + z2;
    z2 = b2 * x - a2 * y;
    out[i] = y;
  }
  return out;
}

/**
 * 前向きと後ろ向きから2回フィルタを通し、音のタイミングのズレ（位相ズレ）をゼロにした出力を返す。
 * samples: 入力波形(Float32Array), coeffs: Biquad係数 → 戻り値: 位相ズレゼロのFloat32Array
 */
export function applyZeroPhaseBiquad(samples, coeffs) {
  const forward = applyBiquad(samples, coeffs);
  const reversed = new Float32Array(forward.length);
  const n = forward.length;

  // 前から通した波をひっくり返して後ろからもう一度通し、時間ズレを打ち消している
  for (let i = 0; i < n; i += 1) {
    reversed[i] = forward[n - 1 - i];
  }
  const backward = applyBiquad(reversed, coeffs);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    out[i] = backward[n - 1 - i];
  }
  return out;
}

/**
 * 国際基準（ITU-R BS.1770-4 K-weighting）に近い方法で、耳で聴いた体感の大きさ（LUFS）を計算する。
 * channels: Float32Arrayの配列, sampleRate: サンプルレート(Hz) → 戻り値: 統合ラウドネス(LUFS)
 */
export function measureLufs(channels, sampleRate) {
  if (!channels || channels.length === 0 || channels[0].length === 0) {
    return -120;
  }

  // 人間の耳が高音を強く感じ超低音を鈍く感じる特性を再現する2つの重み付けフィルタを用意する
  const shelf = createBiquadCoeffs("highshelf", sampleRate, 1681.97, 0.7071, 4.0);
  const hpf = createBiquadCoeffs("highpass", sampleRate, 38.13, 0.5003);

  const weighted = channels.map((ch) => applyBiquad(applyBiquad(ch, shelf), hpf));
  const totalLen = weighted[0].length;
  const blockSize = Math.max(1, Math.round(0.4 * sampleRate)); // 400ms窓
  const stepSize = Math.max(1, Math.round(0.1 * sampleRate));  // 100msずつずらす

  // 0.4秒より短い極短サンプル用の直接平均計算
  if (totalLen < blockSize) {
    let meanSqSum = 0;
    for (let ch = 0; ch < weighted.length; ch += 1) {
      let sq = 0;
      const arr = weighted[ch];
      for (let i = 0; i < arr.length; i += 1) {
        sq += arr[i] * arr[i];
      }
      meanSqSum += sq / Math.max(1, arr.length);
    }
    if (meanSqSum <= 0) return -120;
    return Math.max(-120, -0.691 + 10 * Math.log10(meanSqSum));
  }

  const blockEnergies = [];
  // 0.4秒の箱を0.1秒ずつ動かしながら各区間の音のエネルギーを集計する
  for (let start = 0; start + blockSize <= totalLen; start += stepSize) {
    let blockSum = 0;
    for (let ch = 0; ch < weighted.length; ch += 1) {
      const arr = weighted[ch];
      let sq = 0;
      for (let i = start; i < start + blockSize; i += 1) {
        sq += arr[i] * arr[i];
      }
      blockSum += sq / blockSize;
    }
    const lufs = blockSum > 0 ? -0.691 + 10 * Math.log10(blockSum) : -120;
    // -70 LUFSより小さい完全無音区間を除外する（絶対ゲート）
    if (lufs > -70) {
      blockEnergies.push(blockSum);
    }
  }

  if (blockEnergies.length === 0) {
    return -120;
  }

  // 平均から10dB以上低い無音に近い区間も除いて「実質的な声の音量」だけを残す（相対ゲート）
  let avg1 = 0;
  for (let i = 0; i < blockEnergies.length; i += 1) {
    avg1 += blockEnergies[i];
  }
  avg1 /= blockEnergies.length;
  const relThresholdLufs = -0.691 + 10 * Math.log10(avg1) - 10;

  let gatedSum = 0;
  let gatedCount = 0;
  for (let i = 0; i < blockEnergies.length; i += 1) {
    const lufs = -0.691 + 10 * Math.log10(blockEnergies[i]);
    if (lufs >= relThresholdLufs) {
      gatedSum += blockEnergies[i];
      gatedCount += 1;
    }
  }

  const finalPower = gatedCount > 0 ? gatedSum / gatedCount : avg1;
  return finalPower > 0 ? Math.max(-120, -0.691 + 10 * Math.log10(finalPower)) : -120;
}

/**
 * 4倍オーバーサンプリング補間（デジタル点と点の間の見えない波の山まで計算すること）でTrue Peak(dBTP)と音割れ箇所を測る。
 * channels: Float32Arrayの配列, sampleRate: サンプルレート(Hz) → 戻り値: { truePeakDb, maxAbs, clipCount, clipTimes }
 */
export function measureTruePeak(channels, sampleRate) {
  let maxPeak = 0;
  let clipCount = 0;
  const clipTimes = [];
  let lastClipTime = -1;

  for (let ch = 0; ch < channels.length; ch += 1) {
    const arr = channels[ch];
    const len = arr.length;
    for (let i = 0; i < len; i += 1) {
      const s0 = arr[Math.max(0, i - 1)];
      const s1 = arr[i];
      const s2 = arr[Math.min(len - 1, i + 1)];
      const s3 = arr[Math.min(len - 1, i + 2)];

      const abs1 = Math.abs(s1);
      if (abs1 > maxPeak) maxPeak = abs1;

      // 0dBFS付近（0.99以上）に触れている点を音割れ候補として数える
      if (abs1 >= 0.99) {
        clipCount += 1;
        const t = i / sampleRate;
        if (lastClipTime < 0 || t - lastClipTime > 0.25) {
          clipTimes.push(Number(t.toFixed(2)));
          lastClipTime = t;
        }
      }

      // 点と点の間を3次曲線（Catmull-Rom補間）で3等分して見えない飛び出しを検査する
      if (i + 1 < len) {
        for (let step = 1; step <= 3; step += 1) {
          const t = step * 0.25;
          const t2 = t * t;
          const t3 = t2 * t;
          const interp =
            0.5 *
            (2 * s1 +
              (-s0 + s2) * t +
              (2 * s0 - 5 * s1 + 4 * s2 - s3) * t2 +
              (-s0 + 3 * s1 - 3 * s2 + s3) * t3);
          const absInterp = Math.abs(interp);
          if (absInterp > maxPeak) {
            maxPeak = absInterp;
          }
        }
      }
    }
  }

  return {
    truePeakDb: Number(ampToDb(maxPeak, -120).toFixed(2)),
    maxAbs: maxPeak,
    clipCount,
    clipTimes: clipTimes.slice(0, 12)
  };
}

/**
 * モノラル波形から部屋の背景ノイズ（ノイズフロア）と冒頭・末尾の無音長を計測する。
 * mono: モノラルFloat32Array, sampleRate: サンプルレート(Hz) → 戻り値: { noiseFloorDb, leadSilenceSec, tailSilenceSec, speechFloorDb }
 */
export function measureNoiseFloorAndSilence(mono, sampleRate) {
  if (!mono || mono.length === 0) {
    return { noiseFloorDb: -120, leadSilenceSec: 0, tailSilenceSec: 0, speechFloorDb: -48 };
  }

  const win = Math.max(1, Math.round(sampleRate * 0.02)); // 20ms枠
  const hop = Math.max(1, Math.round(sampleRate * 0.01)); // 10ms移動
  const frameDbs = [];

  // 音声全体を10ms刻みの小さな駒に分けて、1駒ごとの音量(dBFS)を記録する
  for (let start = 0; start + win <= mono.length; start += hop) {
    let sq = 0;
    for (let i = start; i < start + win; i += 1) {
      sq += mono[i] * mono[i];
    }
    const rms = Math.sqrt(sq / win);
    frameDbs.push(ampToDb(rms, -120));
  }

  if (frameDbs.length === 0) {
    return { noiseFloorDb: -120, leadSilenceSec: 0, tailSilenceSec: 0, speechFloorDb: -48 };
  }

  const sorted = [...frameDbs].sort((a, b) => a - b);
  // 完全に音がゼロの箇所(-115dB以下)はデジタル無音として除き、現実の部屋ノイズ層を取り出す
  const activeNoiseFrames = sorted.filter((db) => db > -115);
  let noiseFloorDb = -120;
  if (activeNoiseFrames.length > 0) {
    // 静かな下位10%の中央値付近を部屋の背景ノイズとする
    const idx = Math.min(activeNoiseFrames.length - 1, Math.floor(activeNoiseFrames.length * 0.08));
    noiseFloorDb = activeNoiseFrames[idx];
  }

  // 上位10%の音量を「喋っているときの声の基準」とし、そこから-26dB下を無音と声の境界にする
  const upperIdx = Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9));
  const speechTopDb = sorted[upperIdx];
  const speechThresholdDb = Math.max(-50, Math.min(-28, speechTopDb - 26, noiseFloorDb + 10));

  let firstSpeechFrame = -1;
  let lastSpeechFrame = -1;
  // 2フレーム連続(20ms以上)で声の基準を超えたら「発声開始」と判定し、小さなプツ音での誤判定を防ぐ
  for (let i = 0; i < frameDbs.length; i += 1) {
    const nextDb = i + 1 < frameDbs.length ? frameDbs[i + 1] : frameDbs[i];
    if (frameDbs[i] > speechThresholdDb && nextDb > speechThresholdDb - 3) {
      if (firstSpeechFrame < 0) firstSpeechFrame = i;
      lastSpeechFrame = i;
    }
  }

  const durationSec = mono.length / sampleRate;
  let leadSilenceSec = 0;
  let tailSilenceSec = 0;

  if (firstSpeechFrame >= 0) {
    leadSilenceSec = (firstSpeechFrame * hop) / sampleRate;
    const endSpeechSec = ((lastSpeechFrame + 1) * hop + win) / sampleRate;
    tailSilenceSec = Math.max(0, durationSec - endSpeechSec);
  } else {
    leadSilenceSec = durationSec;
    tailSilenceSec = 0;
  }

  return {
    noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
    leadSilenceSec: Number(leadSilenceSec.toFixed(2)),
    tailSilenceSec: Number(tailSilenceSec.toFixed(2)),
    speechFloorDb: Number(speechThresholdDb.toFixed(1))
  };
}
