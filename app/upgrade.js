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
      var sheen = document.createElement("span");
      sheen.className = "rt-sheen";
      var band = document.createElement("i");
      sheen.appendChild(band);
      bar.appendChild(sheen);
      var lastIdx = -1;
      var flyAnim = null;
      var motionPreference = window.matchMedia("(prefers-reduced-motion: reduce)");
      var place = function (x) { lens.style.transform = "translateX(" + x + "px)"; };
      var syncLens = function () {
        var idx = 0;
        tabs.forEach(function (t, i) { if (t.classList.contains("is-on")) idx = i; });
        document.body.dataset.rtTab = tabs[idx].getAttribute("data-tab");
        var x1 = idx * 44;
        if (idx === lastIdx) { emitState(); return; }
        var prev = lastIdx;
        lastIdx = idx;
        emitState();
        var lite = document.documentElement.classList.contains("rt-lite");
        if (prev < 0 || motionPreference.matches || lite || !lens.animate) {
          if (flyAnim) { flyAnim.cancel(); flyAnim = null; }
          lens.classList.remove("is-fly");
          place(x1); return;
        }
        /* 视频1 的切页特效：透镜苏醒 → 拉伸桥接两页 → 落位收缩 + 涟漪 + 扫光 */
        var x0 = prev * 44;
        if (flyAnim) {
          try { x0 = new DOMMatrixReadOnly(getComputedStyle(lens).transform).m41; } catch (e) {}
          flyAnim.cancel(); flyAnim = null;
          lens.classList.remove("is-fly");
        }
        var dir = x1 > x0 ? 1 : -1;
        var minX = Math.min(x0, x1);
        var span = (Math.abs(x1 - x0) + 42) / 42;
        lens.style.transformOrigin = dir > 0 ? "left center" : "right center";
        lens.classList.add("is-fly");
        flyAnim = lens.animate([
          { transform: "translateX(" + x0 + "px) scale(1,1)", offset: 0 },
          { transform: "translateX(" + minX + "px) scale(" + span + ",.9)", offset: .38 },
          { transform: "translateX(" + (x1 - 5 * dir) + "px) scale(1.1,1.06)", offset: .72 },
          { transform: "translateX(" + x1 + "px) scale(1,1)", offset: 1 }
        ], { duration: 560, easing: "cubic-bezier(.45,.05,.35,1)" });
        flyAnim.onfinish = function () {
          lens.classList.remove("is-fly");
          lens.style.transformOrigin = "center";
          place(x1);
          if (flyAnim) { flyAnim.cancel(); flyAnim = null; }
        };
        var rip = document.createElement("span");
        rip.className = "rt-rip";
        rip.style.left = (5 + x1) + "px";
        rip.style.top = "4px";
        rip.style.opacity = "0";
        bar.appendChild(rip);
        var ra = rip.animate([
          { transform: "scale(1)", opacity: .75 },
          { transform: "scale(1.45)", opacity: 0 }
        ], { duration: 520, delay: 260, easing: "cubic-bezier(.2,.6,.3,1)" });
        ra.onfinish = function () { rip.remove(); };
        band.animate([
          { transform: "skewX(-18deg) translateX(0)", opacity: 0 },
          { transform: "skewX(-18deg) translateX(60px)", opacity: 1, offset: .25 },
          { transform: "skewX(-18deg) translateX(" + (bar.offsetWidth + 90) + "px)", opacity: 0 }
        ], { duration: 620, easing: "cubic-bezier(.4,.1,.3,1)" });
        var ic = tabs[idx].querySelector(".tab-ic");
        if (ic && ic.animate) ic.animate([
          { transform: "scale(.88)" },
          { transform: "scale(1.08)", offset: .6 },
          { transform: "scale(1)" }
        ], { duration: 340, delay: 240, easing: "cubic-bezier(.34,1.4,.44,1)", fill: "backwards" });
      };
      syncLens();
      new MutationObserver(syncLens).observe(bar, { subtree: true, attributes: true, attributeFilter: ["class"] });
      bar.addEventListener("click", function () { setTimeout(syncLens, 0); });
    }

    /* ---- 书架筛选 chips 移入内容首行 ---- */
    var filter = document.getElementById("shelfFilter");
    var scroll = document.getElementById("shelfScroll");
    if (filter && scroll && filter.parentElement.classList.contains("pg-head")) {
      var wrap = document.createElement("div");
      wrap.className = "rt-filter";
      wrap.appendChild(filter);
      scroll.parentElement.insertBefore(wrap, scroll);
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
      if (!sh || sh.querySelector(":scope > .sheet-close")) return;
      var body = sh.querySelector(".sheet-body");
      var x = document.createElement("button");
      x.className = "sheet-close"; x.type = "button"; x.textContent = "✕";
      x.setAttribute("aria-label", "关闭");
      x.addEventListener("click", function () { var m = document.getElementById(p[1]); if (m) m.click(); });
      sh.appendChild(x);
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
      new MutationObserver(place).observe(body, { attributes: true, attributeFilter: ["style"] });
      if (window.ResizeObserver) new ResizeObserver(place).observe(body);
      place();
    });
    emitState();
  });
})();