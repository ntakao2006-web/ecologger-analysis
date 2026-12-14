// ホイール・タッチパッドで拡大縮小するときの倍率（SP-10-60）。グラフ（chart.js）とコース図（map.js）で使う。
// 前は1回届くごとに回し量を見ずに 1.25 倍・0.8 倍していた。マウスのホイールは1目盛りで1回しか届かないのでそれで良かったが、
// タッチパッドは2本指の動き・つまむ動きを小さな量に分けて1回のジェスチャーで何十回も送ってくるので、一気に寄りすぎ・引きすぎになっていた。
// いまは回した量（deltaY）に合わせて倍率を決める。
//   マウスの1目盛り（ほぼ 100 px）… 前と同じ 1.25 倍・0.8 倍
//   2本指で上下に動かす           … 動かした量に合わせて同じ割合で（小さく動かせば少しだけ）
//   つまむ・広げる（Ctrl つきで届く）… 量が小さく届くので割合を上げ、100 px 分で 2 倍
// 1回で変わるのは 0.5〜2 倍まで（大きな量がまとめて届いても飛ばない）。返すのは見えている幅に掛ける数（1 より大きいと引く）
'use strict';

const WheelZoom = (() => {
  const WHEEL = Math.log(1.25) / 100;   // 1 px あたり（マウスの1目盛り 100 px で 1.25 倍）
  const PINCH = Math.log(2) / 100;      // つまむとき 1 px あたり
  const LINE = 33, PAGE = 800;          // deltaMode が行・ページのとき（Firefox など）の px への読み替え

  function factor(e) {
    const px = (e.deltaY || 0) * (e.deltaMode === 1 ? LINE : e.deltaMode === 2 ? PAGE : 1);
    const k = Math.exp(px * (e.ctrlKey ? PINCH : WHEEL));
    return Math.min(2, Math.max(0.5, k));
  }

  return { factor };
})();

if (typeof module !== 'undefined') module.exports = WheelZoom;
