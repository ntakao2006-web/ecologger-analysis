// web/chart.js を node で動かすための、にせの画面（tests/test_chart.py が使う）。canvas への描画命令と見出しの箱を覚える。
// 字の幅は、数字・英字 6、ほか 11 と決めておく（本物の字の幅ではない）
'use strict';
const fs = require('fs'), path = require('path'), vm = require('vm');

const wide = (s) => [...String(s)].reduce((a, c) => a + (/[ -~−]/.test(c) ? 6 : 11), 0);
function context() {
  const ops = [], st = {};
  return new Proxy({}, {
    get: (_, k) => (k === 'ops' ? ops : k === 'measureText' ? (s) => ({ width: wide(s) }) : k in st ? st[k] : (...a) => { ops.push([k, ...a]); }),
    set: (_, k, v) => { st[k] = v; return true; },
  });
}
class El {
  constructor(tag, w, h) { Object.assign(this, { tag, w, h, kids: [], style: {}, className: '', text: '', on: {} }); }
  append(...k) { for (const x of k) { x.w = this.w; x.h = this.h; this.kids.push(x); } }
  set textContent(v) { this.text = v; this.kids = []; }
  get textContent() { return this.text + this.kids.map((k) => k.textContent).join(''); }
  get clientWidth() { return this.w; }
  get clientHeight() { return this.style.height ? parseInt(this.style.height, 10) : this.h; }
  find(f) { return [...(f(this) ? [this] : []), ...this.kids.flatMap((k) => k.find(f))]; }
  querySelectorAll(tag) { return this.find((e) => e.tag === tag); }
  cls(name) { return this.find((e) => e.className.split(' ').includes(name)); }
  addEventListener(name, f) { this.on[name] = f; }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.w, height: this.clientHeight }; }
  getContext() { return this.ctx || (this.ctx = context()); }
}

// web：web フォルダー。w・h：グラフの枠の大きさ → {Chart, root, texts(canvas) いちばん新しく描いた字}
exports.load = (web, w, h) => {
  const g = { window: { addEventListener() {}, devicePixelRatio: 1 }, getComputedStyle: () => ({ getPropertyValue: (n) => n }), WheelZoom: {},
              document: { createElement: (t) => new El(t, w, h), body: {} } };
  vm.createContext(g);
  const src = ['graphcalc.js', 'chart.js'].map((f) => fs.readFileSync(path.join(web, f), 'utf8').replace("'use strict';", '')).join('\n');
  vm.runInContext(src + '\nthis.Chart = Chart;', g);
  const ops = (cv) => cv.ctx.ops.slice(cv.ctx.ops.map((o) => o[0]).lastIndexOf('clearRect'));
  return { Chart: g.Chart, root: new El('div', w, h), wide, ops, texts: (cv) => ops(cv).filter((o) => o[0] === 'fillText') };
};
