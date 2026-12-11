// theme-boot.js — 画面が描かれる直前にテーマ（light/dark）を確定させ、ダークモード時の白い一瞬のちらつきを防ぐ初期化スクリプト
(function () {
  try {
    var qs = new URLSearchParams(window.location.search);
    var qsTheme = qs.get("theme");
    var stored = null;
    try {
      stored = window.localStorage.getItem("vsc_theme_mode");
    } catch (_) {
      stored = null;
    }
    var mode = (qsTheme === "dark" || qsTheme === "light")
      ? qsTheme
      : ((stored === "dark" || stored === "light") ? stored : "light");
    document.documentElement.setAttribute("data-theme", mode);
  } catch (_) {
    document.documentElement.setAttribute("data-theme", "light");
  }
})();
