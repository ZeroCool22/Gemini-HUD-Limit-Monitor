# Gemini Web — HUD de límites de uso

Userscript para **Violentmonkey / Tampermonkey** que muestra un overlay flotante siempre visible en `gemini.google.com` con el consumo de tu plan (**límite de 5 horas** y **límite semanal**), sin tener que abrir manualmente `gemini.google.com/usage`.

---

## Características

- **Actualización en tiempo real tras cada respuesta:** detecta automáticamente cuando Gemini termina de responder (ya sea enviando texto con `Enter` / botón Enviar, eligiendo una tarjeta de sugerencia o regenerando una respuesta) y consulta `/usage` en segundo plano a los 2 s.
- **Sin pestañas parpadeando:** lee los datos directamente del preload SSR de `gemini.google.com/usage` mediante `fetch()` anti-caché (`cache: 'no-store'`), esquivando el bloqueo de iframes (`X-Frame-Options: DENY`). Incluye fallback automático vía `GM_openInTab` en segundo plano si alguna vez hiciera falta.
- **Refresco periódico y manual:** además de actualizar al terminar cada respuesta, refresca cada 5 minutos (solo si la pestaña está visible) y cuenta con botón manual `↻`.
- **Semáforo visual + emojis de estado:**
  - Verde (`< 50 %`) 😎
  - Amarillo (`50–79 %`) 😐
  - Rojo (`>= 80 %`) 💀
  - Incluye barras de progreso animadas y los horarios/fechas de restablecimiento en formato compacto (`(10:48)` / `(2 dic 22:48)`).
- **Personalizable y persistente:**
  - Arrastrable a cualquier posición de la pantalla (la posición se guarda automáticamente).
  - Zoom ajustable (`A−` / `A+` o `Ctrl + rueda del mouse`, de `0.8×` a `1.6×`).
  - Panel de transparencia (`100 %`, `85 %`, `70 %`, `55 %`) aplicado a todo el overlay.
  - Botón de minimizar (`–` / `+`).
  - Preferencias y último estado persistidos en `localStorage`.
- **Multilenguaje automático (ES / EN):** se adapta automáticamente al idioma de la interfaz web de Gemini (`Límites de uso` / `Usage limits`).
- **Aislado y compatible con CSP / Trusted Types:** renderizado dentro de Shadow DOM sin `innerHTML`.

---

## Instalación

1. Instalá [Violentmonkey](https://violentmonkey.github.io/) o [Tampermonkey](https://www.tampermonkey.net/) en tu navegador.
2. Instalá `Gemini-Quota-HUD.user.js` desde Greasy Fork o abriendo el archivo raw en GitHub.
3. Entrá a [gemini.google.com](https://gemini.google.com/) y listo.

---

# Gemini Web — Usage Limits HUD (English)

Userscript for **Violentmonkey / Tampermonkey** that displays an always-visible floating overlay on `gemini.google.com` with your plan's quota usage (**5-hour limit** and **weekly limit**), without having to manually open `gemini.google.com/usage`.

---

## Features

- **Real-time update after every response:** automatically detects when Gemini finishes generating a response (whether sent via `Enter` / Send button, clicking a follow-up suggestion card, or regenerating a response) and queries `/usage` in the background after 2 s.
- **No flashing tabs:** reads the data directly from `gemini.google.com/usage` SSR preload using a cache-busting `fetch()` (`cache: 'no-store'`), bypassing the `X-Frame-Options: DENY` iframe restriction. Includes an automatic background `GM_openInTab` fallback if ever needed.
- **Periodic & manual refresh:** in addition to updating after each response, refreshes every 5 minutes (only while the tab is visible) and includes a manual `↻` button.
- **Color-coded traffic light + status emojis:**
  - Green (`< 50 %`) 😎
  - Yellow (`50–79 %`) 😐
  - Red (`>= 80 %`) 💀
  - Includes animated progress bars and compact reset times/dates (`(1:26 pm)` / `(Nov 29 10:26 pm)`).
- **Customizable & persistent:**
  - Draggable anywhere on screen (position is saved automatically).
  - Adjustable zoom (`A−` / `A+` or `Ctrl + mouse wheel`, from `0.8×` to `1.6×`).
  - Transparency panel (`100 %`, `85 %`, `70 %`, `55 %`) applied to the entire overlay.
  - Minimize button (`–` / `+`).
  - Preferences and latest state persisted in `localStorage`.
- **Automatic multi-language (ES / EN):** adapts automatically to Gemini's web interface language (`Límites de uso` / `Usage limits`), including 24-hour format for Spanish and 12-hour `am/pm` format for English.
- **Isolated & CSP / Trusted Types safe:** rendered inside a Shadow DOM without `innerHTML`.

---

## Installation

1. Install [Violentmonkey](https://violentmonkey.github.io/) or [Tampermonkey](https://www.tampermonkey.net/) in your browser.
2. Install `Gemini-Quota-HUD.user.js` from Greasy Fork or by opening the raw file on GitHub.
3. Open [gemini.google.com](https://gemini.google.com/) and you're good to go.
