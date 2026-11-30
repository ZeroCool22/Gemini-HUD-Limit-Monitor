// ==UserScript==
// @name         Gemini HUD Limit Monitor
// @namespace    gemini-quota-hud
// @version      1.0
// @description  Muestra siempre visible el uso de tu plan Gemini (Uso actual %, Límite semanal %, restablecimientos) sin abrir el panel de /usage. Lee el preload SSR directo de /usage con fetch() silencioso al enviar mensajes, al pulsar ↻ y cada 5 min.
// @author       ZeroCool22
// @match        https://gemini.google.com/*
// @grant        GM_addStyle
// @grant        GM_openInTab
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addValueChangeListener
// @license      MIT
// @grant        window.close
// ==/UserScript==

(function () {
  'use strict';

  const TAG = '[GMH]';
  const VERSION = '0.8.3';
  const LS_KEY = 'gmh-state-v2'; // v2: descarta estados viejos (ej. semana "480 %" corrupta)
  const GM_KEY = 'gmh-latest-v1';
  const BG_PARAM = 'gmh_bg';
  const REFRESH_MIN = 5;          // minutos entre refrescos automáticos
  const BG_TTL_MS = 20000;        // se cierra la pestaña en background si no responde
  const SCRAPE_MS = 3000;         // sondeo del DOM propio
  const FIRST_FETCH_MS = 2500;    // primer refresco automático tras cargar
  const POST_SEND_SETTLE_MS = 2000;// margen tras terminar la respuesta para consultar /usage
  const isBgTab = new URLSearchParams(location.search).has(BG_PARAM);

  // ----------------------- TAMAÑO Y TRANSPARENCIA ----------------------------
  const ZOOM_MIN = 0.8;           // escala mínima del overlay
  const ZOOM_MAX = 1.6;           // escala máxima del overlay
  const ZOOM_STEP = 0.1;          // salto por click / muesca de rueda
  const OPACITY_LEVELS = [1, .85, .7, .55]; // niveles que rota la tuerca

  // Tuerca (hexágono + agujero) como SVG construido con createElementNS:
  // NUNCA con innerHTML — la CSP de gemini.google.com activa Trusted Types
  // y con ella el setter de innerHTML lanza TypeError. createElementNS y
  // setAttribute no son "sinks" de Trusted Types, así que siempre funcionan.
  // Nítida a cualquier escala y hereda el color del texto vía currentColor.
  function buildNutSvg(size) {
    const NS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('width', String(size));
    svg.setAttribute('height', String(size));
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '2');
    svg.setAttribute('stroke-linejoin', 'round');
    const path = document.createElementNS(NS, 'path');
    path.setAttribute('d', 'M12 2 L20.5 7 V17 L12 22 L3.5 17 V7 Z');
    const hole = document.createElementNS(NS, 'circle');
    hole.setAttribute('cx', '12');
    hole.setAttribute('cy', '12');
    hole.setAttribute('r', '4');
    svg.appendChild(path);
    svg.appendChild(hole);
    return svg;
  }

  // --------------------------- IDIOMA (i18n) ---------------------------------
  // Detecta el idioma real de la interfaz de Gemini en la página actual:
  // atributo lang del <html> (ej. "es", "es-419", "en", "en-US"), parámetro ?hl=
  // o señales de texto en el DOM si hiciera falta, con fallback a navigator.language.
  function detectLang(doc) {
    doc = doc || document;
    let l = '';
    try { l = (doc.documentElement && (doc.documentElement.getAttribute('lang') || doc.documentElement.lang)) || ''; } catch (_) { }
    if (!l) {
      try { l = new URLSearchParams(location.search).get('hl') || ''; } catch (_) { }
    }
    if (!l) { try { l = navigator.language || ''; } catch (_) { } }
    l = String(l).toLowerCase();
    if (l.indexOf('en') === 0) return 'en';
    return 'es'; // español: default (cualquier otro idioma cae acá)
  }

  const I18N = {
    es: {
      title: 'Límites de uso',
      today: 'Hoy',
      week: 'Semana',
      weekShort: 'Sem',
      seen: 'visto',
      refreshTitle: 'Actualizar ahora',
      minTitle: 'Minimizar',
      zoomInTitle: 'Agrandar overlay',
      zoomOutTitle: 'Achicar overlay',
      opacityTitle: 'Transparencia',
      noData: 'Sin datos todavía. El primer refresco automático debería traerlos en unos segundos (o abrí gemini.google.com/usage).',
    },
    en: {
      title: 'Usage limits',
      today: 'Today',
      week: 'Week',
      weekShort: 'Wk',
      seen: 'seen',
      refreshTitle: 'Refresh now',
      minTitle: 'Minimize',
      zoomInTitle: 'Bigger overlay',
      zoomOutTitle: 'Smaller overlay',
      opacityTitle: 'Transparency',
      noData: 'No data yet. The first automatic refresh should bring them in a few seconds (or open gemini.google.com/usage).',
    },
  };

  // Traducción según el idioma guardado en el estado (o el detectado).
  // Con fallback defensivo: un idioma desconocido no debe romper el HUD.
  function tr(key) {
    const lang = (typeof state !== 'undefined' && state && state.lang) || detectLang();
    const dict = I18N[lang] || I18N.es;
    return dict[key] || I18N.es[key] || key;
  }

  let isTop = true;
  try { isTop = (window.top === window); } catch (_) { isTop = false; }

  log('iniciado (v' + VERSION + ') en ' + location.pathname + (isTop ? ' [top]' : ' [iframe]'));

  // ---------------------------- ESTADO --------------------------------------
  const state = {
    plan: null,          // "PRO"
    cur: null,           // "2 %"
    curReset: null,      // "Se restablece a las 19:48"
    week: null,          // "0 %"
    weekReset: null,     // "Se restablece el 2 dic a las 22:48"
    updated: null,       // "Actualizado justo ahora" / "Updated just now"
    at: null,            // timestamp de captura
    source: null,        // 'dom' | 'iframe' | 'localStorage'
    lang: null,          // 'es' | 'en' (idioma de la página detectado)
    zoom: 1,             // escala del overlay (0.8 – 1.6)
    opacity: 1,          // opacidad del overlay (1 / .85 / .7 / .55)
    pos: null,           // posición guardada { left, top } en px
  };

  try {
    const saved = JSON.parse(localStorage.getItem(LS_KEY) || 'null');
    if (saved && saved.at) {
      Object.assign(state, saved, { source: 'localStorage' });
      log('estado recuperado de localStorage:', state.cur, '/', state.week);
    }
  } catch (_) { /* localStorage bloqueado: seguir sin persistencia */ }

  // Siempre priorizar el idioma actual de la interfaz de Gemini sobre el guardado en localStorage.
  state.lang = detectLang();
  // Sanitizar preferencias visuales restauradas de localStorage.
  if (!(state.zoom >= ZOOM_MIN && state.zoom <= ZOOM_MAX)) state.zoom = 1;
  if (!OPACITY_LEVELS.some((v) => Math.abs(v - state.opacity) < .01)) state.opacity = 1;
  log('idioma detectado:', state.lang);

  function save() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state)); } catch (_) { }
  }

  function log(...args) {
    try { console.log(TAG, ...args); } catch (_) { }
  }

  // -------------------------- SCRAPING --------------------------------------
  // Funciona igual en la página /usage directa o dentro del iframe oculto.
  // Porcentaje PRECISO: busca un nodo strong/span cuyo texto sea exactamente
  // "N % usado" (es) o "N% used" (en). Evita el bug de la v0.4 donde "…22:48"
  // + "0 % usado" se concatenaban sin espacio ("22:480 % usado") y el regex
  // devolvía 480 %.
  function pctIn(container) {
    if (!container) return null;
    for (const s of container.querySelectorAll('strong, span')) {
      const m = /^\s*([\d.,]+)\s*%\s*(?:usado|used)\s*$/i.exec(s.textContent || '');
      if (m) return m[1] + ' %';
    }
    return pct(container.textContent); // fallback
  }

  // Fallback sobre texto plano: exige límite de 1-3 dígitos y separación
  // previa (espacio o inicio) para no engullir dígitos de horas ("22:480").
  function pct(text) {
    const m = /(?:^|\s)([\d.,]{1,6})\s*%\s*(?:usado|used)/i.exec(text || '');
    return m ? m[1].replace(/\s+/g, '') + ' %' : null;
  }

  function resetText(text) {
    // Español: "Se restablece …" · Inglés: "Resets at/on …"
    const m = /((?:Se restablece|Resets?)[^%]*?)(?=\s*[\d.,]+\s*%\s*(?:usado|used)|$)/i.exec(text || '');
    return m ? m[1].trim() : null;
  }

  // Igual que pctIn pero para el texto "Se restablece…" / "Resets…":
  // busca el span propio.
  function resetIn(container) {
    if (!container) return null;
    for (const s of container.querySelectorAll('span, strong, p')) {
      const t = (s.textContent || '').trim();
      if (/^(?:Se restablece|Resets?\b)/i.test(t) && t.length < 80) return t;
    }
    return resetText(container.textContent);
  }

  // Quita el prefijo y conectores para dejar el reset compacto: "(10:48)" o "(2 dic 22:48)".
  function stripResetPrefix(s) {
    return (s || '')
      .replace(/^(?:Se restablece|Resets?)\s*/i, '')
      .replace(/\b(?:a la\(s\)|a las|el|at|on)\s+/gi, '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  function scrape(doc) {
    // doc: el documento a rastrear. Por defecto el propio; el padre puede
    // pasarle el contentDocument del iframe (misma origen → legible).
    doc = doc || document;
    const foreign = doc !== document;
    const cur = doc.querySelector('[data-testid="current-usage"]');
    if (!cur) return false;
    const week = doc.querySelector('[data-testid="weekly-usage"]');
    const upd = doc.querySelector('[data-testid="usage-updated"]');

    const next = {
      cur: pctIn(cur) || state.cur,
      curReset: resetIn(cur) || state.curReset,
      week: week ? (pctIn(week) || state.week) : state.week,
      weekReset: week ? (resetIn(week) || state.weekReset) : state.weekReset,
      updated: upd ? upd.textContent.trim() : state.updated,
      plan: state.plan,
      at: Date.now(),
      source: isBgTab ? 'bg-tab' : (foreign || !isTop ? 'iframe' : 'dom'),
      lang: detectLang(doc), // el idioma de /usage manda (es la fuente de los datos)
    };

    // Badge de plan ("PRO") en el encabezado, si está renderizado.
    if (!next.plan) {
      for (const span of doc.querySelectorAll('header span')) {
        const t = (span.textContent || '').trim();
        if (/^(PRO|ULTRA|FREE|AI PRO|AI ULTRA)$/i.test(t)) { next.plan = t.toUpperCase(); break; }
      }
    }

    const changed =
      next.cur !== state.cur || next.week !== state.week ||
      next.curReset !== state.curReset || next.weekReset !== state.weekReset;

    Object.assign(state, next);
    if (changed || !state.at) log('capturado:', JSON.stringify({
      plan: state.plan, cur: state.cur, curReset: state.curReset,
      week: state.week, weekReset: state.weekReset, updated: state.updated,
    }));

    save();
    if (typeof GM_setValue === 'function') {
      try {
        const { zoom, opacity, pos, ...dataOnly } = state;
        GM_setValue(GM_KEY, JSON.stringify(dataOnly));
      } catch (_) { }
    }
    if (!isBgTab) render();
    return true;
  }

  // -------------------------- HUD (top only) --------------------------------
  let hud = null, hudBody = null, hudBox = null, titleSpan = null, btnGear = null, btnRefresh = null, opacityPanel = null;

  // Aplica la escala y la opacidad guardadas en el estado al box del HUD.
  // Escala con transform (NO con la propiedad CSS zoom): zoom sobre un
  // elemento position:fixed se comporta de forma inconsistente entre
  // navegadores/versiones y puede dejar el overlay fuera de la pantalla.
  function applyView() {
    if (!hudBox) return;
    hudBox.style.setProperty('transform', 'scale(' + state.zoom + ')');
    hudBox.style.setProperty('transform-origin', 'top right');
    hudBox.style.setProperty('opacity', String(state.opacity));
    if (state.pos && Number.isFinite(state.pos.left) && Number.isFinite(state.pos.top)) {
      const maxL = Math.max(0, window.innerWidth - 60);
      const maxT = Math.max(0, window.innerHeight - 40);
      const l = Math.max(-200, Math.min(maxL, state.pos.left));
      const t = Math.max(0, Math.min(maxT, state.pos.top));
      hudBox.style.setProperty('left', l + 'px');
      hudBox.style.setProperty('top', t + 'px');
      hudBox.style.setProperty('right', 'auto');
    }
    if (btnGear) {
      btnGear.title = tr('opacityTitle') + ': ' + Math.round(state.opacity * 100) + '%';
    }
    renderOpacityPanel();
  }

  function setZoom(z) {
    const nz = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));
    if (nz === state.zoom) return;
    state.zoom = nz;
    applyView(); save();
    log('zoom del overlay:', Math.round(nz * 100) + '%');
  }

  // Marca en el panel cuál de los 4 niveles está activo.
  function renderOpacityPanel() {
    if (!opacityPanel) return;
    for (const b of opacityPanel.querySelectorAll('button')) {
      const v = parseFloat(b.getAttribute('data-op')) || 1;
      const active = Math.abs(v - state.opacity) < .01;
      b.style.setProperty('background', active ? 'rgba(138,180,248,.28)' : 'rgba(255,255,255,.08)');
      b.style.setProperty('color', active ? '#8ab4f8' : '#e8eaed');
      b.style.setProperty('border', '1px solid ' + (active ? 'rgba(138,180,248,.55)' : 'rgba(255,255,255,.2)'));
      b.style.setProperty('font-weight', active ? '700' : '400');
    }
  }

  // Abre / cierra el panel de transparencia (click en la tuerca).
  function toggleOpacityPanel() {
    if (!opacityPanel) return;
    const show = opacityPanel.style.display === 'none' || !opacityPanel.style.display;
    opacityPanel.style.setProperty('display', show ? 'flex' : 'none');
    if (show) renderOpacityPanel();
    log('panel de transparencia:', show ? 'abierto' : 'cerrado');
  }

  function setOpacity(v) {
    state.opacity = v;
    applyView(); save();
    renderOpacityPanel();
    log('transparencia del overlay:', Math.round((1 - v) * 100) + '%');
  }

  function el(tag, text) {
    const n = document.createElement(tag);
    if (text != null) n.textContent = text;
    return n;
  }

  function styleEl(n, props) {
    for (const [k, v] of Object.entries(props)) n.style.setProperty(k, v);
    return n;
  }

  function buildHud() {
    if (hud || !document.body) return;
    hud = el('div');
    hud.id = 'gmh-hud';
    // Shadow DOM: aísla el HUD del CSS de la página.
    const root = hud.attachShadow ? hud.attachShadow({ mode: 'open' }) : hud;

    const box = styleEl(el('div'), {
      position: 'fixed', top: '14px', right: '14px', 'z-index': '2147483600',
      background: 'rgba(24,26,32,.95)', color: '#e8eaed',
      font: '12px/1.5 system-ui, sans-serif',
      padding: '8px 10px', 'border-radius': '10px',
      border: '1px solid rgba(255,255,255,.18)',
      'box-shadow': '0 4px 16px rgba(0,0,0,.45)',
      'user-select': 'none', 'min-width': '190px', 'max-width': '300px',
      cursor: 'move',
    });
    hudBox = box;

    // 1) Montar el overlay ANTES de construir el resto: si algo de lo que
    //    sigue lanzara un error en algún entorno, el HUD igualmente aparece.
    hudBody = el('div');
    styleEl(hudBody, { 'margin-top': '4px' });
    box.append(hudBody);
    root.appendChild(box);
    (document.body || document.documentElement).appendChild(hud);

    // 2) Barra de título + botones + arrastre. El título se inserta ANTES de
    //    crear los botones y cada botón va en su propio try/catch: si uno
    //    fallara por cualquier razón, los demás y el título sobreviven.
    try {
      const title = styleEl(el('div'), {
        display: 'flex', 'justify-content': 'space-between',
        'align-items': 'center', gap: '8px', 'font-weight': '600',
      });
      titleSpan = el('span', tr('title'));
      title.appendChild(titleSpan);
      const btns = el('span');
      title.appendChild(btns);
      box.insertBefore(title, box.firstChild); // ya visible aunque algo falle después

      // Fábrica a prueba de balas: un botón que explota no borra a los otros.
      const mkBtn = (make, name) => {
        let b = null;
        try { b = make(); btns.appendChild(b); }
        catch (e) { log('error creando el botón "' + name + '":', e && e.message); }
        return b;
      };

      const btnZoomOut = mkBtn(() => {
        const b = styleEl(el('span', 'A−'), { cursor: 'pointer', padding: '0 5px' });
        b.title = tr('zoomOutTitle');
        return b;
      }, 'achicar');
      const btnZoomIn = mkBtn(() => {
        const b = styleEl(el('span', 'A+'), { cursor: 'pointer', padding: '0 5px' });
        b.title = tr('zoomInTitle');
        return b;
      }, 'agrandar');
      btnGear = mkBtn(() => {
        const g = styleEl(el('span'), {
          cursor: 'pointer', padding: '0 6px',
          display: 'inline-flex', 'align-items': 'center',
        });
        try {
          g.appendChild(buildNutSvg(12)); // createElementNS: compatible con Trusted Types
        } catch (_) {
          g.textContent = '⬡'; // fallback de texto si createElementNS faltara
        }
        return g;
      }, 'tuerca');
      btnRefresh = mkBtn(() => {
        const b = styleEl(el('span', '↻'), { cursor: 'pointer', padding: '0 6px' });
        b.title = tr('refreshTitle');
        return b;
      }, 'refresco');
      const btnMin = mkBtn(() => {
        const b = styleEl(el('span', '–'), { cursor: 'pointer', padding: '0 6px' });
        b.title = tr('minTitle');
        return b;
      }, 'minimizar');

      // Panel de transparencia: mini-ventana con los 4 niveles. Vive dentro
      // del propio HUD (posición/estilo ya resueltos por el box) y arranca
      // oculto; la tuerca lo muestra y lo cierra.
      opacityPanel = styleEl(el('div'), {
        display: 'none', 'margin-top': '6px', 'padding-top': '6px',
        'border-top': '1px solid rgba(255,255,255,.15)',
        'flex-wrap': 'wrap', gap: '5px', 'align-items': 'center',
      });
      opacityPanel.appendChild(styleEl(el('span', tr('opacityTitle')), {
        'font-weight': '600', 'font-size': '11px', opacity: '.8',
        'margin-right': '2px',
      }));
      for (const v of OPACITY_LEVELS) {
        const b = el('button', Math.round(v * 100) + '%');
        b.type = 'button';
        b.setAttribute('data-op', String(v));
        styleEl(b, {
          cursor: 'pointer', font: '11px system-ui, sans-serif',
          padding: '2px 8px', 'border-radius': '999px',
          background: 'rgba(255,255,255,.08)', color: '#e8eaed',
          border: '1px solid rgba(255,255,255,.2)',
        });
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          setOpacity(v);
        });
        opacityPanel.appendChild(b);
      }
      box.insertBefore(opacityPanel, hudBody); // entre la barra de título y los datos
      renderOpacityPanel();

      // Arrastrar. Con transform-origin "top right" la esquina superior
      // derecha queda fija al escalar, así que el borde izquierdo visual
      // está desplazado (scale-1) * anchoLayout; el arrastre lo compensa
      // para no dar saltos con ninguna escala.
      let grabX = 0, grabY = 0, dragging = false, moved = false;
      box.addEventListener('pointerdown', (e) => {
        if (btns && btns.contains(e.target)) return; // no arrastrar desde los botones
        dragging = true; moved = false;
        const r = box.getBoundingClientRect();
        grabX = e.clientX - r.left; grabY = e.clientY - r.top;
      });
      // Ctrl + rueda sobre el HUD: ajustar el tamaño.
      box.addEventListener('wheel', (e) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        setZoom(state.zoom + (e.deltaY < 0 ? ZOOM_STEP : -ZOOM_STEP));
      }, { passive: false });
      window.addEventListener('pointermove', (e) => {
        if (!dragging) return;
        moved = true;
        const layoutW = box.offsetWidth; // ancho de layout (sin escalar)
        box.style.setProperty('left', (e.clientX - grabX + (state.zoom - 1) * layoutW) + 'px');
        box.style.setProperty('top', (e.clientY - grabY) + 'px');
        box.style.setProperty('right', 'auto');
      });
      window.addEventListener('pointerup', () => {
        if (!dragging) return;
        dragging = false;
        if (moved) {
          const left = parseFloat(box.style.left);
          const top = parseFloat(box.style.top);
          if (Number.isFinite(left) && Number.isFinite(top)) {
            state.pos = { left: Math.round(left), top: Math.round(top) };
            save();
          }
        }
      });

      // Click fuera del HUD cierra el panel. Dentro del shadow DOM el
      // e.target en el document está retargeteado al host, así que se usa
      // composedPath (ruta real sin retargetear).
      document.addEventListener('pointerdown', (e) => {
        if (!opacityPanel || opacityPanel.style.display === 'none') return;
        const path = (e.composedPath && e.composedPath()) || [];
        if (path.indexOf(box) === -1) {
          opacityPanel.style.setProperty('display', 'none');
          log('panel de transparencia: cerrado (click fuera)');
        }
      });

      let minimized = false;
      if (btnMin) btnMin.addEventListener('click', () => {
        minimized = !minimized;
        hudBody.style.setProperty('display', minimized ? 'none' : 'block');
        if (minimized && opacityPanel) opacityPanel.style.setProperty('display', 'none');
        btnMin.textContent = minimized ? '+' : '–';
      });
      if (btnZoomIn) btnZoomIn.addEventListener('click', () => setZoom(state.zoom + ZOOM_STEP));
      if (btnZoomOut) btnZoomOut.addEventListener('click', () => setZoom(state.zoom - ZOOM_STEP));
      if (btnGear) btnGear.addEventListener('click', toggleOpacityPanel);
      if (btnRefresh) btnRefresh.addEventListener('click', () => { log('refresco manual'); refreshUsage(true); });
    } catch (e) {
      log('error construyendo la barra del HUD:', e && e.message);
    }

    // Preferencias visuales restauradas de localStorage (escala / opacidad).
    applyView();

    log('HUD creado');
    render();
  }

  function fmtTime(ts) {
    try {
      const isEn = state.lang === 'en';
      return new Date(ts).toLocaleTimeString(isEn ? 'en-US' : 'es-AR', {
        hour: isEn ? 'numeric' : '2-digit',
        minute: '2-digit',
        hour12: isEn,
      }).replace(/\b(AM|PM)\b/g, (m) => m.toLowerCase());
    } catch (_) { return ''; }
  }

  // ------------------------ SEMÁFORO DE COLORES ------------------------------
  // Convierte "2 %" / "12,5 %" → 2 / 12.5 (null si no se puede parsear).
  function pctNum(str) {
    if (str == null) return null;
    const v = parseFloat(String(str).replace(',', '.'));
    return isNaN(v) ? null : Math.max(0, Math.min(100, v));
  }

  // Nivel de uso: 'ok' < 50 %, 'mid' 50-79 %, 'high' >= 80 %.
  function usageLevel(p) {
    if (p == null) return 'ok';
    if (p >= 80) return 'high';
    if (p >= 50) return 'mid';
    return 'ok';
  }

  // Paleta Material dark de Google: verde / amarillo / rojo + emoji de estado.
  const LEVEL_COLORS = {
    ok: { text: '#81c995', bg: 'rgba(129,201,149,.16)', border: 'rgba(129,201,149,.35)', emoji: '😎' },
    mid: { text: '#fdd663', bg: 'rgba(253,214,99,.16)', border: 'rgba(253,214,99,.35)', emoji: '😐' },
    high: { text: '#f28b82', bg: 'rgba(242,139,130,.18)', border: 'rgba(242,139,130,.4)', emoji: '💀' },
  };

  function usageColor(p) {
    return LEVEL_COLORS[usageLevel(p)].text;
  }

  function usageEmoji(p) {
    return LEVEL_COLORS[usageLevel(p)].emoji;
  }

  // Mini barra de progreso con el color del semáforo.
  function usageBar(p) {
    const wrap = styleEl(el('div'), {
      background: 'rgba(255,255,255,.12)', height: '5px',
      'border-radius': '3px', margin: '5px 0 3px', overflow: 'hidden',
    });
    const fill = styleEl(el('div'), {
      height: '100%', width: (p == null ? 0 : p) + '%',
      background: usageColor(p), 'border-radius': '3px',
      transition: 'width .4s ease, background .4s ease',
    });
    wrap.appendChild(fill);
    return wrap;
  }

  function render() {
    if (!hudBody) return;
    const liveLang = detectLang();
    if (liveLang !== state.lang) state.lang = liveLang;
    if (titleSpan) titleSpan.textContent = tr('title');
    hudBody.textContent = '';
    if (state.cur == null) {
      hudBody.appendChild(el('div', tr('noData')));
      return;
    }
    const curPct = pctNum(state.cur);
    const weekPct = pctNum(state.week);

    // Línea 1: badge del plan + "Hoy:" (naranja) + "X %" + hora de restablecimiento.
    const line1 = styleEl(el('div'), {
      'font-size': '15px', 'font-weight': '600', display: 'flex',
      'align-items': 'baseline', gap: '6px', 'flex-wrap': 'wrap',
    });
    if (state.plan) {
      line1.appendChild(styleEl(el('span', state.plan), {
        background: 'rgba(138,180,248,.16)', color: '#8ab4f8',
        'font-size': '11px', 'font-weight': '700', padding: '2px 8px',
        'border-radius': '999px', border: '1px solid rgba(138,180,248,.35)',
        'letter-spacing': '.5px', 'align-self': 'center',
      }));
    }
    line1.appendChild(styleEl(el('span', tr('today') + ':'), { color: '#ff9800', 'font-weight': '700' }));
    line1.appendChild(styleEl(el('span', state.cur), { color: usageColor(curPct) }));
    line1.appendChild(styleEl(el('span', usageEmoji(curPct)), { 'font-size': '14px', 'line-height': '1' }));
    if (state.curReset) {
      line1.appendChild(styleEl(el('span', '(' + stripResetPrefix(state.curReset) + ')'), {
        color: '#58a6ff', 'font-size': '13px', 'font-weight': '600',
      }));
    }

    // Línea 2: "Semana:" (naranja) + "Y %" + fecha/hora de restablecimiento en azul.
    const weeklyShort = state.weekReset ? stripResetPrefix(state.weekReset) : '';
    const line2 = styleEl(el('div'), { 'margin-top': '3px' });
    if (state.week) {
      line2.appendChild(styleEl(el('span', tr('week') + ': '), { color: '#ff9800', 'font-weight': '700' }));
      line2.appendChild(styleEl(el('span', state.week), {
        color: usageColor(weekPct), 'font-weight': '600',
      }));
      if (weeklyShort) {
        line2.appendChild(styleEl(el('span', ' (' + weeklyShort + ')'), {
          color: '#58a6ff', 'font-weight': '600',
        }));
      }
    }

    const line3 = el('div', (state.updated ? state.updated + ' · ' : '') +
      tr('seen') + ' ' + fmtTime(state.at) + ' (' + (state.source || '') + ')');
    styleEl(line3, { opacity: '.55', 'font-size': '11px', 'margin-top': '2px' });

    hudBody.append(line1, usageBar(curPct), line2, usageBar(weekPct), line3);
  }

  // ----------- Red silenciosa (GraphQL) + fallback pestaña bg ----------------
  // gemini.google.com/usage envía `X-Frame-Options: DENY` (bloquea iframes).
  // Estrategia:
  //   1) Hookeamos fetch/XHR para capturar la petición GraphQL real que devuelve
  //      GXU_FIVE_HOURLY y GXU_WEEKLY cuando se carga /usage.
  //   2) Al enviar un mensaje, apretar ↻ o cada REFRESH_MIN, repetimos esa
  //      petición en silencio (0 pestañas).
  //   3) Si aún no hay petición guardada o el token expiró, abrimos /usage
  //      en segundo plano con GM_openInTab (y el hook la vuelve a capturar).
  let activeBgTab = null;
  let bgTabTimer = null;
  let replayInFlight = false;
  let postSendTimer = null;

  function setRefreshing(on) {
    if (!btnRefresh) return;
    btnRefresh.textContent = on ? '⏳' : '↻';
    btnRefresh.style.setProperty('opacity', on ? '0.6' : '1');
  }

  function closeBgTab(why) {
    if (bgTabTimer) { clearTimeout(bgTabTimer); bgTabTimer = null; }
    if (activeBgTab) {
      try { if (typeof activeBgTab.close === 'function') activeBgTab.close(); } catch (_) { }
      activeBgTab = null;
      log('pestaña background cerrada (' + (why || 'ok') + ')');
    }
    setRefreshing(false);
  }

  function applyRemoteState(incoming, srcLabel) {
    if (!incoming || !incoming.at || incoming.at <= (state.at || 0)) return false;
    const { zoom, opacity, pos, lang: _ignoredLang, ...rest } = incoming;
    Object.assign(state, rest, { source: srcLabel || incoming.source || 'bg-tab', lang: detectLang() });
    save();
    log('datos actualizados (' + state.source + '):', state.cur, '/', state.week);
    render();
    return true;
  }

  function fmtResetIso(iso, isWeekly) {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    const isEn = state.lang === 'en';
    const lang = isEn ? 'en-US' : 'es-AR';
    const hm = d.toLocaleTimeString(lang, {
      hour: isEn ? 'numeric' : '2-digit',
      minute: '2-digit',
      hour12: isEn,
    }).replace(/\b(AM|PM)\b/g, (m) => m.toLowerCase());
    if (!isWeekly) {
      return isEn ? ('Resets at ' + hm) : ('Se restablece a las ' + hm);
    }
    const day = d.toLocaleDateString(lang, { day: 'numeric', month: 'short' });
    return isEn ? ('Resets ' + day + ' at ' + hm) : ('Se restablece el ' + day + ' a las ' + hm);
  }

  // Extrae GXU_FIVE_HOURLY y GXU_WEEKLY directamente del HTML preload (con comillas escapadas \") o JSON.
  function parsePoolsFromText(text) {
    if (!text) return false;
    const norm = text.indexOf('\\"') !== -1 ? text.replace(/\\"/g, '"') : text;
    if (norm.indexOf('GXU_FIVE_HOURLY') === -1 && norm.indexOf('GXU_WEEKLY') === -1) return false;

    const grabPool = (poolName) => {
      const marker = '"poolType":"' + poolName + '"';
      let idx = norm.indexOf(marker);
      if (idx === -1) idx = norm.indexOf(poolName);
      if (idx === -1) return null;
      // poolType es la 1ra clave del objeto: mirar SOLO hacia adelante y cortar antes del próximo poolType
      let slice = norm.slice(idx, idx + 350);
      const nextPool = slice.indexOf('"poolType"', marker.length);
      if (nextPool !== -1) slice = slice.slice(0, nextPool);
      const pctM = /"percentageUsed"\s*:\s*([0-9.eE+-]+)/.exec(slice);
      const isoM = /"windowRefreshesAt"\s*:\s*"([^"]+)"/.exec(slice);
      if (!pctM) return null;
      const pctVal = Math.round(Math.max(0, Math.min(1, parseFloat(pctM[1]))) * 100);
      return { pct: pctVal + ' %', iso: isoM ? isoM[1] : null };
    };

    state.lang = detectLang();
    const curPool = grabPool('GXU_FIVE_HOURLY');
    const weekPool = grabPool('GXU_WEEKLY');
    if (!curPool && !weekPool) return false;

    const next = {
      cur: curPool ? curPool.pct : state.cur,
      curReset: (curPool && curPool.iso && fmtResetIso(curPool.iso, false)) || state.curReset,
      week: weekPool ? weekPool.pct : state.week,
      weekReset: (weekPool && weekPool.iso && fmtResetIso(weekPool.iso, true)) || state.weekReset,
      updated: state.lang === 'en' ? 'Updated just now' : 'Actualizado justo ahora',
      at: Date.now(),
      source: 'fetch',
    };
    Object.assign(state, next);
    save();
    if (typeof GM_setValue === 'function') {
      try {
        const { zoom, opacity, pos, ...dataOnly } = state;
        GM_setValue(GM_KEY, JSON.stringify(dataOnly));
      } catch (_) { }
    }
    if (!isBgTab) render();
    log('datos actualizados (fetch /usage):', state.cur, '/', state.week);
    return true;
  }

  async function fetchUsageHtml() {
    if (replayInFlight) return true;
    replayInFlight = true;
    try {
      const res = await fetch('/usage?_gmh=' + Date.now(), {
        credentials: 'include',
        cache: 'no-store',
      });
      if (!res.ok) {
        log('fetch /usage HTTP', res.status);
        return false;
      }
      const html = await res.text();
      if (parsePoolsFromText(html)) return true;
      log('fetch /usage ok pero sin pools GXU en HTML');
      return false;
    } catch (e) {
      log('fetch /usage error:', e && e.message);
      return false;
    } finally {
      replayInFlight = false;
    }
  }

  function openBgTabFallback() {
    if (activeBgTab) { log('refresco bg-tab ya en curso'); return; }
    if (typeof GM_openInTab !== 'function') {
      log('ERROR: falta @grant GM_openInTab');
      setRefreshing(false);
      return;
    }
    log('abriendo /usage en segundo plano (fallback)...');
    setRefreshing(true);
    try {
      activeBgTab = GM_openInTab('https://gemini.google.com/usage?' + BG_PARAM + '=1', {
        active: false,
        insert: false,
        setParent: true,
      });
    } catch (e) {
      log('error abriendo pestaña background:', e && e.message);
      setRefreshing(false);
      return;
    }
    bgTabTimer = setTimeout(() => closeBgTab('timeout ' + BG_TTL_MS + 'ms'), BG_TTL_MS);
  }

  async function refreshUsage(manual, reason) {
    if (!isTop || isBgTab) return;
    if (location.pathname.indexOf('/usage') === 0) { scrape(); return; }
    if (!manual && reason !== 'post-send') {
      const fresh = state.at && (Date.now() - state.at) < (REFRESH_MIN * 60 * 1000 - 10000);
      if (fresh) return;
    }

    setRefreshing(true);
    const ok = await fetchUsageHtml();
    if (ok) {
      setRefreshing(false);
      return;
    }
    if (reason === 'post-send') {
      setRefreshing(false);
      return;
    }
    openBgTabFallback();
  }

  let postSendObserver = null;
  let postSendFallbackTimer = null;

  function isGenerating() {
    return !!document.querySelector(
      'button[aria-label*="Detener" i], button[aria-label*="Stop" i], button[data-test-id="stop-button"], button.stop'
    );
  }

  function cleanupPostSendWatch() {
    if (postSendObserver) { postSendObserver.disconnect(); postSendObserver = null; }
    if (postSendFallbackTimer) { clearTimeout(postSendFallbackTimer); postSendFallbackTimer = null; }
    if (postSendTimer) { clearTimeout(postSendTimer); postSendTimer = null; }
  }

  function triggerPostSendFetch(reason) {
    cleanupPostSendWatch();
    postSendTimer = setTimeout(() => {
      postSendTimer = null;
      log('post-send (' + reason + '): actualizando cuota en silencio');
      refreshUsage(false, 'post-send');
    }, POST_SEND_SETTLE_MS);
  }

  function schedulePostSendRefresh() {
    if (!isTop || isBgTab || location.pathname.indexOf('/usage') === 0) return;
    cleanupPostSendWatch();

    let sawGenerating = isGenerating();
    const check = () => {
      const gen = isGenerating();
      if (gen) {
        if (!sawGenerating) {
          sawGenerating = true;
          // Extender el techo de seguridad si la respuesta es larga (hasta 3 min)
          if (postSendFallbackTimer) clearTimeout(postSendFallbackTimer);
          postSendFallbackTimer = setTimeout(() => {
            log('post-send: timeout máximo de espera (180s)');
            cleanupPostSendWatch();
          }, 180000);
        }
        return;
      }
      if (sawGenerating) {
        triggerPostSendFetch('respuesta terminada');
      }
    };

    postSendObserver = new MutationObserver(check);
    postSendObserver.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'class', 'disabled'],
    });

    // Red de seguridad: si en 15 s nunca vimos el botón Stop (ej. respuesta instantánea o cambio de UI)
    postSendFallbackTimer = setTimeout(() => {
      if (!sawGenerating) triggerPostSendFetch('fallback 15s');
    }, 15000);
  }

  function installSendDetector() {
    // Observador pasivo global (throttleado a 250 ms): detecta CUALQUIER
    // respuesta que empiece y termine (texto, chips de sugerencia, regenerar, etc.).
    let wasGenerating = isGenerating();
    let genThrottle = null;
    const globalObs = new MutationObserver(() => {
      if (genThrottle || location.pathname.indexOf('/usage') === 0) return;
      genThrottle = setTimeout(() => {
        genThrottle = null;
        const gen = isGenerating();
        if (gen) {
          wasGenerating = true;
        } else if (wasGenerating) {
          wasGenerating = false;
          triggerPostSendFetch('respuesta terminada');
        }
      }, 250);
    });
    globalObs.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['aria-label', 'class', 'disabled'],
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.ctrlKey || e.altKey || e.metaKey || e.isComposing) return;
      const t = e.target;
      if (!t) return;
      if (t.isContentEditable || t.tagName === 'TEXTAREA' || (t.closest && t.closest('rich-textarea'))) {
        schedulePostSendRefresh();
      }
    }, true);

    document.addEventListener('click', (e) => {
      const btn = e.target && e.target.closest && e.target.closest(
        'button[aria-label*="Enviar" i], button[aria-label*="Send" i], button.send-button, button[data-test-id="send-button"]'
      );
      if (btn && !btn.disabled) schedulePostSendRefresh();
    }, true);
  }

  if (isTop && !isBgTab) {
    // Recibe al instante los datos capturados por la pestaña en background.
    if (typeof GM_addValueChangeListener === 'function') {
      try {
        GM_addValueChangeListener(GM_KEY, (_name, _oldVal, newVal, remote) => {
          if (!remote || !newVal) return;
          try {
            const parsed = typeof newVal === 'string' ? JSON.parse(newVal) : newVal;
            if (applyRemoteState(parsed, 'bg-tab')) closeBgTab('datos recibidos');
          } catch (_) { }
        });
      } catch (_) { }
    }

    // Respaldo vía localStorage (también actualiza si abrís /usage en otra pestaña).
    window.addEventListener('storage', (e) => {
      if (e.key !== LS_KEY || !e.newValue) return;
      try {
        const parsed = JSON.parse(e.newValue);
        if (applyRemoteState(parsed, parsed.source || 'tab')) closeBgTab('storage sync');
      } catch (_) { }
    });
  }

  // ------------------------------ ARRANQUE ----------------------------------

  if (isBgTab) {
    // Pestaña temporal en segundo plano: sin HUD, solo scrapea /usage y cierra.
    const runBgScrape = () => {
      let tries = 0;
      const t = setInterval(() => {
        tries++;
        if (scrape()) {
          clearInterval(t);
          log('bg-tab: datos capturados, cerrando...');
          setTimeout(() => { try { window.close(); } catch (_) { } }, 250);
        } else if (tries > 45) {
          clearInterval(t);
          log('bg-tab: timeout sin encontrar data-testid');
          try { window.close(); } catch (_) { }
        }
      }, 400);
    };
    if (document.body) runBgScrape();
    else window.addEventListener('DOMContentLoaded', runBgScrape, { once: true });
  } else if (isTop) {
    const startTop = () => {
      // Sincronizar si GM_getValue ya tiene algo más nuevo que localStorage.
      if (typeof GM_getValue === 'function') {
        try {
          const raw = GM_getValue(GM_KEY, null);
          if (raw) applyRemoteState(typeof raw === 'string' ? JSON.parse(raw) : raw);
        } catch (_) { }
      }

      buildHud();
      installSendDetector();

      // Primer refresco automático si no hay datos o están vencidos.
      setTimeout(() => {
        const stale = !state.at || (Date.now() - state.at) > REFRESH_MIN * 60 * 1000;
        if (document.visibilityState === 'visible' && stale) {
          log('primer refresco al arrancar (datos ausentes o vencidos)');
          refreshUsage(false, 'startup');
        }
      }, FIRST_FETCH_MS);

      // Sondeo del DOM propio (por si estás navegando en /usage).
      setInterval(() => { if (location.pathname.indexOf('/usage') === 0) scrape(); }, SCRAPE_MS);

      // Refresco automático periódico: solo con la pestaña visible.
      setInterval(() => {
        if (document.visibilityState === 'visible') refreshUsage(false, 'interval');
        else log('pestaña oculta: refresco pospuesto');
      }, REFRESH_MIN * 60 * 1000);
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') refreshUsage(false, 'visibility');
      });

      log('arranque completo (top)');
    };
    if (document.body) startTop();
    else window.addEventListener('DOMContentLoaded', startTop, { once: true });
  }

  // Exponer estado para debug desde la consola.
  try { window.__GMH_DEBUG = { get state() { return state; }, scrape, refreshUsage }; } catch (_) { }
})();
