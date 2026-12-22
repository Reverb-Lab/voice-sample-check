// app.js — voice-sample-check のファイル読み込み・診断表示・声質保護つき整音・Before/After/Delta再生・WAV書き出しを統括するメインモジュール

import { mixToMono, buildWaveformPeaks } from "./dsp/audio-math-bridge.js";
import { PRESETS, analyzeVoiceSample } from "./dsp/analyzer.js";
import { DEFAULT_CLEANER_PARAMS, processVoiceSample, suggestSafeParams } from "./dsp/processor.js";
import { encodeWav, decodeWav } from "./dsp/wav-codec.js";
import {
  drawWaveformCanvas,
  initElasticAndNotchSliders,
  initInfoTooltips,
  initMagneticAndTilt,
  initSpringSegmented,
  showToast
} from "./ui/interactions.js";

/** アップロードの安全上限（AI安全チェック #057 / #068 準拠） */
const MAX_FILE_BYTES = 50 * 1024 * 1024; // 50MB
const MAX_DURATION_SEC = 300;            // 5分
const ALLOWED_EXT_RE = /\.(wav|wave|mp3|m4a|aac|ogg|flac)$/i;

/** アプリ全体で共有する状態オブジェクト */
const state = {
  fileName: "",
  sampleRate: 48000,
  originalChannels: null,
  processedChannels: null,
  deltaChannels: null,
  durationSec: 0,
  presetId: "sample",
  beforeAnalysis: null,
  processResult: null,
  params: structuredClone(DEFAULT_CLEANER_PARAMS),
  listenMode: "after", // 'before' | 'after' | 'delta'
  matchLoudness: true,
  isPlaying: false,
  playOffsetSec: 0,
  playStartedAtCtx: 0,
  audioCtx: null,
  activeSource: null,
  activeGain: null,
  volume: 0.88,
  rafId: 0,
  debounceTimer: 0,
  exportBitDepth: 16
};

let presetSegmentedCtrl = null;
let listenSegmentedCtrl = null;
let miniListenSegmentedCtrl = null;

/**
 * ページ読み込み完了時に UI イベント・テーマ・URLパラメータ（?demo=1 / ?theme=dark）を初期化する。
 */
document.addEventListener("DOMContentLoaded", () => {
  initTheme();
  initInfoTooltips();
  initElasticAndNotchSliders(document);
  initMagneticAndTilt(document);
  bindSegmentedControls();
  bindFileAndDemoControls();
  bindCleanerControls();
  bindPlayerControls();
  bindDockNavigation();
  bindExportControls();

  // URLパラメータに ?demo=1 がある場合は、開いた直後にデモ音声で3秒体験を自動起動する
  const qs = new URLSearchParams(window.location.search);
  if (qs.get("demo") === "1") {
    loadDemoAudio(false);
  }
});

/**
 * ライト（IMG_5510.png Liquid Glass）とダーク（動画 UI/UX Studio Obsidian）の切り替えを初期化する。
 */
function initTheme() {
  const root = document.documentElement;
  const qs = new URLSearchParams(window.location.search);
  const qsTheme = qs.get("theme");
  let savedTheme = "light";

  try {
    const stored = window.localStorage.getItem("vsc_theme_mode");
    if (stored === "dark" || stored === "light") savedTheme = stored;
  } catch {
    // ストレージが禁止された環境でも通常動作させる
  }

  const initial = qsTheme === "dark" || qsTheme === "light" ? qsTheme : savedTheme;
  applyTheme(initial);

  const btn = document.getElementById("btn-theme-switch");
  if (btn) {
    btn.addEventListener("click", () => {
      const next = root.getAttribute("data-theme") === "dark" ? "light" : "dark";
      applyTheme(next);
      try {
        window.localStorage.setItem("vsc_theme_mode", next);
      } catch {
        // 保存不可時は無視
      }
      redrawWaveform();
      showToast(next === "dark" ? "ダークモード（Obsidian）へ切り替えました" : "ライトモード（Liquid Glass）へ切り替えました");
    });
  }
}

function applyTheme(mode) {
  const root = document.documentElement;
  root.setAttribute("data-theme", mode);
  const label = document.getElementById("theme-switch-label");
  const orb = document.getElementById("theme-switch-orb");
  if (label) label.textContent = mode === "dark" ? "Dark" : "Light";
  if (orb) orb.textContent = mode === "dark" ? "☾" : "☀";
}

/**
 * 用途プリセットタブと Before/After/Delta 聴き比べタブのバネアニメーションを結線する。
 */
function bindSegmentedControls() {
  const presetEl = document.getElementById("preset-segmented");
  presetSegmentedCtrl = initSpringSegmented(presetEl, (val) => {
    if (!PRESETS[val]) return;
    state.presetId = val;
    if (state.originalChannels) {
      runFullAnalysisAndClean("用途基準を切り替えました");
    }
  });

  const onListenSwitch = (val) => {
    if (val !== "before" && val !== "after" && val !== "delta") return;
    const wasPlaying = state.isPlaying;
    const currentPos = getCurrentPlaybackSec();
    state.listenMode = val;
    listenSegmentedCtrl?.selectByValue(val);
    miniListenSegmentedCtrl?.selectByValue(val);
    redrawWaveform();
    if (wasPlaying) {
      startPlaybackFrom(currentPos);
    }
  };

  listenSegmentedCtrl = initSpringSegmented(document.getElementById("listen-segmented"), onListenSwitch);
  miniListenSegmentedCtrl = initSpringSegmented(document.getElementById("mini-listen-segmented"), onListenSwitch);
}

/**
 * ドラッグ＆ドロップ・ファイル選択・デモ音源3秒体験ボタンを繋ぐ。
 */
function bindFileAndDemoControls() {
  const dropzone = document.getElementById("dropzone");
  const fileInput = document.getElementById("audio-file-input");
  const demoBtn = document.getElementById("btn-demo-sample");

  if (demoBtn) {
    demoBtn.addEventListener("click", () => loadDemoAudio(true));
  }

  if (dropzone && fileInput) {
    dropzone.addEventListener("click", () => fileInput.click());
    dropzone.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        fileInput.click();
      }
    });

    dropzone.addEventListener("dragover", (e) => {
      e.preventDefault();
      dropzone.classList.add("is-dragover");
    });
    dropzone.addEventListener("dragleave", () => dropzone.classList.remove("is-dragover"));
    dropzone.addEventListener("drop", (e) => {
      e.preventDefault();
      dropzone.classList.remove("is-dragover");
      const file = e.dataTransfer?.files?.[0];
      if (file) handleUploadedFile(file);
    });

    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (file) handleUploadedFile(file);
      fileInput.value = "";
    });
  }
}

/**
 * アップロードされたファイルの形式・サイズ・尺を検査し、安全にブラウザ内でデコードする。
 */
async function handleUploadedFile(file) {
  if (!ALLOWED_EXT_RE.test(file.name) && !file.type.startsWith("audio/")) {
    showToast("WAV / MP3 / M4A などの音声ファイルを選んでください");
    return;
  }
  if (file.size > MAX_FILE_BYTES) {
    showToast("ファイルサイズが 50MB を超えています（5分以内のサンプルを推奨）");
    return;
  }

  stopPlayback();
  toggleRadarScan(true, `「${file.name}」をローカル解析しています…`);

  try {
    const arrayBuffer = await file.arrayBuffer();
    const ctx = ensureAudioContext();
    const decoded = await ctx.decodeAudioData(arrayBuffer);

    if (decoded.duration > MAX_DURATION_SEC) {
      toggleRadarScan(false);
      showToast("音声が5分を超えています。ボイスサンプルは5分以内でお試しください");
      return;
    }

    const channels = [];
    for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
      channels.push(new Float32Array(decoded.getChannelData(ch)));
    }

    state.fileName = sanitizeSafeFileName(file.name);
    state.sampleRate = decoded.sampleRate;
    state.originalChannels = channels;
    state.durationSec = decoded.duration;
    state.playOffsetSec = 0;

    setTimeout(() => {
      runFullAnalysisAndClean(`「${state.fileName}」の診断が完了しました`);
      toggleRadarScan(false);
    }, 180);
  } catch {
    toggleRadarScan(false);
    showToast("音声の読み込みに失敗しました。非破損の WAV / MP3 かご確認ください");
  }
}

/**
 * 同梱の実声サンプル（./assets/demo-voice.wav）をローカル通信で読み込み、即座に診断・整音画面を開く。
 * withToast: 完了通知を出すかどうか → 戻り値: Promise<void>
 */
async function loadDemoAudio(withToast = true) {
  stopPlayback();
  if (withToast) {
    toggleRadarScan(true, "実声サンプルを読み込んで診断スキャン中…");
  }

  try {
    const res = await fetch("./assets/demo-voice.wav");
    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`);
    }
    const ab = await res.arrayBuffer();
    let sampleRate = 48000;
    let channels;
    try {
      const decodedWav = decodeWav(ab);
      sampleRate = decodedWav.sampleRate;
      channels = decodedWav.channels;
    } catch {
      const ctx = ensureAudioContext();
      const decoded = await ctx.decodeAudioData(ab.slice(0));
      sampleRate = decoded.sampleRate;
      channels = [];
      for (let ch = 0; ch < decoded.numberOfChannels; ch += 1) {
        channels.push(new Float32Array(decoded.getChannelData(ch)));
      }
    }

    state.fileName = "tachibana_narration_sample_raw.wav";
    state.sampleRate = sampleRate;
    state.originalChannels = channels;
    state.durationSec = channels[0].length / sampleRate;
    state.playOffsetSec = 0;

    runFullAnalysisAndClean(withToast ? "実声サンプルの診断＆安全おすすめ整音をセットしました" : "");
    toggleRadarScan(false);
  } catch {
    toggleRadarScan(false);
    showToast("デモ実声の読込に失敗しました。ローカルサーバ経由で開くか音声ファイルをドロップしてください");
  }
}

/**
 * 解析→安全おすすめ設定の算出→ノイズ除去パイプライン→画面反映をまとめて実行する。
 */
function runFullAnalysisAndClean(toastMsg = "") {
  if (!state.originalChannels) return;

  state.beforeAnalysis = analyzeVoiceSample(state.originalChannels, state.sampleRate, state.presetId);
  // ファイル切替の初回時は、その音声の悩みに合わせた安全パラメータを初期提示する
  state.params = suggestSafeParams(state.beforeAnalysis);
  syncInputsFromParams();

  runCleanerPipelineOnly();
  revealWorkspaceSections();
  if (toastMsg) showToast(toastMsg);
}

/**
 * スライダー操作時など、元の診断は保ったまま「3大ノイズ除去」だけを再計算しBefore/Afterを更新する。
 */
function runCleanerPipelineOnly() {
  if (!state.originalChannels) return;
  const result = processVoiceSample(state.originalChannels, state.sampleRate, state.params, state.presetId);
  state.processResult = result;
  state.processedChannels = result.processedChannels;
  state.deltaChannels = result.deltaChannels;

  renderDiagnosticSummary();
  renderMetricCards();
  renderEventPins();
  renderProtectionOrb();
  renderCleanerNumbers();
  redrawWaveform();
  updatePlayerTimeDisplay();
}

function toggleRadarScan(visible, text = "") {
  const banner = document.getElementById("radar-banner");
  const label = document.getElementById("radar-status-text");
  if (!banner) return;
  banner.classList.toggle("is-visible", visible);
  if (label && text) label.textContent = text;
}

function revealWorkspaceSections() {
  ["section-diagnosis", "section-waveform", "section-cleaner", "section-export"].forEach((id) => {
    document.getElementById(id)?.classList.remove("is-hidden");
  });
  document.getElementById("mini-player-dock")?.classList.remove("is-hidden");
  presetSegmentedCtrl?.refresh();
  listenSegmentedCtrl?.refresh();
  miniListenSegmentedCtrl?.refresh();
  initMagneticAndTilt(document);
}

/**
 * 総合スコアリングと信号機カウント・ファイル情報を描画する（textContentのみ）。
 */
function renderDiagnosticSummary() {
  const before = state.beforeAnalysis;
  const after = state.processResult?.afterAnalysis;
  if (!before) return;

  const scoreRing = document.getElementById("score-ring");
  const scoreVal = document.getElementById("score-value");
  const targetScore = after ? after.score : before.score;
  if (scoreRing) scoreRing.style.setProperty("--score-pct", String(targetScore));
  if (scoreVal) scoreVal.textContent = String(targetScore);

  const fileLabel = document.getElementById("summary-file-meta");
  if (fileLabel) {
    const chLabel = before.channelCount === 1 ? "Mono" : `${before.channelCount}ch`;
    fileLabel.textContent = `${state.fileName} ・ ${before.durationSec}秒 ・ ${(before.sampleRate / 1000).toFixed(1)}kHz / ${chLabel}`;
  }

  const scoreDiff = document.getElementById("summary-score-diff");
  if (scoreDiff) {
    scoreDiff.textContent = after && after.score !== before.score
      ? `整音前 ${before.score}点 → 整音後 ${after.score}点`
      : `現在の判定スコア ${before.score}点（${PRESETS[state.presetId].label}）`;
  }

  const active = after || before;
  setText("count-ok", `緑 ${active.counts.ok}`);
  setText("count-warn", `黄 ${active.counts.warn}`);
  setText("count-danger", `赤 ${active.counts.danger}`);
}

/**
 * 7項目の「推奨数値 vs 現状数値」比較カードを生成する（DOM API のみで構築）。
 * デフォルト画面をスッキリ保つため、詳細診断コメントと直し方3ステップは「ⓘ」ガラス説明カード内へ収める。
 */
function renderMetricCards() {
  const grid = document.getElementById("metrics-grid");
  const before = state.beforeAnalysis;
  const after = state.processResult?.afterAnalysis;
  if (!grid || !before) return;

  grid.replaceChildren();
  const badgeTextMap = { ok: "緑・合格", warn: "黄・要調整", danger: "赤・危険" };

  before.cards.forEach((card, idx) => {
    const afterCard = after?.cards?.[idx];
    const displayCard = afterCard || card;

    const el = document.createElement("article");
    el.className = "metric-card tilt-card";
    el.dataset.level = displayCard.level;

    // 上部：項目名 ＋ ⓘガラス解説カードボタン ＋ 信号機バッジ
    const top = document.createElement("div");
    top.className = "metric-top";

    const nameRow = document.createElement("div");
    nameRow.className = "metric-name-row";

    const h3 = document.createElement("h3");
    h3.className = "metric-name";
    h3.textContent = card.title;

    const tipBtn = document.createElement("button");
    tipBtn.type = "button";
    tipBtn.className = "info-tip-btn";
    tipBtn.dataset.tipTag = badgeTextMap[displayCard.level] || "診断解説";
    tipBtn.dataset.tipTitle = card.title;
    tipBtn.dataset.tipBody = `${displayCard.message}（${card.tip}）`;
    tipBtn.dataset.tipPoints = card.fixSteps.join("|");
    tipBtn.setAttribute("aria-label", `${card.title}の解説と直し方`);
    tipBtn.textContent = "ⓘ";

    nameRow.append(h3, tipBtn);

    const badge = document.createElement("span");
    badge.className = `signal-chip signal-chip--${displayCard.level}`;
    badge.textContent = badgeTextMap[displayCard.level] || "確認";

    top.append(nameRow, badge);

    // 中部：現在値（整音前後） vs 推奨数値の横並び比較ボックス
    const compareBox = document.createElement("div");
    compareBox.className = "metric-compare-box";

    const colCurr = document.createElement("div");
    const lblCurr = document.createElement("span");
    lblCurr.className = "metric-col-label";
    lblCurr.textContent = afterCard && afterCard.currentText !== card.currentText ? "整音後（元値）" : "現在の数値";
    const valCurr = document.createElement("span");
    valCurr.className = "metric-col-value";
    valCurr.textContent = afterCard && afterCard.currentText !== card.currentText
      ? `${afterCard.currentText}（元: ${card.currentText}）`
      : card.currentText;
    colCurr.append(lblCurr, valCurr);

    const colRec = document.createElement("div");
    const lblRec = document.createElement("span");
    lblRec.className = "metric-col-label";
    lblRec.textContent = "推奨レンジ";
    const valRec = document.createElement("span");
    valRec.className = "metric-col-value is-after";
    valRec.textContent = card.recommendedText;
    colRec.append(lblRec, valRec);

    compareBox.append(colCurr, colRec);

    // ゲージバー
    const track = document.createElement("div");
    track.className = "metric-bar-track";
    const fill = document.createElement("div");
    fill.className = "metric-bar-fill";
    fill.dataset.level = displayCard.level;
    fill.style.width = `${displayCard.barPct}%`;
    track.appendChild(fill);

    el.append(top, compareBox, track);
    grid.appendChild(el);
  });
}

/**
 * 波形上に検出されたトラブル秒数のジャンプボタンを並べる。クリックすると0.35秒前から即再生する。
 */
function renderEventPins() {
  const list = document.getElementById("event-pins-list");
  const events = state.beforeAnalysis?.events || [];
  if (!list) return;
  list.replaceChildren();

  if (events.length === 0) {
    const empty = document.createElement("span");
    empty.className = "section-desc";
    empty.textContent = "歯擦音・破裂音・リップノイズ疑い・音割れのピンは検出されませんでした。";
    list.appendChild(empty);
    return;
  }

  const dotClassMap = {
    sibilance: "pin-dot--sibilance",
    plosive: "pin-dot--plosive",
    click: "pin-dot--click",
    clip: "pin-dot--clip"
  };

  events.forEach((ev) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "pin-jump-btn";

    const dot = document.createElement("span");
    dot.className = `pin-dot ${dotClassMap[ev.type] || ""}`;

    const label = document.createElement("span");
    label.textContent = `${ev.timeSec.toFixed(2)}s ${ev.label}`;

    btn.append(dot, label);
    btn.addEventListener("click", () => {
      const jumpTo = Math.max(0, ev.timeSec - 0.35);
      startPlaybackFrom(jumpTo);
      showToast(`${ev.timeSec.toFixed(2)}秒の「${ev.label}」付近を再生中`);
    });
    list.appendChild(btn);
  });
}

/**
 * Breath Orb（呼吸する声質保護メーター）の状態と警告レベルを更新する。
 */
function renderProtectionOrb() {
  const prot = state.processResult?.voiceProtection;
  if (!prot) return;

  const orb = document.getElementById("breath-orb-visual");
  if (orb) orb.dataset.level = prot.status;
  setText("breath-orb-pct", `${prot.protectionPct}%`);
  setText("breath-orb-badge", prot.label);
  setText("breath-orb-air", `高域 ${prot.airRatioPct}% / 一致 ${prot.coreCorrelation}%`);

  const breathTip = document.getElementById("btn-breath-tip");
  if (breathTip) {
    breathTip.dataset.tipBody = prot.message;
  }

  const badge = document.getElementById("breath-orb-badge");
  if (badge) {
    badge.className = `signal-chip signal-chip--${prot.status}`;
  }
}

/**
 * 整音スタジオの入力スライダーと数値表示を同期させる。
 */
function bindCleanerControls() {
  const bindSlider = (id, path, unit, onExtra) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("input", () => {
      const val = Number(el.value);
      const [group, key] = path.split(".");
      state.params[group][key] = val;
      setText(`${id}-val`, `${val}${unit}`);
      if (onExtra) onExtra(val);
      scheduleCleanRecalc();
    });
  };

  const bindToggle = (id, path, onExtra) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.addEventListener("change", () => {
      const [group, key] = path.split(".");
      state.params[group][key] = el.checked;
      if (onExtra) onExtra(el.checked);
      scheduleCleanRecalc();
    });
  };

  bindToggle("chk-deesser", "deEsser.enabled");
  bindSlider("rng-deesser-freq", "deEsser.freqHz", " Hz");
  bindSlider("rng-deesser-thresh", "deEsser.thresholdDb", " dB");
  bindSlider("rng-deesser-red", "deEsser.maxReductionDb", " dB");

  bindToggle("chk-deesser-unlock", "deEsser.unlockLimit", (unlocked) => {
    const rng = document.getElementById("rng-deesser-red");
    if (!rng) return;
    rng.max = unlocked ? "10" : "6";
    if (!unlocked && Number(rng.value) > 6) {
      rng.value = "6";
      state.params.deEsser.maxReductionDb = 6;
      setText("rng-deesser-red-val", "6 dB");
    }
    showToast(unlocked ? "歯擦音の上限ロックを解除（-10dBまで可・声潰れ注意）" : "安全上限ロック(-6dB)に戻しました");
  });

  bindToggle("chk-plosive", "plosiveGuard.enabled");
  bindSlider("rng-plosive-cutoff", "plosiveGuard.cutoffHz", " Hz");
  bindSlider("rng-plosive-sens", "plosiveGuard.sensitivity", " %");
  bindSlider("rng-plosive-strength", "plosiveGuard.strength", " %");

  bindToggle("chk-hiss", "hissReduction.enabled");
  bindSlider("rng-hiss-red", "hissReduction.reductionDb", " dB");
  bindSlider("rng-hiss-smooth", "hissReduction.smoothnessMs", " ms");

  bindToggle("chk-hiss-unlock", "hissReduction.unlockLimit", (unlocked) => {
    const rng = document.getElementById("rng-hiss-red");
    if (!rng) return;
    rng.max = unlocked ? "14" : "8";
    if (!unlocked && Number(rng.value) > 8) {
      rng.value = "8";
      state.params.hissReduction.reductionDb = 8;
      setText("rng-hiss-red-val", "8 dB");
    }
    showToast(unlocked ? "ヒス除去の上限ロックを解除（-14dBまで可・こもり注意）" : "安全上限ロック(-8dB)に戻しました");
  });

  bindToggle("chk-autolevel", "autoLevel.enabled");
  bindToggle("chk-match-loudness", null);

  const matchEl = document.getElementById("chk-match-loudness");
  if (matchEl) {
    matchEl.addEventListener("change", () => {
      state.matchLoudness = matchEl.checked;
      if (state.isPlaying) {
        startPlaybackFrom(getCurrentPlaybackSec());
      }
    });
  }

  document.getElementById("btn-suggest-safe")?.addEventListener("click", () => {
    if (!state.beforeAnalysis) return;
    state.params = suggestSafeParams(state.beforeAnalysis);
    syncInputsFromParams();
    runCleanerPipelineOnly();
    showToast("今の診断結果に合わせた安全おすすめ値へ調整しました");
  });

  document.getElementById("btn-reset-params")?.addEventListener("click", () => {
    state.params = structuredClone(DEFAULT_CLEANER_PARAMS);
    syncInputsFromParams();
    runCleanerPipelineOnly();
    showToast("整音設定を初期安全値に戻しました");
  });
}

function syncInputsFromParams() {
  const p = state.params;
  setCheck("chk-deesser", p.deEsser.enabled);
  setCheck("chk-deesser-unlock", p.deEsser.unlockLimit);
  setRange("rng-deesser-freq", p.deEsser.freqHz, " Hz");
  setRange("rng-deesser-thresh", p.deEsser.thresholdDb, " dB");
  const deRange = document.getElementById("rng-deesser-red");
  if (deRange) deRange.max = p.deEsser.unlockLimit ? "10" : "6";
  setRange("rng-deesser-red", p.deEsser.maxReductionDb, " dB");

  setCheck("chk-plosive", p.plosiveGuard.enabled);
  setRange("rng-plosive-cutoff", p.plosiveGuard.cutoffHz, " Hz");
  setRange("rng-plosive-sens", p.plosiveGuard.sensitivity, " %");
  setRange("rng-plosive-strength", p.plosiveGuard.strength, " %");

  setCheck("chk-hiss", p.hissReduction.enabled);
  setCheck("chk-hiss-unlock", p.hissReduction.unlockLimit);
  const hissRange = document.getElementById("rng-hiss-red");
  if (hissRange) hissRange.max = p.hissReduction.unlockLimit ? "14" : "8";
  setRange("rng-hiss-red", p.hissReduction.reductionDb, " dB");
  setRange("rng-hiss-smooth", p.hissReduction.smoothnessMs, " ms");

  setCheck("chk-autolevel", p.autoLevel.enabled);
}

function scheduleCleanRecalc() {
  clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => {
    const wasPlaying = state.isPlaying;
    const pos = getCurrentPlaybackSec();
    runCleanerPipelineOnly();
    if (wasPlaying) {
      startPlaybackFrom(pos);
    }
  }, 90);
}

function renderCleanerNumbers() {
  const before = state.beforeAnalysis?.raw;
  const after = state.processResult?.afterSummary;
  if (!before || !after) return;

  setText(
    "cleaner-after-summary",
    `ノイズ ${before.noiseFloorDb} → ${after.noiseFloorDb} dBFS ・ 音量 ${before.lufs} → ${after.lufs} LUFS ・ 歯擦音 ${before.sibilanceCount} → ${after.sibilanceCount} ・ 破裂音 ${before.plosiveCount} → ${after.plosiveCount}`
  );
}

/**
 * 波形クリック・再生停止・音量（Bulge Volume）・Mini Player の動きを結線する。
 */
function bindPlayerControls() {
  document.getElementById("btn-play-toggle")?.addEventListener("click", () => {
    if (!state.originalChannels) return;
    if (state.isPlaying) {
      pausePlayback();
    } else {
      const startAt = state.playOffsetSec >= state.durationSec - 0.05 ? 0 : state.playOffsetSec;
      startPlaybackFrom(startAt);
    }
  });

  const canvas = document.getElementById("waveform-canvas");
  if (canvas) {
    canvas.addEventListener("click", (e) => {
      if (!state.durationSec) return;
      const rect = canvas.getBoundingClientRect();
      const ratio = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
      const sec = ratio * state.durationSec;
      startPlaybackFrom(sec);
    });
  }

  const volWrap = document.getElementById("bulge-volume");
  const volInput = document.getElementById("rng-volume");
  if (volInput && volWrap) {
    volInput.addEventListener("pointerdown", () => volWrap.classList.add("is-active"));
    volInput.addEventListener("pointerup", () => volWrap.classList.remove("is-active"));
    volInput.addEventListener("pointerleave", () => volWrap.classList.remove("is-active"));
    volInput.addEventListener("input", () => {
      state.volume = Number(volInput.value) / 100;
      if (state.activeGain && state.audioCtx) {
        state.activeGain.gain.setValueAtTime(getEffectiveGain(), state.audioCtx.currentTime);
      }
    });
  }

  window.addEventListener("resize", () => redrawWaveform());
}

function getActivePlaybackChannels() {
  if (state.listenMode === "before") return state.originalChannels;
  if (state.listenMode === "delta") return state.deltaChannels || state.originalChannels;
  return state.processedChannels || state.originalChannels;
}

function getEffectiveGain() {
  if (state.listenMode === "delta") {
    // 削った微細ノイズが聴き取りやすいよう、Delta時は最大4倍で自然に聞き取れるようにしつつクリップはしない
    return Math.min(3.5, state.volume * 2.2);
  }
  if (state.listenMode === "after" && state.matchLoudness && state.processResult) {
    return state.volume * state.processResult.loudnessMatchGain;
  }
  return state.volume;
}

function startPlaybackFrom(offsetSec) {
  const channels = getActivePlaybackChannels();
  if (!channels || channels.length === 0) return;

  stopSourceOnly();
  const ctx = ensureAudioContext();
  if (ctx.state === "suspended") {
    ctx.resume().catch(() => {});
  }

  const buf = ctx.createBuffer(channels.length, channels[0].length, state.sampleRate);
  channels.forEach((arr, chIdx) => {
    buf.copyToChannel(arr, chIdx);
  });

  const src = ctx.createBufferSource();
  src.buffer = buf;
  const gainNode = ctx.createGain();
  gainNode.gain.value = getEffectiveGain();

  src.connect(gainNode);
  gainNode.connect(ctx.destination);

  const safeOffset = Math.max(0, Math.min(state.durationSec - 0.01, offsetSec));
  src.start(0, safeOffset);

  state.activeSource = src;
  state.activeGain = gainNode;
  state.playOffsetSec = safeOffset;
  state.playStartedAtCtx = ctx.currentTime;
  state.isPlaying = true;

  updatePlayButtonUI(true);
  src.onended = () => {
    if (state.activeSource === src) {
      state.isPlaying = false;
      state.playOffsetSec = 0;
      updatePlayButtonUI(false);
      redrawWaveform();
      updatePlayerTimeDisplay();
    }
  };

  cancelAnimationFrame(state.rafId);
  const tick = () => {
    if (!state.isPlaying) return;
    const nowSec = getCurrentPlaybackSec();
    if (nowSec >= state.durationSec) {
      state.isPlaying = false;
      state.playOffsetSec = 0;
      updatePlayButtonUI(false);
      redrawWaveform();
      updatePlayerTimeDisplay();
      return;
    }
    redrawWaveform();
    updatePlayerTimeDisplay();
    state.rafId = requestAnimationFrame(tick);
  };
  state.rafId = requestAnimationFrame(tick);
}

function pausePlayback() {
  state.playOffsetSec = getCurrentPlaybackSec();
  stopSourceOnly();
  state.isPlaying = false;
  updatePlayButtonUI(false);
  redrawWaveform();
  updatePlayerTimeDisplay();
}

function stopPlayback() {
  stopSourceOnly();
  state.isPlaying = false;
  state.playOffsetSec = 0;
  updatePlayButtonUI(false);
}

function stopSourceOnly() {
  cancelAnimationFrame(state.rafId);
  if (state.activeSource) {
    try {
      state.activeSource.onended = null;
      state.activeSource.stop();
    } catch {
      // すでに終了済みなら無視
    }
    state.activeSource = null;
  }
}

function getCurrentPlaybackSec() {
  if (!state.isPlaying || !state.audioCtx) return state.playOffsetSec;
  return Math.min(state.durationSec, state.playOffsetSec + (state.audioCtx.currentTime - state.playStartedAtCtx));
}

function updatePlayButtonUI(playing) {
  const btn = document.getElementById("btn-play-toggle");
  const bars = document.getElementById("wave-bars");
  if (btn) btn.textContent = playing ? "❚❚" : "▶";
  if (bars) bars.classList.toggle("is-playing", playing);
}

function updatePlayerTimeDisplay() {
  const curr = getCurrentPlaybackSec();
  setText("player-time", `${formatSec(curr)} / ${formatSec(state.durationSec)}`);
}

function formatSec(s) {
  const m = Math.floor(s / 60);
  const rem = (s % 60).toFixed(1).padStart(4, "0");
  return `${m}:${rem}`;
}

function redrawWaveform() {
  const canvas = document.getElementById("waveform-canvas");
  if (!canvas || !state.beforeAnalysis) return;
  const activeChannels = getActivePlaybackChannels();
  const peaks = activeChannels
    ? buildWaveformPeaks(mixToMono(activeChannels), 220)
    : state.beforeAnalysis.waveformPeaks;
  const ratio = state.durationSec > 0 ? getCurrentPlaybackSec() / state.durationSec : 0;
  drawWaveformCanvas(canvas, peaks, state.beforeAnalysis.events, ratio, state.durationSec, state.listenMode);
}

/**
 * 左ドックのアイコンで各セクションへ滑らかにスクロールする。
 */
function bindDockNavigation() {
  const buttons = document.querySelectorAll(".dock-btn[data-target]");
  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      buttons.forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      const target = document.getElementById(btn.dataset.target);
      if (target && !target.classList.contains("is-hidden")) {
        target.scrollIntoView({ behavior: "smooth", block: "start" });
      } else {
        document.getElementById("section-upload")?.scrollIntoView({ behavior: "smooth", block: "start" });
        showToast("まず『サンプルで試す』か音声ドロップをお試しください");
      }
    });
  });
}

/**
 * 整音済み音声を 16bit / 24bit WAV ファイルとしてブラウザ内で生成し、ダウンロードさせる。
 */
function bindExportControls() {
  const bitSeg = document.getElementById("bitdepth-segmented");
  initSpringSegmented(bitSeg, (val) => {
    state.exportBitDepth = val === "24" ? 24 : 16;
  });

  document.getElementById("btn-download-wav")?.addEventListener("click", () => {
    const outChannels = state.processedChannels || state.originalChannels;
    if (!outChannels) return;

    const wavBuffer = encodeWav(outChannels, state.sampleRate, state.exportBitDepth);
    const blob = new Blob([wavBuffer], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);

    const baseName = (state.fileName || "voice_sample").replace(/\.[^.]+$/, "");
    const dlName = `${baseName}_cleaned_${state.exportBitDepth}bit.wav`;

    const a = document.createElement("a");
    a.href = url;
    a.download = dlName;
    document.body.appendChild(a);
    a.click();
    a.remove();

    setTimeout(() => URL.revokeObjectURL(url), 3000);
    showToast(`「${dlName}」を書き出しました。録音データや音声は外部送信されないので安心して使えます。`);
  });
}

function ensureAudioContext() {
  if (!state.audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    state.audioCtx = new Ctx();
  }
  return state.audioCtx;
}

function sanitizeSafeFileName(name) {
  return String(name || "sample.wav").replace(/[\u0000-\u001f<>:"/\\|?*]/g, "_").slice(0, 90);
}

function setText(id, text) {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setCheck(id, val) {
  const el = document.getElementById(id);
  if (el) el.checked = Boolean(val);
}

function setRange(id, val, unit) {
  const el = document.getElementById(id);
  if (el) el.value = String(val);
  setText(`${id}-val`, `${val}${unit}`);
}
