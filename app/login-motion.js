/* Local, progressive decoration only. No auth handlers, input values or storage. */
(() => {
  'use strict';

  const scriptURL = document.currentScript && document.currentScript.src;
  const assetBase = new URL('./', scriptURL || window.location.href);
  const logoURL = new URL('assets/logo.svg', assetBase);
  // 形象分浅 / 深两套资产：深色底上那笔「迹」要用浅色墨，否则等于没画。
  const isDarkTheme = () => !!(document.body && document.body.getAttribute('data-theme') === 'dark');
  const welcomeURL = () => new URL(isDarkTheme() ? 'assets/xiaoji-welcome-dark.svg' : 'assets/xiaoji-welcome.svg', assetBase);
  const svgNS = 'http://www.w3.org/2000/svg';
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
  let instance = 0;

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function makeBrand(original) {
    const brand = element('div', 'lm-brand');
    const icon = original || element('img', 'lm-brand-icon');
    icon.src = logoURL.href;
    icon.alt = '';
    icon.width = 30;
    icon.height = 30;
    icon.draggable = false;
    icon.addEventListener('error', () => { icon.hidden = true; }, { once: true });
    const word = element('span', 'lm-wordmark', '阅迹');
    word.append(element('small', '', 'ReadTrace'));
    brand.append(icon, word);
    return brand;
  }

  function makeScene() {
    const el = element('div', 'lm-scene');
    el.setAttribute('aria-hidden', 'true');
    const rise = element('div', 'lm-rise');
    const mascot = element('div', 'lm-mascot');
    const image = element('img');
    image.alt = '';
    image.width = 190;
    image.height = 190;
    image.draggable = false;
    image.decoding = 'async';
    // Failed illustration downloads never cover, disable or delay the real form.
    image.addEventListener('error', () => {
      if (image.parentNode === mascot) el.hidden = true;
    }, { once: true });
    image.src = welcomeURL().href;
    mascot.append(image);
    rise.append(mascot);
    el.append(rise);
    return { el, rise, mascot, image, waveEpoch: -1, hand: null, eyes: null, pages: null };
  }

  function makeHero(original) {
    const hero = element('div', 'lm-hero');
    // Replace the old stand-alone brand in place, retaining that actual IMG node.
    if (original) original.replaceWith(hero);
    const scene = makeScene();
    hero.append(makeBrand(original), scene.el);
    return { hero, scene };
  }

  // Inlined artwork must exclude executable content and preserve unique paint IDs.
  async function loadLocalMascot() {
    const url = welcomeURL();
    if (!/^https?:$/.test(url.protocol) || url.origin !== window.location.origin) return null;
    try {
      /* XHR（非 fetch）：同源 SVG 资产加载，协议/origin 校验与体积/实体检查全保留 */
      const source = await new Promise((resolve) => {
        try {
          const xhr = new XMLHttpRequest();
          xhr.open('GET', url.href, true);
          xhr.responseType = 'text';
          xhr.onerror = () => resolve(null);
          xhr.onload = () => resolve(xhr.status === 200 ? xhr.responseText : null);
          try { xhr.send(null); } catch (e2) { resolve(null); }
        } catch (e) { resolve(null); }
      });
      if (!source) return null;
      if (source.length > 180000 || /<!DOCTYPE|<!ENTITY/i.test(source)) return null;
      const parsed = new DOMParser().parseFromString(source, 'image/svg+xml');
      const root = parsed.documentElement;
      if (parsed.querySelector('parsererror') || root.localName !== 'svg' || root.namespaceURI !== svgNS) return null;
      const tags = new Set([
        'svg', 'g', 'defs', 'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
        'linearGradient', 'radialGradient', 'stop', 'clipPath', 'mask', 'filter',
        'feDropShadow', 'feGaussianBlur', 'feOffset', 'feBlend', 'feComposite',
        'feFlood', 'feMerge', 'feMergeNode', 'feColorMatrix', 'title', 'desc'
      ]);
      const attributes = new Set([
        'xmlns', 'id', 'viewBox', 'width', 'height', 'x', 'y', 'x1', 'x2', 'y1', 'y2',
        'cx', 'cy', 'r', 'rx', 'ry', 'fx', 'fy', 'd', 'points', 'transform', 'opacity',
        'fill', 'fill-opacity', 'fill-rule', 'stroke', 'stroke-width', 'stroke-opacity',
        'stroke-linecap', 'stroke-linejoin', 'stroke-miterlimit', 'stroke-dasharray',
        'stroke-dashoffset', 'clip-rule', 'clip-path', 'clipPathUnits', 'mask', 'maskUnits',
        'maskContentUnits', 'gradientUnits', 'gradientTransform', 'spreadMethod',
        'offset', 'stop-color', 'stop-opacity', 'filter', 'filterUnits', 'primitiveUnits',
        'color-interpolation-filters', 'in', 'in2', 'result', 'dx', 'dy', 'stdDeviation',
        'flood-color', 'flood-opacity', 'mode', 'operator', 'k1', 'k2', 'k3', 'k4',
        'type', 'values', 'preserveAspectRatio'
      ]);
      for (const node of [root, ...root.querySelectorAll('*')]) {
        if (node.namespaceURI !== svgNS || !tags.has(node.localName)) {
          node.remove();
          continue;
        }
        for (const attr of [...node.attributes]) {
          const localPaint = /^url\(\s*['"]?#[\w:.-]+['"]?\s*\)$/i.test(attr.value);
          if (!attributes.has(attr.name) || (/url\s*\(/i.test(attr.value) && !localPaint)) {
            node.removeAttributeNode(attr);
          }
        }
      }
      if (!root.querySelector('[id="xj-right-hand"]')) return null;
      return root;
    } catch (_) {
      // The initial IMG is a complete static fallback, including on file://.
      return null;
    }
  }

  function inlineMascot(template, scene) {
    const svg = document.importNode(template, true);
    const prefix = `lm-xj-${++instance}-`;
    const nodes = [svg, ...svg.querySelectorAll('*')];
    for (const node of nodes) {
      for (const [id, part] of [['xj-right-hand', 'hand'], ['xj-eyes', 'eyes'], ['xj-page-corners', 'pages'], ['xj-ribbon', 'ribbon']]) {
        if (node.id === id) {
          const wrapper = document.createElementNS(svgNS, 'g');
          wrapper.setAttribute('data-xj-part', part);
          node.before(wrapper);
          wrapper.append(node);
        }
      }
      if (node.id) node.id = prefix + node.id;
      for (const attr of [...node.attributes]) {
        if (/url\s*\(/i.test(attr.value)) {
          node.setAttribute(attr.name, attr.value.replace(/url\(\s*['"]?#([\w:.-]+)['"]?\s*\)/gi, (_, id) => `url(#${prefix}${id})`));
        }
      }
    }
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    scene.mascot.replaceChildren(svg);
    scene.hand = svg.querySelector('[data-xj-part="hand"]');
    scene.eyes = svg.querySelector('[data-xj-part="eyes"]');
    scene.pages = svg.querySelector('[data-xj-part="pages"]');
    scene.el.hidden = false;
  }

  function motion(controller, target, frames, options) {
    if (!target || !target.animate || reduced.matches || document.hidden) return;
    const animation = target.animate(frames, options);
    controller.animations.push(animation);
    animation.finished.then(() => {
      const index = controller.animations.indexOf(animation);
      if (index !== -1) controller.animations.splice(index, 1);
    }).catch(() => {});
  }

  function wave(controller, scene) {
    if (!scene.hand || scene.waveEpoch === controller.epoch || scene.el.dataset.lmFocus === 'password') return;
    scene.waveEpoch = controller.epoch;
    motion(controller, scene.hand, [
      { transform: 'rotate(0deg)', offset: 0 },
      { transform: 'rotate(-13deg)', offset: .25 },
      { transform: 'rotate(8deg)', offset: .6 },
      { transform: 'rotate(0deg)', offset: 1 }
    ], { duration: 520, iterations: 2, delay: 220, easing: 'ease-in-out', fill: 'none' });
    motion(controller, scene.eyes, [
      { transform: 'scaleY(1)' },
      { transform: 'scaleY(.12)', offset: .45 },
      { transform: 'scaleY(1)' }
    ], { duration: 220, delay: 1100, easing: 'ease-in-out', fill: 'none' });
    motion(controller, scene.pages, [
      { transform: 'skewX(0deg) scaleY(1)' },
      { transform: 'skewX(-6deg) scaleY(.86)', offset: .4 },
      { transform: 'skewX(0deg) scaleY(1)' }
    ], { duration: 680, delay: 140, easing: 'ease-in-out', fill: 'none' });
  }

  function stop(controller) {
    controller.animations.forEach(animation => animation.cancel());
    controller.animations.length = 0;
  }

  function fieldLabels(sheet) {
    const fields = [['authEmail', '邮箱'], ['authPwd', '密码'], ['authInvite', '邀请码'], ['authRc', '恢复码']];
    for (const [id, title] of fields) {
      const input = sheet.querySelector(`#${id}`);
      if (!input || !input.parentElement.classList.contains('auth-field')) continue;
      if (input.parentElement.querySelector('label')) continue;
      const label = element('label', 'lm-field-label', title);
      label.htmlFor = id;
      input.before(label);
    }
  }

  function start() {
    const controllers = [];
    for (const id of ['obd', 'authSheet']) {
      const gate = document.getElementById(id);
      if (!gate || gate.dataset.lmReady === 'true') continue;
      gate.dataset.lmReady = 'true';
      const isPrimary = id === 'obd';
      const scenes = [];
      if (isPrimary) {
        const original = gate.querySelector('.obd-step[data-step="login"] .obd-brand');
        if (original) scenes.push(makeHero(original).scene);
        const welcome = gate.querySelector('[data-step="welcome"] .obd-art');
        if (welcome) {
          const scene = makeScene();
          welcome.classList.add('lm-welcome-decorated');
          welcome.append(scene.el);
          scenes.push(scene);
        }
      } else {
        const title = gate.querySelector('#authTitle');
        if (title) {
          const decoration = makeHero();
          title.before(decoration.hero);
          scenes.push(decoration.scene);
        }
        fieldLabels(gate);
      }
      const controller = { gate, scenes, active: [], animations: [], epoch: 0, key: '' };
      controllers.push(controller);
      const shown = selector => {
        const node = gate.querySelector(selector);
        return !!node && !node.hidden;
      };
      const focus = () => {
        // Inspect focus/type only. Never inspect the contents of any input.
        const current = document.activeElement;
        const inside = current && gate.contains(current) && current.matches('input');
        const state = inside ? (current.type === 'password' ? 'password' : 'input') : '';
        scenes.forEach(scene => {
          scene.el.dataset.lmFocus = state;
          if (state === 'password' && scene.eyes) scene.eyes.getAnimations().forEach(animation => animation.cancel());
        });
      };
      controller.sync = () => {
        const step = isPrimary ? gate.querySelector('.obd-step.is-on') : gate.querySelector('.auth-panel');
        const mode = shown(isPrimary ? '#obInviteWrap' : '#authInviteWrap') ? 'register'
          : shown(isPrimary ? '#obRcWrap' : '#authRcWrap') ? 'recover'
          : (!isPrimary && !shown('#authToRegister') && !shown('#authToLogin')) ? 'rotate' : 'login';
        const device = shown(isPrimary ? '#obDevWrap' : '#authDevWrap');
        gate.dataset.lmMode = mode;
        gate.dataset.lmDevice = String(device);
        const active = gate.classList.contains('is-open') && !gate.hidden && gate.getAttribute('aria-hidden') !== 'true'
          && step && !step.hidden && step.getAttribute('aria-hidden') !== 'true' && !document.hidden;
        const key = active ? `${step.dataset.step || 'sheet'}:${mode}:${device}:${reduced.matches}` : '';
        focus();
        if (key === controller.key) return;
        controller.key = key;
        controller.epoch++;
        stop(controller);
        controller.active = active ? scenes.filter(scene => step.contains(scene.el)) : [];
        if (!active || reduced.matches) return;
        for (const scene of controller.active) {
          motion(controller, scene.rise, [
            { transform: 'translateY(12px) rotate(-3deg) scale(.97)', opacity: 0, offset: 0 },
            { transform: 'translateY(-3px) rotate(1deg) scale(1)', opacity: 1, offset: .64 },
            { transform: 'translateY(0) rotate(0deg) scale(1)', opacity: 1, offset: 1 }
          ], { duration: 860, easing: 'cubic-bezier(.2, .75, .25, 1)', fill: 'none' });
          wave(controller, scene);
        }
      };
      // Observe only existing gate/mode/step attributes, not document text or inputs.
      const observer = new MutationObserver(controller.sync);
      const observed = [gate, ...gate.querySelectorAll(isPrimary
        ? '.obd-step, #obInviteWrap, #obRcWrap, #obDevWrap'
        : '.auth-panel, #authInviteWrap, #authRcWrap, #authDevWrap, #authToRegister, #authToLogin')];
      observed.forEach(node => observer.observe(node, {
        attributes: true, attributeFilter: ['class', 'hidden', 'aria-hidden', 'data-mode']
      }));
      gate.addEventListener('focusin', focus);
      gate.addEventListener('focusout', () => queueMicrotask(focus));
      controller.sync();
    }

    /* #223 落地注：原型的「强改 #launchCover src」在这里删掉 —— 落地版 markup 已
       直接挂 assets/logo.svg，再赋一遍同名 src 是冗余；而单文件可编辑版把该 img
       内嵌成了 data URI，运行时改回外链字面量会把图打断成 404（探针截图实证）。 */
    if (!controllers.length) return;
    const syncAll = () => controllers.forEach(controller => controller.sync());
    document.addEventListener('visibilitychange', syncAll);
    window.addEventListener('pagehide', () => controllers.forEach(stop));
    window.addEventListener('pageshow', syncAll);
    if (reduced.addEventListener) reduced.addEventListener('change', syncAll);
    else reduced.addListener(syncAll);

    const applyMascot = template => {
      for (const controller of controllers) {
        for (const scene of controller.scenes) {
          inlineMascot(template, scene);
          if (controller.active.includes(scene) && !reduced.matches && !document.hidden) wave(controller, scene);
        }
      }
    };
    loadLocalMascot().then(template => {
      if (!template) return;
      applyMascot(template);
    }).catch(() => {});

    /* 深浅主题切换：形象是两份资产，深色版要把那笔「迹」翻成浅色墨。
       同源内联成功就重新内联一份；单文件版取不到内联（走 <img>）时直接换 src。 */
    let lastDark = isDarkTheme();
    const themeObserver = new MutationObserver(() => {
      const dark = isDarkTheme();
      if (dark === lastDark) return;
      lastDark = dark;
      for (const controller of controllers) {
        for (const scene of controller.scenes) {
          if (scene.image && scene.image.isConnected) scene.image.src = welcomeURL().href;
        }
      }
      loadLocalMascot().then(template => {
        if (!template) return;
        applyMascot(template);
      }).catch(() => {});
    });
    themeObserver.observe(document.body, { attributes: true, attributeFilter: ['data-theme'] });
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();
