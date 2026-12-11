// interactions.js — Spring Segmented・Elastic Slider・Notch・Tilt Card・Magnetic・波形描画・ⓘツールチップ等のUI動きを担当するモジュール

/**
 * Spring Segmented（バネで滑る切替タブ）を初期化し、選択時に白いガラスピルを滑らかに移動させる。
 * container: .spring-segmented要素, onChange: 値変更時コールバック(value) → 戻り値: 再配置用関数
 */
export function initSpringSegmented(container, onChange) {
  if (!container) return () => {};
  const thumb = container.querySelector(".spring-segmented-thumb");
  const buttons = Array.from(container.querySelectorAll("button[data-value]"));

  const positionThumb = (activeBtn) => {
    if (!thumb || !activeBtn) return;
    const left = activeBtn.offsetLeft;
    const width = activeBtn.offsetWidth;
    thumb.style.width = `${width}px`;
    thumb.style.transform = `translateX(${left - 4}px)`;
  };

  const selectButton = (btn, emit = false) => {
    buttons.forEach((b) => {
      const active = b === btn;
      b.classList.toggle("is-selected", active);
      b.setAttribute("aria-pressed", active ? "true" : "false");
    });
    positionThumb(btn);
    if (emit && onChange) {
      onChange(btn.dataset.value);
    }
  };

  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      if (btn.disabled) return;
      selectButton(btn, true);
    });
  });

  // 初期位置や画面リサイズ時にもピルの幅を正しく合わせ直す
  const refresh = () => {
    const current = buttons.find((b) => b.classList.contains("is-selected")) || buttons[0];
    if (current) positionThumb(current);
  };

  requestAnimationFrame(refresh);
  window.addEventListener("resize", refresh);
  return { refresh, selectByValue: (val) => {
    const match = buttons.find((b) => b.dataset.value === val);
    if (match) selectButton(match, false);
  } };
}

/**
 * Elastic Slider（端でわずかに伸びる弾性スライダー）と Notch Slider（目盛り吸い付き）の動きを取り付ける。
 * root: 親コンテナ要素
 */
export function initElasticAndNotchSliders(root = document) {
  const ranges = root.querySelectorAll("input[type='range'].studio-range");
  ranges.forEach((range) => {
    const wrap = range.closest(".elastic-range-wrap");
    const updateStretch = () => {
      if (!wrap) return;
      const min = Number(range.min || 0);
      const max = Number(range.max || 100);
      const val = Number(range.value);
      const ratio = max > min ? (val - min) / (max - min) : 0.5;
      wrap.classList.toggle("is-stretching-left", ratio <= 0.02);
      wrap.classList.toggle("is-stretching-right", ratio >= 0.98);
    };

    const clearStretch = () => {
      if (!wrap) return;
      wrap.classList.remove("is-stretching-left", "is-stretching-right");
    };

    range.addEventListener("input", updateStretch);
    range.addEventListener("change", clearStretch);
    range.addEventListener("pointerup", clearStretch);
  });
}

/**
 * Magnetic（カーソルへ吸い寄せられるボタン）と Tilt Card（3D傾きカード）を設定する。
 * root: 親コンテナ要素
 */
export function initMagneticAndTilt(root = document) {
  const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (reducedMotion) return;

  root.querySelectorAll(".btn-magnetic").forEach((btn) => {
    btn.addEventListener("pointermove", (e) => {
      if (btn.disabled) return;
      const rect = btn.getBoundingClientRect();
      const dx = (e.clientX - (rect.left + rect.width / 2)) * 0.14;
      const dy = (e.clientY - (rect.top + rect.height / 2)) * 0.14;
      btn.style.transform = `translate3d(${dx.toFixed(1)}px, ${dy.toFixed(1)}px, 0)`;
    });
    btn.addEventListener("pointerleave", () => {
      btn.style.transform = "";
    });
  });

  root.querySelectorAll(".tilt-card").forEach((card) => {
    card.addEventListener("pointermove", (e) => {
      const rect = card.getBoundingClientRect();
      const px = (e.clientX - rect.left) / Math.max(1, rect.width) - 0.5;
      const py = (e.clientY - rect.top) / Math.max(1, rect.height) - 0.5;
      const rx = (-py * 4.5).toFixed(2);
      const ry = (px * 4.5).toFixed(2);
      card.style.transform = `perspective(700px) rotateX(${rx}deg) rotateY(${ry}deg) translateY(-2px)`;
    });
    card.addEventListener("pointerleave", () => {
      card.style.transform = "";
    });
  });
}

/**
 * 画面右上にスプリング通知（Toast）を一時表示する。XSS防止のため textContent のみ使用する。
 * message: 表示したい日本語メッセージ
 */
export function showToast(message) {
  const container = document.getElementById("toast-container");
  if (!container) return;

  const pill = document.createElement("div");
  pill.className = "toast-pill";
  pill.setAttribute("role", "status");
  pill.textContent = message;
  container.appendChild(pill);

  setTimeout(() => {
    pill.style.opacity = "0";
    pill.style.transform = "translateY(-8px) scale(0.95)";
    pill.style.transition = "opacity 0.2s ease, transform 0.2s ease";
    setTimeout(() => pill.remove(), 220);
  }, 2800);
}

/**
 * 専門用語横の「ⓘ」ボタンを押すと例え話解説が出るツールチップ管理を初期化する。
 * textContent だけを使い、画面の端ではみ出さないよう位置を自動補正する。
 */
export function initInfoTooltips() {
  let popover = document.getElementById("cv-info-popover");
  if (!popover) {
    popover = document.createElement("div");
    popover.id = "cv-info-popover";
    popover.className = "info-tip-popover is-hidden";
    popover.setAttribute("role", "tooltip");
    document.body.appendChild(popover);
  }

  let activeTrigger = null;
  let pinned = false;
  let lastOpenedMs = 0;

  const hide = () => {
    popover.classList.remove("is-open");
    popover.classList.add("is-hidden");
    activeTrigger = null;
    pinned = false;
  };

  const show = (btn, pin = false) => {
    const text = btn.dataset.tip || "";
    if (!text) return;
    activeTrigger = btn;
    pinned = pin;
    lastOpenedMs = Date.now();
    popover.textContent = text;
    popover.classList.remove("is-hidden");

    const rect = btn.getBoundingClientRect();
    const pRect = popover.getBoundingClientRect();
    const pad = 10;
    let left = rect.left + rect.width / 2 - pRect.width / 2;
    left = Math.max(pad, Math.min(window.innerWidth - pRect.width - pad, left));
    let top = rect.bottom + 8;
    if (top + pRect.height > window.innerHeight - pad) {
      top = Math.max(pad, rect.top - pRect.height - 8);
    }

    popover.style.left = `${Math.round(left)}px`;
    popover.style.top = `${Math.round(top)}px`;
    popover.classList.add("is-open");
  };

  // イベント委譲：後からカードが増えてもすべての .info-tip-btn で動く
  document.addEventListener("pointerover", (e) => {
    const btn = e.target.closest(".info-tip-btn");
    if (!btn || pinned) return;
    show(btn, false);
  });

  document.addEventListener("pointerout", (e) => {
    const btn = e.target.closest(".info-tip-btn");
    if (!btn || pinned) return;
    hide();
  });

  document.addEventListener("click", (e) => {
    const btn = e.target.closest(".info-tip-btn");
    if (btn) {
      e.stopPropagation();
      // ホバー直後のタップで即閉じてしまう現象を防ぐ
      if (activeTrigger === btn && pinned && Date.now() - lastOpenedMs > 180) {
        hide();
      } else {
        show(btn, true);
      }
      return;
    }
    if (activeTrigger && !popover.contains(e.target)) {
      hide();
    }
  });

  window.addEventListener("scroll", () => {
    if (activeTrigger) hide();
  }, { passive: true });
}

/**
 * 波形キャンバスに音声の山谷・再生位置バー・トラブル箇所の色別ピンを描画する。
 * canvas: HTMLCanvasElement, peaks: 0..1配列, events: ピン配列, progressRatio: 再生位置(0..1), durationSec: 秒, modeLabel: 'before'|'after'|'delta'
 */
export function drawWaveformCanvas(canvas, peaks, events, progressRatio, durationSec, modeLabel) {
  if (!canvas) return;
  const rect = canvas.getBoundingClientRect();
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const w = Math.max(300, Math.round(rect.width));
  const h = Math.max(120, Math.round(rect.height));

  if (canvas.width !== w * dpr || canvas.height !== h * dpr) {
    canvas.width = w * dpr;
    canvas.height = h * dpr;
  }

  const ctx = canvas.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  const midY = h * 0.56;
  const maxBarH = h * 0.36;

  // 中心線
  ctx.strokeStyle = isDark ? "rgba(255,255,255,0.09)" : "rgba(15,23,42,0.08)";
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.moveTo(0, midY);
  ctx.lineTo(w, midY);
  ctx.stroke();

  if (!peaks || peaks.length === 0) return;

  const barCount = peaks.length;
  const stepX = w / barCount;
  const barW = Math.max(1.5, stepX * 0.62);
  const playedColor = modeLabel === "after"
    ? (isDark ? "#34d399" : "#10b981")
    : modeLabel === "delta"
      ? "#f59e0b"
      : (isDark ? "#60a5fa" : "#3b82f6");
  const baseColor = isDark ? "rgba(161,161,170,0.34)" : "rgba(100,116,139,0.28)";

  // 棒グラフ状の波形を再生済みの色と未再生の色で塗り分ける
  for (let i = 0; i < barCount; i += 1) {
    const ratio = i / barCount;
    const amp = Math.min(1, peaks[i]);
    const bh = Math.max(3, amp * maxBarH * 2);
    const x = i * stepX + (stepX - barW) * 0.5;
    const y = midY - bh * 0.5;

    ctx.fillStyle = ratio <= progressRatio ? playedColor : baseColor;
    ctx.beginPath();
    if (ctx.roundRect) {
      ctx.roundRect(x, y, barW, bh, 2);
    } else {
      ctx.rect(x, y, barW, bh);
    }
    ctx.fill();
  }

  // 上部に歯擦音・破裂音・リップノイズ疑い・音割れのカラーピンを打つ
  const pinColorMap = {
    sibilance: "#f59e0b",
    plosive: "#ef4444",
    click: "#38bdf8",
    clip: "#ec4899"
  };

  if (durationSec > 0 && Array.isArray(events)) {
    events.forEach((ev) => {
      const px = Math.max(6, Math.min(w - 6, (ev.timeSec / durationSec) * w));
      const color = pinColorMap[ev.type] || "#3b82f6";

      ctx.strokeStyle = color;
      ctx.lineWidth = 1.5;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(px, 18);
      ctx.lineTo(px, h - 8);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.arc(px, 14, 5, 0, Math.PI * 2);
      ctx.fill();

      ctx.strokeStyle = isDark ? "#09090b" : "#ffffff";
      ctx.lineWidth = 1.5;
      ctx.stroke();
    });
  }

  // 現在再生位置の白いプレイヘッド線
  const headX = Math.max(1, Math.min(w - 1, progressRatio * w));
  ctx.strokeStyle = isDark ? "#fafafa" : "#1e293b";
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.moveTo(headX, 6);
  ctx.lineTo(headX, h - 6);
  ctx.stroke();
}
