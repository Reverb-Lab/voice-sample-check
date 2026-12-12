// processor.js — 声の芯（300Hz〜3.5kHz）を潰さずに歯擦音・破裂音・ヒスノイズを抑え、Before/After/Delta比較と声質保護モニターを提供するモジュール

import {
  ampToDb,
  applyBiquad,
  applyZeroPhaseBiquad,
  createBiquadCoeffs,
  dbToAmp,
  measureLufs,
  measureNoiseFloorAndSilence,
  measureTruePeak,
  mixToMono
} from "./audio-math.js";
import { analyzeVoiceSample } from "./analyzer.js";

/** デフォルトの安全パラメータ（声を絶対に潰さない初期上限設計） */
export const DEFAULT_CLEANER_PARAMS = {
  deEsser: {
    enabled: true,
    freqHz: 6800,         // 歯擦音の中心周波数 (5500〜8500Hz)
    thresholdDb: -24,     // かかり始める音量 (-36〜-12dB)
    maxReductionDb: 4.5,  // 最大抑え幅 (dB)
    unlockLimit: false    // falseのとき安全上限 6.0dB でロック
  },
  plosiveGuard: {
    enabled: true,
    cutoffHz: 110,        // 吹かれカット周波数 (80〜140Hz)
    sensitivity: 65,      // 反応感度 (0〜100%)
    strength: 75          // 抑える強さ (0〜100%)
  },
  hissReduction: {
    enabled: true,
    reductionDb: 5.5,     // 高域ノイズ抑え幅 (dB)
    smoothnessMs: 45,     // 減衰のなめらかさ (15〜120ms)
    unlockLimit: false    // falseのとき安全上限 8.0dB でロック
  },
  autoLevel: {
    enabled: false,       // 純粋なノイズ除去効果と比較しやすいよう初期OFF
    targetLufs: -15.0,
    ceilingDb: -1.0
  }
};

/**
 * 診断結果（分析結果）を見て、今その音声に最も自然で効果的な安全プリセット値を提案する。
 * analysis: analyzeVoiceSampleの戻り値 → 戻り値: DEFAULT_CLEANER_PARAMSと同形式のパラメータ
 */
export function suggestSafeParams(analysis) {
  const raw = analysis?.raw || {};
  return {
    deEsser: {
      enabled: true,
      freqHz: 6800,
      thresholdDb: raw.sibilanceCount >= 4 ? -32 : raw.sibilanceCount >= 1 ? -30 : -26,
      maxReductionDb: raw.sibilanceCount >= 4 ? 6.0 : raw.sibilanceCount >= 1 ? 5.6 : 2.5,
      unlockLimit: false
    },
    plosiveGuard: {
      enabled: true,
      cutoffHz: raw.plosiveCount >= 3 ? 125 : 115,
      sensitivity: raw.plosiveCount >= 1 ? 78 : 55,
      strength: raw.plosiveCount >= 3 ? 95 : raw.plosiveCount >= 1 ? 90 : 55
    },
    hissReduction: {
      enabled: true,
      reductionDb: raw.noiseFloorDb > -52 ? 7.8 : raw.noiseFloorDb > -60 ? 6.5 : 3.5,
      smoothnessMs: 48,
      unlockLimit: false
    },
    autoLevel: {
      enabled: raw.lufs < -18.5 || raw.truePeakDb > -0.4,
      targetLufs: -15.5,
      ceilingDb: -1.4
    }
  };
}

/**
 * 歯擦音除去（ダイナミック・ディエッサー）：指定した高域帯が飛び出た瞬間だけ優しく下げ、平常時は100%無傷で通す。
 * samples: 1チャンネル波形(Float32Array), sampleRate: Hz, cfg: deEsser設定 → 戻り値: 処理後Float32Array
 */
export function applyDynamicDeEsser(samples, sampleRate, cfg) {
  if (!cfg?.enabled || cfg.maxReductionDb <= 0) {
    return new Float32Array(samples);
  }

  const maxRed = cfg.unlockLimit
    ? Math.min(10.0, Math.max(0, cfg.maxReductionDb))
    : Math.min(6.0, Math.max(0, cfg.maxReductionDb));

  if (maxRed <= 0.05) {
    return new Float32Array(samples);
  }

  // 歯擦音帯域（例: 6800Hz）だけを取り出し、残りの帯域（声の芯）と足し算できるように分離する
  const sibCoeffs = createBiquadCoeffs("bandpass", sampleRate, cfg.freqHz, 1.35);
  const sibBand = applyBiquad(samples, sibCoeffs);
  const out = new Float32Array(samples.length);

  const threshAmp = dbToAmp(cfg.thresholdDb);
  const minGain = dbToAmp(-maxRed);
  const attackCoef = Math.exp(-1 / Math.max(1, sampleRate * 0.002));
  const releaseCoef = Math.exp(-1 / Math.max(1, sampleRate * 0.038));

  let env = 0;
  let gain = 1;

  // 1サンプルずつ高域の飛び出しを見張り、超えた瞬間だけ sibBand を縮めて元に戻す
  for (let i = 0; i < samples.length; i += 1) {
    const s = sibBand[i];
    const absS = Math.abs(s);
    env = absS > env
      ? attackCoef * env + (1 - attackCoef) * absS
      : releaseCoef * env + (1 - releaseCoef) * absS;

    let targetGain = 1;
    if (env > threshAmp) {
      const overDb = ampToDb(env) - cfg.thresholdDb;
      // しきい値を超えた分だけ段階的に減衰させ、最大 maxRed dB で頭打ちにする
      const reductionDb = Math.min(maxRed, overDb * 1.15);
      targetGain = Math.max(minGain, dbToAmp(-reductionDb));
    }

    gain = targetGain < gain ? 0.65 * gain + 0.35 * targetGain : 0.992 * gain + 0.008 * targetGain;
    // base = samples[i] - s なので、s * (gain - 1) を足すだけで計算誤差なく差し替えられる
    out[i] = samples[i] + s * (gain - 1);
  }

  return out;
}

/**
 * 破裂音除去（イベント連動ハイパス）：常時低音を削ると声が痩せるため、吹かれが発生した瞬間だけ低音カットをブレンドする。
 * samples: 1チャンネル波形(Float32Array), sampleRate: Hz, cfg: plosiveGuard設定 → 戻り値: 処理後Float32Array
 */
export function applyDynamicPlosiveGuard(samples, sampleRate, cfg) {
  if (!cfg?.enabled || cfg.strength <= 0) {
    return new Float32Array(samples);
  }

  // 吹かれ感知用の超低域(85Hz以下)と、中域基準(900Hz周辺)、そして切り替え先のゼロ位相ハイパス音を作る
  const subLow = applyBiquad(samples, createBiquadCoeffs("lowpass", sampleRate, 85, 0.707));
  const midCore = applyBiquad(samples, createBiquadCoeffs("bandpass", sampleRate, 900, 0.8));
  // ゼロ位相フィルタで音のタイミングズレをなくし、吹かれの瞬間だけ低音を深くカットする
  const cleanHighPassed = applyZeroPhaseBiquad(
    samples,
    createBiquadCoeffs("highpass", sampleRate, cfg.cutoffHz, 0.7071)
  );

  const out = new Float32Array(samples.length);
  const maxMix = Math.min(1, Math.max(0, cfg.strength / 100));
  // 感度を上げるほど低い閾値で反応するようにする
  const trigDb = -16 - (cfg.sensitivity / 100) * 18; // -16dB〜-34dB
  const trigAmp = dbToAmp(trigDb);

  const fastAtk = Math.exp(-1 / Math.max(1, sampleRate * 0.0015));
  const slowRel = Math.exp(-1 / Math.max(1, sampleRate * 0.085));
  const baseRel = Math.exp(-1 / Math.max(1, sampleRate * 0.28));

  let lowEnv = 0;
  let coreEnv = 0;
  let baseLowEnv = 0;
  let mix = 0;

  for (let i = 0; i < samples.length; i += 1) {
    const aLow = Math.abs(subLow[i]);
    const aCore = Math.abs(midCore[i]);

    lowEnv = aLow > lowEnv ? fastAtk * lowEnv + (1 - fastAtk) * aLow : slowRel * lowEnv + (1 - slowRel) * aLow;
    coreEnv = aCore > coreEnv ? fastAtk * coreEnv + (1 - fastAtk) * aCore : slowRel * coreEnv + (1 - slowRel) * aCore;
    baseLowEnv = baseRel * baseLowEnv + (1 - baseRel) * aLow;

    // 通常の母音に比べて低域が急増し、なおかつ絶対レベルを超えたときだけ「吹かれ」と判断する
    const isBurst = lowEnv > trigAmp && lowEnv > baseLowEnv * 1.85 && lowEnv > coreEnv * 0.5;
    const targetMix = isBurst ? maxMix : 0;

    mix = targetMix > mix ? 0.25 * targetMix + 0.75 * mix : 0.996 * mix + 0.004 * targetMix;
    out[i] = samples[i] * (1 - mix) + cleanHighPassed[i] * mix;
  }

  return out;
}

/**
 * ヒスノイズ除去（3.5kHz デュアルバンド方式）：位相整合した3.5kHzクロスオーバー分割により、3.5kHz未満の声の芯は無傷で残し高域ノイズだけを下げる。
 * samples: 1チャンネル波形(Float32Array), sampleRate: Hz, cfg: hissReduction設定 → 戻り値: 処理後Float32Array
 */
export function applyDualBandHissReduction(samples, sampleRate, cfg) {
  if (!cfg?.enabled || cfg.reductionDb <= 0) {
    return new Float32Array(samples);
  }

  const maxRed = cfg.unlockLimit
    ? Math.min(14.0, Math.max(0, cfg.reductionDb))
    : Math.min(8.0, Math.max(0, cfg.reductionDb));

  if (maxRed <= 0.05) {
    return new Float32Array(samples);
  }

  // 位相ズレのないローパスで3.5kHz以下(声の本体)を切り出し、引き算で3.5kHz以上(ヒス帯域)を完全再構成する
  const lowCoeffs = createBiquadCoeffs("lowpass", sampleRate, 3500, 0.7071);
  const lowBand = applyZeroPhaseBiquad(samples, lowCoeffs);
  const highBand = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    highBand[i] = samples[i] - lowBand[i];
  }

  // 高域バンドから10msごとの音量を測り、無音時のヒスノイズ床を自動特定する
  const win = Math.max(1, Math.round(sampleRate * 0.015));
  const hop = Math.max(1, Math.round(sampleRate * 0.01));
  const highFrameDbs = [];
  for (let s = 0; s + win <= highBand.length; s += hop) {
    let sq = 0;
    for (let i = s; i < s + win; i += 1) {
      sq += highBand[i] * highBand[i];
    }
    const db = ampToDb(Math.sqrt(sq / win), -120);
    if (db > -115) highFrameDbs.push(db);
  }

  if (highFrameDbs.length === 0) {
    return new Float32Array(samples);
  }

  highFrameDbs.sort((a, b) => a - b);
  const floorDb = highFrameDbs[Math.min(highFrameDbs.length - 1, Math.floor(highFrameDbs.length * 0.1))];
  // 高域ノイズ床+3dB以下は無音隙間ノイズとしてフルに下げ、+3dB〜+12dBを滑らかにつなぐことで声の子音を守る
  const kneeBottomDb = floorDb + 3.0;
  const kneeTopDb = floorDb + 12.0;
  const minGain = dbToAmp(-maxRed);

  const atkCoef = Math.exp(-1 / Math.max(1, sampleRate * 0.004));
  const relSec = Math.max(0.015, Math.min(0.15, (cfg.smoothnessMs || 45) / 1000));
  const relCoef = Math.exp(-1 / Math.max(1, sampleRate * relSec));

  // 低域（声の本体）＋ 高域（ノイズ領域だけ滑らかに減衰）を合成する
  const out = new Float32Array(samples.length);
  let highEnv = 0;
  let gain = 1;

  for (let i = 0; i < samples.length; i += 1) {
    const h = highBand[i];
    const absH = Math.abs(h);
    highEnv = absH > highEnv ? atkCoef * highEnv + (1 - atkCoef) * absH : relCoef * highEnv + (1 - relCoef) * absH;
    const envDb = ampToDb(highEnv, -120);

    let targetGain = 1;
    if (envDb <= kneeBottomDb) {
      targetGain = minGain;
    } else if (envDb < kneeTopDb) {
      // ノイズ床に近づくほど設定した抑え幅まで静かに下げ、子音が立ち上がったらすぐ元へ戻す
      const t = Math.max(0, Math.min(1, (kneeTopDb - envDb) / 9.0));
      targetGain = 1 - t * (1 - minGain);
    }

    gain = targetGain > gain ? 0.15 * targetGain + 0.85 * gain : 0.02 * targetGain + 0.98 * gain;
    out[i] = lowBand[i] + h * gain;
  }

  return out;
}

/**
 * 任意オプション：安全な上限(-1.0dBTP)を超えない範囲で目標音量(LUFS)へ近づけるソフトリミッター付きレベル調整。
 * channels: 波形配列, sampleRate: Hz, cfg: autoLevel設定 → 戻り値: 調整後チャンネル配列
 */
export function applySafeAutoLevel(channels, sampleRate, cfg) {
  if (!cfg?.enabled) {
    return channels.map((ch) => new Float32Array(ch));
  }

  const currentLufs = measureLufs(channels, sampleRate);
  if (currentLufs <= -100) {
    return channels.map((ch) => new Float32Array(ch));
  }

  // 極端に音を上げすぎてノイズが爆増しないよう、上げ幅は最大 +10dB に制限する
  const diffDb = Math.max(-12, Math.min(10, (cfg.targetLufs ?? -15.0) - currentLufs));
  const gain = dbToAmp(diffDb);
  const ceiling = dbToAmp(cfg.ceilingDb ?? -1.0);

  return channels.map((ch) => {
    const out = new Float32Array(ch.length);
    for (let i = 0; i < ch.length; i += 1) {
      let val = ch[i] * gain;
      // 天井付近は急激に切らず、tanh（柔らかいカーブ）で丸めて音割れを防ぐ
      if (Math.abs(val) > ceiling * 0.85) {
        const knee = ceiling * 0.85;
        const head = ceiling - knee;
        const sign = val >= 0 ? 1 : -1;
        const over = (Math.abs(val) - knee) / Math.max(1e-5, head);
        val = sign * (knee + head * Math.tanh(over));
      }
      out[i] = Math.max(-ceiling, Math.min(ceiling, val));
    }
    return out;
  });
}

/**
 * 処理前後の「声の芯（300Hz〜3.5kHz）」と「超高域（6kHz以上）」を比較し、声が潰れていないか%と信号機警報を出す。
 * origChannels: 元の波形配列, procChannels: 処理後波形配列, sampleRate: Hz, hadAutoLevel: 音量自動調整を使ったか → 戻り値: 保護判定オブジェクト
 */
export function evaluateVoiceProtection(origChannels, procChannels, sampleRate, hadAutoLevel = false) {
  const origMono = mixToMono(origChannels);
  const procMono = mixToMono(procChannels);

  if (origMono.length === 0 || procMono.length === 0) {
    return { protectionPct: 100, status: "ok", label: "声質保護 100%", message: "待機中" };
  }

  // 声の芯帯域（300Hz〜3.5kHz）を取り出す
  const coreLow = createBiquadCoeffs("highpass", sampleRate, 300, 0.707);
  const coreHigh = createBiquadCoeffs("lowpass", sampleRate, 3500, 0.707);
  const origCore = applyBiquad(applyBiquad(origMono, coreLow), coreHigh);
  const procCore = applyBiquad(applyBiquad(procMono, coreLow), coreHigh);

  // 高域（6kHz〜）を取り出して「高音が死んでモゴモゴになっていないか」も確認する
  const airFilt = createBiquadCoeffs("highpass", sampleRate, 6000, 0.707);
  const origAir = applyBiquad(origMono, airFilt);
  const procAir = applyBiquad(procMono, airFilt);

  let origCoreSq = 0;
  let procCoreSq = 0;
  let crossCore = 0;
  let origAirSq = 0;
  let procAirSq = 0;

  for (let i = 0; i < origCore.length; i += 1) {
    const oc = origCore[i];
    const pc = procCore[i];
    origCoreSq += oc * oc;
    procCoreSq += pc * pc;
    crossCore += oc * pc;

    const oa = origAir[i];
    const pa = procAir[i];
    origAirSq += oa * oa;
    procAirSq += pa * pa;
  }

  // 音量を自動変更していないときはエネルギー保持率＋波形相関の両方で厳しく見る
  const denom = Math.sqrt(origCoreSq * procCoreSq);
  const coreCorrelation = denom > 1e-12 ? Math.max(0, Math.min(1, crossCore / denom)) : 1;
  const coreEnergyRatio = origCoreSq > 1e-12 ? Math.min(1.15, Math.sqrt(procCoreSq / origCoreSq)) : 1;
  const airRatio = origAirSq > 1e-12 ? Math.min(1.15, Math.sqrt(procAirSq / origAirSq)) : 1;

  let coreScore = coreCorrelation * 100;
  if (!hadAutoLevel) {
    const energyPenalty = Math.max(0, (1 - Math.min(1, coreEnergyRatio)) * 45);
    coreScore = Math.max(0, coreScore - energyPenalty);
  }
  // 高域が元の35%以下に削れていたら「こもり」として減点する
  const airPenalty = airRatio < 0.35 ? (0.35 - airRatio) * 35 : 0;
  const protectionPct = Number(Math.max(0, Math.min(100, coreScore - airPenalty)).toFixed(1));

  let status = "ok";
  let label = "声質保護：安全";
  let message = `声の芯(300Hz〜3.5kHz)を ${protectionPct}% 保持しています。元の声の艶のまま自然です。`;

  if (protectionPct < 88) {
    status = "danger";
    label = "警報：声潰れ注意";
    message = `保護率 ${protectionPct}%。設定が強すぎて声がこもり始めています。抑え幅を緩めてください。`;
  } else if (protectionPct < 95) {
    status = "warn";
    label = "少しこもり注意";
    message = `保護率 ${protectionPct}%。Delta（削った音だけ）で声の本体の言葉が混ざっていないか確認を。`;
  }

  return {
    protectionPct,
    coreCorrelation: Number((coreCorrelation * 100).toFixed(2)),
    airRatioPct: Number((Math.min(1, airRatio) * 100).toFixed(1)),
    status,
    label,
    message
  };
}

/**
 * 3大ノイズ除去パイプラインを一括実行し、Before/After数値比較・Delta（差分音）・試聴用ゲイン整合係数を返す。
 * 音量調整(autoLevel)を先に掛けたあとで歯擦音・破裂音・ヒス除去を通すことで、後段でノイズが持ち上がる逆転を防ぐ。
 * channels: 原音チャンネル配列, sampleRate: Hz, params: 調整パラメータ, presetKey: 用途プリセット → 戻り値: 処理結果オブジェクト
 */
export function processVoiceSample(channels, sampleRate, params = DEFAULT_CLEANER_PARAMS, presetKey = "sample") {
  // 1. まず音量が小さすぎる場合のみ安全リミッター付きレベル調整を行い、整音の土台を揃える（OFFなら原音のまま）
  const workingChannels = params.autoLevel?.enabled
    ? applySafeAutoLevel(channels, sampleRate, params.autoLevel)
    : channels;

  // 2. 土台波形に対して（破裂音ガード → 歯擦音ディエッサー → デュアルバンドヒス除去）を順に通す
  const limitCeiling = dbToAmp(params.autoLevel?.ceilingDb ?? -1.4);
  const processed = workingChannels.map((ch) => {
    const step1 = applyDynamicPlosiveGuard(ch, sampleRate, params.plosiveGuard);
    const step2 = applyDynamicDeEsser(step1, sampleRate, params.deEsser);
    const step3 = applyDualBandHissReduction(step2, sampleRate, params.hissReduction);
    // インターサンプルピーク（波と波の間の飛び出し）でも -1.0 dBTP を超えないよう優しく天井を守る
    if (params.autoLevel?.enabled) {
      const safeOut = new Float32Array(step3.length);
      for (let i = 0; i < step3.length; i += 1) {
        let v = step3[i];
        if (Math.abs(v) > limitCeiling * 0.85) {
          const knee = limitCeiling * 0.85;
          const head = limitCeiling - knee;
          const sign = v >= 0 ? 1 : -1;
          v = sign * (knee + head * Math.tanh((Math.abs(v) - knee) / Math.max(1e-5, head)));
        }
        safeOut[i] = Math.max(-limitCeiling, Math.min(limitCeiling, v));
      }
      return safeOut;
    }
    return step3;
  });

  // 3. 削った音だけ聴く（Delta = 整音前の基準波形 - 処理後）を作る（autoLevel OFF時は原音 - 処理後と厳密一致）
  const deltaChannels = workingChannels.map((baseCh, chIdx) => {
    const proc = processed[chIdx];
    const diff = new Float32Array(baseCh.length);
    for (let i = 0; i < baseCh.length; i += 1) {
      diff[i] = baseCh[i] - proc[i];
    }
    return diff;
  });

  // 整音後の全数値を測り直す（これでBefore/Afterの数値比較が画面に即表示できる）
  const afterAnalysis = analyzeVoiceSample(processed, sampleRate, presetKey);
  const beforeLufs = measureLufs(channels, sampleRate);
  const afterLufs = afterAnalysis.raw.lufs;
  // 音量差による錯覚を防ぐ試聴用ゲイン係数（AfterにBeforeを揃える、±6dB上限）
  const matchDiffDb = Math.max(-6, Math.min(6, beforeLufs - afterLufs));
  const loudnessMatchGain = Number(dbToAmp(matchDiffDb).toFixed(4));

  const voiceProtection = evaluateVoiceProtection(
    channels,
    processed,
    sampleRate,
    Boolean(params.autoLevel?.enabled)
  );

  // 単純メトリクスも併記（テスト・画面更新用）
  const afterMono = mixToMono(processed);
  const afterPeak = measureTruePeak(processed, sampleRate);
  const afterFloor = measureNoiseFloorAndSilence(afterMono, sampleRate);

  return {
    processedChannels: processed,
    deltaChannels,
    afterAnalysis,
    afterSummary: {
      lufs: afterLufs,
      truePeakDb: afterPeak.truePeakDb,
      noiseFloorDb: afterFloor.noiseFloorDb,
      sibilanceCount: afterAnalysis.raw.sibilanceCount,
      plosiveCount: afterAnalysis.raw.plosiveCount,
      score: afterAnalysis.score
    },
    loudnessMatchGain,
    voiceProtection
  };
}
