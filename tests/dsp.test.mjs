// dsp.test.mjs — voice-sample-check の音声解析・声質保護つきノイズ除去・WAV変換を自動検証するテストスイート

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

import {
  ampToDb,
  applyBiquad,
  createBiquadCoeffs,
  measureLufs,
  measureNoiseFloorAndSilence,
  measureTruePeak
} from "../js/dsp/audio-math.js";
import { analyzeVoiceSample } from "../js/dsp/analyzer.js";
import {
  DEFAULT_CLEANER_PARAMS,
  applyDualBandHissReduction,
  applyDynamicDeEsser,
  applyDynamicPlosiveGuard,
  processVoiceSample,
  suggestSafeParams
} from "../js/dsp/processor.js";
import { decodeWav, encodeWav, generateDemoSample } from "../js/dsp/wav-codec.js";

test("LUFS測定が1kHz基準波に対して期待値どおりに計測できる", () => {
  const sr = 48000;
  const len = sr * 2;
  const sig = new Float32Array(len);
  // 振幅 0.25 (-12.04dBFS) の 1kHz 正弦波は RMS が -15.05dBFS 付近になる
  for (let i = 0; i < len; i += 1) {
    sig[i] = 0.25 * Math.sin((2 * Math.PI * 1000 * i) / sr);
  }
  const lufs = measureLufs([sig], sr);
  assert.ok(lufs > -17.5 && lufs < -12.5, `期待外のLUFS値: ${lufs}`);
});

test("True Peak とクリップサンプル・時刻を正しく検出する", () => {
  const sr = 48000;
  const sig = new Float32Array(sr);
  sig[24000] = 0.995;
  sig[24001] = 0.998;
  const info = measureTruePeak([sig], sr);
  assert.equal(info.clipCount, 2);
  assert.ok(info.truePeakDb > -0.2);
  assert.equal(info.clipTimes.length, 1);
  assert.ok(Math.abs(info.clipTimes[0] - 0.5) < 0.02);
});

test("冒頭無音・末尾無音・背景ノイズフロアを正確に測定する", () => {
  const sr = 48000;
  const len = sr * 3;
  const mono = new Float32Array(len);

  // 全体に約 -55dBFS の定常ノイズを敷く
  for (let i = 0; i < len; i += 1) {
    mono[i] = ((i % 2 === 0 ? 1 : -1) * 0.0018);
  }
  // 1.0秒〜2.2秒に大きめの声(振幅0.25)を配置 → 頭無音 約1.0秒 / 尻無音 約0.8秒
  for (let i = Math.round(sr * 1.0); i < Math.round(sr * 2.2); i += 1) {
    mono[i] += 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
  }

  const res = measureNoiseFloorAndSilence(mono, sr);
  assert.ok(Math.abs(res.leadSilenceSec - 1.0) <= 0.1, `頭無音誤差: ${res.leadSilenceSec}`);
  assert.ok(Math.abs(res.tailSilenceSec - 0.8) <= 0.1, `尻無音誤差: ${res.tailSilenceSec}`);
  assert.ok(res.noiseFloorDb > -59 && res.noiseFloorDb < -51, `ノイズフロア誤差: ${res.noiseFloorDb}`);
});

test("ダイナミック・ディエッサーが6.8kHz歯擦音を減衰しつつ中域の声の芯を守る", () => {
  const sr = 48000;
  const len = sr * 2;
  const input = new Float32Array(len);

  // 0.2〜0.8秒は通常の220Hz母音、1.2〜1.4秒に6.8kHzの強い歯擦音を入れる
  for (let i = Math.round(sr * 0.2); i < Math.round(sr * 0.8); i += 1) {
    input[i] = 0.25 * Math.sin((2 * Math.PI * 220 * i) / sr);
  }
  for (let i = Math.round(sr * 1.2); i < Math.round(sr * 1.4); i += 1) {
    input[i] = 0.22 * Math.sin((2 * Math.PI * 6800 * i) / sr);
  }

  const out = applyDynamicDeEsser(input, sr, {
    enabled: true,
    freqHz: 6800,
    thresholdDb: -26,
    maxReductionDb: 5.5,
    unlockLimit: false
  });

  // 平常母音区間(0.3〜0.7秒)の誤差が極小であること
  let vowelDiffSq = 0;
  let vowelOrigSq = 0;
  for (let i = Math.round(sr * 0.3); i < Math.round(sr * 0.7); i += 1) {
    const d = input[i] - out[i];
    vowelDiffSq += d * d;
    vowelOrigSq += input[i] * input[i];
  }
  assert.ok(vowelDiffSq / vowelOrigSq < 0.002, "歯擦音のない母音まで削れてしまっている");

  // 歯擦音区間(1.25〜1.38秒)が明確に減衰していること
  let sibOrigSq = 0;
  let sibOutSq = 0;
  for (let i = Math.round(sr * 1.25); i < Math.round(sr * 1.38); i += 1) {
    sibOrigSq += input[i] * input[i];
    sibOutSq += out[i] * out[i];
  }
  const reductionDb = ampToDb(Math.sqrt(sibOrigSq)) - ampToDb(Math.sqrt(sibOutSq));
  assert.ok(reductionDb >= 3.0, `歯擦音の減衰不足: ${reductionDb.toFixed(2)} dB`);
});

test("破裂音ガードが吹かれ瞬間だけ低音を逃がし平常時は無傷に保つ", () => {
  const sr = 48000;
  const len = sr * 2;
  const input = new Float32Array(len);

  // 0.3〜0.7秒は180Hzの自然な声、1.2〜1.3秒に65Hzの強い吹かれを入れる
  for (let i = Math.round(sr * 0.3); i < Math.round(sr * 0.7); i += 1) {
    input[i] = 0.16 * Math.sin((2 * Math.PI * 180 * i) / sr);
  }
  for (let i = Math.round(sr * 1.2); i < Math.round(sr * 1.29); i += 1) {
    input[i] = 0.48 * Math.sin((2 * Math.PI * 65 * i) / sr);
  }

  const out = applyDynamicPlosiveGuard(input, sr, {
    enabled: true,
    cutoffHz: 120,
    sensitivity: 75,
    strength: 90
  });

  // 吹かれ区間(1.22〜1.28秒)が大きく抑えられていること
  let ploOrigSq = 0;
  let ploOutSq = 0;
  for (let i = Math.round(sr * 1.22); i < Math.round(sr * 1.28); i += 1) {
    ploOrigSq += input[i] * input[i];
    ploOutSq += out[i] * out[i];
  }
  const redDb = ampToDb(Math.sqrt(ploOrigSq)) - ampToDb(Math.sqrt(ploOutSq));
  assert.ok(redDb >= 4.0, `破裂音の減衰不足: ${redDb.toFixed(2)} dB`);
});

test("デュアルバンド・ヒス除去が3.5kHz未満の声の芯をほぼ100%保ちつつ高域ノイズを下げる", () => {
  const demo = generateDemoSample(48000);
  const orig = demo.channels[0];
  const out = applyDualBandHissReduction(orig, demo.sampleRate, {
    enabled: true,
    reductionDb: 6.5,
    smoothnessMs: 45,
    unlockLimit: false
  });

  // 300Hz〜3.0kHz 帯域の声のエネルギー保持チェック
  const bp = createBiquadCoeffs("bandpass", demo.sampleRate, 1100, 0.8);
  const origCore = applyBiquad(orig, bp);
  const outCore = applyBiquad(out, bp);

  let origSq = 0;
  let outSq = 0;
  for (let i = 0; i < origCore.length; i += 1) {
    origSq += origCore[i] * origCore[i];
    outSq += outCore[i] * outCore[i];
  }
  const ratio = Math.sqrt(outSq / origSq);
  assert.ok(ratio >= 0.96, `声の芯が削れすぎている: ${(ratio * 100).toFixed(2)}%`);

  // 無音区間のヒスノイズが減っていること
  const origFloor = measureNoiseFloorAndSilence(orig, demo.sampleRate).noiseFloorDb;
  const outFloor = measureNoiseFloorAndSilence(out, demo.sampleRate).noiseFloorDb;
  assert.ok(outFloor < origFloor - 1.5, `ノイズ低下不足: ${origFloor} -> ${outFloor}`);
});

test("デモ音源の診断・安全整音・Delta厳密一致・声質保護95%以上がすべて成立する", () => {
  const demo = generateDemoSample(48000);
  const before = analyzeVoiceSample(demo.channels, demo.sampleRate, "sample");

  // デモ音源に仕込んだ問題（歯擦音・破裂音・無音長・ノイズ）が拾われていること
  assert.ok(before.raw.sibilanceCount >= 1, "デモ歯擦音が未検出");
  assert.ok(before.raw.plosiveCount >= 1, "デモ破裂音が未検出");
  assert.ok(before.raw.leadSilenceSec >= 0.9, "デモ冒頭無音が短い");

  const params = suggestSafeParams(before);
  params.autoLevel.enabled = false; // 厳密なDelta一致テストのためOFF

  const result = processVoiceSample(demo.channels, demo.sampleRate, params, "sample");
  assert.equal(result.voiceProtection.status, "ok");
  assert.ok(result.voiceProtection.protectionPct >= 95, `保護率不足: ${result.voiceProtection.protectionPct}`);

  // 整音後 + Delta == 元音声 が一致すること
  let maxErr = 0;
  const orig = demo.channels[0];
  const proc = result.processedChannels[0];
  const delta = result.deltaChannels[0];
  for (let i = 0; i < orig.length; i += 1) {
    const err = Math.abs(orig[i] - (proc[i] + delta[i]));
    if (err > maxErr) maxErr = err;
  }
  assert.ok(maxErr < 1e-5, `Delta一致誤差過大: ${maxErr}`);
  assert.ok(result.afterSummary.noiseFloorDb <= before.raw.noiseFloorDb);
});

test("16bit と 24bit WAV のエンコード／デコード往復が正確である", () => {
  const sr = 48000;
  const ch = new Float32Array(2400);
  for (let i = 0; i < ch.length; i += 1) {
    ch[i] = 0.5 * Math.sin((2 * Math.PI * 440 * i) / sr);
  }

  for (const bitDepth of [16, 24]) {
    const buf = encodeWav([ch], sr, bitDepth);
    const decoded = decodeWav(buf);
    assert.equal(decoded.sampleRate, sr);
    assert.equal(decoded.bitDepth, bitDepth);
    assert.equal(decoded.channels.length, 1);
    assert.equal(decoded.channels[0].length, ch.length);

    let maxDiff = 0;
    for (let i = 0; i < ch.length; i += 1) {
      const diff = Math.abs(ch[i] - decoded.channels[0][i]);
      if (diff > maxDiff) maxDiff = diff;
    }
    const tol = bitDepth === 24 ? 1e-5 : 1e-4;
    assert.ok(maxDiff < tol, `${bitDepth}bit WAV誤差過大: ${maxDiff}`);
  }
});

test("同梱の実声サンプル WAV が有効であり、診断スコア向上と声質保護95%以上を満たす", () => {
  const wavPath = path.resolve("assets/demo-voice.wav");
  assert.ok(fs.existsSync(wavPath), "assets/demo-voice.wav が見つかりません");

  const buf = fs.readFileSync(wavPath);
  const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  const { channels, sampleRate, bitDepth } = decodeWav(ab);
  assert.equal(sampleRate, 48000);
  assert.equal(bitDepth, 16);
  assert.ok(channels[0].length > 48000 * 4, "実声サンプル尺が短すぎます");

  const before = analyzeVoiceSample(channels, sampleRate, "sample");
  const params = suggestSafeParams(before);
  const res = processVoiceSample(channels, sampleRate, params, "sample");
  assert.ok(res.afterAnalysis.score > before.score, `スコア改善なし: ${before.score} -> ${res.afterAnalysis.score}`);
  assert.equal(res.voiceProtection.status, "ok");
  assert.ok(res.voiceProtection.protectionPct >= 95);
});

test("HTMLのCSPが最小ホワイトリスト構成で統一表記を満たし、innerHTML/eval等の禁止構文を含まない", () => {
  const html = fs.readFileSync(path.resolve("index.html"), "utf8");
  const css = fs.readFileSync(path.resolve("css/interactions.css"), "utf8");
  const appJs = fs.readFileSync(path.resolve("js/app.js"), "utf8");
  const readme = fs.readFileSync(path.resolve("README.md"), "utf8");
  const unifiedNotice = "録音データや音声は外部送信されないので安心して使えます。";

  assert.ok(html.includes("ぼいカルテ"), "日本語タイトル ぼいカルテ がありません");
  assert.ok(html.includes("connect-src 'self'"), "CSP connect-src 'self' がありません");

  // CSP の許可ドメインをホワイトリストで厳密検証する（訪問者数計測用の Cloudflare Web Analytics のみ許可）
  const cspMatch = html.match(/http-equiv="Content-Security-Policy"\s+content="([^"]+)"/);
  assert.ok(cspMatch, "Content-Security-Policy の meta タグが見つかりません");
  const directives = new Map(
    cspMatch[1]
      .split(";")
      .map((part) => part.trim())
      .filter(Boolean)
      .map((part) => {
        const [name, ...values] = part.split(/\s+/);
        return [name, values];
      })
  );
  assert.deepEqual(directives.get("default-src"), ["'self'"], "default-src が 'self' のみになっていません");
  assert.deepEqual(
    directives.get("script-src"),
    ["'self'", "https://static.cloudflareinsights.com"],
    "script-src に許可外ドメインが含まれています"
  );
  assert.deepEqual(
    directives.get("connect-src"),
    ["'self'", "https://cloudflareinsights.com"],
    "connect-src に許可外ドメインが含まれています"
  );
  assert.deepEqual(directives.get("object-src"), ["'none'"], "object-src が 'none' になっていません");
  assert.deepEqual(directives.get("base-uri"), ["'self'"], "base-uri が 'self' になっていません");
  assert.deepEqual(directives.get("form-action"), ["'none'"], "form-action が 'none' になっていません");

  // 統一表記と360px幅対応クラスの存在を確認し、旧表記の混在を防ぐ
  assert.ok(html.includes(unifiedNotice), "index.html に統一プライバシー表記がありません");
  assert.ok(appJs.includes(unifiedNotice), "js/app.js に統一プライバシー表記がありません");
  assert.ok(readme.includes(unifiedNotice), "README.md に統一プライバシー表記がありません");
  assert.equal(html.includes("外部送信ゼロ"), false, "index.html に旧表記『外部送信ゼロ』が残っています");
  assert.equal(appJs.includes("外部送信ゼロ"), false, "js/app.js に旧表記『外部送信ゼロ』が残っています");
  assert.ok(css.includes(".privacy-pill-text"), "CSS に .privacy-pill-text の折り返し調整がありません");

  assert.ok(!html.includes("innerHTML") && !appJs.includes("innerHTML"), "innerHTML禁止違反");
  assert.ok(!appJs.includes("eval("), "eval禁止違反");
});
