/* ===== 阅迹 ReadTrace · 升级层接线（只接观感，不碰业务） ===== */
(function () {
  "use strict";
  var q = new URLSearchParams(location.search);
  if (q.get("embed") === "1") document.documentElement.classList.add("rt-embed");
  if (q.get("lite") === "1") document.documentElement.classList.add("rt-lite");

  function ready(fn) {
    if (document.readyState !== "loading") fn();
    else document.addEventListener("DOMContentLoaded", fn);
  }

  ready(function () {
    /* ---- 向方案板回报当前观感状态（只读，不含业务数据） ---- */
    var emitState = function () {
      /* 父窗口不一定实现了 postMessage（预览壳 / 部分 WebView 会直接抛
         TypeError），先确认可调用再发，避免整个观感层被一条报错带崩。 */
      if (window.parent === window || typeof window.parent.postMessage !== "function") return;
      var on = document.querySelector(".tab.is-on");
      var card = document.getElementById("rtCard");
      window.parent.postMessage({
        rt: "state",
        theme: document.body.dataset.theme || "light",
        tab: on ? on.getAttribute("data-tab") : "shelf",
        lite: document.documentElement.classList.contains("rt-lite"),
        face: !!card && card.classList.contains("face-b")
      }, "*");
    };

    /* 透镜宽度及步长与 CSS 胶囊几何保持一致。 */
    var bar = document.getElementById("tabbar");
    if (bar) {
      var lens = document.createElement("span");
      lens.className = "rt-lens";
      bar.insertBefore(lens, bar.firstChild);
      var tabs = Array.prototype.slice.call(bar.querySelectorAll(".tab"));
      /* 重绘图标组：1.5 墨线 + 闭合形渐变宝石填充（填充层只在选中态浮现） */
      var ICONS = {
        shelf: { g: "rtIcShelf",
          fill: '<path d="M12 6.8C10.4 5.6 7.9 5.2 5 5.8v11.5c2.9-.6 5.4-.2 7 1 1.6-1.2 4.1-1.6 7-1V5.8c-2.9-.6-5.4-.2-7 1Z"/>',
          line: '<path d="M12 6.8C10.4 5.6 7.9 5.2 5 5.8v11.5c2.9-.6 5.4-.2 7 1 1.6-1.2 4.1-1.6 7-1V5.8c-2.9-.6-5.4-.2-7 1Z"/><path d="M12 6.8v11.5"/><path d="M7.6 10.2c1.4-.2 2.7 0 3.7.4M16.4 10.2c-1.4-.2-2.7 0-3.7.4"/>' },
        record: { g: "rtIcRecord",
          fill: '<path d="M12 3.6c2.8 2.4 4.4 5.2 4.4 8.2 0 3-1.7 5.8-4.4 8-2.7-2.2-4.4-5-4.4-8 0-3 1.6-5.8 4.4-8.2Z"/>',
          line: '<path d="M12 3.6c2.8 2.4 4.4 5.2 4.4 8.2 0 3-1.7 5.8-4.4 8-2.7-2.2-4.4-5-4.4-8 0-3 1.6-5.8 4.4-8.2Z"/><circle cx="12" cy="10.9" r="1.5"/><path d="M12 12.4v3.1M5.8 20.6h12.4"/>' },
        booklist: { g: "rtIcBooklist",
          fill: '<path d="M6.2 4.6h4.6v14.9l-2.3-1.9-2.3 1.9Z"/>',
          line: '<path d="M6.2 4.6h4.6v14.9l-2.3-1.9-2.3 1.9Z"/><path d="M13.6 7.4h6M13.6 12h6M13.6 16.6h4.2"/>' },
        me: { g: "rtIcMe",
          fill: '<circle cx="12" cy="8.1" r="3.5"/><path d="M5.1 19.7c1.3-3.6 3.9-5.5 6.9-5.5s5.6 1.9 6.9 5.5Z"/>',
          line: '<circle cx="12" cy="8.1" r="3.5"/><path d="M5.1 19.7c1.3-3.6 3.9-5.5 6.9-5.5s5.6 1.9 6.9 5.5Z"/><path d="M10.3 14.6l1.7 1.9 1.7-1.9"/>' }
      };
      tabs.forEach(function (t) {
        var d = ICONS[t.getAttribute("data-tab")];
        var ic = t.querySelector(".tab-ic");
        if (!d || !ic) return;
        ic.innerHTML = '<svg class="rt-ic" viewBox="0 0 24 24" aria-hidden="true">' +
          '<g class="rt-ic-fill" fill="url(#' + d.g + ')" stroke="none">' + d.fill + '</g>' +
          '<g fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' + d.line + '</g></svg>';
      });
      tabs.forEach(function (tab) {
        var label = tab.querySelector(".tab-lb");
        if (label) tab.setAttribute("aria-label", label.textContent.trim());
      });
      // 只有一个选中块。指针移动时直接定位，点击和松手才短暂过渡。
      let drag=null, blockUntil=0;
      const reduce=matchMedia('(prefers-reduced-motion: reduce)');
      lens.setAttribute('aria-hidden','true');
      const selected=()=>tabs.find(t=>t.classList.contains('is-on'))||tabs[0];
      function place(x,ms,pressed=false){
        lens.style.transition=ms&&!reduce.matches?`transform ${ms}ms cubic-bezier(.18,.85,.25,1)`:'none';
        lens.style.transform=`translate3d(${x}px,0,0) scale(${pressed&&!reduce.matches?'1.055,1.025':'1,1'})`;
      }
      function syncLens(ms=170){
        const t=selected();document.body.dataset.rtTab=t.dataset.tab;
        tabs.forEach(k=>k.setAttribute('aria-current',k===t?'page':'false'));
        if(!drag)place(t.offsetLeft,ms);emitState();
      }
      syncLens(0);
      const observer=new MutationObserver(()=>syncLens());
      tabs.forEach(t=>observer.observe(t,{attributes:true,attributeFilter:['class']}));
      function end(e,cancel){
        const d=drag;if(!d||e.pointerId!==d.id)return;
        drag=null;delete bar.dataset.tracking;
        tabs.forEach(t=>t.removeAttribute('data-hovered'));
        blockUntil=performance.now()+320;
        if(bar.hasPointerCapture(d.id))bar.releasePointerCapture(d.id);
        if(!cancel && d.axis!=='y' && Math.abs(e.clientY-d.sy)<62 && e.clientX>=d.rect.left-24 && e.clientX<=d.rect.right+24){
          const target=d.axis==='x'?d.nearest(e.clientX):d.t;
          if(target!==selected())target.click();
        }
        syncLens(145);
      }
      bar.addEventListener('pointerdown',e=>{
        if(!e.isPrimary||e.button!==0||drag)return;
        const rect=bar.getBoundingClientRect(),factor=rect.width/bar.offsetWidth||1;
        const centers=tabs.map(t=>t.offsetLeft+t.offsetWidth/2),width=tabs[0].offsetWidth;
        const local=x=>(x-rect.left)/factor;
        const nearest=x=>tabs[centers.reduce((i,v,j)=>Math.abs(v-local(x))<Math.abs(centers[i]-local(x))?j:i,0)];
        const t=nearest(e.clientX);
        drag={id:e.pointerId,sx:e.clientX,sy:e.clientY,lastY:e.clientY,axis:'',t,rect,local,width,centers,nearest,sc:document.querySelector('.page.is-active .shelf-scroll')||document.querySelector('.page.is-active')};
        bar.setPointerCapture(e.pointerId);bar.dataset.tracking='press';place(t.offsetLeft,105,true);
      });
      bar.addEventListener('pointermove',e=>{
        const d=drag;if(!d||e.pointerId!==d.id)return;
        const dx=Math.abs(e.clientX-d.sx),dy=Math.abs(e.clientY-d.sy);
        if(!d.axis && Math.max(dx,dy)>5){d.axis=dx>dy?'x':'y';bar.dataset.tracking=d.axis;if(d.axis==='y')place(selected().offsetLeft,110);}
        if(d.axis==='y'){if(d.sc)d.sc.scrollTop+=d.lastY-e.clientY;d.lastY=e.clientY;return;}
        if(d.axis!=='x')return;
        const x=Math.min(d.centers[3],Math.max(d.centers[0],d.local(e.clientX)));
        place(x-d.width/2,0,true);const near=d.nearest(e.clientX);
        if(d.last!==near){tabs.forEach(t=>t.toggleAttribute('data-hovered',t===near));d.last=near;}
      });
      bar.addEventListener('pointerup',e=>end(e,false));
      for(const name of ['lostpointercapture','pointercancel'])bar.addEventListener(name,e=>end(e,true));
      bar.addEventListener('click',e=>{if(e.detail>0&&performance.now()<blockUntil){e.stopImmediatePropagation();e.preventDefault();}},true);
      window.addEventListener('resize',()=>{if(drag)end({pointerId:drag.id},true);syncLens(0);});
      if(window.ResizeObserver)new ResizeObserver(()=>{if(!drag)syncLens(0)}).observe(bar);

    }

    /* ---- 详情卡片：资料面 ⇄ 封面面 ---- */
    var sheet = document.getElementById("bookSheet");
    if (sheet) {
      var setFace = function (toB) {
        var card = document.getElementById("rtCard");
        if (!card) return;
        var front = card.querySelector(".rt-a"), back = card.querySelector(".rt-b");
        var ds = card.querySelectorAll(".rt-dashes button");
        if ((toB ? front : back).contains(document.activeElement)) {
          ds[toB ? 1 : 0].focus({ preventScroll: true });
        }
        card.classList.toggle("face-b", toB);
        front.inert = toB; back.inert = !toB;
        front.setAttribute("aria-hidden", String(toB));
        back.setAttribute("aria-hidden", String(!toB));
        ds.forEach(function (button, i) {
          var on = (i === 1) === toB;
          button.classList.toggle("on", on);
          button.setAttribute("aria-pressed", String(on));
        });
        emitState();
      };
      sheet.addEventListener("click", function (e) {
        if (!e.target.closest) return;
        if (e.target.closest(".rt-bg, .rt-veil, .rt-stack")) { setFace(false); return; }
        var go = e.target.closest("[data-rt-go]");
        if (go) setFace(go.getAttribute("data-rt-go") === "b");
      });
      new MutationObserver(function () {
        var card = document.getElementById("rtCard");
        if (!card) return;
        var open = sheet.classList.contains("is-open");
        card.inert = !open;
        if (open) setFace(false);
      }).observe(sheet, { attributes: true, attributeFilter: ["class"] });
    }

    /* ---- 主题开关状态跟 body 走（设置行重画间隙也不失同步） ---- */
    var syncSw = function () {
      var sw = document.querySelector('#setList .switch[data-set="0"]');
      if (sw) sw.classList.toggle("is-on", document.body.dataset.theme === "dark");
      emitState();
    };
    syncSw();
    new MutationObserver(syncSw).observe(document.body, { attributes: true, attributeFilter: ["data-theme"] });

    /* ---- 方案板 iframe 桥：主题 / 切页 / 降级 ---- */
    // File documents serialize message origins as null, unlike location.origin.
    var parentOrigin = location.protocol === "file:" ? "null" : location.origin;
    window.addEventListener("message", function (e) {
      if (e.source !== window.parent || e.origin !== parentOrigin) return;
      var d = e.data || {};
      if (d.rt === "theme") {
        var want = d.v === "dark" ? "dark" : "light";
        if (document.body.dataset.theme !== want) {
          var sw = document.querySelector('#setList .switch[data-set="0"]');
          if (sw) sw.click();
        }
      } else if (d.rt === "tab") {
        var t = document.querySelector('.tab[data-tab="' + d.v + '"]');
        if (t) t.click();
      } else if (d.rt === "lite") {
        document.documentElement.classList.toggle("rt-lite", !!d.v);
        emitState();
      } else if (d.rt === "detail") {
        var sp = document.querySelector('#shelfGrid .spine[data-book="' + d.v + '"]');
        if (sp) sp.click();
      } else if (d.rt === "face") {
        if (typeof setFace === "function") setFace(d.v === "b");
      } else if (d.rt === "close") {
        var x = document.querySelector('#bookSheet [data-close-sheet]');
        if (x) x.click();
      }
    });
    /* ---- 6 面板→卡片：关于/帮助/报告/反馈原先只能点底色收，补一枚卡面 ✕ ---- */
    [["aboutSheet", "aboutMask"], ["helpSheet", "helpMask"], ["repSheet", "repMask"], ["fbSheet", "fbMask"]].forEach(function (p) {
      var sh = document.getElementById(p[0]);
      if (!sh) return;
      var body = sh.querySelector(".sheet-body");
      var x = sh.querySelector(":scope > .sheet-close");
      if (!body || !x) return;
      x.addEventListener("click", function () { var m = document.getElementById(p[1]); if (m) m.click(); });
      /* 卡高随内容变（报告长图异步加载）：✕ 钉在卡面右上角而不是跟内容滚走。
         用布局度量（offset* 不受 transform/scale 影响）算角点，入场动画期间也不会算偏；
         拖拽收起时 inline translateY 单独叠加，✕ 跟手。 */
      function place() {
        var bt = body.offsetTop - body.offsetHeight / 2;
        var bl = body.offsetLeft - body.offsetWidth / 2;
        var dy = 0, m = /translateY\((-?[\d.]+)px\)/.exec(body.style.transform || "");
        if (m) dy = parseFloat(m[1]);
        x.style.top = (bt + dy + 10) + "px";
        x.style.right = (sh.clientWidth - bl - body.offsetWidth + 10) + "px";
      }
      new MutationObserver(place).observe(sh, { attributes: true, attributeFilter: ["class"] });
      /* 拉动时位移由父层共享，关闭按钮不再逐帧读取布局。 */
      if (window.ResizeObserver) new ResizeObserver(place).observe(body);
      place();
    });
    emitState();
  });
})();

/* ===== 第一批动效接线（2026-12-25）：主题交叉淡入 + 找书 stagger/暗化 =====
   只接观感：不读写业务数据，不改浮层层表与返回键口径。 */
(function () {
  "use strict";
  function ready(fn) {
    if (document.readyState !== "loading") fn();
    else document.addEventListener("DOMContentLoaded", fn);
  }
  ready(function () {
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    /* -- 主题交叉淡入：切换瞬间铺一层旧主题底色 veil，再淡出露出新主题 -- */
    var BG = { light: "#f5f6f5", dark: "#111816" };
    var lastTheme = document.body.dataset.theme || "light";
    var veil = null, veilTimer = 0;
    new MutationObserver(function () {
      var t = document.body.dataset.theme || "light";
      if (t === lastTheme) return;
      var old = lastTheme; lastTheme = t;
      if (reduce.matches) return;
      if (veil) { veil.remove(); veil = null; clearTimeout(veilTimer); }
      veil = document.createElement("div");
      veil.className = "rt-theme-veil";
      veil.style.background = BG[old] || BG.light;
      document.body.appendChild(veil);
      requestAnimationFrame(function () {
        requestAnimationFrame(function () { if (veil) veil.classList.add("is-out"); });
      });
      veilTimer = setTimeout(function () { if (veil) { veil.remove(); veil = null; } }, 460);
    }).observe(document.body, { attributes: true, attributeFilter: ["data-theme"] });
    /* -- 找书：结果分批入场 + 非命中书脊暗化 -- */
    var box = document.getElementById("shelfFind");
    var input = document.getElementById("shelfFindIn");
    var list = document.getElementById("shelfFindList");
    var grid = document.getElementById("shelfGrid");
    if (!box || !input || !list || !grid) return;
    var dimRaf = 0;
    function syncDim() {
      var q = (input.value || "").trim().toLowerCase();
      var open = box.classList.contains("is-open");
      var hits = {};
      if (open && q) {
        Array.prototype.forEach.call(list.querySelectorAll(".sf-item"), function (el) {
          hits[el.getAttribute("data-id")] = 1;
        });
      }
      Array.prototype.forEach.call(grid.querySelectorAll(".spine"), function (sp) {
        var dim = !!(open && q) && !hits[sp.getAttribute("data-book")] &&
          (sp.textContent || "").toLowerCase().indexOf(q) < 0;
        sp.classList.toggle("is-dim", dim);
      });
    }
    function queueDim() {
      if (dimRaf) return;
      dimRaf = requestAnimationFrame(function () { dimRaf = 0; syncDim(); });
    }
    function stagger() {
      Array.prototype.forEach.call(list.querySelectorAll(".sf-item"), function (el, i) {
        el.style.animationDelay = (i * 30) + "ms";
      });
    }
    input.addEventListener("input", function () { stagger(); syncDim(); });
    new MutationObserver(function () { stagger(); queueDim(); }).observe(list, { childList: true });
    new MutationObserver(queueDim).observe(box, { attributes: true, attributeFilter: ["class"] });
    /* 层虚拟化会增删书脊：重画后补暗化；rAF 节流避免拖动期每帧全量扫 */
    new MutationObserver(queueDim).observe(grid, { childList: true, subtree: true });
    syncDim();
  });
})();

/* ===== 第三批动效接线（2026-12-25）：书脊→详情共享元素 zoom / 原有忙·完成微状态 / 近七日热条 =====
   只接观感：热条只读存档计数，不写业务数据；FLIP 只动画 #rtCard，不碰浮层层表。 */
(function () {
  "use strict";
  function ready(fn) {
    if (document.readyState !== "loading") fn();
    else document.addEventListener("DOMContentLoaded", fn);
  }
  ready(function () {
    var reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    /* -- 8 书脊 → 详情卡：从被点书脊的矩形 zoom 进卡面 -- */
    var lastSpineRect = null;
    document.addEventListener("click", function (e) {
      var sp = e.target && e.target.closest ? e.target.closest(".spine") : null;
      if (sp) {
        lastSpineRect = sp.getBoundingClientRect();
        setTimeout(function () { flipTry(0); }, 0);
      }
    }, true);
    var bs = document.getElementById("bookSheet");
    var flipTry = function (n) {
      if (!bs || !lastSpineRect || reduce.matches) return;
      if (!bs.classList.contains("is-open")) {
        if (n < 20) setTimeout(function () { flipTry(n + 1); }, 30);
        return;
      }
      var card = document.getElementById("rtCard");
      var host = bs.querySelector(".sheet-body");
      if (!card || !host || !card.animate) return;
      var r = host.getBoundingClientRect();
      /* 开层瞬间卡面可能还没量到布局：重试几帧，量到再 zoom */
      if ((!r.width || !r.height) && n < 20) { setTimeout(function () { flipTry(n + 1); }, 30); return; }
      if (!r.width || !r.height) return;
      var s = lastSpineRect;
      lastSpineRect = null;
      var sx = Math.max(.52, Math.min(.88, s.height / r.height)), sy = sx;
      var dx = (s.left + s.width / 2) - (r.left + r.width / 2);
      var dy = (s.top + s.height / 2) - (r.top + r.height / 2);
      card.animate([
        { transform: "translate(" + dx + "px," + dy + "px) scale(" + sx + "," + sy + ")", opacity: 0.35 },
        { transform: "translate(0,0) scale(1)", opacity: 1 }
      ], { duration: 365, easing: "cubic-bezier(.2,1.035,.28,1)" });
    };
    /* -- 10 记录页近七日热条（只读存档） -- */
    function renderHeat() {
      var head = document.querySelector(".tl-head");
      if (!head) return;
      var el = document.getElementById("rtHeat");
      if (!el) {
        el = document.createElement("div");
        el.id = "rtHeat";
        el.className = "rt-heat";
        el.setAttribute("aria-label", "近七日记录热度");
        head.appendChild(el);
      }
      var st = {};
      try { st = JSON.parse(localStorage.getItem("readtrace.v1") || "{}"); } catch (e) {}
      var notes = st.notes || [];
      var days = [];
      for (var i = 6; i >= 0; i--) {
        var d = new Date();
        d.setDate(d.getDate() - i);
        var key = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
        var n = notes.filter(function (x) { return String(x.ts || "").slice(0, 10).replace(/\./g, "-") === key; }).length;
        days.push({ n: n, label: (d.getMonth() + 1) + "/" + d.getDate() });
      }
      var max = 1;
      days.forEach(function (d) { if (d.n > max) max = d.n; });
      el.innerHTML = days.map(function (d) {
        var lv = d.n === 0 ? 0 : Math.ceil(d.n / max * 3);
        return '<i class="rt-heat-cell lv' + lv + '" title="' + d.label + " · " + d.n + ' 条"></i>';
      }).join("") + '<span class="rt-heat-lb">近七日</span>';
    }
    renderHeat();
    var tl = document.getElementById("timeline");
    if (tl) new MutationObserver(renderHeat).observe(tl, { childList: true, subtree: true });
  });
})();