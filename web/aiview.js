// いま画面で見ているものを、裏へ知らせる（AI に見せる。SP-10-65。裏は ecoanalysis/ai.py、AI からは MCP で読む）。
// 選んだ周・基準の周・横軸・カーソル・グラフの見えている範囲・出しているチャンネルを、変わったときだけ送る。
// 各周の「周の頭からの秒」は画面と同じ決まり（Sync.lapTime）で出して送る（区間の頭でそろえていても、画面と同じ所を指す）。
'use strict';

const AiView = (() => {
  const EVERY_MS = 700;          // 画面の状態を見る間隔（変わっていなければ送らない）
  let last = '', timer = 0, busy = false;

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  // 送る形を作る。o：{mode, axis, align, overlay（/api/overlay の返事か null）, channels: [名前], paint, cursor: x か null,
  //   range: [a, b] か null, full: [a, b] か null（1周の範囲）, lapTime(lap, x) → 周の頭からの秒か null}
  function build(o) {
    const laps = o.overlay && Array.isArray(o.overlay.laps) ? o.overlay.laps.filter((l) => l && l.key) : [];
    const out = { mode: o.mode, axis: o.axis, align: o.align, laps: laps.map((l) => l.key), ref: null,
                  channels: o.channels || [], paint: o.paint || null, cursor: null, range: null };
    const r = laps.find((l) => l.ref);
    if (r) out.ref = r.key;
    const x = num(o.cursor);
    if (laps.length && x !== null) {
      const at = {};
      for (const l of laps) at[l.key] = num(o.lapTime(l, x));
      out.cursor = { x, at };
    }
    const rg = o.range;
    if (laps.length && rg && num(rg[0]) !== null && num(rg[1]) !== null && rg[0] < rg[1]) {
      const at = {};
      for (const l of laps) {
        // 範囲の端が周の外なら、周の頭・終わりで止める
        let a = num(o.lapTime(l, rg[0])), b = num(o.lapTime(l, rg[1]));
        const fa = o.full && rg[0] <= o.full[0], fb = o.full && rg[1] >= o.full[1];
        if (a === null && fa) a = 0;
        if (b === null && fb) b = num(l.time_s);
        at[l.key] = [a, b];
      }
      const f = o.full;
      const zoomed = !f || rg[0] > f[0] + 1e-6 || rg[1] < f[1] - 1e-6;
      out.range = { x: [rg[0], rg[1]], at, zoomed };
    }
    return out;
  }

  // get()：build に渡す o（無ければ null）。send(本文)：裏へ送る（Promise）。
  // cmd：AI が画面で示す頼み（SP-10-66）{take() → 頼みか null, run(頼み) → {ok, error?, did?}, done(id, 結果)}（どれも Promise）。
  // 頼みを動かし終えたら、動いたあとの画面を先に送ってから done を知らせる（AI はそのあと画面を読む）
  function start(get, send, cmd) {
    clearInterval(timer);
    async function push(force) {
      let body;
      try { const o = get(); body = o ? build(o) : null; } catch (e) { return; }
      if (!body) return;
      const s = JSON.stringify(body);
      if (s === last && !force) return;
      try { await send(body); last = s; } catch (e) { /* 送れなくても画面は使える。次の回にまた送る */ }
    }
    timer = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        await push(false);
        const c = cmd ? await cmd.take() : null;
        if (c) {
          let r;
          try { r = await cmd.run(c); } catch (e) { r = { ok: false, error: String(e && e.message || e) }; }
          await push(true);
          await cmd.done(c.id, r || { ok: true });
        }
      } catch (e) { /* つながっていなければ次の回に */ }
      busy = false;
    }, EVERY_MS);
  }

  return { build, start };
})();
