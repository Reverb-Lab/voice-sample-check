// analyzer.js — 用途別プリセット基準に基づいて音声7項目を診断し、色分け警報・ピン位置・直し方ガイドを作るモジュール

import {
  ampToDb,
  applyBiquad,
  createBiquadCoeffs,
  measureLufs,
  measureNoiseFloorAndSilence,
  measureTruePeak,
  mixToMono
} from "./audio-math.js";

/** 用途別の推奨基準レンジ（サンプル応募・SNS投稿・ナレーション納品） */
export const PRESETS = {
  sample: {
    id: "sample",
    label: "サンプル応募標準",
    desc: "クラウドワークスや事務所提出用の標準バランス",
    lufs: { min: -16.0, max: -14.0, warnLow: -20.0, warnHigh: -12.0, text: "-16.0 〜 -14.0 LUFS" },
    peak: { min: -3.0, max: -1.0, warnHigh: -0.3, text: "-3.0 〜 -1.0 dBTP" },
    noise: { okMax: -60.0, warnMax: -50.0, text: "-60 dBFS 以下" },
    lead: { min: 0.25, max: 0.85, warnMax: 1.4, text: "頭 0.3 〜 0.8 秒" },
    tail: { min: 0.35, max: 1.3, warnMax: 2.0, text: "尻 0.4 〜 1.2 秒" }
  },
  sns: {
    id: "sns",
    label: "X・YouTube投稿",
    desc: "スマホ再生で埋もれず、冒頭即入りの少し大きめ基準",
    lufs: { min: -15.0, max: -13.0, warnLow: -18.5, warnHigh: -11.0, text: "-15.0 〜 -13.0 LUFS" },
    peak: { min: -2.5, max: -1.0, warnHigh: -0.3, text: "-2.5 〜 -1.0 dBTP" },
    noise: { okMax: -55.0, warnMax: -47.0, text: "-55 dBFS 以下" },
    lead: { min: 0.08, max: 0.5, warnMax: 1.0, text: "頭 0.1 〜 0.5 秒" },
    tail: { min: 0.25, max: 0.9, warnMax: 1.6, text: "尻 0.3 〜 0.8 秒" }
  },
  narration: {
    id: "narration",
    label: "ナレーション納品",
    desc: "部屋ノイズに厳しいクライアント納品向けの静粛基準",
    lufs: { min: -18.0, max: -14.0, warnLow: -22.0, warnHigh: -12.5, text: "-18.0 〜 -14.0 LUFS" },
    peak: { min: -3.0, max: -1.5, warnHigh: -0.5, text: "-3.0 〜 -1.5 dBTP" },
    noise: { okMax: -65.0, warnMax: -55.0, text: "-65 dBFS 以下" },
    lead: { min: 0.35, max: 1.0, warnMax: 1.6, text: "頭 0.4 〜 1.0 秒" },
    tail: { min: 0.45, max: 1.5, warnMax: 2.3, text: "尻 0.5 〜 1.5 秒" }
  }
};

/**
 * 帯域ごとに短い時間のエネルギーを調べ、歯擦音（サ行の刺さり）・破裂音（吹かれ）・リップノイズ疑いの秒数を見つける。
 * mono: モノラル波形(Float32Array), sampleRate: サンプルレート(Hz) → 戻り値: { sibilanceEvents, plosiveEvents, clickEvents }
 */
export function detectAcousticEvents(mono, sampleRate) {
  if (!mono || mono.length < sampleRate * 0.1) {
    return { sibilanceEvents: [], plosiveEvents: [], clickEvents: [] };
  }

  // 1. 歯擦音（5.5k〜8.5kHz）と声の芯（300〜3.5kHz）と吹かれ帯域（80Hz以下の超低音風圧）を分離する
  // ※ 男性の声の基音（95〜130Hz）を吹かれと誤認しないよう、80Hz以下だけを破裂音センサーとして見る
  const sibBand = applyBiquad(mono, createBiquadCoeffs("bandpass", sampleRate, 6800, 1.35));
  const coreBand = applyBiquad(mono, createBiquadCoeffs("bandpass", sampleRate, 1100, 0.75));
  const lowBand = applyBiquad(mono, createBiquadCoeffs("lowpass", sampleRate, 80, 0.707));
  const clickBand = applyBiquad(mono, createBiquadCoeffs("highpass", sampleRate, 2800, 0.707));

  const win15 = Math.max(1, Math.round(sampleRate * 0.015)); // 15ms窓
  const hop10 = Math.max(1, Math.round(sampleRate * 0.01));  // 10msステップ
  const sibilanceRaw = [];
  const plosiveRaw = [];

  // 周囲の低域平均を作るため、先に15msごとのRMS（音の勢い）を並べる
  const lowRmsArr = [];
  const sibRmsArr = [];
  const coreRmsArr = [];

  for (let start = 0; start + win15 <= mono.length; start += hop10) {
    let sSq = 0;
    let cSq = 0;
    let lSq = 0;
    let lPeak = 0;
    for (let i = start; i < start + win15; i += 1) {
      sSq += sibBand[i] * sibBand[i];
      cSq += coreBand[i] * coreBand[i];
      const lv = lowBand[i];
      lSq += lv * lv;
      const alv = Math.abs(lv);
      if (alv > lPeak) lPeak = alv;
    }
    const sibRms = Math.sqrt(sSq / win15);
    const coreRms = Math.sqrt(cSq / win15);
    const lowRms = Math.sqrt(lSq / win15);

    sibRmsArr.push(sibRms);
    coreRmsArr.push(coreRms);
    lowRmsArr.push({ rms: lowRms, peak: lPeak });
  }

  // 歯擦音判定：6.8kHz帯が一定以上(-27dBFS超)大きく、かつ声の芯より刺さりが目立つ瞬間を拾う
  for (let f = 0; f < sibRmsArr.length; f += 1) {
    const sibDb = ampToDb(sibRmsArr[f]);
    const ratio = sibRmsArr[f] / (coreRmsArr[f] + 1e-5);
    if (sibDb > -27 && ratio > 0.65) {
      sibilanceRaw.push(f * 0.01);
    }
  }

  // 破裂音判定：前後150msの平均超低域より10dB以上急に飛び出し、かつ-20dBFS以上の強い風圧吹かれだけを拾う
  for (let f = 0; f < lowRmsArr.length; f += 1) {
    let localSum = 0;
    let cnt = 0;
    for (let k = Math.max(0, f - 15); k <= Math.min(lowRmsArr.length - 1, f + 15); k += 1) {
      if (Math.abs(k - f) >= 3) {
        localSum += lowRmsArr[k].rms;
        cnt += 1;
      }
    }
    const baseLowDb = ampToDb(cnt > 0 ? localSum / cnt : 1e-5);
    const currLowDb = ampToDb(lowRmsArr[f].peak);
    const ratioToCore = lowRmsArr[f].rms / (coreRmsArr[f] + 1e-5);
    if (currLowDb > -20 && currLowDb - baseLowDb > 10 && ratioToCore > 0.85) {
      plosiveRaw.push(f * 0.01);
    }
  }

  // リップノイズ疑い判定：4msの極短窓で前後の16msより13dB以上鋭く跳ねる小さな「ピチャッ」を拾う
  const win4 = Math.max(1, Math.round(sampleRate * 0.004));
  const clickFrames = [];
  for (let start = 0; start + win4 <= clickBand.length; start += win4) {
    let pk = 0;
    for (let i = start; i < start + win4; i += 1) {
      const a = Math.abs(clickBand[i]);
      if (a > pk) pk = a;
    }
    clickFrames.push(pk);
  }

  const clickRaw = [];
  for (let i = 4; i < clickFrames.length - 4; i += 1) {
    const prevAvg = (clickFrames[i - 4] + clickFrames[i - 3] + clickFrames[i - 2]) / 3;
    const nextAvg = (clickFrames[i + 2] + clickFrames[i + 3] + clickFrames[i + 4]) / 3;
    const surround = Math.max(prevAvg, nextAvg, 1e-5);
    const curr = clickFrames[i];
    const currDb = ampToDb(curr);
    const t = (i * win4) / sampleRate;
    // サ行の連続摩擦音と混ざらないよう、歯擦音として既に拾った時間帯の近くは外す
    const nearSib = sibilanceRaw.some((st) => Math.abs(st - t) < 0.06);
    if (!nearSib && currDb > -38 && curr / surround > 4.6 && clickFrames[i + 1] / curr < 0.65) {
      clickRaw.push(t);
    }
  }

  return {
    sibilanceEvents: mergeNearbyTimes(sibilanceRaw, 0.16, "sibilance", "歯擦音").slice(0, 20),
    plosiveEvents: mergeNearbyTimes(plosiveRaw, 0.18, "plosive", "破裂音").slice(0, 20),
    clickEvents: mergeNearbyTimes(clickRaw, 0.18, "click", "リップノイズ疑い").slice(0, 20)
  };
}

/**
 * 近い時刻に連続して見つかったトラブル点を1つのイベント塊（開始〜終了秒）にまとめる。
 * times: 秒数の配列, gapSec: まとめる隙間上限(秒), type: 種別, label: 表示名 → 戻り値: イベント配列
 */
function mergeNearbyTimes(times, gapSec, type, label) {
  if (times.length === 0) return [];
  const merged = [];
  let start = times[0];
  let end = times[0] + 0.04;

  for (let i = 1; i < times.length; i += 1) {
    if (times[i] - end <= gapSec) {
      end = times[i] + 0.04;
    } else {
      merged.push({ type, label, timeSec: Number(start.toFixed(2)), endSec: Number(end.toFixed(2)) });
      start = times[i];
      end = times[i] + 0.04;
    }
  }
  merged.push({ type, label, timeSec: Number(start.toFixed(2)), endSec: Number(end.toFixed(2)) });
  return merged;
}

/**
 * 音声全体を用途プリセットと照合し、7指標カード・総合スコア・波形用データ・ピン位置を返す。
 * channels: Float32Arrayの配列, sampleRate: サンプルレート(Hz), presetKey: 'sample'|'sns'|'narration' → 戻り値: 診断結果オブジェクト
 */
export function analyzeVoiceSample(channels, sampleRate, presetKey = "sample") {
  const preset = PRESETS[presetKey] || PRESETS.sample;
  const mono = mixToMono(channels);
  const durationSec = mono.length / sampleRate;

  // 基礎となる4つの数値（LUFS・ピーク・ノイズ・無音長）と3つのイベント（歯擦音・破裂音・リップノイズ）を測る
  const lufs = Number(measureLufs(channels, sampleRate).toFixed(1));
  const peakInfo = measureTruePeak(channels, sampleRate);
  const floorInfo = measureNoiseFloorAndSilence(mono, sampleRate);
  const acoustic = detectAcousticEvents(mono, sampleRate);

  // 1. 音量（LUFS）判定
  let lufsLevel = "ok";
  let lufsMsg = "応募に出しても聞き取りやすいちょうど良い音量です。";
  if (lufs < preset.lufs.warnLow) {
    lufsLevel = "danger";
    lufsMsg = "かなり小さめです。聴く側が音量を上げないと聞こえにくい状態です。";
  } else if (lufs > preset.lufs.warnHigh) {
    lufsLevel = "danger";
    lufsMsg = "大きすぎて耳に疲れやすい音圧です。少し下げるか余裕を残してください。";
  } else if (lufs < preset.lufs.min || lufs > preset.lufs.max) {
    lufsLevel = "warn";
    lufsMsg = lufs < preset.lufs.min ? "推奨より少し控えめです。ほんの少し上げるとより聴きやすくなります。" : "推奨よりわずかに大きめです。";
  }

  // 2. 最大ピーク（dBTP）判定
  let peakLevel = "ok";
  let peakMsg = "音割れまでの安全な余裕（ヘッドルーム）が確保されています。";
  if (peakInfo.truePeakDb > preset.peak.warnHigh || peakInfo.clipCount > 0) {
    peakLevel = "danger";
    peakMsg = `天井(0dB)にぶつかり音割れしています（${peakInfo.clipCount}サンプル）。`;
  } else if (peakInfo.truePeakDb > preset.peak.max || peakInfo.truePeakDb < -12) {
    peakLevel = "warn";
    peakMsg = peakInfo.truePeakDb > preset.peak.max ? "0dBに近づきすぎており、一部の再生環境で割れるおそれがあります。" : "最大ピークがかなり低く、全体的に音が遠い状態です。";
  }

  // 3. 背景ノイズフロア判定
  let noiseLevel = "ok";
  let noiseMsg = "部屋鳴りやマイクの『サーッ』音はしっかり抑えられています。";
  if (floorInfo.noiseFloorDb > preset.noise.warnMax) {
    noiseLevel = "danger";
    noiseMsg = "無音時の『サーッ』という環境ノイズが目立ちます。収録環境かヒス除去で下げましょう。";
  } else if (floorInfo.noiseFloorDb > preset.noise.okMax) {
    noiseLevel = "warn";
    noiseMsg = "わずかにヒスノイズが残っています。下の『ヒスノイズ除去』で自然に抑えられます。";
  }

  // 4. 頭・尻の無音長判定
  let silenceLevel = "ok";
  let silenceMsg = "再生ボタンを押した直後の『間』が自然で聴きやすい長さです。";
  if (floorInfo.leadSilenceSec < 0.05 || floorInfo.leadSilenceSec > preset.lead.warnMax || floorInfo.tailSilenceSec > preset.tail.warnMax) {
    silenceLevel = "danger";
    silenceMsg = floorInfo.leadSilenceSec < 0.05
      ? "冒頭が詰まりすぎて語頭が切れて聞こえる恐れがあります（0.3秒ほど余白を残すと安全）。"
      : `無音時間が長めです（冒頭 ${floorInfo.leadSilenceSec}秒 / 末尾 ${floorInfo.tailSilenceSec}秒）。聴き始めが待たされます。`;
  } else if (
    floorInfo.leadSilenceSec < preset.lead.min ||
    floorInfo.leadSilenceSec > preset.lead.max ||
    floorInfo.tailSilenceSec < preset.tail.min ||
    floorInfo.tailSilenceSec > preset.tail.max
  ) {
    silenceLevel = "warn";
    silenceMsg = `推奨の『間』より少しズレています（冒頭 ${floorInfo.leadSilenceSec}秒 / 末尾 ${floorInfo.tailSilenceSec}秒）。`;
  }

  // 5. 歯擦音（サ行の刺さり）判定
  const sibCount = acoustic.sibilanceEvents.length;
  let sibLevel = "ok";
  let sibMsg = "サ行・タ行の刺さりは自然で、耳に痛くありません。";
  if (sibCount >= 4) {
    sibLevel = "danger";
    sibMsg = `サ行など高音の刺さりが${sibCount}箇所あります。下の『歯擦音除去』で角を取るのがおすすめです。`;
  } else if (sibCount >= 1) {
    sibLevel = "warn";
    sibMsg = `高音が少し強く刺さる箇所が${sibCount}箇所あります。波形ピンで耳確認してみてください。`;
  }

  // 6. 破裂音（パ行の吹かれ）判定
  const ploCount = acoustic.plosiveEvents.length;
  let ploLevel = "ok";
  let ploMsg = "息がマイクに当たる『ボフッ』という低音吹かれはありません。";
  if (ploCount >= 3) {
    ploLevel = "danger";
    ploMsg = `マイクへの吹かれ（低域スパイク）が${ploCount}箇所あります。『破裂音除去』が有効です。`;
  } else if (ploCount >= 1) {
    ploLevel = "warn";
    ploMsg = `軽い吹かれらしき低音揺れが${ploCount}箇所あります。ピン位置で確認してください。`;
  }

  // 7. リップノイズ疑い（耳で確認）判定 — 誤爆防止のため必ず「疑い」表現にする
  const clickCount = acoustic.clickEvents.length;
  let clickLevel = "ok";
  let clickMsg = "目立つリップノイズ疑い（口のピチャ音）は見つかりませんでした。";
  if (clickCount >= 4) {
    clickLevel = "warn";
    clickMsg = `極短のノイズ疑いが${clickCount}箇所見つかりました。子音と誤検知することもあるため必ずピンで耳確認してください。`;
  } else if (clickCount >= 1) {
    clickLevel = "warn";
    clickMsg = `口元の音かもしれない箇所が${clickCount}箇所あります（断定ではなく目安です。クリック再生でご確認ください）。`;
  }

  const clipEvents = peakInfo.clipTimes.map((t) => ({
    type: "clip",
    label: "音割れ",
    timeSec: t,
    endSec: Number((t + 0.05).toFixed(2))
  }));

  const cards = [
    {
      id: "loudness",
      title: "声の大きさ（LUFS）",
      tip: "LUFS（ラッフス）＝人間の耳で聴いたときの体感ボリューム。スマホやPCでも聞き取りやすい基準です。",
      currentText: `${lufs > -119 ? lufs.toFixed(1) : "--"} LUFS`,
      recommendedText: preset.lufs.text,
      level: lufsLevel,
      barPct: Math.max(8, Math.min(100, Math.round(((lufs + 36) / 28) * 100))),
      message: lufsMsg,
      fixSteps: [
        "収録時：マイクからこぶし1.5個分（約15〜20cm）を保ち、声が小さい場合はゲインを少し上げます。",
        "編集時：Audacity等の『ラウドネスの正規化』で -15 LUFS 前後へ合わせます。",
        "この画面の下『整音スタジオ』でも安全リミッター付きで自動調整できます。"
      ]
    },
    {
      id: "truePeak",
      title: "最大ピーク（音割れ余裕）",
      tip: "dBTP（トゥルーピーク）＝波形の頂上が 0dB の天井にどれだけ近いか。-1.0dBTP 以下なら再生機で割れにくくなります。",
      currentText: `${peakInfo.truePeakDb.toFixed(1)} dBTP`,
      recommendedText: preset.peak.text,
      level: peakLevel,
      barPct: Math.max(8, Math.min(100, Math.round(((peakInfo.truePeakDb + 24) / 24) * 100))),
      message: peakMsg,
      fixSteps: [
        "収録時：叫びセリフや笑い声で入力メーターが赤く光らない位置までマイクゲインを下げます。",
        "編集時：0dB に触れている波形がある場合は、音量を -1.0dB 以下まで下げてからリミッターを掛けます。",
        "赤点が出た箇所は歪みが残るため、可能ならそのフレーズだけ録り直すのが確実です。"
      ]
    },
    {
      id: "noiseFloor",
      title: "背景ノイズ（部屋・ヒス）",
      tip: "ノイズフロア＝自分が黙っている間に鳴っている部屋の『サーッ』という音。数値が小さい（-60に近い）ほど静かです。",
      currentText: `${floorInfo.noiseFloorDb.toFixed(1)} dBFS`,
      recommendedText: preset.noise.text,
      level: noiseLevel,
      barPct: Math.max(10, Math.min(100, Math.round(((floorInfo.noiseFloorDb + 80) / 50) * 100))),
      message: noiseMsg,
      fixSteps: [
        "収録時：エアコン・空気清浄機・PCファンから離れ、毛布やクローゼットで周囲の反射を減らします。",
        "下の『ヒスノイズ除去』をONにすると、声の芯(3.5kHz未満)を傷つけず高域ノイズだけを軽く抑えられます。",
        "無音部分を手動で完全ゼロ(-∞)に無音化すると不自然に聴こえるため、軽く下げるのがコツです。"
      ]
    },
    {
      id: "silence",
      title: "頭・尻の無音長（間）",
      tip: "再生ボタンを押してから声が出るまでの空白時間。長すぎると採用担当者が待ちきれず閉じられやすくなります。",
      currentText: `頭 ${floorInfo.leadSilenceSec}秒 / 尻 ${floorInfo.tailSilenceSec}秒`,
      recommendedText: `${preset.lead.text}・${preset.tail.text}`,
      level: silenceLevel,
      barPct: silenceLevel === "ok" ? 90 : silenceLevel === "warn" ? 58 : 30,
      message: silenceMsg,
      fixSteps: [
        "冒頭は『クリックから0.3〜0.6秒』で第一声が来ると、テンポよくプロっぽく聴こえます。",
        "語尾の息や余韻まで切らないよう、末尾も0.5秒前後は残してフェードアウト処理をします。",
        "このあと波形を見て、頭・尻に長い無音があればDAWや録音アプリでトリミングしてください。"
      ]
    },
    {
      id: "sibilance",
      title: "歯擦音（サ行の刺さり）",
      tip: "サ・シ・ス・ツと言った瞬間の『チリッ』『キーン』という高音の刺さり。イヤホンで聴くと痛く感じやすいポイントです。",
      currentText: `${sibCount} 箇所`,
      recommendedText: "0〜1 箇所（刺さり軽微）",
      level: sibLevel,
      barPct: sibCount === 0 ? 95 : Math.max(18, 90 - sibCount * 16),
      message: sibMsg,
      fixSteps: [
        "収録時：マイクを正面からわずかに斜め横へずらす（オフアクシス）だけで刺さりが劇的に減ります。",
        "下の『歯擦音除去（ディエッサー）』をONにすると、飛び出た瞬間だけ優しく抑えられます。",
        "抑えすぎると舌足らず（サ行がフニャッとする）になるため、安全ロック(-6dB)内で微調整してください。"
      ]
    },
    {
      id: "plosive",
      title: "破裂音（パ行の吹かれ）",
      tip: "パ・ピ・プ・バ行で息がマイクに直接当たったときの『ボフッ』という低い衝撃音です。",
      currentText: `${ploCount} 箇所`,
      recommendedText: "0 箇所",
      level: ploLevel,
      barPct: ploCount === 0 ? 96 : Math.max(20, 92 - ploCount * 18),
      message: ploMsg,
      fixSteps: [
        "収録時：ポップガードをマイクから5〜10cm離して設置し、息の直撃を防ぎます。",
        "下の『破裂音除去』をONにすると、吹かれた瞬間だけ低音ノイズを自動で逃がします。",
        "常時低音を削りすぎると声の温かみが消えるため、必ず『吹かれた瞬間だけ』抑える設計になっています。"
      ]
    },
    {
      id: "mouthClick",
      title: "リップノイズ疑い（耳確認）",
      tip: "口の乾き等で鳴る『ピチャ』『クチャ』という極短音。ただしタ行・カ行の強い子音と似るため、必ず耳で聴いて確認します。",
      currentText: `${clickCount} 箇所（疑い）`,
      recommendedText: "0〜1 箇所（要耳確認）",
      level: clickLevel,
      barPct: clickCount === 0 ? 95 : Math.max(30, 88 - clickCount * 12),
      message: clickMsg,
      fixSteps: [
        "収録時：収録10分前に常温の水を飲み、青りんごや飴などで口内のネバつきを整えます。",
        "上の波形で水色ピンをクリックし、実際にリップノイズか、ただの子音かを耳で確かめてください。",
        "本当に気になるノイズだけ録音ソフトの拡大波形から無音化またはフェードで消すのが最も安全です。"
      ]
    }
  ];

  // 7項目の信号機点数から総合スコア（0〜100）を作る
  const scoreMap = { ok: 100, warn: 66, danger: 30 };
  const totalScore = Math.round(
    cards.reduce((acc, card) => acc + scoreMap[card.level], 0) / cards.length
  );

  const counts = {
    ok: cards.filter((c) => c.level === "ok").length,
    warn: cards.filter((c) => c.level === "warn").length,
    danger: cards.filter((c) => c.level === "danger").length
  };

  const allEvents = [
    ...clipEvents,
    ...acoustic.plosiveEvents,
    ...acoustic.sibilanceEvents,
    ...acoustic.clickEvents
  ].sort((a, b) => a.timeSec - b.timeSec);

  return {
    presetId: preset.id,
    durationSec: Number(durationSec.toFixed(2)),
    sampleRate,
    channelCount: channels.length,
    raw: {
      lufs,
      truePeakDb: peakInfo.truePeakDb,
      clipCount: peakInfo.clipCount,
      noiseFloorDb: floorInfo.noiseFloorDb,
      leadSilenceSec: floorInfo.leadSilenceSec,
      tailSilenceSec: floorInfo.tailSilenceSec,
      sibilanceCount: sibCount,
      plosiveCount: ploCount,
      clickCount
    },
    score: totalScore,
    counts,
    cards,
    events: allEvents,
    waveformPeaks: buildWaveformPeaks(mono, 220)
  };
}

/**
 * 波形キャンバス描画用に、長大な音声配列を指定本数（例: 220本）の最大振幅配列へ圧縮する。
 * mono: モノラル波形(Float32Array), barCount: 棒グラフの本数 → 戻り値: 0〜1の数値配列
 */
export function buildWaveformPeaks(mono, barCount = 220) {
  if (!mono || mono.length === 0) {
    return new Array(barCount).fill(0);
  }
  const peaks = new Array(barCount);
  const blockSize = Math.max(1, Math.floor(mono.length / barCount));

  for (let b = 0; b < barCount; b += 1) {
    const start = b * blockSize;
    const end = b === barCount - 1 ? mono.length : Math.min(mono.length, start + blockSize);
    let maxVal = 0;
    for (let i = start; i < end; i += 1) {
      const v = Math.abs(mono[i]);
      if (v > maxVal) maxVal = v;
    }
    peaks[b] = Number(maxVal.toFixed(4));
  }
  return peaks;
}
