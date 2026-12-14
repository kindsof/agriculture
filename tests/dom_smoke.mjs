// 前端运行时冒烟检查：用 jsdom 真跑一遍页面 JS。
//
// 为什么需要它：VM 上没有浏览器，静态检查（tests/test_web_scripts.py）只能靠正则
// 猜，而真正咬人的是运行时才炸的 TypeError（阅读页那次 marks.push(...highlight())
// 展开 number，日志里 API 全是 200，只有浏览器知道）。jsdom 不是浏览器（不排版、
// 不画地图），但它会真的执行脚本、真的跑 fetch、真的抛异常，足够把这一类错误挡住。
//
// jsdom 不执行 <script type="module">，所以这里把页面里的
//   import { a, b } from '/assets/ui.js'
// 就地换成 window.__UI 解构，再把 ui.js 以经典脚本注入——与线上语义等价，
// 但代价是：改 ui.js 的导出名时必须同步下面的 EXPORTS，否则会在这里报错。
//
// 用法（需先起检索服务）：
//   BASE_URL=http://127.0.0.1:52346 node tests/dom_smoke.mjs
// 退出码非 0 即有检查未过。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(HERE);
const WEB = path.join(ROOT, 'web');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:52346';
const JSDOM_DIR = process.env.JSDOM_DIR || '/home/zjz/nongye/.jsdom';

const require2 = createRequire(path.join(JSDOM_DIR, 'noop.js'));
const { JSDOM, VirtualConsole } = require2('jsdom');

const EXPORTS = ['API', 'NAV', 'esc', 'fmtNum', 'api', 'shell', 'debounce',
  'readState', 'writeState', 'fail', 'renderText'];
const UI_SRC = readFileSync(path.join(WEB, 'assets/ui.js'), 'utf8')
  .replace(/^export\s+/gm, '');
const SHIM = `<script>window.__UI=(function(){${UI_SRC}
return {${EXPORTS.join(',')}};})();</script>`;

const results = [];
// 页面里的 promise 没人接（浏览器里只是一条控制台错误），node 默认会直接退出。
// 这里接住它，让它进 errors 而不是掉整个 harness。
const stray = [];
process.on('unhandledRejection', e => stray.push(String((e && e.message) || e)));
const allGaps = [];   // 各页遇到的 jsdom 未实现清单，最后一条报出来
function check(name, ok, detail) {
  results.push({ name, ok: !!ok, detail: detail || '' });
}

// 把 module 脚本降级成经典脚本；返回改写后的 HTML
function inlineModules(html) {
  const re = /<script type="module">([\s\S]*?)<\/script>/;
  const m = html.match(re);
  if (!m) return html;
  let body = m[1].replace(
    /import\s*\{([^}]*)\}\s*from\s*['"][^'"]*ui\.js['"];?/g,
    (_, names) => `const {${names}} = window.__UI;`);
  if (/^\s*import\s/m.test(body)) {
    throw new Error('页面里还有没被内联的 import，harness 需要扩展');
  }
  // 必须用函数作替换：页面脚本里有 '$&'（如 search.html 的 mark()），
  // 用字符串作替换会把匹配文本插回去，直接把代码改坏。
  const patched = `${SHIM}<script>${body}</script>`;
  return html.slice(0, m.index) + patched + html.slice(m.index + m[0].length);
}

async function openPage(url, { classic = false, wait = 9000 } = {}) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  const html = inlineModules(await res.text());
  const errors = [];
  const gaps = [];   // jsdom 自身没实现的 API，不算页面 bug
  const vc = new VirtualConsole();
  const push = msg => (/Not implemented/.test(msg) ? gaps : errors).push(msg);
  vc.on('jsdomError', e => push(e.message || String(e)));
  vc.on('error', (...a) => push(a.map(String).join(' ')));
  const inflight = { n: 0 };
  const dom = new JSDOM(html, {
    url,
    runScripts: 'dangerously',
    resources: classic ? 'usable' : undefined,
    pretendToBeVisual: true,
    virtualConsole: vc,
    // jsdom 不实现 fetch，而 ui.js 的 api() 就靠它。用 node 的 fetch 包一层，
    // 把相对地址按页面 location 解析——与浏览器同语义；同时计在飞请求数，
    // 供下面等到真正渲染完（一个页面会并发发好几个 API 请求）。
    beforeParse(window) {
      window.fetch = (input, init) => {
        inflight.n += 1;
        return fetch(new URL(typeof input === 'string' ? input : String(input),
          window.location.href).href, init)
          .finally(() => { inflight.n -= 1; });
      };
      // jsdom 没排版引擎，这几个空实现/桩挡住的是「环境缺口」而不是页面 bug：
      // 没有它们会伪造出「加载失败」（真浏览器全都有）。
      window.Element.prototype.scrollIntoView = function () {};
      window.Element.prototype.scrollTo = function () {};
      window.scrollTo = function () {};
      if (typeof window.matchMedia !== 'function') {
        // jsdom 24 不实现 matchMedia，而 app.js 用它判移动端/减弱动效
        window.matchMedia = q => ({ media: q, matches: false, onchange: null,
          addEventListener() {}, removeEventListener() {},
          addListener() {}, removeListener() {} });
      }
      const cns = window.document.createElementNS.bind(window.document);
      window.document.createElementNS = function (ns, name, opts) {
        const el = cns(ns, name, opts);
        // Leaflet 靠 createSVGRect 探测 SVG 支持；jsdom 没这个接口会被误判为
        // 不支持 SVG，转而要 Canvas 渲染器，然后在 hasLayer(null) 上抛异常。
        if (el && name === 'svg' && typeof el.createSVGRect !== 'function') {
          el.createSVGRect = () => ({ x: 0, y: 0, width: 0, height: 0 });
        }
        return el;
      };
      // 给 #map 一个假视口。jsdom 无排版，容器尺寸永远是 0×0，
      // markercluster 在 0×0 下会聚出 0 枚——看起来像「站点没打点」。
      for (const [prop, val] of [['clientWidth', 1200], ['clientHeight', 800]]) {
        Object.defineProperty(window.HTMLElement.prototype, prop, {
          get() { return this.id === 'map' ? val : 0; }, configurable: true,
        });
      }
      const gbcr = window.Element.prototype.getBoundingClientRect;
      window.Element.prototype.getBoundingClientRect = function () {
        if (this.id === 'map') {
          return { x: 0, y: 0, top: 0, left: 0, right: 1200, bottom: 800,
            width: 1200, height: 800 };
        }
        return gbcr.call(this);
      };
    },
  });
  dom.window.addEventListener('error', e => errors.push(String(e.message)));
  // 等异步渲染落定。不能用「没有 .loading」一条判据：地图页的 app.js 是外链，
  // 前几百毫秒连请求都还没发出，会被误判为已空闲。这里要同时满足：
  //   文档 readyState=complete + 在飞请求归零 + 无 .loading/.spinner，并连续 400ms 成立；
  //   且要么确实见过一次 API 请求，要么已经过了给外链留的宽限期。
  // 出错时 fail() 会替换掉 loading，所以异常路径靠 errors 提前退出，不会白等。
  let idleMs = 0, sawRequest = false;
  const t0 = Date.now();
  while (Date.now() - t0 < wait) {
    await new Promise(r => setTimeout(r, 100));
    const d = dom.window.document;
    if (errors.length) break;
    if (inflight.n > 0) sawRequest = true;
    const idle = inflight.n === 0 && d.readyState === 'complete'
      && !d.querySelector('.loading, .spinner');
    idleMs = idle ? idleMs + 100 : 0;
    if (idle && idleMs >= 400 && (sawRequest || Date.now() - t0 > 3000)
        && d.body.innerHTML.length > 2500) {
      await new Promise(r => setTimeout(r, 250));  // 让 .then 里的后续请求上屏
      if (inflight.n === 0) break;
    }
  }
  for (const g of gaps) allGaps.push(g);   // 循环期间才会浮出来
  return { dom, doc: dom.window.document, errors, gaps, win: dom.window };
}

// 只看动态容器：ui.js 的 fail() 字面量就写在内联 <script> 里，拿
// body.textContent 一查永远为真。
const hasFail = node => !!node && /加载失败|服务不可用|数据载入失败/.test(node.textContent || '');

async function main() {
  // —— 取一条真实命中，供阅读页用 ——
  const s = await (await fetch(`${BASE}/api/search?q=${encodeURIComponent('耕')}&per_page=1`)).json();
  if (!s.hits || !s.hits.length) throw new Error('/api/search 无命中，无法验证阅读页');
  const hit = s.hits[0];
  const stats = await (await fetch(`${BASE}/api/stats`)).json();

  // 1) 首页：外壳注入 + 统计真的从 API 来
  {
    const { doc, errors } = await openPage(`${BASE}/home.html`);
    check('home 顶栏 5 个入口', doc.querySelectorAll('.nav .tab').length === 5,
      `实得 ${doc.querySelectorAll('.nav .tab').length}`);
    check('home 备案与名句在页脚',
      /京ICP备2021026212号-3/.test(doc.body.textContent) && /文臣不爱钱/.test(doc.body.textContent));
    check('home 统计卡来自 /api/health',
      doc.querySelectorAll('#stats .stat').length === 5 && !/服务不可用/.test(doc.querySelector('#stats').textContent),
      doc.querySelector('#stats').textContent.slice(0, 60));
    check('home 地图卡片显示站点数', /\d+ 站点 · \d+ 省/.test(doc.querySelector('#map-tag').textContent),
      doc.querySelector('#map-tag').textContent.trim());
    check('home 类别 chip 非空', doc.querySelectorAll('#cats .chip').length > 0);
    check('home 无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  // 2) 检索页：输入即搜的结果、高亮、分页
  {
    const { doc, errors } = await openPage(`${BASE}/search.html?q=${encodeURIComponent('耕')}`);
    const hits = doc.querySelectorAll('#results .hit');
    check('search 渲染命中条目', hits.length > 0, `实得 ${hits.length}`);
    check('search 高亮命中词', doc.querySelectorAll('#results mark').length > 0);
    check('search 状态行报告命中数', /命中/.test(doc.querySelector('#status').textContent),
      doc.querySelector('#status').textContent.trim().slice(0, 50));
    check('search 命中链接带 book/chunk/q', /read\.html\?id=/.test(hits[0] && hits[0].getAttribute('data-href') || ''));
    check('search 无加载失败', !hasFail(doc.querySelector('#results')), '');
    check('search 无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  // 3) 书目页
  {
    const { doc, errors } = await openPage(`${BASE}/books.html`);
    check('books 列出著作行', doc.querySelectorAll('#list tbody tr').length > 0,
      `实得 ${doc.querySelectorAll('#list tbody tr').length}`);
    check('books 状态行', /种著作/.test(doc.querySelector('#status').textContent));
    check('books 无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  // 4) 阅读页：从检索点进来的那条路径（带 q，曾经崩过）
  {
    const u = `${BASE}/read.html?id=${encodeURIComponent(hit.work_id)}`
      + `&chunk=${encodeURIComponent(hit.chunk_id)}&q=${encodeURIComponent('耕')}`;
    const { doc, errors } = await openPage(u, { wait: 14000 });
    check('read 渲染正文分栏', doc.querySelectorAll('.col').length >= 1,
      `实得 ${doc.querySelectorAll('.col').length}`);
    check('read 正文有段落', doc.querySelectorAll('.col .body p').length > 3,
      `实得 ${doc.querySelectorAll('.col .body p').length}`);
    check('read 正文高亮命中', doc.querySelectorAll('.col .body mark').length > 0,
      `实得 ${doc.querySelectorAll('.col .body mark').length}`);
    const box = doc.querySelector('#findbox');
    check('read 命中导航条可见', box && !box.hidden,
      `findpos=${doc.querySelector('#findpos') && doc.querySelector('#findpos').textContent}`);
    check('read 无加载失败', !hasFail(doc.querySelector('#cols')),
      (doc.querySelector('#cols') || {}).textContent ? doc.querySelector('#cols').textContent.slice(0, 90) : '');
    check('read 无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  // 5) 节气农事
  {
    const { doc, errors } = await openPage(`${BASE}/calendar.html`);
    check('calendar 渲染 24 节气', doc.querySelectorAll('.term').length === 24,
      `实得 ${doc.querySelectorAll('.term').length}`);
    check('calendar 农事条目非空', doc.querySelectorAll('#list tbody tr').length > 0);
    check('calendar 无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  // 6) 地图页：Leaflet + app.js 深链打开农区档案
  {
    const { doc, errors, win } = await openPage(`${BASE}/map.html#?reg=jiangnan&dossier=1`,
      { classic: true, wait: 20000 });
    check('map 载入 Leaflet', typeof win.L === 'object');
    check('map 生成地图容器', !!doc.querySelector('.leaflet-container'));
    const li = doc.querySelectorAll('#site-list li').length;
    const filtered = win.FarmingCultureAtlas && win.FarmingCultureAtlas.filtered;
    // 深链带了 reg=jiangnan，所以列表应该是该区子集而不是全量
    check('map 农区筛选生效', li > 0 && li < stats.total && Array.isArray(filtered) && filtered.length === li,
      `列表 ${li} / filtered ${(filtered || []).length} / 全量 ${stats.total}`);
    const paths = doc.querySelectorAll('.leaflet-overlay-pane path').length;
    check('map 画出农区图层', paths >= 9, `path 实得 ${paths}`);
    const drawer = doc.querySelector('#detail');
    const txt = drawer ? drawer.textContent : '';
    check('map 深链打开农区档案', drawer && !drawer.hidden
      && /岁时节令|起源|农书/.test(txt) && txt.length > 800,
      `hidden=${drawer && drawer.hidden} 抽屉 ${txt.length} 字`);
    check('map 无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  // 7) 地图页（无筛选）：全量站点都要上列表与地图
  {
    const { doc, errors, win } = await openPage(`${BASE}/map.html`, { classic: true, wait: 20000 });
    const li = doc.querySelectorAll('#site-list li').length;
    check('map 全量站点列表与 /api/stats 一致', li === stats.total, `列表 ${li} / stats ${stats.total}`);
    const atlas = win.FarmingCultureAtlas;
    check('map 前端拿到的站点数与后端一致', atlas && atlas.sites && atlas.sites.length === stats.total,
      `atlas ${(atlas && atlas.sites && atlas.sites.length)}`);
    const marks = doc.querySelectorAll('.leaflet-marker-icon').length;
    // 有了上面的假视口就能看到散点与聚合圈；具体数目随缩放变，只断言确实上屏。
    check('map 站点散点已上 DOM', marks >= 5, `marker 实得 ${marks}`);
    check('map 省级边界已渲染', doc.querySelectorAll('.leaflet-overlay-pane path').length >= 30,
      `path 实得 ${doc.querySelectorAll('.leaflet-overlay-pane path').length}`);
    check('map 首页无运行时异常', !errors.length, errors.slice(0, 2).join(' | '));
  }

  const bad = results.filter(r => !r.ok);
  for (const r of results) {
    console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || !r.detail ? '' : '  <- ' + r.detail}`);
  }
  if (stray.length) {
    console.log(`\n未被接住的 promise 异常 ${stray.length} 起：`);
    for (const s of [...new Set(stray)].slice(0, 5)) console.log('  - ' + s.slice(0, 160));
  }
  if (allGaps.length) {
    console.log(`\njsdom 未实现（已忽略）：${[...new Set(allGaps)].slice(0, 4).map(s => s.slice(0, 70)).join(' / ')}`);
  }
  console.log(`\n${results.length - bad.length}/${results.length} 通过 @ ${BASE}`);
  process.exit(bad.length ? 1 : 0);
}

main().catch(e => { console.error('harness 自身失败：', e && e.stack || e); process.exit(2); });
