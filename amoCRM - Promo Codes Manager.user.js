// ==UserScript==
// @name         amoCRM - Promo Codes & Bonus Manager
// @namespace    http://tampermonkey.net/
// @version      3.18.3
// @description  Управление промокодами, бонусными баллами, подарочными сертификатами и подписками в amoCRM: проверка, списание, аналитика кэшбека, применения промокодов и замен по флористам
// @author       Вы
// @match        https://*.amocrm.ru/*
// @match        https://*.kommo.com/*
// @updateURL    https://raw.githubusercontent.com/vaytmukhambetov95-creator/tampermonkey-scripts/main/amoCRM%20-%20Promo%20Codes%20Manager.user.js
// @downloadURL  https://raw.githubusercontent.com/vaytmukhambetov95-creator/tampermonkey-scripts/main/amoCRM%20-%20Promo%20Codes%20Manager.user.js
// @grant        GM.xmlHttpRequest
// @connect      fonts.gstatic.com
// @connect      raw.githubusercontent.com
// @grant        GM_setValue
// @grant        GM_getValue
// @connect      script.google.com
// @connect      myskladandamocrm.ru
// @connect      *.amocrm.ru
// @connect      *.kommo.com
// @connect      *
// ==/UserScript==

(function() {
    'use strict';

    const PROMO_FIELD_ID = 3025067;
    const BONUS_FIELD_ID = 2959149;
    const FLORIST_FIELD_ID = 2952775;          // списковое поле «Флорист» в сделке
    const REPLACEMENT_CODE = 'замена';         // код-маркер замены (сравнение регистронезависимо)
    const CACHE_DURATION = 10 * 60 * 1000;
    // Версия берётся из шапки (@version): константу с 3.5.0 забывали поднимать, и плашка
    // «Вышла новая версия» висела у всех. Без GM.info версии нет, и проверка обновлений
    // просто не запускается: вторая копия номера версии в коде снова отстала бы от шапки.
    const SCRIPT_VERSION = (typeof GM !== 'undefined' && GM.info && GM.info.script && GM.info.script.version) || null;

    // Категории причин для начисления бонусов
    const REASON_CATEGORIES = {
        delivery: { key: 'delivery', label: 'Проблемы с доставкой' },
        quality: { key: 'quality', label: 'Завял букет, проблема с качеством' },
        card: { key: 'card', label: 'Жалобы на подпись в открытке и прочие моменты' },
        other_problems: { key: 'other_problems', label: 'Прочие проблемы' },
        custom: { key: 'custom', label: 'Другое' }
    };

    // Прежний адрес GAS: с 05.10.2026 он только пересылает запросы в сервис лояльности.
    // Нужен менеджерам без токена; с токеном скрипт ходит в сервис напрямую.
    const DEFAULT_WEBAPP_URL = 'https://script.google.com/macros/s/AKfycbxgjarqYaSwLNQPt0jXnBp3HbFZtjbhVwJxxn0_Pfy7eIVjxbEZnHlWHlaEERZFmvUj/exec';
    
    let promoCodesCache = [];
    let amoCRMPromoCodes = [];
    // Последняя ошибка загрузки списков вкладки «Промокоды»: показывается над списком,
    // иначе тихая загрузка при сбое оставляла пустой список без объяснения причины
    const promoListErrors = { base: '', amo: '' };
    // Коды, которые сейчас добавляются в поле сделки: перерисовка списка не должна
    // снова включать их кнопку «+ Добавить в amoCRM»
    const amoAddInFlight = new Set();
    let promoFieldQueue = Promise.resolve();
    let webAppUrl = '';
    let currentLeadBudget = 0;
    let currentContactId = null;
    let currentContactName = '';
    let currentBonusPoints = 0;
    let bonusRequestsCache = [];

    // ==== Оформление интерфейса ====

    const FONT_FAMILY = "'Manrope', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif";

    // Вариативный Manrope: два woff2 (кириллица + латиница) на все начертания.
    // Вшиваем как data-URI - внешний <link> на Google Fonts не пропустит CSP amoCRM.
    const FONT_SOURCES = [
        { range: 'U+0301, U+0400-045F, U+0490-0491, U+04B0-04B1, U+2116',
          url: 'https://fonts.gstatic.com/s/manrope/v20/xn7gYHE41ni1AdIRggOxSvfedN62Zw.woff2' },
        { range: 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD',
          url: 'https://fonts.gstatic.com/s/manrope/v20/xn7gYHE41ni1AdIRggexSvfedN4.woff2' }
    ];
    const FONT_CACHE_KEY = 'orange_font_manrope_v1';   // общий кэш с юзерскриптом каталога

    function arrayBufferToBase64(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
        return btoa(binary);
    }

    function fetchFontAsBase64(url) {
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'GET',
                url: url,
                responseType: 'arraybuffer',
                onload: (response) => {
                    if (response.status !== 200) { reject(new Error(String(response.status))); return; }
                    try { resolve(arrayBufferToBase64(response.response)); } catch (error) { reject(error); }
                },
                onerror: () => reject(new Error('сеть')),
                timeout: 20000
            });
        });
    }

    async function injectFont() {
        if (document.getElementById('pcx-font') || document.getElementById('ocx-font')) return;

        let payload = null;
        try {
            payload = JSON.parse(localStorage.getItem(FONT_CACHE_KEY) || 'null');
        } catch (error) {
            payload = null;
        }

        if (!payload || payload.length !== FONT_SOURCES.length) {
            try {
                payload = await Promise.all(FONT_SOURCES.map(src => fetchFontAsBase64(src.url)));
                localStorage.setItem(FONT_CACHE_KEY, JSON.stringify(payload));
            } catch (error) {
                console.warn('Manrope не загрузился, используем системный шрифт:', error);
                return;
            }
        }

        const style = document.createElement('style');
        style.id = 'pcx-font';
        style.textContent = payload.map((base64, i) => `
            @font-face {
                font-family: 'Manrope';
                font-style: normal;
                font-weight: 400 800;
                font-display: swap;
                src: url(data:font/woff2;base64,${base64}) format('woff2');
                unicode-range: ${FONT_SOURCES[i].range};
            }
        `).join('');
        document.head.appendChild(style);
    }

    // Токен менеджера сервиса лояльности. В публичной версии на GitHub здесь всегда пусто:
    // сервис вписывает токен, когда отдаёт скрипт по секретной ссылке (/loyalty/us/<ключ>/...),
    // и там же подменяет адрес обновлений на эту ссылку. Токен из «Настроек» главнее
    // встроенного - так входят администраторы. Строку не менять: сервис ищет её дословно.
    const LOYALTY_EMBEDDED_TOKEN = '';

    // Раз в час сверяем свою версию с той, что лежит на GitHub: менеджеру не надо
    // ни лезть в панель Tampermonkey, ни ждать суточной автопроверки.
    const SCRIPT_RAW_URL = 'https://raw.githubusercontent.com/vaytmukhambetov95-creator/tampermonkey-scripts/main/amoCRM%20-%20Promo%20Codes%20Manager.user.js';
    const UPDATE_CHECKED_KEY = 'promo_manager_update_checked_at';
    const UPDATE_SNOOZED_KEY = 'promo_manager_update_snoozed';
    const UPDATE_CHECK_INTERVAL = 60 * 60 * 1000;   // не чаще раза в час
    const UPDATE_SNOOZE_TIME = 24 * 60 * 60 * 1000; // «Позже» - молчим сутки про эту версию

    // Сравнение версий вида 3.1.0: >0 если a новее b
    function compareVersions(a, b) {
        const pa = String(a).split('.').map(n => parseInt(n) || 0);
        const pb = String(b).split('.').map(n => parseInt(n) || 0);
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
            const diff = (pa[i] || 0) - (pb[i] || 0);
            if (diff !== 0) return diff;
        }
        return 0;
    }

    function fetchLatestVersion() {
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'GET',
                url: `${SCRIPT_RAW_URL}?t=${Date.now()}`,
                headers: { 'Range': 'bytes=0-2047' },   // шапки хватает, файл целиком не тянем
                onload: (response) => {
                    const match = /@version\s+([\d.]+)/.exec(response.responseText || '');
                    match ? resolve(match[1]) : reject(new Error('версия не найдена'));
                },
                onerror: () => reject(new Error('сеть')),
                timeout: 15000
            });
        });
    }

    function showUpdateBanner(latest) {
        if (document.getElementById('pcx-update-banner')) return;

        injectStyles();
        const banner = document.createElement('div');
        banner.id = 'pcx-update-banner';
        banner.className = 'pcx pcx-update';
        banner.innerHTML = `
            <div class="pcx-update__title">Вышла новая версия промокодов</div>
            <div class="pcx-update__text">Установлена ${SCRIPT_VERSION}, доступна ${latest}. Нажмите «Обновить» - откроется вкладка Tampermonkey, там нажмите кнопку обновления.</div>
            <div class="pcx-update__actions">
                <button class="pcx-btn pcx-btn--ghost" data-act="later">Позже</button>
                <button class="pcx-btn pcx-btn--primary" data-act="update">Обновить</button>
            </div>
        `;

        banner.querySelector('[data-act="update"]').onclick = () => {
            window.open(SCRIPT_RAW_URL, '_blank');
            banner.remove();
        };
        banner.querySelector('[data-act="later"]').onclick = () => {
            try {
                localStorage.setItem(UPDATE_SNOOZED_KEY, JSON.stringify({ version: latest, until: Date.now() + UPDATE_SNOOZE_TIME }));
            } catch (error) { /* не критично */ }
            banner.remove();
        };

        document.body.appendChild(banner);
        stackSideBanners();
    }

    // Плашки справа сверху (сертификат клиента, новая версия) ставим друг под другом.
    // Возвращает отступ сверху для следующего блока - его берёт showNotification.
    function stackSideBanners() {
        let top = 20;
        ['pcx-voucher-alert', 'pcx-update-banner'].forEach(id => {
            const el = document.getElementById(id);
            if (!el) return;
            el.style.top = `${top}px`;
            top += el.offsetHeight + 12;
        });
        return top;
    }

    async function checkForScriptUpdate() {
        if (!SCRIPT_VERSION) return;
        try {
            const checkedAt = parseInt(localStorage.getItem(UPDATE_CHECKED_KEY)) || 0;
            if (Date.now() - checkedAt < UPDATE_CHECK_INTERVAL) return;
            localStorage.setItem(UPDATE_CHECKED_KEY, String(Date.now()));

            const latest = await fetchLatestVersion();
            if (compareVersions(latest, SCRIPT_VERSION) <= 0) return;

            const snoozed = JSON.parse(localStorage.getItem(UPDATE_SNOOZED_KEY) || 'null');
            if (snoozed && snoozed.version === latest && Date.now() < snoozed.until) return;

            console.log(`Промокоды: доступна версия ${latest}, установлена ${SCRIPT_VERSION}`);
            showUpdateBanner(latest);
        } catch (error) {
            console.warn('Проверка обновлений не удалась:', error);
        }
    }

    // Тонкие иконки вместо эмодзи
    const ICONS = {
        close: '<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 4l8 8M12 4l-8 8"/></svg>',
        plus: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M8 3.5v9M3.5 8h9"/></svg>',
        minus: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M3.5 8h9"/></svg>',
        refresh: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9"/><path d="M13.5 2.5V5H11"/></svg>',
        save: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 3.5a1 1 0 011-1h7.6L13.5 5v7.5a1 1 0 01-1 1h-9a1 1 0 01-1-1z"/><path d="M5.5 2.5v4h5v-4M5.5 13.5v-3.5h5v3.5"/></svg>',
        chart: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 13.5h11"/><path d="M4.5 11V7M8 11V3.5M11.5 11V8.5"/></svg>',
        lock: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 015 0v2"/></svg>',
        unlock: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="3.5" y="7" width="9" height="6.5" rx="1.5"/><path d="M5.5 7V5a2.5 2.5 0 014.9-.7"/></svg>',
        exit: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 13.5h-3a1 1 0 01-1-1v-9a1 1 0 011-1h3"/><path d="M10 11l3-3-3-3M13 8H6"/></svg>',
        sync: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.5h9L9 4"/><path d="M13.5 9.5h-9L7 12"/></svg>',
        link: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 9.5l3-3"/><path d="M7.5 4.5l1-1a2.5 2.5 0 013.5 3.5l-1 1M8.5 11.5l-1 1a2.5 2.5 0 01-3.5-3.5l1-1"/></svg>',
        check: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 8.5l3 3 6-6.5"/></svg>',
        cross: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
        gift: '<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.5" y="6.5" width="11" height="7" rx="1"/><path d="M2 6.5h12M8 6.5v7"/><path d="M8 6.5S7 2.5 5.2 3.1C4 3.5 4.4 6 8 6.5zM8 6.5s1-4 2.8-3.4C12 3.5 11.6 6 8 6.5z"/></svg>',
        clock: '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="5.5"/><path d="M8 5v3.2l2 1.2"/></svg>'
    };

    function injectStyles() {
        if (document.getElementById('pcx-styles')) return;

        const style = document.createElement('style');
        style.id = 'pcx-styles';
        style.textContent = `
            :root {
                --pcx-accent: #E6407A;
                --pcx-accent-hover: #CF356B;
                --pcx-accent-soft: #FDEFF4;
                --pcx-text: #16161A;
                --pcx-text-2: #6E6E7A;
                --pcx-text-3: #9C9CA8;
                --pcx-border: #E7E7EC;
                --pcx-border-strong: #D6D6DE;
                --pcx-surface: #FFFFFF;
                --pcx-surface-2: #F7F7F9;
                --pcx-ok: #2E9E63;
                --pcx-warn: #C77A18;
                --pcx-danger: #D64545;
            }

            /* Общий док для кнопок обоих юзерскриптов - чтобы стояли строго друг под другом */
            #orange-userscript-dock {
                position: fixed;
                z-index: 9998;
                display: flex;
                flex-direction: column;
                align-items: stretch;
                gap: 10px;
            }
            #orange-userscript-dock.dragging { cursor: grabbing; }
            #orange-userscript-dock.dragging button { pointer-events: none; }

            /* Плавающая кнопка */
            #promo-codes-main-btn {
                order: 1;
                min-width: 152px;
                justify-content: center;
                display: inline-flex;
                align-items: center;
                gap: 8px;
                height: 40px;
                padding: 0 18px;
                border: none;
                border-radius: 12px;
                background: var(--pcx-accent);
                color: #fff;
                font-family: ${FONT_FAMILY};
                font-size: 14px;
                font-weight: 600;
                letter-spacing: -0.01em;
                cursor: pointer;
                box-shadow: 0 6px 20px rgba(230, 64, 122, 0.28);
                transition: background 0.15s ease, box-shadow 0.15s ease;
            }
            #promo-codes-main-btn:hover { background: var(--pcx-accent-hover); box-shadow: 0 8px 24px rgba(230, 64, 122, 0.34); }
            #yookassa-pay-main-btn {
                order: 0;
                min-width: 152px;
                justify-content: center;
                display: inline-flex;
                align-items: center;
                gap: 8px;
                height: 40px;
                padding: 0 18px;
                margin: 0;
                border: none;
                border-radius: 12px;
                background: #0070F3;
                color: #fff;
                font-family: ${FONT_FAMILY};
                font-size: 14px;
                font-weight: 600;
                letter-spacing: -0.01em;
                cursor: pointer;
                box-shadow: 0 6px 20px rgba(0, 112, 243, 0.28);
                white-space: nowrap;
                transition: background 0.15s ease, box-shadow 0.15s ease;
            }
            #yookassa-pay-main-btn:hover { background: #005CD1; box-shadow: 0 8px 24px rgba(0, 112, 243, 0.34); }

            /* Общая типографика внутри окон скрипта */
            #promo-codes-overlay, #promo-codes-overlay *,
            .pcx, .pcx * {
                font-family: ${FONT_FAMILY} !important;
                box-sizing: border-box;
                -webkit-font-smoothing: antialiased;
            }

            #promo-codes-overlay {
                position: fixed; inset: 0; z-index: 9999;
                background: rgba(18, 18, 26, 0.55);
            }
            #promo-codes-modal {
                position: fixed; top: 50%; left: 50%; transform: translate(-50%, -50%);
                width: min(1040px, 95vw); max-height: 88vh;
                background: var(--pcx-surface);
                border-radius: 18px;
                box-shadow: 0 30px 80px rgba(16, 16, 28, 0.28);
                z-index: 10000;
                display: flex; flex-direction: column; overflow: hidden;
                isolation: isolate;
                color: var(--pcx-text);
            }

            .pcx-head {
                flex: 0 0 auto;
                display: flex; align-items: center; justify-content: space-between; gap: 16px;
                padding: 20px 24px; border-bottom: 1px solid var(--pcx-border);
                background: var(--pcx-surface); position: relative; z-index: 2;
            }
            .pcx-head__title { margin: 0; font-size: 18px; font-weight: 700; letter-spacing: -0.02em; color: var(--pcx-text); }
            .pcx-head__sub { margin: 3px 0 0; font-size: 13px; font-weight: 500; color: var(--pcx-text-3); }
            .pcx-iconbtn {
                display: inline-flex; align-items: center; justify-content: center;
                width: 34px; height: 34px; border: none; border-radius: 10px;
                background: transparent; color: var(--pcx-text-2); cursor: pointer;
                transition: background 0.15s ease, color 0.15s ease;
            }
            .pcx-iconbtn:hover { background: var(--pcx-surface-2); color: var(--pcx-text); }

            /* Вкладки */
            .pcx-tabs {
                flex: 0 0 auto;
                display: flex; justify-content: safe center; flex-wrap: nowrap; gap: 2px; padding: 8px 12px;
                border-bottom: 1px solid var(--pcx-border);
                background: var(--pcx-surface); position: relative; z-index: 2;
                box-shadow: 0 4px 10px rgba(18, 18, 30, 0.05);
                overflow-x: auto; scrollbar-width: none;
            }
            .pcx-tabs::-webkit-scrollbar { display: none; }
            .promo-tab {
                flex: 0 0 auto;
                height: 34px; padding: 0 10px;
                border: none; border-radius: 9px; background: transparent;
                font-size: 13px; font-weight: 600; letter-spacing: -0.01em;
                color: var(--pcx-text-2); cursor: pointer; white-space: nowrap;
                transition: background 0.15s ease, color 0.15s ease;
            }
            .promo-tab:hover { background: var(--pcx-surface-2); color: var(--pcx-text); }
            .promo-tab:focus { outline: none; }
            .promo-tab:focus-visible { outline: 2px solid var(--pcx-accent); outline-offset: 2px; }
            #promo-codes-overlay button:focus, #promo-codes-overlay input:focus,
            #promo-codes-overlay select:focus, #promo-codes-overlay textarea:focus { outline: none !important; }
            #promo-codes-overlay button:focus-visible { outline: 2px solid var(--pcx-accent) !important; outline-offset: 2px; }
            .promo-tab.active { background: var(--pcx-accent-soft); color: var(--pcx-accent); }

            #promo-modal-content { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 22px 24px 26px;
                position: relative; z-index: 0; contain: paint; }

            /* Приводим к общему виду то, что внутри вкладок собрано инлайновыми стилями */
            #promo-codes-overlay input[type="text"],
            #promo-codes-overlay input[type="number"],
            #promo-codes-overlay input[type="password"],
            #promo-codes-overlay input[type="date"],
            #promo-codes-overlay input[type="tel"],
            #promo-codes-overlay select,
            #promo-codes-overlay textarea {
                border: 1px solid #D2D2DC !important;
                border-radius: 10px !important;
                padding: 9px 12px !important;
                font-size: 14px !important;
                font-weight: 500 !important;
                color: var(--pcx-text) !important;
                background: var(--pcx-surface) !important;
                outline: none !important;
                transition: border-color 0.15s ease, box-shadow 0.15s ease;
            }
            #promo-codes-overlay input[type="text"]:hover,
            #promo-codes-overlay input[type="number"]:hover,
            #promo-codes-overlay input[type="password"]:hover,
            #promo-codes-overlay input[type="date"]:hover,
            #promo-codes-overlay input[type="tel"]:hover,
            #promo-codes-overlay select:hover,
            #promo-codes-overlay textarea:hover {
                border-color: #B4B4C2 !important;
            }
            #promo-codes-overlay input:not([type="radio"]):not([type="checkbox"]):focus,
            #promo-codes-overlay select:focus,
            #promo-codes-overlay textarea:focus {
                border-color: var(--pcx-accent) !important;
                box-shadow: 0 0 0 3px var(--pcx-accent-soft) !important;
            }
            /* кружки и галочки без подсветки: у системного кружка тень не скругляется и выходит квадрат */
            #promo-codes-overlay input::placeholder,
            #promo-codes-overlay textarea::placeholder { color: var(--pcx-text-3) !important; font-weight: 500 !important; }

            #promo-codes-overlay button:not(.pcx-iconbtn):not(.promo-tab) {
                border-radius: 10px !important;
                border-width: 1px !important;
                font-size: 14px !important;
                font-weight: 600 !important;
                letter-spacing: -0.01em !important;
                box-shadow: none !important;
                transition: filter 0.15s ease, background 0.15s ease, border-color 0.15s ease !important;
            }
            #promo-codes-overlay button:not(.pcx-iconbtn):not(.promo-tab):hover { filter: brightness(0.94); }

            #promo-codes-overlay h2 { font-size: 17px !important; font-weight: 700 !important; letter-spacing: -0.02em !important; }
            #promo-codes-overlay h3 { font-size: 15px !important; font-weight: 600 !important; letter-spacing: -0.01em !important; color: var(--pcx-text) !important; }
            #promo-codes-overlay h4 { font-size: 14px !important; font-weight: 600 !important; color: var(--pcx-text) !important; }
            #promo-codes-overlay label { font-weight: 500 !important; }

            .pcx-btn {
                display: inline-flex; align-items: center; justify-content: center; gap: 7px;
                height: 38px; padding: 0 16px; border: 1px solid transparent; border-radius: 10px;
                font-size: 14px; font-weight: 600; letter-spacing: -0.01em; cursor: pointer;
                transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
            }
            .pcx-btn--primary { background: var(--pcx-accent); color: #fff; }
            .pcx-btn--primary:hover { background: var(--pcx-accent-hover); }
            .pcx-btn--ghost { background: var(--pcx-surface); border-color: var(--pcx-border); color: var(--pcx-text-2); }
            .pcx-btn--ghost:hover { border-color: var(--pcx-border-strong); color: var(--pcx-text); }
            .pcx-btn--secondary { background: var(--pcx-surface); border-color: var(--pcx-border-strong); color: var(--pcx-text); }
            .pcx-btn--secondary:hover { background: var(--pcx-surface-2); border-color: #B8B8C4; }
            #promo-codes-overlay .pcx-vx-field label.pcx-btn {
                display: inline-flex; align-items: center; gap: 6px;
                width: fit-content; height: 36px; padding: 0 14px;
                background: var(--pcx-surface); border: 1px solid var(--pcx-border-strong); border-radius: 10px;
                font-size: 13.5px !important; font-weight: 600 !important; color: var(--pcx-text) !important; cursor: pointer;
                transition: background 0.15s ease, border-color 0.15s ease;
            }
            #promo-codes-overlay .pcx-vx-field label.pcx-btn:hover { background: var(--pcx-surface-2); border-color: #B8B8C4; }

            /* Плашка «вышла новая версия» */
            .pcx-update {
                position: fixed; right: 20px; top: 20px; z-index: 9997;
                width: 320px; padding: 16px 18px;
                background: var(--pcx-surface); border: 1px solid var(--pcx-border);
                border-radius: 14px; box-shadow: 0 18px 44px rgba(18, 18, 30, 0.18);
                animation: pcx-slide 0.22s ease-out;
            }
            .pcx-update__title { font-size: 14px; font-weight: 700; letter-spacing: -0.01em; color: var(--pcx-text); margin-bottom: 4px; }
            .pcx-update__text { font-size: 12.5px; font-weight: 500; line-height: 1.45; color: var(--pcx-text-2); margin-bottom: 14px; }
            .pcx-update__actions { display: flex; gap: 8px; }
            .pcx-update__actions .pcx-btn { flex: 1; height: 34px; font-size: 13px; }

            /* Плашка «у клиента есть сертификат»: акцентная, чтобы не спутать с обновлением */
            .pcx-vx-alert { background: var(--pcx-accent-soft); border-color: transparent; z-index: 9998; }
            .pcx-vx-alert .pcx-update__title { color: var(--pcx-accent); }
            .pcx-vx-alert .pcx-update__text { color: var(--pcx-text); margin-bottom: 10px; }
            .pcx-vx-alert__list { display: flex; flex-direction: column; gap: 6px; margin-bottom: 14px; }
            .pcx-vx-alert__row {
                display: flex; justify-content: space-between; align-items: center; gap: 10px;
                padding: 8px 10px; background: var(--pcx-surface); border-radius: 10px;
                font-size: 12.5px; color: var(--pcx-text);
            }
            .pcx-vx-alert__row > span { min-width: 0; }
            .pcx-vx-alert__kind { display: block; font-size: 11.5px; font-weight: 500; color: var(--pcx-text-3); margin-bottom: 1px; }
            .pcx-vx-alert__row b { white-space: nowrap; }

            /* Уведомления */
            .pcx-toast {
                position: fixed; top: 20px; right: 20px; z-index: 10005;
                display: flex; align-items: center; gap: 10px;
                max-width: 400px; padding: 13px 16px;
                border-radius: 12px; background: #17171C; color: #fff;
                font-size: 13.5px; font-weight: 500; line-height: 1.4;
                box-shadow: 0 16px 40px rgba(16, 16, 28, 0.28);
                animation: pcx-slide 0.22s ease-out;
            }
            .pcx-toast::before { content: ''; flex: none; width: 7px; height: 7px; border-radius: 50%; background: #4ECB8D; }
            .pcx-toast--error::before { background: #FF6B6B; }
            .pcx-toast--warning::before { background: #FFB454; }
            .pcx-toast--info::before { background: #6BA8FF; }
            @keyframes pcx-slide { from { opacity: 0; transform: translateX(16px); } to { opacity: 1; transform: none; } }

            /* ---------- Подписки и сертификаты (pcx-vx) ---------- */
            .pcx-vx { display: flex; flex-direction: column; gap: 16px; color: var(--pcx-text); }
            .pcx-vx-block { background: var(--pcx-surface-2); border-radius: 14px; padding: 16px 18px; }
            .pcx-vx-block > * + * { margin-top: 12px; }
            .pcx-vx-block__title { display: flex; align-items: center; justify-content: space-between; gap: 10px;
                margin: 0; font-size: 15px; font-weight: 700; letter-spacing: -0.01em; color: var(--pcx-text); }
            .pcx-vx-subtitle { margin: 14px 0 8px; font-size: 13px; font-weight: 700; color: var(--pcx-text); }
            .pcx-vx-row { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
            .pcx-vx-row > input { flex: 1 1 180px; min-width: 0; }
            .pcx-vx-between { justify-content: space-between; }
            .pcx-vx-muted { font-size: 12.5px; font-weight: 500; color: var(--pcx-text-3); line-height: 1.45; }
            .pcx-vx-hint { margin-top: 6px; }
            .pcx-vx-danger { color: var(--pcx-danger); }
            .pcx-vx-nowrap { white-space: nowrap; }
            .pcx-vx-note { padding: 10px 12px; border-radius: 10px; font-size: 13px; font-weight: 500; line-height: 1.45; }
            .pcx-vx-note--info { background: var(--pcx-surface); border: 1px solid var(--pcx-border); color: var(--pcx-text-2); }
            .pcx-vx-note--ok { background: #E6F4EC; color: #1E6B44; }
            .pcx-vx-note--warn { background: #FCF4E8; color: #A85F0F; }
            .pcx-vx-note--err { background: #FBECEC; color: #B23636; }

            .pcx-vx-pills { display: flex; flex-wrap: wrap; gap: 4px; }
            #promo-codes-overlay .pcx-vx button.pcx-vx-pill {
                height: 32px; padding: 0 12px; border: none; border-radius: 8px !important; background: transparent;
                font-size: 13px !important; color: var(--pcx-text-2); cursor: pointer; }
            #promo-codes-overlay .pcx-vx .pcx-vx-kinds button.pcx-vx-pill { height: 36px; padding: 0 14px; font-size: 13.5px !important; }
            #promo-codes-overlay .pcx-vx button.pcx-vx-pill:hover { background: var(--pcx-surface-2); color: var(--pcx-text); }
            #promo-codes-overlay .pcx-vx .pcx-vx-block button.pcx-vx-pill:hover { background: var(--pcx-surface); }
            #promo-codes-overlay .pcx-vx button.pcx-vx-pill.is-active { background: var(--pcx-accent-soft); color: var(--pcx-accent); }

            .pcx-vx-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
            .pcx-vx-stat { min-width: 0; padding: 12px 14px; background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 12px; }
            .pcx-vx-stat__label { font-size: 12px; font-weight: 600; color: var(--pcx-text-3); }
            .pcx-vx-stat__value { margin-top: 4px; font-size: 19px; font-weight: 700; letter-spacing: -0.02em; color: var(--pcx-text); white-space: nowrap; }
            .pcx-vx-stat__value--accent { color: var(--pcx-accent); }
            .pcx-vx-stat__value--ok { color: var(--pcx-ok); }
            .pcx-vx-stat__sub { margin-top: 2px; font-size: 12px; font-weight: 500; color: var(--pcx-text-2); }

            .pcx-vx-card { padding: 16px 18px; background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 12px; }
            .pcx-vx-card > * + * { margin-top: 14px; }
            .pcx-vx-card__head { display: flex; align-items: flex-start; justify-content: space-between; gap: 12px; }
            .pcx-vx-card__code { font-size: 22px; font-weight: 800; letter-spacing: 0.06em; color: var(--pcx-text); }
            .pcx-vx-card .pcx-vx-stat { background: var(--pcx-surface-2); border-color: transparent; }
            .pcx-vx-kv { display: grid; grid-template-columns: 150px 1fr; gap: 6px 14px; margin-left: 0; margin-right: 0; margin-bottom: 0; font-size: 13px; }
            .pcx-vx-modal .pcx-vx-card { padding: 0; border: none; }
            .pcx-vx-modal .pcx-vx-card__head { padding-right: 44px; } /* место под крестик окна */
            .pcx-vx-field label.pcx-vx-check { display: flex; align-items: center; justify-content: flex-start; gap: 10px; font-weight: 600; cursor: pointer; }
            .pcx-vx-field label.pcx-vx-check input[type="checkbox"], .pcx-vx-field label.pcx-vx-check input[type="radio"] { width: 18px; height: 18px; flex: 0 0 18px; margin: 0; padding: 0; cursor: pointer; accent-color: var(--pcx-accent); }
            [data-f="sbp-status"] .pcx-vx-row { margin-top: 10px; }
            .pcx-vx-kv dt { color: var(--pcx-text-3); font-weight: 600; }
            .pcx-vx-kv dd { margin: 0; color: var(--pcx-text); font-weight: 500; word-break: break-word; }
            .pcx-vx-kv a, .pcx-vx-table a { color: var(--pcx-accent); font-weight: 600; text-decoration: none; }
            .pcx-vx-kv a:hover, .pcx-vx-table a:hover { text-decoration: underline; }
            .pcx-vx-action { padding: 12px 14px; background: var(--pcx-surface-2); border-radius: 12px; }
            .pcx-vx-action > * + * { margin-top: 10px; }
            .pcx-vx-action__title { font-size: 13.5px; font-weight: 700; color: var(--pcx-text); }
            #promo-codes-overlay .pcx-vx input.pcx-vx-amount { flex: 0 0 140px; }
            #promo-codes-overlay .pcx-vx input.pcx-vx-lead { flex: 0 0 120px; }
            #promo-codes-overlay .pcx-vx input.pcx-vx-code-input {
                font-size: 16px !important; font-weight: 700 !important; letter-spacing: 0.08em; text-transform: uppercase; }
            /* Строка фильтров: список и поиск одной высоты. У списка своя стрелка вместо системной -
               системная на macOS выглядела чужой и делала поле на 2px выше поиска. */
            .pcx-vx-filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
            #promo-codes-overlay .pcx-vx .pcx-vx-filters select,
            #promo-codes-overlay .pcx-vx .pcx-vx-filters input { height: 38px; margin: 0; }
            #promo-codes-overlay .pcx-vx .pcx-vx-filters input { flex: 1 1 220px; min-width: 0; }
            #promo-codes-overlay .pcx-vx select {
                -webkit-appearance: none; -moz-appearance: none; appearance: none;
                flex: 0 0 180px; cursor: pointer; line-height: 18px;
                padding: 0 34px 0 12px !important;
                background: var(--pcx-surface) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16' fill='none' stroke='%239C9CA8' stroke-width='1.6' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E") no-repeat right 12px center / 14px 14px !important;
            }
            /* Пустое состояние - белая карточка на серой подложке, как и остальное содержимое блока */
            .pcx-vx-empty { padding: 22px 16px; text-align: center; background: var(--pcx-surface);
                border: 1px solid var(--pcx-border); border-radius: 12px; }
            .pcx-vx-empty__title { font-size: 13.5px; font-weight: 600; color: var(--pcx-text-2); }
            .pcx-vx-empty__text { margin-top: 4px; font-size: 12.5px; font-weight: 500; color: var(--pcx-text-3); }

            .pcx-vx-tablewrap { overflow-x: auto; background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 12px; }
            .pcx-vx-table { width: 100%; border-collapse: collapse; font-size: 13px; }
            .pcx-vx-table th { padding: 9px 12px; text-align: left; font-size: 12px; font-weight: 600; color: var(--pcx-text-3);
                border-bottom: 1px solid var(--pcx-border); white-space: nowrap; }
            .pcx-vx-table td { padding: 9px 12px; border-bottom: 1px solid var(--pcx-border); vertical-align: top;
                color: var(--pcx-text); font-weight: 500; }
            .pcx-vx-table tbody tr:last-child td { border-bottom: none; }
            .pcx-vx-table tr.is-click { cursor: pointer; }
            .pcx-vx-table tr.is-click:hover td { background: var(--pcx-surface-2); }
            .pcx-vx-num { text-align: right !important; white-space: nowrap; font-variant-numeric: tabular-nums; }
            .pcx-vx-plus { color: var(--pcx-ok) !important; }
            .pcx-vx-code { font-weight: 700; letter-spacing: 0.04em; white-space: nowrap; }
            .pcx-vx-badge { display: inline-flex; align-items: center; height: 22px; padding: 0 9px; border-radius: 999px;
                font-size: 12px; font-weight: 600; white-space: nowrap; }
            .pcx-vx-badge--active { background: #E6F4EC; color: #1E6B44; }
            .pcx-vx-badge--exhausted { background: #EEEEF2; color: var(--pcx-text-2); }
            .pcx-vx-badge--blocked { background: #FBECEC; color: #B23636; }

            .pcx-vx-minilist { display: flex; flex-direction: column; gap: 6px; }
            #promo-codes-overlay .pcx-vx button.pcx-vx-mini {
                display: flex; align-items: center; justify-content: space-between; gap: 10px; width: 100%; height: auto;
                padding: 10px 12px; background: var(--pcx-surface); border: 1px solid var(--pcx-border); color: var(--pcx-text);
                text-align: left; font-size: 13px !important; font-weight: 500 !important; cursor: pointer; }
            .pcx-vx-mini b { margin-left: 8px; font-weight: 700; }
            #promo-codes-overlay .pcx-vx button.pcx-vx-more { width: 100%; margin-top: 10px; }
            .pcx-btn--danger { background: var(--pcx-surface); border-color: var(--pcx-border); color: var(--pcx-danger); }

            .pcx-vx-modal-overlay { position: fixed; inset: 0; z-index: 10002; display: flex; align-items: center; justify-content: center;
                background: rgba(18, 18, 26, 0.45); }
            .pcx-vx-modal { position: relative; width: min(760px, 94vw); max-height: 88vh; overflow-y: auto; padding: 22px 24px 24px;
                background: var(--pcx-surface); border-radius: 16px; box-shadow: 0 30px 80px rgba(16, 16, 28, 0.3); }
            .pcx-vx-modal__close { position: absolute; top: 14px; right: 14px; }
            .pcx-vx-modal__title { margin: 0 40px 0 0; font-size: 17px; font-weight: 700; letter-spacing: -0.02em; color: var(--pcx-text); }
            .pcx-vx-form { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
            .pcx-vx-field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
            .pcx-vx-field--wide { grid-column: 1 / -1; }
            #promo-codes-overlay .pcx-vx-field label { font-size: 12.5px; font-weight: 600 !important; color: var(--pcx-text-2); }
            .pcx-vx-field input, .pcx-vx-field textarea, .pcx-vx-field select { width: 100%; }
            .pcx-vx-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
            .pcx-vx-actions--center { justify-content: center; }
            .pcx-vx-codebig { padding: 18px; border-radius: 12px; background: var(--pcx-surface-2); text-align: center;
                font-size: 28px; font-weight: 800; letter-spacing: 0.08em; color: var(--pcx-text); }
            @media (max-width: 640px) {
                .pcx-vx-form, .pcx-vx-kv { grid-template-columns: 1fr; }
            }

            /* ---------- Акции и рассылки (pcx-cmp) ---------- */
            .pcx-cmp-thumbs { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
            .pcx-cmp-thumb { position: relative; width: 76px; height: 76px; border-radius: 10px; overflow: hidden;
                border: 1px solid var(--pcx-border); background: var(--pcx-surface-2); flex: 0 0 auto; }
            .pcx-cmp-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
            #promo-codes-overlay .pcx-vx button.pcx-cmp-thumb__del {
                position: absolute; top: 4px; right: 4px; width: 22px; height: 22px; padding: 0 !important;
                border-radius: 999px; background: rgba(22, 22, 26, 0.72); color: #FFFFFF;
                border: none; font-size: 12px !important; font-weight: 700 !important; line-height: 22px; }
            .pcx-cmp-channels { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 10px; }
            .pcx-cmp-chan { padding: 12px; border: 1px solid var(--pcx-border); border-radius: 12px;
                background: var(--pcx-surface); display: flex; flex-direction: column; gap: 8px; }
            .pcx-cmp-chan__head { display: flex; align-items: center; justify-content: space-between; gap: 8px;
                font-size: 13.5px; font-weight: 700; color: var(--pcx-text); }
            .pcx-cmp-groups { max-height: 190px; overflow-y: auto; border: 1px solid var(--pcx-border);
                border-radius: 10px; background: var(--pcx-surface-2); padding: 6px 8px; display: flex; flex-direction: column; gap: 4px; }
            .pcx-cmp-group { display: flex; align-items: center; gap: 8px; font-size: 12.5px; font-weight: 500;
                color: var(--pcx-text); cursor: pointer; padding: 3px 4px; border-radius: 6px; }
            .pcx-cmp-group:hover { background: var(--pcx-surface); }
            .pcx-cmp-group input[type="checkbox"] { width: 16px; height: 16px; flex: 0 0 16px; margin: 0; accent-color: var(--pcx-accent); }
            .pcx-cmp-progress { height: 6px; border-radius: 999px; background: #EEEEF2; overflow: hidden; }
            .pcx-cmp-progress__bar { height: 100%; background: var(--pcx-accent); transition: width 0.25s ease; }
            .pcx-cmp-pre { white-space: pre-wrap; word-break: break-word; font-size: 13px; line-height: 1.45; color: var(--pcx-text-2); margin: 0; }
            .pcx-cmp-runs { display: flex; flex-direction: column; gap: 6px; }
            .pcx-cmp-run { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px;
                padding: 8px 10px; background: var(--pcx-surface-2); border-radius: 10px; font-size: 12.5px; }
            .pcx-cmp-group__cnt { margin-left: auto; font-size: 11.5px; color: var(--pcx-text-3); font-variant-numeric: tabular-nums; white-space: nowrap; }
            .pcx-cmp-tools { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
            #promo-codes-overlay button.pcx-cmp-link {
                background: none !important; border: none !important; padding: 0 !important; height: auto !important;
                border-radius: 4px !important; font-size: 12px !important; font-weight: 600 !important;
                color: var(--pcx-accent) !important; cursor: pointer;
            }
            #promo-codes-overlay button.pcx-cmp-link:hover { text-decoration: underline; filter: none !important; }
            .pcx-cmp-testbox { background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 10px;
                padding: 9px 10px; display: flex; flex-direction: column; gap: 6px; margin-top: auto; }
            .pcx-cmp-testbox__lbl { font-size: 12px; font-weight: 600; color: var(--pcx-text-2); }
            .pcx-cmp-testbox__row { display: flex; align-items: center; gap: 6px; }
            .pcx-cmp-testbox__row input { flex: 1 1 0; min-width: 0; height: 34px; padding: 6px 10px !important; font-size: 13px !important; }
            #promo-codes-overlay .pcx-cmp-chan button.pcx-btn--sm { height: 34px; padding: 0 11px !important; font-size: 13px !important; flex: 0 0 auto; }

            /* Редактор акции (фиксированные шапка/подвал и чёткие секции) */
            .pcx-cmp-modal { width: min(820px, 95vw); padding: 0; display: flex; flex-direction: column; overflow: hidden; }
            .pcx-cmp-modal__head { flex: 0 0 auto; display: flex; align-items: center; justify-content: space-between; gap: 12px;
                padding: 18px 22px; border-bottom: 1px solid var(--pcx-border); background: var(--pcx-surface); }
            .pcx-cmp-modal__head .pcx-vx-modal__title { margin: 0; }
            .pcx-cmp-modal__body { flex: 1 1 auto; min-height: 0; overflow-y: auto; padding: 18px 22px;
                display: flex; flex-direction: column; gap: 14px; }
            .pcx-cmp-modal__foot { flex: 0 0 auto; display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: 8px;
                padding: 14px 22px; border-top: 1px solid var(--pcx-border); background: var(--pcx-surface); }
            .pcx-cmp-sec { background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 14px;
                padding: 14px 16px; display: flex; flex-direction: column; gap: 12px; }
            .pcx-cmp-sec__head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
            .pcx-cmp-sec__title { margin: 0; font-size: 13.5px; font-weight: 700; color: var(--pcx-text); }
            .pcx-cmp-seg { display: inline-flex; flex-wrap: wrap; gap: 4px; width: fit-content; padding: 4px;
                background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 11px; }
            #promo-codes-overlay .pcx-cmp-seg button.pcx-vx-pill { height: 30px; padding: 0 12px; font-size: 13px !important; border: none !important; border-radius: 8px !important; background: transparent; color: var(--pcx-text-2); cursor: pointer; }
            #promo-codes-overlay .pcx-cmp-seg button.pcx-vx-pill:hover { background: var(--pcx-surface-2); color: var(--pcx-text); filter: none !important; }
            #promo-codes-overlay .pcx-cmp-seg button.pcx-vx-pill.is-active { background: var(--pcx-accent-soft); color: var(--pcx-accent); font-weight: 700 !important; }
            .pcx-cmp-grid-3 { display: grid; grid-template-columns: 1.5fr 1fr 1fr; gap: 12px; }
            .pcx-cmp-counter { font-size: 12px; font-weight: 600; color: var(--pcx-text-3); }
            .pcx-cmp-counter.is-warn { color: var(--pcx-warn); }
            .pcx-cmp-counter.is-over { color: var(--pcx-danger); }
            .pcx-cmp-vars { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 6px; }
            .pcx-cmp-vars__lbl { font-size: 11px; color: var(--pcx-text-3); }
            .pcx-cmp-var-chip { padding: 2px 8px; border-radius: 999px; border: 1px solid #E2E2E8; background: #FFF; color: var(--pcx-text); font-size: 11px; font-weight: 600; cursor: pointer; font-family: inherit; transition: border-color .12s, color .12s, background .12s; }
            .pcx-cmp-var-chip:hover { border-color: #E6407A; color: #E6407A; background: #FFF5F8; }
            @media (max-width: 680px) {
                .pcx-cmp-grid-3 { grid-template-columns: 1fr; }
            }
            .pcx-check-layout { max-width: 600px; margin: 0 auto; }
            .pcx-check-layout.has-quick { max-width: none; display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.05fr); gap: 20px; align-items: start; }
            .pcx-cmp-quick { background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 14px;
                padding: 14px; display: flex; flex-direction: column; gap: 10px; }
            .pcx-cmp-quick__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
            .pcx-cmp-quick__title { font-size: 14.5px; font-weight: 700; color: var(--pcx-text); margin: 0; }
            .pcx-cmp-quick__list { display: flex; flex-direction: column; gap: 8px; max-height: 460px; overflow-y: auto; }
            .pcx-cmp-quick__card { background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 12px;
                padding: 11px 12px; display: flex; flex-direction: column; gap: 8px; }
            .pcx-cmp-quick__top { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
            .pcx-cmp-quick__name { font-size: 13.5px; font-weight: 700; color: var(--pcx-text); line-height: 1.3; }
            .pcx-cmp-quick__meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-top: 4px; }
            .pcx-cmp-quick__text { font-size: 12.5px; line-height: 1.4; color: var(--pcx-text-2); white-space: pre-wrap;
                display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
            .pcx-cmp-quick .pcx-cmp-thumbs { margin-top: 0; gap: 6px; }
            .pcx-cmp-quick .pcx-cmp-thumb { width: 48px; height: 48px; border-radius: 8px; }
            #promo-codes-overlay .pcx-cmp-quick button.pcx-btn--sm { height: 32px; padding: 0 11px !important; font-size: 12.5px !important; flex: 0 0 auto; white-space: nowrap; }
            @media (max-width: 820px) {
                .pcx-check-layout.has-quick { grid-template-columns: 1fr; }
                .pcx-check-layout.has-quick #pcx-check-campaigns { order: -1; }
            }
            .pcx-cmp-arch { margin-top: 8px; display: flex; flex-direction: column; gap: 8px; }
            #promo-codes-overlay button.pcx-cmp-arch__toggle {
                width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 10px;
                padding: 10px 14px !important; height: auto !important;
                background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 12px !important;
                color: var(--pcx-text-2); font-size: 13.5px !important; font-weight: 600 !important; cursor: pointer;
            }
            #promo-codes-overlay button.pcx-cmp-arch__toggle:hover { background: #EEEEF2; color: var(--pcx-text); filter: none !important; }
            .pcx-cmp-arch__list { display: flex; flex-direction: column; gap: 6px; padding: 10px;
                background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 12px; }
            .pcx-cmp-arch__row { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px;
                padding: 9px 12px; background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 10px; }
            .pcx-cmp-arch__info { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0; }
            .pcx-cmp-arch__title { font-size: 13.5px; font-weight: 600; color: var(--pcx-text); }
            #promo-codes-overlay .pcx-cmp-arch button.pcx-btn--sm { height: 30px; padding: 0 10px !important; font-size: 12.5px !important; }
            .pcx-cmp-btn-list { display: flex; flex-direction: column; gap: 10px; }
            .pcx-cmp-btn-card { background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 12px;
                padding: 12px; display: flex; flex-direction: column; gap: 10px; }
            .pcx-cmp-btn-card__head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
            .pcx-cmp-btn-card__num { font-size: 13px; font-weight: 700; color: var(--pcx-text); }
            .pcx-cmp-btn-card__acts { display: flex; align-items: center; gap: 6px; }
            .pcx-cmp-btn-row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
            .pcx-cmp-btn-row > label { font-size: 12px; font-weight: 600; color: var(--pcx-text-2); flex: 0 0 auto; margin: 0; }
            #promo-codes-overlay .pcx-vx .pcx-cmp-btn-row > select { flex: 1 1 260px !important; width: auto !important; min-width: 240px !important; max-width: 100% !important; height: 36px !important; padding: 0 34px 0 12px !important; font-size: 13px !important; }
            #promo-codes-overlay .pcx-cmp-modal textarea { width: 100% !important; min-height: 96px !important; max-height: none !important; resize: vertical !important; line-height: 1.45 !important; overflow-y: auto !important; box-sizing: border-box !important; }
            .pcx-cmp-step-jump { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
                padding: 8px 10px; background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 9px; font-size: 12.5px; color: var(--pcx-text-2); }
            .pcx-cmp-check { display: inline-flex; align-items: center; gap: 7px; font-size: 12.5px; font-weight: 500; color: var(--pcx-text-2); cursor: pointer; user-select: none; }
            .pcx-cmp-check input[type="checkbox"] { width: 15px; height: 15px; accent-color: var(--pcx-accent); margin: 0; cursor: pointer; }
            .pcx-cmp-step-list { display: flex; flex-direction: column; gap: 12px; }
            .pcx-cmp-step-card { background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 12px;
                padding: 13px; display: flex; flex-direction: column; gap: 10px; transition: border-color .2s, box-shadow .2s; }
            .pcx-cmp-step-card.is-flash { border-color: var(--pcx-accent); box-shadow: 0 0 0 3px var(--pcx-accent-soft); }
            .pcx-cmp-step-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
            .pcx-cmp-step-badge { display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px;
                background: var(--pcx-accent-soft); color: var(--pcx-accent); font-size: 12px; font-weight: 700; }
            .pcx-cmp-step-links { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; font-size: 11.5px; color: var(--pcx-text-3); }
            .pcx-cmp-link-pill { display: inline-flex; align-items: center; padding: 2px 7px; border-radius: 999px;
                background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); color: var(--pcx-text-2); font-weight: 600; }
            .pcx-cmp-step-subhead { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
                padding-top: 6px; border-top: 1px dashed var(--pcx-border); }
            .pcx-cmp-step-subhead__title { font-size: 12.5px; font-weight: 700; color: var(--pcx-text-2); }
            .pcx-cmp-step-card .pcx-cmp-btn-card { background: var(--pcx-surface-2); }
            .pcx-cmp-step-card .pcx-cmp-step-jump { background: var(--pcx-surface); }
            #promo-codes-overlay button.pcx-btn--xs { height: 28px; padding: 0 9px !important; font-size: 12px !important; }
            .pcx-cmp-send-branches { display: flex; flex-direction: column; gap: 6px; margin-top: 8px; }
            .pcx-cmp-send-branch { display: flex; align-items: center; justify-content: space-between; gap: 10px;
                padding: 8px 10px; background: var(--pcx-surface-2); border: 1px solid var(--pcx-border); border-radius: 10px; }
            .pcx-cmp-send-branch__info { min-width: 0; display: flex; flex-direction: column; gap: 2px; }
            .pcx-cmp-send-branch__title { font-size: 13px; font-weight: 600; color: var(--pcx-text); }
            .pcx-cmp-send-branch__sub { font-size: 12px; color: var(--pcx-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 340px; }

            /* Кастомные выпадающие списки, календарь и выбор промокода */
            .pcx-sel { position: relative; width: 100%; }
            #promo-codes-overlay button.pcx-sel__btn,
            #promo-codes-overlay button.pcx-date__btn {
                display: flex; align-items: center; justify-content: space-between; gap: 8px;
                width: 100%; height: 39px; padding: 0 12px !important;
                background: var(--pcx-surface); border: 1px solid #D2D2DC !important; border-radius: 10px !important;
                font-size: 14px !important; font-weight: 500 !important; color: var(--pcx-text); text-align: left; cursor: pointer;
                transition: border-color 0.15s ease, box-shadow 0.15s ease, background 0.15s ease !important;
            }
            #promo-codes-overlay button.pcx-sel__btn:hover,
            #promo-codes-overlay button.pcx-date__btn:hover { border-color: #B4B4C2 !important; filter: none !important; }
            #promo-codes-overlay button.pcx-sel__btn.is-open,
            #promo-codes-overlay button.pcx-date__btn.is-open {
                border-color: var(--pcx-accent) !important; box-shadow: 0 0 0 3px var(--pcx-accent-soft) !important;
            }
            .pcx-sel__val, .pcx-date__val { display: inline-flex; align-items: center; gap: 8px; min-width: 0; flex: 1; overflow: hidden; }
            .pcx-sel__txt, .pcx-date__txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .pcx-date__txt.is-placeholder { color: var(--pcx-text-3); }
            .pcx-sel__dot { width: 8px; height: 8px; border-radius: 50%; flex: 0 0 8px; }
            .pcx-sel__chev { flex: 0 0 auto; color: var(--pcx-text-3); transition: transform 0.15s ease; display: inline-flex; }
            .pcx-sel__btn.is-open .pcx-sel__chev { transform: rotate(180deg); color: var(--pcx-accent); }
            .pcx-date__tools { display: inline-flex; align-items: center; gap: 6px; flex: 0 0 auto; color: var(--pcx-text-3); }
            .pcx-date__clear { display: inline-flex; align-items: center; justify-content: center; width: 20px; height: 20px;
                border-radius: 6px; font-size: 14px; font-weight: 700; color: var(--pcx-text-3); line-height: 1; }
            .pcx-date__clear:hover { background: var(--pcx-surface-2); color: var(--pcx-text); }

            .pcx-popover {
                position: fixed; z-index: 10030;
                background: var(--pcx-surface); border: 1px solid var(--pcx-border-strong); border-radius: 12px;
                box-shadow: 0 18px 44px rgba(16, 16, 28, 0.22);
                padding: 6px; color: var(--pcx-text);
            }
            .pcx-sel__menu, .pcx-combo-menu { max-height: 260px; overflow-y: auto; display: flex; flex-direction: column; gap: 2px; }
            #promo-codes-overlay button.pcx-sel__opt,
            #promo-codes-overlay button.pcx-combo-opt {
                display: flex; align-items: center; justify-content: space-between; gap: 10px;
                width: 100%; height: auto; min-height: 34px; padding: 7px 10px !important;
                border: none !important; border-radius: 8px !important; background: transparent;
                font-size: 13.5px !important; font-weight: 500 !important; color: var(--pcx-text); text-align: left; cursor: pointer;
            }
            #promo-codes-overlay button.pcx-sel__opt:hover,
            #promo-codes-overlay button.pcx-combo-opt:hover { background: var(--pcx-surface-2); filter: none !important; }
            #promo-codes-overlay button.pcx-sel__opt.is-selected { background: var(--pcx-accent-soft); color: var(--pcx-accent); font-weight: 600 !important; }
            .pcx-combo-opt__left { display: flex; align-items: center; gap: 8px; min-width: 0; }
            .pcx-combo-opt__code { font-weight: 700; color: var(--pcx-text); white-space: nowrap; }
            .pcx-combo-opt__desc { font-size: 12px; color: var(--pcx-text-3); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
            .pcx-combo-opt__disc { font-size: 12.5px; font-weight: 700; color: var(--pcx-accent); white-space: nowrap; }

            .pcx-cal { width: 296px; padding: 12px; }
            .pcx-cal__head { display: flex; align-items: center; justify-content: space-between; gap: 4px; margin-bottom: 10px; }
            .pcx-cal__title { font-size: 13.5px; font-weight: 700; color: var(--pcx-text); text-align: center; flex: 1; }
            #promo-codes-overlay button.pcx-cal__nav {
                display: inline-flex; align-items: center; justify-content: center;
                width: 28px; height: 28px; padding: 0 !important;
                border: 1px solid var(--pcx-border) !important; border-radius: 8px !important; background: var(--pcx-surface);
                font-size: 13px !important; font-weight: 600 !important; color: var(--pcx-text-2); cursor: pointer;
            }
            #promo-codes-overlay button.pcx-cal__nav:hover { background: var(--pcx-surface-2); color: var(--pcx-text); filter: none !important; }
            .pcx-cal__wk { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; margin-bottom: 4px; }
            .pcx-cal__wk span { text-align: center; font-size: 11.5px; font-weight: 600; color: var(--pcx-text-3); padding: 4px 0; }
            .pcx-cal__days { display: grid; grid-template-columns: repeat(7, 1fr); gap: 2px; }
            #promo-codes-overlay button.pcx-cal__day {
                display: flex; align-items: center; justify-content: center;
                height: 34px; padding: 0 !important; border: 1px solid transparent !important; border-radius: 8px !important;
                background: transparent; font-size: 13px !important; font-weight: 500 !important; color: var(--pcx-text); cursor: pointer;
            }
            #promo-codes-overlay button.pcx-cal__day:hover { background: var(--pcx-surface-2); filter: none !important; }
            #promo-codes-overlay button.pcx-cal__day.is-out { color: var(--pcx-text-3); opacity: 0.55; }
            #promo-codes-overlay button.pcx-cal__day.is-today { border-color: var(--pcx-accent) !important; color: var(--pcx-accent); font-weight: 700 !important; }
            #promo-codes-overlay button.pcx-cal__day.is-selected { background: var(--pcx-accent) !important; border-color: var(--pcx-accent) !important; color: #fff !important; font-weight: 700 !important; opacity: 1; }
            .pcx-cal__foot { display: flex; align-items: center; justify-content: space-between; gap: 4px;
                margin-top: 10px; padding-top: 10px; border-top: 1px solid var(--pcx-border); }
            #promo-codes-overlay button.pcx-cal__quick {
                height: 28px; padding: 0 8px !important; border: 1px solid var(--pcx-border) !important; border-radius: 7px !important;
                background: var(--pcx-surface-2); font-size: 12px !important; font-weight: 600 !important; color: var(--pcx-text-2); cursor: pointer;
            }
            #promo-codes-overlay button.pcx-cal__quick:hover { background: var(--pcx-accent-soft); border-color: transparent !important; color: var(--pcx-accent); filter: none !important; }

            /* Единая модалка промокодов, поиск и быстрые акции */
            .pcx-promo-modal-overlay { z-index: 10010; }
            .pcx-promo-search { width: 100%; margin-bottom: 12px; }
            .pcx-promo-desc-box { background: var(--pcx-accent-soft); border: 1px solid #F6CBD9; border-radius: 10px;
                padding: 10px 12px; font-size: 13.5px; font-weight: 600; color: var(--pcx-text); line-height: 1.45; }
            .pcx-promo-preview { padding: 10px 12px; border-radius: 10px; background: var(--pcx-surface);
                border: 1px solid var(--pcx-border); font-size: 12.5px; color: var(--pcx-text-2); line-height: 1.45; }
            .pcx-promo-preview strong { color: var(--pcx-text); }
            .pcx-promo-badge-accent { background: var(--pcx-accent-soft); color: var(--pcx-accent); }
            .pcx-promo-badge-site { background: #E6F4EC; color: #1E6B44; }
            .pcx-promo-badge-local { background: #EEEEF2; color: var(--pcx-text-2); }
            .pcx-promo-phones-list { display: flex; flex-direction: column; gap: 6px; }
            .pcx-promo-phone-row { display: flex; align-items: center; justify-content: space-between; gap: 10px;
                padding: 8px 12px; background: var(--pcx-surface); border: 1px solid var(--pcx-border); border-radius: 10px; }
            .pcx-promo-edit-row { display: flex; align-items: center; gap: 8px; }
            .pcx-promo-edit-row input { flex: 1 1 0; min-width: 0; }
        `;
        document.head.appendChild(style);
    }

    // Общий док для плавающих кнопок: его создаёт тот скрипт, который загрузился первым,
    // второй просто добавляет свою кнопку. Так «Промокоды» и «Каталог» всегда друг под другом.
    const DOCK_ID = 'orange-userscript-dock';
    const DOCK_POSITION_KEY = 'orange_dock_position';

    function ensureButtonDock() {
        let dock = document.getElementById(DOCK_ID);
        if (dock) return dock;

        injectStyles();

        dock = document.createElement('div');
        dock.id = DOCK_ID;
        dock.className = 'pcx';
        document.body.appendChild(dock);

        // Возвращаем сохранённую позицию (её пишет тот скрипт, за чью кнопку перетащили док)
        const place = () => {
            let pos = null;
            try {
                pos = JSON.parse(localStorage.getItem(DOCK_POSITION_KEY) || 'null');
            } catch (error) {
                pos = null;
            }
            const width = dock.offsetWidth || 152;
            const height = dock.offsetHeight || 90;
            const x = pos ? Math.min(Math.max(pos.x, 0), window.innerWidth - width) : window.innerWidth - width - 20;
            const y = pos ? Math.min(Math.max(pos.y, 0), window.innerHeight - height) : window.innerHeight - height - 20;
            dock.style.left = `${x}px`;
            dock.style.top = `${y}px`;
        };
        place();
        window.addEventListener('resize', place);

        // Перетаскивается док целиком, за любую кнопку
        let isDragging = false;
        let hasMoved = false;
        let startX = 0, startY = 0, initialX = 0, initialY = 0;

        const onMouseMove = (e) => {
            if (!isDragging) return;
            const deltaX = e.clientX - startX;
            const deltaY = e.clientY - startY;
            if (Math.abs(deltaX) > 4 || Math.abs(deltaY) > 4) {
                hasMoved = true;
                dock.classList.add('dragging');
            }
            const x = Math.max(0, Math.min(initialX + deltaX, window.innerWidth - dock.offsetWidth));
            const y = Math.max(0, Math.min(initialY + deltaY, window.innerHeight - dock.offsetHeight));
            dock.style.left = `${x}px`;
            dock.style.top = `${y}px`;
        };

        const onMouseUp = () => {
            if (!isDragging) return;
            isDragging = false;
            dock.classList.remove('dragging');
            document.removeEventListener('mousemove', onMouseMove);
            document.removeEventListener('mouseup', onMouseUp);

            if (hasMoved) {
                try {
                    localStorage.setItem(DOCK_POSITION_KEY, JSON.stringify({ x: dock.offsetLeft, y: dock.offsetTop }));
                } catch (error) { /* не критично */ }
            }
        };

        dock.addEventListener('mousedown', (e) => {
            if (e.button !== 0) return;
            isDragging = true;
            hasMoved = false;
            startX = e.clientX;
            startY = e.clientY;
            initialX = dock.offsetLeft;
            initialY = dock.offsetTop;
            e.preventDefault();
            document.addEventListener('mousemove', onMouseMove);
            document.addEventListener('mouseup', onMouseUp);
        });

        // После перетаскивания клик по кнопке не должен открывать окно
        dock.addEventListener('click', (e) => {
            if (hasMoved) {
                e.stopPropagation();
                e.preventDefault();
                hasMoved = false;
            }
        }, true);

        return dock;
    }

    function clampDockToViewport(dock) {
        if (!dock) return;
        const margin = 20;
        const width = dock.offsetWidth || 152;
        const height = dock.offsetHeight || 140;
        let x = parseFloat(dock.style.left);
        let y = parseFloat(dock.style.top);
        if (isNaN(x)) x = window.innerWidth - width - margin;
        if (isNaN(y)) y = window.innerHeight - height - margin;
        x = Math.min(Math.max(x, 0), Math.max(0, window.innerWidth - width - margin));
        const bottomMargin = x >= window.innerWidth - width - 120 ? 96 : margin;
        y = Math.min(Math.max(y, 0), Math.max(0, window.innerHeight - height - bottomMargin));
        dock.style.left = `${x}px`;
        dock.style.top = `${y}px`;
    }

    function createPromoButton() {
        if (!window.location.href.includes('/leads/detail/')) return;

        injectStyles();

        const dock = ensureButtonDock();
        if (!document.getElementById('promo-codes-main-btn')) {
            const button = document.createElement('button');
            button.id = 'promo-codes-main-btn';
            button.innerHTML = `${ICONS.gift}<span>Промокоды</span>`;
            button.onclick = async () => await openPromoModal('check');
            dock.appendChild(button);
        }
        if (!document.getElementById('yookassa-pay-main-btn')) {
            const ykBtn = document.createElement('button');
            ykBtn.id = 'yookassa-pay-main-btn';
            ykBtn.title = 'Создать ссылку на оплату ЮKassa';
            ykBtn.innerHTML = `<span>₽ ЮKassa</span>`;
            ykBtn.onclick = async () => await openPromoModal('yookassa');
            dock.appendChild(ykBtn);
        }
        if (!dock.dataset.ykResizeObserved && typeof ResizeObserver !== 'undefined') {
            dock.dataset.ykResizeObserved = '1';
            new ResizeObserver(() => clampDockToViewport(dock)).observe(dock);
        }
        requestAnimationFrame(() => clampDockToViewport(dock));
    }

    const PROMO_TABS = [
        { key: 'check', label: 'Проверка' },
        { key: 'yookassa', label: 'Оплата ЮKassa' },
        { key: 'list', label: 'Промокоды' },
        { key: 'bonus', label: 'Бонусы' },
        { key: 'vouchers', label: 'Подписки и сертификаты' },
        { key: 'campaigns', label: 'Акции и рассылки' },
        { key: 'analytics', label: 'Аналитика' },
        { key: 'settings', label: 'Настройки' }
    ];

    function createPromoModal() {
        injectStyles();

        const overlay = document.createElement('div');
        overlay.id = 'promo-codes-overlay';
        overlay.style.display = 'none';
        overlay.onclick = (e) => {
            if (e.target === overlay) closePromoModal();
        };

        const modal = document.createElement('div');
        modal.id = 'promo-codes-modal';
        modal.innerHTML = `
            <div class="pcx-head">
                <div>
                    <h2 class="pcx-head__title">Промокоды и бонусы</h2>
                    <p class="pcx-head__sub">Проверка кодов, начисление баллов и аналитика</p>
                </div>
                <button id="close-promo-modal-btn" class="pcx-iconbtn" title="Закрыть">${ICONS.close}</button>
            </div>

            <div class="pcx-tabs">
                ${PROMO_TABS.map((tab, i) => `
                    <button class="promo-tab${i === 0 ? ' active' : ''}" data-tab="${tab.key}">${tab.label}</button>
                `).join('')}
            </div>

            <div id="promo-modal-content"></div>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        document.getElementById('close-promo-modal-btn').onclick = closePromoModal;

        modal.querySelectorAll('.promo-tab').forEach(btn => {
            btn.onclick = () => switchTab(btn.dataset.tab);
        });
    }

    function switchTab(tabName) {
        pcxClosePopovers();
        if (tabName !== 'campaigns') cmpStopPolling();

        document.querySelectorAll('.promo-tab').forEach(tab => {
            tab.classList.toggle('active', tab.dataset.tab === tabName);
        });

        const content = document.getElementById('promo-modal-content');
        if (tabName === 'check') {
            renderCheckTab(content);
        } else if (tabName === 'yookassa') {
            renderYooKassaTab(content);
        } else if (tabName === 'list') {
            renderListTab(content);
        } else if (tabName === 'bonus') {
            renderBonusTab(content);
        } else if (tabName === 'vouchers') {
            renderVouchersTab(content);
        } else if (tabName === 'campaigns') {
            renderCampaignsTab(content);
        } else if (tabName === 'analytics') {
            renderAnalyticsTab(content);
        } else if (tabName === 'settings') {
            renderSettingsTab(content);
        }
    }

    function renderCheckTab(container) {
        container.innerHTML = `
            <div class="pcx-check-layout" id="pcx-check-layout">
                <div class="pcx-check-form">
                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Промокод:</label>
                        <input type="text" id="promo-code-input" placeholder="Введите или выберите промокод..." autocomplete="off"
                            style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                    </div>
                    
                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Телефон клиента:</label>
                        <input type="text" id="client-phone-input" placeholder="+7 (999) 123-45-67" 
                            style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                        <div id="phone-hint" style="font-size: 12px; color: #9C9CA8; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Телефон подтягивается автоматически из карточки контакта</div>
                    </div>
                    
                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Сумма заказа (опционально):</label>
                        <input type="number" id="order-amount-input" placeholder="5000" value="${currentLeadBudget}"
                            style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                        <div style="font-size: 12px; color: #9C9CA8; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Бюджет автоматически подставлен из сделки</div>
                    </div>

                    <div id="employee-referral-block" style="display: none; margin-bottom: 20px; background: #F7F7F9; padding: 15px; border-radius: 10px; border: 1px solid #E7E7EC;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">От кого пришёл клиент:</label>
                        <select id="employee-referral-select" style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; background: white;">
                            <option value="">-- Выберите сотрудника --</option>
                        </select>
                        <div style="font-size: 12px; color: #E6407A; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Укажите сотрудника, чей друг использует промокод</div>
                    </div>

                    <button id="check-promo-btn" style="
                        width: 100%;
                        padding: 15px;
                        background: #E6407A;
                        color: white;
                        border: none;
                        border-radius: 10px;
                        cursor: pointer;
                        font-size: 16px;
                        font-weight: 600;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        margin-bottom: 20px;
                        transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                    ">Проверить промокод</button>
                    
                    <div id="promo-result" style="
                        padding: 20px;
                        border-radius: 10px;
                        display: none;
                    "></div>
                </div>
                <div class="pcx-vx pcx-cmp-quick" id="pcx-check-campaigns" style="display: none;"></div>
            </div>
        `;

        const checkBtn = document.getElementById('check-promo-btn');
        checkBtn.onclick = checkPromoCode;
        
        document.getElementById('promo-code-input').addEventListener('keypress', (e) => {
            if (e.key === 'Enter') checkPromoCode();
        });

        // Обработчик для показа/скрытия блока "От кого пришёл"
        const promoCodeInput = document.getElementById('promo-code-input');
        const employeeReferralBlock = document.getElementById('employee-referral-block');
        const employeeReferralSelect = document.getElementById('employee-referral-select');

        const syncReferralBlock = async () => {
            const inputCode = promoCodeInput.value.trim().toUpperCase();
            const friendsCode = await GM.getValue('friendsPromoCode', '');

            if (friendsCode && inputCode === friendsCode.toUpperCase()) {
                employeeReferralBlock.style.display = 'block';
                const employeesList = await GM.getValue('employeesList', '');
                const employees = employeesList.split('\n').map(e => e.trim()).filter(e => e);
                employeeReferralSelect.innerHTML = '<option value="">-- Выберите сотрудника --</option>';
                employees.forEach(emp => {
                    const option = document.createElement('option');
                    option.value = emp;
                    option.textContent = emp;
                    employeeReferralSelect.appendChild(option);
                });
            } else {
                employeeReferralBlock.style.display = 'none';
            }
        };

        promoCodeInput.addEventListener('input', syncReferralBlock);
        pcxEnhanceCombo(promoCodeInput, () => getCheckPromoComboItems(), {
            onSelect: () => {
                syncReferralBlock();
                checkPromoCode();
            }
        });

        // Тихо подгружаем свежий список промокодов для живого поиска и быстрых акций
        syncWithGoogleSheet(true).catch(() => {});

        // Автозаполнение телефона из карточки контакта
        autoFillClientPhone();
        // Быстрая отправка активных акций прямо со стартовой вкладки
        loadQuickCampaignsForCheckTab();
    }

    function getContactPhoneFromPage() {
        // Ищем телефон в карточке контакта по селектору
        const phoneInput = document.querySelector('input.control-phone__formatted');
        if (phoneInput && phoneInput.value) {
            return phoneInput.value.trim();
        }

        // Альтернативный поиск по другим возможным селекторам
        const phoneInputAlt = document.querySelector('.linked-form__cf[type="text"][value*="+7"]');
        if (phoneInputAlt && phoneInputAlt.value) {
            return phoneInputAlt.value.trim();
        }

        // Поиск телефона в блоке контактов
        const contactPhone = document.querySelector('.card-cf-table__text_phone');
        if (contactPhone && contactPhone.textContent) {
            return contactPhone.textContent.trim();
        }

        return null;
    }

    function autoFillClientPhone() {
        const phoneInput = document.getElementById('client-phone-input');
        const phoneHint = document.getElementById('phone-hint');

        if (!phoneInput) return;

        const phone = getContactPhoneFromPage();

        if (phone) {
            phoneInput.value = phone;
            if (phoneHint) {
                phoneHint.textContent = 'Телефон подтянут автоматически из карточки контакта';
                phoneHint.style.color = '#28a745';
            }
            console.log('[Промокоды] Телефон автоматически заполнен:', phone);
        } else {
            if (phoneHint) {
                phoneHint.textContent = 'Телефон не найден в карточке контакта. Введите вручную';
                phoneHint.style.color = '#9C9CA8';
            }
            console.log('[Промокоды] Телефон не найден в карточке контакта');
        }
    }

    function isUpgradePromo(promo) {
        return Boolean(promo && String(promo.discountType || '').trim().toLowerCase() === 'увеличение');
    }

    function isNonDiscountPromo(promo) {
        return !promo || (!isUpgradePromo(promo) && (!Number(promo.discount) || Number(promo.discount) <= 0));
    }

    function formatPromoBenefit(promo) {
        if (!promo) return '';
        if (isUpgradePromo(promo)) return '+1 размер';
        if (isNonDiscountPromo(promo)) return 'Спец. акция';
        return promo.discountType === 'процент' ? `${promo.discount}%` : `${promo.discount} ₽`;
    }

    function formatPromoShortSummary(promo) {
        if (!promo) return '';
        const desc = String(promo.description || '').trim();
        if (isUpgradePromo(promo)) {
            return desc ? `Увеличение букета (+1 размер) - ${desc}` : 'Увеличение букета (+1 размер)';
        }
        if (isNonDiscountPromo(promo)) {
            return desc || 'Акция без скидки';
        }
        const disc = formatPromoBenefit(promo);
        return desc ? `Скидка ${disc} - ${desc}` : `Скидка ${disc}`;
    }

    function promoWorksOnSite(promo) {
        if (!promo || promo.status !== 'активен') return false;
        if (isNonDiscountPromo(promo)) return false;
        return ['многоразовый', 'одноразовый', 'персонализированный'].includes(String(promo.type || '').trim());
    }

    function promoExpiryToYmd(val) {
        const s = String(val || '').trim();
        if (!s) return '';
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
        const dt = new Date(s);
        if (Number.isNaN(dt.getTime())) return '';
        try {
            return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Samara' }).format(dt);
        } catch (e) {
            return dt.toISOString().slice(0, 10);
        }
    }

    function isPromoActiveNow(promo) {
        if (!promo || promo.status !== 'активен') return false;
        const ymd = promoExpiryToYmd(promo.expiryDate);
        if (ymd) {
            let todayYmd = '';
            try {
                todayYmd = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Samara' }).format(new Date());
            } catch (e) {
                todayYmd = new Date().toISOString().slice(0, 10);
            }
            if (ymd < todayYmd) return false;
        }
        if (promo.maxUsages && Number(promo.currentUsages || 0) >= Number(promo.maxUsages)) {
            return false;
        }
        if (promo.type === 'одноразовый' && Number(promo.currentUsages || 0) > 0) {
            return false;
        }
        return true;
    }

    function findPromoInCache(code) {
        const key = promoCodeKey(code);
        if (!key) return null;
        return promoCodesCache.find(p => promoCodeKey(p.code) === key) || null;
    }

    function getCheckPromoComboItems() {
        return [...promoCodesCache].sort((a, b) => {
            const aAct = isPromoActiveNow(a) ? 0 : 1;
            const bAct = isPromoActiveNow(b) ? 0 : 1;
            if (aAct !== bAct) return aAct - bAct;
            return String(a.code || '').localeCompare(String(b.code || ''), 'ru');
        });
    }

    async function openPromoEditorModal(opts = {}) {
        const isEdit = opts.mode === 'edit' && !!opts.promo;
        const src = isEdit ? opts.promo : null;
        let fmt = isEdit
            ? (isUpgradePromo(src) ? 'upgrade' : (isNonDiscountPromo(src) ? 'action' : 'discount'))
            : 'discount';
        let typeManuallyChanged = isEdit;
        let isAutoTypeSwitch = false;
        const phoneBindings = (!isEdit && Array.isArray(opts.phoneBindings)) ? [...opts.phoneBindings] : [];

        const host = document.getElementById('promo-codes-overlay') || document.body;
        const overlay = document.createElement('div');
        overlay.className = 'pcx pcx-vx-modal-overlay pcx-promo-modal-overlay';
        const modal = document.createElement('div');
        modal.className = 'pcx-vx-modal pcx-cmp-modal';
        overlay.appendChild(modal);
        host.appendChild(overlay);

        const close = () => {
            pcxClosePopovers();
            overlay.remove();
        };
        overlay.onclick = (e) => { if (e.target === overlay) close(); };

        const initCode = isEdit ? String(src.code || '') : String(opts.prefillCode || '').trim().toUpperCase();
        const initType = isEdit ? (src.type || 'многоразовый') : 'многоразовый';
        const initDisc = isEdit && Number(src.discount) > 0 ? String(src.discount) : '';
        const initDtype = isEdit ? (src.discountType || 'процент') : 'процент';
        const initMin = isEdit && src.minOrderAmount ? String(src.minOrderAmount) : '';
        const initExp = isEdit ? promoExpiryToYmd(src.expiryDate) : '';
        const initMax = isEdit && src.maxUsages ? String(src.maxUsages) : '';
        const initStatus = isEdit ? (src.status || 'активен') : 'активен';
        const initDesc = isEdit ? String(src.description || '') : '';
        const initQuick = isEdit ? !!src.showInQuick : !!opts.showInQuickDefault;
        const initToAmo = opts.toAmoCRMDefault !== false;

        modal.innerHTML = `
            <div class="pcx-cmp-modal__head">
                <h3 class="pcx-vx-modal__title">${isEdit ? `Редактировать промокод ${escHtml(initCode)}` : 'Новый промокод'}</h3>
                <button type="button" class="pcx-iconbtn" id="pe-close-x" title="Закрыть">${ICONS.close}</button>
            </div>
            <div class="pcx-cmp-modal__body pcx-vx">
                <div class="pcx-cmp-sec">
                    <div class="pcx-cmp-sec__head">
                        <h4 class="pcx-cmp-sec__title">Основное</h4>
                        <div class="pcx-cmp-seg" id="pe-fmt-seg">
                            <button type="button" class="pcx-vx-pill${fmt === 'discount' ? ' is-active' : ''}" data-pe-fmt="discount">Скидка (% или ₽)</button>
                            <button type="button" class="pcx-vx-pill${fmt === 'upgrade' ? ' is-active' : ''}" data-pe-fmt="upgrade">Увеличение букета</button>
                            <button type="button" class="pcx-vx-pill${fmt === 'action' ? ' is-active' : ''}" data-pe-fmt="action">Акция без скидки</button>
                        </div>
                    </div>
                    <div class="pcx-vx-form">
                        <div class="pcx-vx-field pcx-vx-field--wide">
                            <label>Код промокода *</label>
                            <input type="text" id="pe-code" placeholder="ВЕСНА15 или БУКЕТ31" value="${escHtml(initCode)}" ${isEdit ? 'disabled' : ''} style="text-transform: uppercase;">
                        </div>
                        <div class="pcx-vx-field" id="pe-disc-wrap">
                            <label>Скидка *</label>
                            <input type="number" id="pe-disc" placeholder="15" value="${escHtml(initDisc)}">
                        </div>
                        <div class="pcx-vx-field" id="pe-dtype-wrap">
                            <label>Единица</label>
                            <select id="pe-dtype">
                                <option value="процент" ${initDtype === 'процент' ? 'selected' : ''}>Процент (%)</option>
                                <option value="сумма" ${initDtype === 'сумма' ? 'selected' : ''}>Сумма (₽)</option>
                            </select>
                        </div>
                        <div class="pcx-vx-field pcx-vx-field--wide">
                            <label id="pe-desc-lbl">${fmt === 'action' ? 'Описание акции *' : 'Описание (для менеджеров)'}</label>
                            <textarea id="pe-desc" rows="2" placeholder="${fmt === 'action' ? 'Например: Увеличение букета на 31%' : 'Условия акции или комментарий'}">${escHtml(initDesc)}</textarea>
                        </div>
                    </div>
                    <div class="pcx-vx-muted" id="pe-site-hint"></div>
                </div>

                <div class="pcx-cmp-sec">
                    <h4 class="pcx-cmp-sec__title">Условия и ограничения</h4>
                    <div class="pcx-vx-form">
                        <div class="pcx-vx-field">
                            <label>Тип промокода</label>
                            <select id="pe-type">
                                <option value="многоразовый" ${initType === 'многоразовый' ? 'selected' : ''}>Многоразовый</option>
                                <option value="одноразовый" ${initType === 'одноразовый' ? 'selected' : ''}>Одноразовый</option>
                                <option value="персонализированный" ${initType === 'персонализированный' ? 'selected' : ''}>Персонализированный</option>
                                <option value="условный" ${initType === 'условный' ? 'selected' : ''}>Условный</option>
                                <option value="сотрудника" ${initType === 'сотрудника' ? 'selected' : ''}>Сотрудника</option>
                            </select>
                        </div>
                        ${isEdit ? `
                        <div class="pcx-vx-field">
                            <label>Статус</label>
                            <select id="pe-status">
                                <option value="активен" ${initStatus === 'активен' ? 'selected' : ''}>Активен</option>
                                <option value="неактивен" ${initStatus === 'неактивен' ? 'selected' : ''}>Неактивен</option>
                            </select>
                        </div>` : `
                        <div class="pcx-vx-field">
                            <label>Срок действия (необяз.)</label>
                            <input type="text" id="pe-exp" value="${escHtml(initExp)}">
                        </div>`}
                        ${isEdit ? `
                        <div class="pcx-vx-field">
                            <label>Срок действия (необяз.)</label>
                            <input type="text" id="pe-exp" value="${escHtml(initExp)}">
                        </div>` : ''}
                        <div class="pcx-vx-field">
                            <label>Мин. сумма заказа, ₽ (необяз.)</label>
                            <input type="number" id="pe-min" placeholder="3000" value="${escHtml(initMin)}">
                        </div>
                        <div class="pcx-vx-field">
                            <label>Макс. использований (необяз.)</label>
                            <input type="number" id="pe-max" placeholder="100" value="${escHtml(initMax)}">
                        </div>
                    </div>
                    <div id="pe-phones-sec" style="display:none; flex-direction:column; gap:8px;">
                        ${isEdit
                            ? '<div class="pcx-vx-muted">Привязанные телефоны редактируются в карточке промокода (нажмите на промокод в списке).</div>'
                            : `
                            <label style="font-size:12.5px; font-weight:600; color:var(--pcx-text-2);">Привязка к телефонам</label>
                            <div id="pe-phones-list" class="pcx-promo-phones-list"></div>
                            <div class="pcx-promo-edit-row">
                                <input type="text" id="pe-phone-num" placeholder="+7 999 123-45-67">
                                <input type="text" id="pe-phone-name" placeholder="Имя (опционально)">
                                <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--sm" id="pe-phone-add">+ Добавить</button>
                            </div>`}
                    </div>
                </div>

                <div class="pcx-cmp-sec">
                    <h4 class="pcx-cmp-sec__title">Отображение и amoCRM</h4>
                    <label class="pcx-vx-check">
                        <input type="checkbox" id="pe-quick" ${initQuick ? 'checked' : ''}>
                        Показать в блоке «Активные акции» у менеджеров
                    </label>
                    ${isEdit ? '' : `
                    <label class="pcx-vx-check">
                        <input type="checkbox" id="pe-to-amo" ${initToAmo ? 'checked' : ''}>
                        Добавить в поле «Промокод» сделки amoCRM
                    </label>`}
                </div>

                <div id="pe-err"></div>
            </div>
            <div class="pcx-cmp-modal__foot">
                <button type="button" class="pcx-btn pcx-btn--secondary" id="pe-cancel">Отмена</button>
                <button type="button" class="pcx-btn pcx-btn--primary" id="pe-save">${ICONS.save}<span>${isEdit ? 'Сохранить изменения' : 'Сохранить промокод'}</span></button>
            </div>`;

        document.getElementById('pe-close-x').onclick = close;
        document.getElementById('pe-cancel').onclick = close;
        modal.querySelector('.pcx-cmp-modal__body').addEventListener('scroll', pcxClosePopovers);

        const typeEl = document.getElementById('pe-type');
        const dtypeEl = document.getElementById('pe-dtype');
        const expEl = document.getElementById('pe-exp');
        const statusEl = document.getElementById('pe-status');

        pcxEnhanceSelect(typeEl);
        pcxEnhanceSelect(dtypeEl);
        pcxEnhanceDateInput(expEl, { placeholder: 'Без срока' });
        if (statusEl) {
            pcxEnhanceSelect(statusEl, { dots: { 'активен': '#2E9E63', 'неактивен': '#9C9CA8' } });
        }

        const syncFormatUI = () => {
            const isAction = fmt === 'action';
            const isUpgrade = fmt === 'upgrade';
            const hideDiscount = isAction || isUpgrade;
            modal.querySelectorAll('[data-pe-fmt]').forEach(b => b.classList.toggle('is-active', b.dataset.peFmt === fmt));
            document.getElementById('pe-disc-wrap').style.display = hideDiscount ? 'none' : 'flex';
            document.getElementById('pe-dtype-wrap').style.display = hideDiscount ? 'none' : 'flex';
            const descLbl = document.getElementById('pe-desc-lbl');
            const descEl = document.getElementById('pe-desc');
            descLbl.textContent = isAction ? 'Описание акции *' : 'Описание (для менеджеров)';
            descEl.placeholder = isAction
                ? 'Например: Подарок к букету при заказе'
                : (isUpgrade ? 'Например: Бесплатное увеличение букета до следующего размера' : 'Условия акции или комментарий');

            const siteHint = document.getElementById('pe-site-hint');
            if (isAction) {
                siteHint.textContent = 'Акция без денежной скидки: сохраняется в базе и в amoCRM для менеджеров, на сайт не отправляется.';
            } else if (isUpgrade) {
                const t = typeEl.value;
                const onSite = ['многоразовый', 'одноразовый', 'персонализированный'].includes(t);
                siteHint.textContent = onSite
                    ? 'Увеличение букета (+1 размер по цене исходного): автоматически заработает на сайте ship-shop.ru и в amoCRM.'
                    : `Увеличение букета с типом «${t}» работает только у менеджеров в amoCRM и не действует на сайте.`;
            } else {
                const t = typeEl.value;
                const onSite = ['многоразовый', 'одноразовый', 'персонализированный'].includes(t);
                siteHint.textContent = onSite
                    ? 'Промокод со скидкой: будет работать и на сайте ship-shop.ru, и у менеджеров в amoCRM.'
                    : `Тип «${t}» работает только у менеджеров в amoCRM и не действует при вводе на сайте.`;
            }
        };

        const syncPhonesUI = () => {
            const show = typeEl.value === 'персонализированный' || typeEl.value === 'сотрудника';
            document.getElementById('pe-phones-sec').style.display = show ? 'flex' : 'none';
        };

        const drawPhones = () => {
            const listEl = document.getElementById('pe-phones-list');
            if (!listEl) return;
            if (phoneBindings.length === 0) {
                listEl.innerHTML = '<div class="pcx-vx-muted">Телефоны не добавлены</div>';
                return;
            }
            listEl.innerHTML = phoneBindings.map((b, idx) => `
                <div class="pcx-promo-phone-row">
                    <div><strong>${escHtml(b.phone)}</strong>${b.name ? `<span class="pcx-vx-muted"> - ${escHtml(b.name)}</span>` : ''}</div>
                    <button type="button" class="pcx-btn pcx-btn--danger pcx-btn--xs" data-pe-rm-phone="${idx}">Удалить</button>
                </div>`).join('');
            listEl.querySelectorAll('[data-pe-rm-phone]').forEach(btn => {
                btn.onclick = () => {
                    phoneBindings.splice(Number(btn.dataset.peRmPhone), 1);
                    drawPhones();
                };
            });
        };

        if (!isEdit) {
            drawPhones();
            const addPhoneBtn = document.getElementById('pe-phone-add');
            const phoneNumEl = document.getElementById('pe-phone-num');
            const phoneNameEl = document.getElementById('pe-phone-name');
            const addPhone = () => {
                const phone = phoneNumEl.value.trim();
                const name = phoneNameEl.value.trim();
                if (!phone) {
                    showNotification('Введите номер телефона', 'warning');
                    return;
                }
                const clean = phone.replace(/\D/g, '');
                if (phoneBindings.some(b => b.phone.replace(/\D/g, '') === clean)) {
                    showNotification('Этот телефон уже добавлен', 'warning');
                    return;
                }
                phoneBindings.push({ phone, name });
                phoneNumEl.value = '';
                phoneNameEl.value = '';
                drawPhones();
            };
            addPhoneBtn.onclick = addPhone;
            [phoneNumEl, phoneNameEl].forEach(el => el.addEventListener('keypress', (e) => {
                if (e.key === 'Enter') { e.preventDefault(); addPhone(); }
            }));
        }

        modal.querySelectorAll('[data-pe-fmt]').forEach(btn => {
            btn.onclick = () => {
                fmt = btn.dataset.peFmt;
                if (!isEdit && !typeManuallyChanged) {
                    isAutoTypeSwitch = true;
                    typeEl.value = fmt === 'action' ? 'условный' : 'многоразовый';
                    typeEl.dispatchEvent(new Event('change', { bubbles: true }));
                    isAutoTypeSwitch = false;
                }
                syncFormatUI();
                syncPhonesUI();
            };
        });

        typeEl.addEventListener('change', () => {
            if (!isAutoTypeSwitch) typeManuallyChanged = true;
            syncFormatUI();
            syncPhonesUI();
        });

        syncFormatUI();
        syncPhonesUI();

        document.getElementById('pe-save').onclick = async () => {
            const errBox = document.getElementById('pe-err');
            const saveBtn = document.getElementById('pe-save');
            errBox.innerHTML = '';

            const code = document.getElementById('pe-code').value.trim().toUpperCase();
            const type = typeEl.value;
            const discountRaw = document.getElementById('pe-disc').value;
            const discountVal = fmt === 'discount' ? parseFloat(discountRaw) : 0;
            const discountType = fmt === 'upgrade' ? 'увеличение' : (fmt === 'action' ? 'процент' : dtypeEl.value);
            const minAmount = document.getElementById('pe-min').value;
            const expiryDate = expEl.value.trim();
            const maxUsage = document.getElementById('pe-max').value;
            const description = document.getElementById('pe-desc').value.trim();
            const showInQuick = document.getElementById('pe-quick').checked;

            if (!code) {
                errBox.innerHTML = vxNote('warn', 'Укажите код промокода');
                return;
            }
            if (fmt === 'discount' && (isNaN(discountVal) || discountVal <= 0)) {
                errBox.innerHTML = vxNote('warn', 'Укажите размер скидки больше 0');
                return;
            }
            if (fmt === 'action' && !description) {
                errBox.innerHTML = vxNote('warn', 'Опишите суть акции для менеджеров (например: Увеличение букета на 31%)');
                return;
            }

            const toAmoCRM = !isEdit && !!document.getElementById('pe-to-amo')?.checked;
            const payload = {
                action: isEdit ? 'update' : 'add',
                code,
                type,
                discount: discountVal,
                discountType,
                minOrderAmount: minAmount ? parseFloat(minAmount) : '',
                expiryDate,
                maxUsages: maxUsage ? parseInt(maxUsage, 10) : '',
                status: isEdit && statusEl ? statusEl.value : 'активен',
                description,
                showInQuick
            };
            if (!isEdit && phoneBindings.length > 0) {
                payload.phoneBindings = phoneBindings;
            }

            saveBtn.disabled = true;
            try {
                const response = await makeGoogleScriptRequest('POST', payload);
                if (!response.success) {
                    const reason = response.error === 'Promo code already exists'
                        ? `промокод ${code} уже есть в базе`
                        : (response.error || 'не удалось сохранить промокод');
                    errBox.innerHTML = vxNote('err', escHtml(reason));
                    return;
                }

                let amoNote = '';
                if (toAmoCRM) {
                    try {
                        await addPromoCodeToAmoCRM(code);
                        amoNote = ' и добавлен в поле amoCRM';
                    } catch (amoErr) {
                        if (/уже существует/i.test(amoErr.message)) {
                            amoNote = ' (в поле amoCRM уже был)';
                        } else {
                            showNotification(`Промокод сохранён, но не добавился в amoCRM: ${amoErr.message}`, 'warning');
                        }
                    }
                }

                const savedPromo = response.promoCode || {
                    code, type, discount: discountVal, discountType,
                    minOrderAmount: payload.minOrderAmount, expiryDate,
                    maxUsages: payload.maxUsages, status: payload.status,
                    description, showInQuick
                };

                const idx = promoCodesCache.findIndex(p => promoCodeKey(p.code) === promoCodeKey(code));
                if (idx >= 0) {
                    promoCodesCache[idx] = savedPromo;
                } else {
                    promoCodesCache.push(savedPromo);
                }
                cachePromoCodes(promoCodesCache);
                updateStatistics();
                cmpQuickCache = null;

                await syncWithGoogleSheet(true, true).catch(() => {});
                showNotification(isEdit ? `Промокод ${code} обновлён` : `Промокод ${code} сохранён${amoNote}`, 'success');
                close();
                if (opts.onSaved) await opts.onSaved(findPromoInCache(code) || savedPromo);
            } catch (error) {
                errBox.innerHTML = vxNote('err', escHtml(error.message));
            } finally {
                if (saveBtn.isConnected) saveBtn.disabled = false;
            }
        };
    }

    // Загрузка настроек друзей в форму
    async function loadFriendsSettings() {
        const friendsPromoCodeInput = document.getElementById('friends-promo-code-input');
        const employeesListInput = document.getElementById('employees-list-input');

        if (friendsPromoCodeInput) {
            const savedCode = await GM.getValue('friendsPromoCode', '');
            friendsPromoCodeInput.value = savedCode;
        }

        if (employeesListInput) {
            const savedList = await GM.getValue('employeesList', '');
            employeesListInput.value = savedList;
        }
    }

    // Сохранение настроек друзей и автоматическое добавление кода в базу промокодов
    async function saveFriendsSettings() {
        const friendsPromoCodeInput = document.getElementById('friends-promo-code-input');
        const employeesListInput = document.getElementById('employees-list-input');

        const promoCode = friendsPromoCodeInput ? friendsPromoCodeInput.value.trim().toUpperCase() : '';
        const employeesList = employeesListInput ? employeesListInput.value.trim() : '';

        // Сохраняем локально
        await GM.setValue('friendsPromoCode', promoCode);
        await GM.setValue('employeesList', employeesList);

        // Автоматически добавляем промокод в базу
        if (promoCode && webAppUrl) {
            try {
                showNotification('Сохраняю настройки и добавляю промокод в базу...', 'info');

                // Проверяем, существует ли уже такой промокод
                await syncWithGoogleSheet(true);
                const existingPromo = promoCodesCache.find(p => p.code.toUpperCase() === promoCode.toUpperCase());

                if (!existingPromo) {
                    // Добавляем новый промокод
                    const promoData = {
                        action: 'add',
                        code: promoCode,
                        type: 'многоразовый',
                        discount: 15,
                        discountType: 'процент',
                        status: 'активен',
                        description: 'Промокод для друзей сотрудников (15%)'
                    };

                    const response = await makeGoogleScriptRequest('POST', promoData);

                    if (response.success) {
                        await syncWithGoogleSheet(true, true);
                        showNotification('Настройки сохранены, промокод добавлен в базу', 'success');
                    } else if (response.error && response.error.includes('already exists')) {
                        showNotification('Настройки промокода друзей сохранены!', 'success');
                    } else {
                        showNotification('Настройки сохранены, но не удалось добавить промокод: ' + (response.error || 'Неизвестная ошибка'), 'warning');
                    }
                } else {
                    showNotification('Настройки промокода друзей сохранены!', 'success');
                }
            } catch (error) {
                console.error('Ошибка добавления промокода друзей:', error);
                showNotification('Настройки сохранены локально, но промокод в базу не добавился', 'warning');
            }
        } else if (!webAppUrl) {
            showNotification('Настройки сохранены локально: не задан адрес сервера промокодов', 'warning');
        } else {
            showNotification('Настройки промокода друзей сохранены!', 'success');
        }
    }

    /**
     * Парсит поле phoneBinding - поддерживает как старый формат (строка), так и новый (JSON)
     * @param {string|Array} phoneBinding - значение из API
     * @returns {Array} массив объектов {phone, name, usages}
     */
    function parsePhoneBindings(phoneBinding) {
        if (!phoneBinding) return [];

        // Если уже массив - возвращаем как есть
        if (Array.isArray(phoneBinding)) {
            return phoneBinding.map(item => ({
                phone: item.phone || '',
                name: item.name || '',
                usages: Array.isArray(item.usages) ? item.usages : []
            }));
        }

        const str = phoneBinding.toString().trim();
        if (!str) return [];

        // Пробуем распарсить как JSON
        try {
            const parsed = JSON.parse(str);
            if (Array.isArray(parsed)) {
                return parsed.map(item => ({
                    phone: item.phone || '',
                    name: item.name || '',
                    usages: Array.isArray(item.usages) ? item.usages : []
                }));
            }
        } catch (e) {
            // Не JSON - это старый формат
        }

        // Старый формат - один телефон как строка
        return [{
            phone: str,
            name: '',
            usages: []
        }];
    }

    /**
     * Показывает модальное окно с деталями промокода
     */
    function showPromoDetailsModal(promo) {
        // Удаляем старое окно если есть (иначе getElementById найдёт элементы из старого окна)
        const existingOverlay = document.getElementById('promo-details-overlay');
        if (existingOverlay) {
            existingOverlay.remove();
        }

        const phoneBindings = promo.phoneBindings || parsePhoneBindings(promo.phoneBinding);
        const discountText = formatPromoBenefit(promo);
        const nonDiscount = isNonDiscountPromo(promo);
        const onSite = promoWorksOnSite(promo);
        const expiryYmd = promoExpiryToYmd(promo.expiryDate);
        const totalUsages = phoneBindings.reduce((sum, b) => sum + (b.usages ? b.usages.length : 0), 0);

        const overlay = document.createElement('div');
        overlay.id = 'promo-details-overlay';
        overlay.style.cssText = `
            display: flex;
            align-items: center;
            justify-content: center;
            position: fixed;
            top: 0;
            left: 0;
            width: 100%;
            height: 100%;
            background: rgba(0, 0, 0, 0.7);
            z-index: 10002;
            backdrop-filter: blur(5px);
        `;

        const modal = document.createElement('div');
        modal.style.cssText = `
            background: white;
            border-radius: 16px;
            padding: 0;
            box-shadow: 0 10px 40px rgba(0,0,0,0.3);
            max-width: 600px;
            width: 90%;
            max-height: 80vh;
            overflow: hidden;
            display: flex;
            flex-direction: column;
        `;

        // Генерируем HTML для списка телефонов
        let phonesHtml = '';
        if (phoneBindings.length > 0) {
            phonesHtml = phoneBindings.map((binding, idx) => {
                const usagesCount = binding.usages ? binding.usages.length : 0;
                const usagesHtml = binding.usages && binding.usages.length > 0
                    ? binding.usages.map(u => `
                        <div style="display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 12px; color: #6E6E7A;">
                            <span>• ${u.date}</span>
                            ${u.leadUrl ? `<a href="${u.leadUrl}" target="_blank" style="color: #E6407A; text-decoration: none;">Сделка </a>`: ''}
                        </div>
                    `).join('')
                    : '<div style="font-size: 12px; color: #9C9CA8; padding: 4px 0;">Нет использований</div>';

                return `
                    <div class="phone-binding-item" data-phone-index="${idx}" style="background: #FAFAFB; border-radius: 10px; padding: 12px; margin-bottom: 8px; border: 1px solid #E7E7EC;">
                        <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 8px;">
                            <div>
                                <div style="font-weight: 600; color: #16161A; font-size: 14px; font-family: Manrope, -apple-system, sans-serif;">
                                    ${binding.name || 'Без имени'}
                                </div>
                                <div style="color: #6E6E7A; font-size: 13px; font-family: Manrope, -apple-system, sans-serif;">
                                    ${binding.phone}
                                </div>
                            </div>
                            <div style="display: flex; align-items: center; gap: 8px;">
                                <span style="background: #E6407A; color: white; padding: 2px 8px; border-radius: 10px; font-size: 11px; font-weight: 600;">
                                    ${usagesCount} исп.
                                </span>
                                <button class="remove-binding-btn" data-phone="${binding.phone}" style="
                                    background: #D64545;
                                    color: white;
                                    border: none;
                                    border-radius: 50%;
                                    width: 22px;
                                    height: 22px;
                                    cursor: pointer;
                                    font-size: 12px;
                                    display: flex;
                                    align-items: center;
                                    justify-content: center;
                                ">×</button>
                            </div>
                        </div>
                        <div style="border-top: 1px solid #E7E7EC; padding-top: 8px; margin-top: 8px;">
                            <div style="font-size: 11px; color: #9C9CA8; margin-bottom: 4px; font-family: Manrope, -apple-system, sans-serif;">История использований:</div>
                            ${usagesHtml}
                        </div>
                    </div>
                `;
            }).join('');
        } else {
            phonesHtml = '<div style="text-align: center; color: #9C9CA8; padding: 20px; font-family: Manrope, -apple-system, sans-serif;">Телефоны не привязаны</div>';
        }

        modal.innerHTML = `
            <div style="background: #E6407A; padding: 20px; color: white;">
                <div style="display: flex; justify-content: space-between; align-items: start; gap: 12px;">
                    <div>
                        <div style="font-size: 24px; font-weight: 600; font-family: Manrope, -apple-system, sans-serif; margin-bottom: 5px;">${escHtml(promo.code)}</div>
                        <div style="font-size: 13px; opacity: 0.95; font-family: Manrope, -apple-system, sans-serif; display: flex; flex-wrap: wrap; align-items: center; gap: 6px;">
                            <span style="background: rgba(255,255,255,0.2); padding: 2px 10px; border-radius: 4px;">${escHtml(promo.type)}</span>
                            <span style="font-weight: 600;">${escHtml(promo.status)}</span>
                            <span style="background: rgba(255,255,255,0.2); padding: 2px 8px; border-radius: 4px;">${onSite ? 'Работает на сайте' : 'Только в amoCRM'}</span>
                            ${promo.showInQuick ? '<span style="background: rgba(255,255,255,0.2); padding: 2px 8px; border-radius: 4px;">В быстрых акциях</span>' : ''}
                        </div>
                    </div>
                    <div style="display: flex; align-items: center; gap: 8px;">
                        <button id="edit-promo-details-btn" style="
                            background: rgba(255,255,255,0.22);
                            color: white;
                            border: none;
                            border-radius: 10px;
                            padding: 8px 14px;
                            cursor: pointer;
                            font-size: 13px;
                            font-weight: 600;
                        ">Редактировать</button>
                        <button id="close-promo-details-btn" style="
                            background: rgba(255,255,255,0.2);
                            color: white;
                            border: none;
                            border-radius: 50%;
                            width: 36px;
                            height: 36px;
                            cursor: pointer;
                            font-size: 20px;
                            display: flex;
                            align-items: center;
                            justify-content: center;
                        ">×</button>
                    </div>
                </div>
            </div>
            <div style="padding: 20px; overflow-y: auto; flex: 1;">
                <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 15px; margin-bottom: 16px;">
                    <div style="text-align: center; background: #FAFAFB; padding: 15px; border-radius: 10px;">
                        <div style="font-size: ${nonDiscount ? '18px' : '24px'}; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, sans-serif;">${escHtml(discountText)}</div>
                        <div style="font-size: 12px; color: #9C9CA8; font-family: Manrope, -apple-system, sans-serif;">${nonDiscount ? 'Формат' : 'Скидка'}</div>
                    </div>
                    <div style="text-align: center; background: #FAFAFB; padding: 15px; border-radius: 10px;">
                        <div style="font-size: 24px; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, sans-serif;">${phoneBindings.length}</div>
                        <div style="font-size: 12px; color: #9C9CA8; font-family: Manrope, -apple-system, sans-serif;">Телефонов</div>
                    </div>
                    <div style="text-align: center; background: #FAFAFB; padding: 15px; border-radius: 10px;">
                        <div style="font-size: 24px; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, sans-serif;">${promo.currentUsages || totalUsages || 0}</div>
                        <div style="font-size: 12px; color: #9C9CA8; font-family: Manrope, -apple-system, sans-serif;">Использований</div>
                    </div>
                </div>

                ${(expiryYmd || promo.minOrderAmount || promo.maxUsages) ? `
                    <div style="display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 14px; font-size: 12.5px; color: #6E6E7A;">
                        ${expiryYmd ? `<span>Срок: <strong>до ${escHtml(formatDate(expiryYmd))}</strong></span>` : ''}
                        ${promo.minOrderAmount ? `<span>Мин. сумма: <strong>${escHtml(String(promo.minOrderAmount))} ₽</strong></span>` : ''}
                        ${promo.maxUsages ? `<span>Лимит: <strong>${promo.currentUsages || 0} из ${promo.maxUsages}</strong></span>` : ''}
                    </div>
                ` : ''}

                ${promo.description ? `
                    <div style="background: ${nonDiscount ? '#FDEFF4' : '#F1F1F4'}; padding: 12px; border-radius: 10px; margin-bottom: 20px; font-size: 13.5px; font-weight: ${nonDiscount ? '600' : '500'}; color: ${nonDiscount ? '#16161A' : '#6E6E7A'}; font-family: Manrope, -apple-system, sans-serif;">
                        ${escHtml(promo.description)}
                    </div>
                ` : ''}

                <div style="margin-bottom: 15px;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 10px;">
                        <h3 style="margin: 0; font-size: 16px; color: #16161A; font-family: Manrope, -apple-system, sans-serif;">Привязанные телефоны</h3>
                        <button id="add-phone-to-promo-btn" style="
                            background: #2E9E63;
                            color: white;
                            border: none;
                            border-radius: 10px;
                            padding: 8px 15px;
                            cursor: pointer;
                            font-size: 13px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, sans-serif;
                        ">+ Добавить телефон</button>
                    </div>
                    <div id="add-phone-form" style="display: none; background: #EAF6F0; padding: 15px; border-radius: 10px; margin-bottom: 15px;">
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px;">
                            <input type="text" id="modal-new-phone" placeholder="+7 999 123-45-67" style="
                                padding: 10px;
                                border: 1px solid #E7E7EC;
                                border-radius: 10px;
                                font-size: 14px;
                                font-family: Manrope, -apple-system, sans-serif;
                            ">
                            <input type="text" id="modal-new-name" placeholder="Имя (опционально)" style="
                                padding: 10px;
                                border: 1px solid #E7E7EC;
                                border-radius: 10px;
                                font-size: 14px;
                                font-family: Manrope, -apple-system, sans-serif;
                            ">
                        </div>
                        <div style="display: flex; gap: 10px;">
                            <button id="save-new-phone-btn" style="
                                flex: 1;
                                background: #2E9E63;
                                color: white;
                                border: none;
                                border-radius: 10px;
                                padding: 10px;
                                cursor: pointer;
                                font-weight: 600;
                                font-family: Manrope, -apple-system, sans-serif;
                            ">Сохранить</button>
                            <button id="cancel-new-phone-btn" style="
                                background: #F7F7F9;
                                color: #6E6E7A;
                                border: none;
                                border-radius: 10px;
                                padding: 10px;
                                cursor: pointer;
                                font-family: Manrope, -apple-system, sans-serif;
                            ">Отмена</button>
                        </div>
                    </div>
                    <div id="phone-bindings-container">
                        ${phonesHtml}
                    </div>
                </div>
            </div>
        `;

        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        // Обработчики
        document.getElementById('close-promo-details-btn').onclick = () => overlay.remove();
        document.getElementById('edit-promo-details-btn').onclick = () => {
            overlay.remove();
            openPromoEditorModal({
                mode: 'edit',
                promo,
                onSaved: (updated) => {
                    rerenderPromoLists();
                    if (updated) showPromoDetailsModal(updated);
                }
            });
        };
        overlay.onclick = (e) => {
            if (e.target === overlay) overlay.remove();
        };

        // Показать форму добавления телефона
        document.getElementById('add-phone-to-promo-btn').onclick = () => {
            document.getElementById('add-phone-form').style.display = 'block';
        };

        // Отменить добавление
        document.getElementById('cancel-new-phone-btn').onclick = () => {
            document.getElementById('add-phone-form').style.display = 'none';
            document.getElementById('modal-new-phone').value = '';
            document.getElementById('modal-new-name').value = '';
        };

        // Сохранить новый телефон
        document.getElementById('save-new-phone-btn').onclick = async () => {
            const phone = document.getElementById('modal-new-phone').value.trim();
            const name = document.getElementById('modal-new-name').value.trim();

            if (!phone) {
                showNotification('Введите номер телефона', 'warning');
                return;
            }

            await addPhoneToPromo(promo.code, phone, name);
            overlay.remove();
        };

        // Обработчики удаления телефонов
        modal.querySelectorAll('.remove-binding-btn').forEach(btn => {
            btn.onclick = async (e) => {
                e.stopPropagation();
                const phone = btn.getAttribute('data-phone');
                if (confirm(`Удалить телефон ${phone} из промокода?`)) {
                    await removePhoneFromPromo(promo.code, phone);
                    overlay.remove();
                }
            };
        });
    }

    /**
     * Добавляет телефон к промокоду через API
     */
    async function addPhoneToPromo(code, phone, name) {
        if (!webAppUrl) {
            showNotification('Не задан адрес сервера промокодов', 'error');
            return;
        }

        try {
            showNotification('Добавляю телефон...', 'info');

            const response = await makeGoogleScriptRequest('POST', {
                action: 'updatePhones',
                code: code,
                phoneAction: 'add',
                phone: phone,
                name: name
            });

            if (response.success) {
                showNotification('Телефон успешно добавлен', 'success');

                // Обновляем локальный кэш напрямую из ответа API
                const promoIndex = promoCodesCache.findIndex(p => p.code.toUpperCase() === code.toUpperCase());
                if (promoIndex !== -1 && response.phoneBindings) {
                    promoCodesCache[promoIndex].phoneBindings = response.phoneBindings;
                    promoCodesCache[promoIndex].phoneBinding = JSON.stringify(response.phoneBindings);
                    cachePromoCodes(promoCodesCache);
                }

                // Переоткрыть модальное окно с обновлёнными данными
                const updatedPromo = promoCodesCache.find(p => p.code.toUpperCase() === code.toUpperCase());
                if (updatedPromo) {
                    showPromoDetailsModal(updatedPromo);
                }
            } else {
                showNotification(`Ошибка: ${response.error}`, 'error');
            }
        } catch (error) {
            console.error('Ошибка добавления телефона:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }

    /**
     * Удаляет телефон из промокода через API
     */
    async function removePhoneFromPromo(code, phone) {
        if (!webAppUrl) {
            showNotification('Не задан адрес сервера промокодов', 'error');
            return;
        }

        try {
            showNotification('Удаляю телефон...', 'info');

            const response = await makeGoogleScriptRequest('POST', {
                action: 'updatePhones',
                code: code,
                phoneAction: 'remove',
                phone: phone
            });

            if (response.success) {
                showNotification('Телефон успешно удалён', 'success');

                // Обновляем локальный кэш напрямую из ответа API
                const promoIndex = promoCodesCache.findIndex(p => p.code.toUpperCase() === code.toUpperCase());
                if (promoIndex !== -1 && response.phoneBindings) {
                    promoCodesCache[promoIndex].phoneBindings = response.phoneBindings;
                    promoCodesCache[promoIndex].phoneBinding = JSON.stringify(response.phoneBindings);
                    cachePromoCodes(promoCodesCache);
                }

                // Переоткрыть модальное окно с обновлёнными данными
                const updatedPromo = promoCodesCache.find(p => p.code.toUpperCase() === code.toUpperCase());
                if (updatedPromo) {
                    showPromoDetailsModal(updatedPromo);
                }
            } else {
                showNotification(`Ошибка: ${response.error}`, 'error');
            }
        } catch (error) {
            console.error('Ошибка удаления телефона:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }

    async function renderBonusTab(container) {
        if (!loyaltyMe) {
            await loadLoyaltyMe().catch(() => null);
        }
        const activeTab = document.querySelector('.promo-tab.active')?.dataset?.tab;
        if (!container.isConnected || (activeTab && activeTab !== 'bonus')) return;
        const isAdmin = isLoyaltyAdmin();
        const isLeadPage = /\/leads\/detail\/\d+/.test(window.location.href);
        loadCurrentBonusPoints();
        
        const currentLeadUrl = window.location.href;
        
        container.innerHTML = `
            <div style="max-width: 900px; margin: 0 auto;">
                <div style="background: #E6407A; padding: 30px; border-radius: 12px; text-align: center; margin-bottom: 30px;">
                    <div style="font-size: 14px; color: white; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.9;">Текущий баланс баллов</div>
                    <div id="current-bonus-display" style="font-size: 48px; font-weight: 600; color: white; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                        ${currentBonusPoints.toFixed(2)}
                    </div>
                    <div style="font-size: 12px; color: white; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.8;" id="contact-info">
                        ${currentContactId ? currentContactName : 'Контакт не определен'}
                    </div>
                </div>
                
                ${isAdmin ? `
                    <div style="background: white; padding: 20px; border-radius: 12px; margin-bottom: 30px; border: 1px solid #E7E7EC;">
                        <h3 style="margin: 0 0 20px 0; font-size: 18px; color: #2E9E63; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Прямое начисление/списание (Админ)</h3>
                        
                        <div style="margin-bottom: 20px;">
                            <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Количество баллов:</label>
                            <input type="number" id="bonus-points-input" placeholder="100" step="0.01"
                                style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 16px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                        </div>
                        
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px;">
                            <button id="add-bonus-btn" style="
                                padding: 15px;
                                background: #2E9E63;
                                color: white;
                                border: none;
                                border-radius: 10px;
                                cursor: pointer;
                                font-size: 16px;
                                font-weight: 600;
                                font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                                box-shadow: 0 4px 15px rgba(76, 175, 80, 0.3);
                                transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                            ">Начислить</button>
                            
                            <button id="subtract-bonus-btn" style="
                                padding: 15px;
                                background: #D64545;
                                color: white;
                                border: none;
                                border-radius: 10px;
                                cursor: pointer;
                                font-size: 16px;
                                font-weight: 600;
                                font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                                box-shadow: 0 4px 15px rgba(255, 82, 82, 0.3);
                                transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                            ">Списать</button>
                        </div>
                        
                        <div id="bonus-result" style="
                            padding: 15px;
                            border-radius: 10px;
                            display: none;
                            margin-top: 15px;
                        "></div>
                    </div>
                ` : ''}

                ${!isAdmin ? `
                    <div style="background: white; padding: 20px; border-radius: 12px; margin-bottom: 30px; border: 1px solid #E7E7EC;">
                        <h3 style="margin: 0 0 20px 0; font-size: 18px; color: #D64545; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Списание баллов</h3>

                        <div style="margin-bottom: 14px;">
                            <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Количество баллов для списания:</label>
                            <div style="display: flex; gap: 8px; align-items: center;">
                                <input type="number" id="subtract-points-input" placeholder="100" step="0.01"
                                    style="flex: 1; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 16px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                                <button type="button" id="subtract-all-points-btn" style="
                                    padding: 12px 16px;
                                    background: #F7F7F9;
                                    color: #16161A;
                                    border: 1px solid #E7E7EC;
                                    border-radius: 10px;
                                    cursor: pointer;
                                    font-size: 14px;
                                    font-weight: 600;
                                    white-space: nowrap;
                                    font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                                ">Все</button>
                            </div>
                        </div>

                        ${isLeadPage ? `
                            <label style="display: flex; align-items: center; gap: 8px; margin-bottom: 16px; font-size: 14px; color: #16161A; cursor: pointer; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                                <input type="checkbox" id="bonus-deduct-budget" checked style="width: 16px; height: 16px; accent-color: #D64545; cursor: pointer;">
                                <span>Уменьшить бюджет сделки на списанные баллы</span>
                            </label>
                        ` : ''}

                        <button id="subtract-bonus-btn-public" style="
                            width: 100%;
                            padding: 15px;
                            background: #D64545;
                            color: white;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 16px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            box-shadow: 0 4px 15px rgba(255, 82, 82, 0.3);
                            transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                        ">Списать баллы</button>

                        <div id="subtract-result" style="
                            padding: 15px;
                            border-radius: 10px;
                            display: none;
                            margin-top: 15px;
                        "></div>
                    </div>
                ` : ''}

                <div style="background: white; padding: 20px; border-radius: 12px; margin-bottom: 30px; border: 1px solid #E7E7EC;">
                    <h3 style="margin: 0 0 20px 0; font-size: 18px; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Создать заявку на начисление</h3>

                    <div style="margin-bottom: 15px;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Количество баллов для начисления:</label>
                        <input type="number" id="request-points-input" placeholder="100" step="0.01"
                            style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                    </div>

                    <div style="margin-bottom: 15px;">
                        <label style="display: block; margin-bottom: 10px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Причина начисления (можно выбрать несколько):</label>
                        <div style="display: flex; flex-direction: column; gap: 10px;">
                            ${Object.values(REASON_CATEGORIES).filter(cat => cat.key !== 'custom').map(cat => `
                                <label style="display: flex; align-items: center; cursor: pointer; padding: 10px; background: #FAFAFB; border-radius: 10px; border: 1px solid #E7E7EC; transition: all 0.2s;">
                                    <input type="checkbox" name="reason-category" value="${cat.key}"
                                        style="width: 18px; height: 18px; margin-right: 10px; cursor: pointer; accent-color: #E6407A;">
                                    <span style="font-size: 14px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">${cat.label}</span>
                                </label>
                            `).join('')}
                            <label style="display: flex; align-items: center; cursor: pointer; padding: 10px; background: #FAFAFB; border-radius: 10px; border: 1px solid #E7E7EC; transition: all 0.2s;">
                                <input type="checkbox" name="reason-category" value="custom" id="custom-reason-checkbox"
                                    style="width: 18px; height: 18px; margin-right: 10px; cursor: pointer; accent-color: #E6407A;">
                                <span style="font-size: 14px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Другое:</span>
                                <input type="text" id="custom-reason-input" placeholder="Укажите свою причину..."
                                    style="flex: 1; margin-left: 10px; padding: 8px; border: 1px solid #E7E7EC; border-radius: 4px; font-size: 13px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            </label>
                        </div>
                    </div>

                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Примечание (опционально):</label>
                        <textarea id="request-note-input" placeholder="Опишите ситуацию подробнее..." rows="2"
                            style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; resize: vertical; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;"></textarea>
                    </div>

                    <button id="create-request-btn" style="
                        width: 100%;
                        padding: 15px;
                        background: #E6407A;
                        color: white;
                        border: none;
                        border-radius: 10px;
                        cursor: pointer;
                        font-size: 16px;
                        font-weight: 600;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                    ">Отправить заявку</button>
                    
                    <div id="request-result" style="
                        padding: 15px;
                        border-radius: 10px;
                        display: none;
                        margin-top: 15px;
                    "></div>
                </div>
                
                <div style="background: white; padding: 20px; border-radius: 12px; border: 1px solid #E7E7EC;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px;">
                        <h3 style="margin: 0; font-size: 18px; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Заявки на начисление</h3>
                        <button id="sync-requests-btn" style="
                            padding: 8px 16px;
                            background: #E6407A;
                            color: white;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 13px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            transition: all 0.2s;
                        ">Синхронизировать</button>
                    </div>
                    
                    <div id="bonus-requests-list" style="max-height: 500px; overflow-y: auto;">
                        ${renderBonusRequestsList()}
                    </div>
                </div>

                <div style="background: #F7F7F9; padding: 20px; border-radius: 14px; margin-top: 30px;">
                    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 20px;">
                        <h3 style="margin: 0; font-size: 18px; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Аналитика по причинам начисления</h3>
                        <button id="load-category-analytics-btn" style="
                            padding: 8px 16px;
                            background: #E6407A;
                            color: white;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 13px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            transition: all 0.2s;
                        ">Загрузить аналитику</button>
                    </div>

                    <div id="category-analytics-container" style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px;">
                        <div style="background: #FFFFFF; border: 1px solid #E7E7EC; padding: 20px; border-radius: 14px;">
                            <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Проблемы с доставкой</div>
                            <div id="category-delivery-count" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                            <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="category-delivery-points">0 баллов</div>
                        </div>

                        <div style="background: #FFFFFF; border: 1px solid #E7E7EC; padding: 20px; border-radius: 14px;">
                            <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Проблема с качеством</div>
                            <div id="category-quality-count" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                            <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="category-quality-points">0 баллов</div>
                        </div>

                        <div style="background: #FFFFFF; border: 1px solid #E7E7EC; padding: 20px; border-radius: 14px;">
                            <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Жалобы на открытку</div>
                            <div id="category-card-count" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                            <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="category-card-points">0 баллов</div>
                        </div>

                        <div style="background: #FFFFFF; border: 1px solid #E7E7EC; padding: 20px; border-radius: 14px;">
                            <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Прочие проблемы</div>
                            <div id="category-other_problems-count" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                            <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="category-other_problems-points">0 баллов</div>
                        </div>

                        <div style="background: #FFFFFF; border: 1px solid #E7E7EC; padding: 20px; border-radius: 14px; grid-column: span 2;">
                            <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Другое (своя причина)</div>
                            <div id="category-custom-count" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                            <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="category-custom-points">0 баллов</div>
                        </div>
                    </div>

                    <div style="margin-top: 20px; padding: 15px; background: #FFFFFF; border: 1px solid #E7E7EC; border-radius: 14px; text-align: center;">
                        <div style="font-size: 12px; color: #6E6E7A; margin-bottom: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Всего заявок</div>
                        <div id="category-total-requests" style="font-size: 24px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                        <div id="category-total-points" style="font-size: 14px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0 баллов</div>
                    </div>
                </div>
            </div>
        `;

        if (isAdmin) {
            const addBtn = document.getElementById('add-bonus-btn');
            const subtractBtn = document.getElementById('subtract-bonus-btn');
            
            addBtn.onclick = () => modifyBonusPoints('add');
            
            subtractBtn.onclick = () => modifyBonusPoints('subtract');
        }

        // Обработчик для публичной кнопки списания (без админа)
        const publicSubtractBtn = document.getElementById('subtract-bonus-btn-public');
        if (publicSubtractBtn) {
            publicSubtractBtn.onclick = () => modifyBonusPoints('subtract', 'subtract-points-input', 'subtract-result');
        }
        const subtractAllBtn = document.getElementById('subtract-all-points-btn');
        if (subtractAllBtn) {
            subtractAllBtn.onclick = () => {
                const input = document.getElementById('subtract-points-input');
                if (input && currentBonusPoints > 0) {
                    input.value = String(Number(currentBonusPoints.toFixed(2)));
                }
            };
        }

        const createRequestBtn = document.getElementById('create-request-btn');
        createRequestBtn.onclick = createBonusRequest;
        
        const syncRequestsBtn = document.getElementById('sync-requests-btn');
        if (syncRequestsBtn) {
            syncRequestsBtn.onclick = () => syncBonusRequests(false);
        }

        // Обработчик для кнопки загрузки аналитики по категориям
        const loadCategoryAnalyticsBtn = document.getElementById('load-category-analytics-btn');
        if (loadCategoryAnalyticsBtn) {
            loadCategoryAnalyticsBtn.onclick = loadCategoryAnalytics;
        }

        attachBonusRequestsButtonsListeners();
    }

    let promoListSearchQuery = '';

    function renderListTab(container) {
        const scrollbarStyles = `
            <style>
                #google-promos-list::-webkit-scrollbar,
                #amocrm-promos-list::-webkit-scrollbar {
                    width: 8px;
                }
                #google-promos-list::-webkit-scrollbar-track,
                #amocrm-promos-list::-webkit-scrollbar-track {
                    background: #F7F7F9;
                    border-radius: 4px;
                }
                #google-promos-list::-webkit-scrollbar-thumb {
                    background: #E6407A;
                    border-radius: 4px;
                }
                #amocrm-promos-list::-webkit-scrollbar-thumb {
                    background: #F7F7F9;
                    border-radius: 4px;
                }
                #google-promos-list::-webkit-scrollbar-thumb:hover,
                #amocrm-promos-list::-webkit-scrollbar-thumb:hover {
                    background: #E6407A;
                }
            </style>
        `;
        
        container.innerHTML = scrollbarStyles + `
            <div style="max-width: 900px; margin: 0 auto;">
                <div style="margin-bottom: 30px;">
                    <h3 style="margin: 0 0 12px 0; font-size: 18px; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
                        <span>База промокодов</span>
                        <span id="google-promo-count" style="font-size: 14px; background: #E6407A; color: white; padding: 3px 12px; border-radius: 20px;">${promoCodesCache.length}</span>
                        <div style="margin-left: auto; display: flex; align-items: center; gap: 8px;">
                            <button id="refresh-promo-lists-btn" class="pcx-btn pcx-btn--ghost" style="height: 34px; padding: 0 12px; font-size: 13px;">${ICONS.refresh}<span>Обновить</span></button>
                            <button id="promo-list-new-btn" class="pcx-btn pcx-btn--primary" style="height: 34px; padding: 0 14px; font-size: 13px;">${ICONS.plus}<span>Новый промокод</span></button>
                        </div>
                    </h3>
                    <input type="text" id="promo-list-search" class="pcx-promo-search" placeholder="Поиск по коду или описанию..." value="${escHtml(promoListSearchQuery)}">
                    <div id="google-promos-list" style="max-height: 440px; overflow-y: auto; padding-right: 5px;">
                        ${renderGooglePromosList()}
                    </div>
                </div>
                
                <hr style="border: none; border-top: 2px solid #E7E7EC; margin: 30px 0;">
                
                <div style="margin-bottom: 30px;">
                    <h3 style="margin: 0 0 15px 0; font-size: 18px; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; display: flex; align-items: center; justify-content: space-between;">
                        <span>В поле «Промокод» сделки amoCRM</span>
                        <span id="amocrm-promo-count" style="font-size: 16px; background: #F7F7F9; color: #E6407A; padding: 5px 15px; border-radius: 20px;">${amoCRMPromoCodes.length}</span>
                    </h3>
                    <div id="amocrm-promos-list" style="max-height: 400px; overflow-y: auto; padding-right: 5px;">
                        ${renderAmoCRMPromosList()}
                    </div>
                </div>

                ${renderPromoAnalyticsBlockHtml()}

                <hr style="border: none; border-top: 1px solid #E7E7EC; margin: 30px 0;">

                <div id="friends-stats-section" style="background: #F7F7F9; border-radius: 12px; padding: 20px; border: 1px solid #E7E7EC;">
                    <h3 style="margin: 0 0 20px 0; font-size: 18px; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; display: flex; align-items: center; gap: 10px;">
                         Промокоды от сотрудников
                        <button id="refresh-friends-stats-btn" style="
                            padding: 5px 12px;
                            background: #E6407A;
                            color: white;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 12px;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            margin-left: auto;
                        ">Обновить</button>
                    </h3>
                    <div id="friends-promo-code-display" style="font-size: 14px; color: #6E6E7A; margin-bottom: 15px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                        Промокод: <strong style="color: #E6407A;">загрузка...</strong>
                    </div>
                    <div id="friends-stats-content" style="min-height: 100px;">
                        <div style="text-align: center; padding: 30px; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            <div style="font-size: 24px; margin-bottom: 10px;"></div>
                            <div>Загрузка статистики...</div>
                        </div>
                    </div>
                </div>
            </div>
        `;

        attachDeleteButtonsListeners();

        // Списки подгружаются сами (с 3.8.0; раньше - кнопками в «Настройках»), оба с кэшем
        // на 10 минут; в сеть без кэша - только кнопкой «Обновить». Ошибки тихой загрузки
        // видны над самим списком (promoListErrors), кнопка «Обновить» дублирует их уведомлением.
        syncWithGoogleSheet(true);
        syncWithAmoCRM(true, false);
        document.getElementById('refresh-promo-lists-btn').onclick = async (e) => {
            const btn = e.currentTarget;
            btn.disabled = true;
            await Promise.all([syncWithGoogleSheet(false, true), syncWithAmoCRM(false, true)]);
            btn.disabled = false;
        };
        document.getElementById('promo-list-new-btn').onclick = () => {
            openPromoEditorModal({
                mode: 'create',
                onSaved: () => rerenderPromoLists()
            });
        };
        document.getElementById('promo-list-search').addEventListener('input', (e) => {
            promoListSearchQuery = e.target.value;
            rerenderPromoLists();
        });

        // Загружаем статистику друзей сотрудников
        loadAndRenderFriendsStats();

        // Инициализируем блок аналитики применения промокодов
        initPromoAnalyticsBlock();
    }

    function renderListError(message) {
        if (!message) return '';
        return `<div style="padding: 10px 12px; margin-bottom: 10px; background: #FBEAEA; color: #B23434; border-radius: 10px; font-size: 12px; font-weight: 600; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Не удалось загрузить список: ${escHtml(message)}</div>`;
    }

    function renderEmptyList() {
        return `<div style="text-align: center; padding: 40px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Список пуст. Нажмите «Обновить» вверху вкладки.</div>`;
    }

    function renderGooglePromosList() {
        const errorBlock = renderListError(promoListErrors.base);
        if (promoCodesCache.length === 0) {
            return errorBlock || renderEmptyList();
        }

        const q = promoListSearchQuery.trim().toLowerCase();
        const items = q
            ? promoCodesCache.filter(p => String(p.code || '').toLowerCase().includes(q) || String(p.description || '').toLowerCase().includes(q))
            : promoCodesCache;

        if (items.length === 0) {
            return errorBlock + `<div style="text-align: center; padding: 28px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">По запросу «${escHtml(promoListSearchQuery.trim())}» ничего не найдено</div>`;
        }

        // Сравниваем по коду без описания в скобках: вариант поля «ЛЕТО (скидка 10%)» - это код ЛЕТО
        const amoCRMCodesSet = new Set(amoCRMPromoCodes.map(p => promoCodeKey(p.value)));

        return errorBlock + items.map((promo) => {
            const nonDiscount = isNonDiscountPromo(promo);
            const discountText = formatPromoBenefit(promo);
            const statusColor = promo.status === 'активен' ? '#2E9E63' : '#9C9CA8';
            const expiryYmd = promoExpiryToYmd(promo.expiryDate);
            const expiryText = expiryYmd ? `до ${formatDate(expiryYmd)}` : 'Без срока';
            const onSite = promoWorksOnSite(promo);

            // Парсим привязанные телефоны
            const phoneBindings = promo.phoneBindings || parsePhoneBindings(promo.phoneBinding);
            const phonesCount = phoneBindings.length;
            const totalUsages = phoneBindings.reduce((sum, b) => sum + (b.usages ? b.usages.length : 0), 0);

            // Проверяем, есть ли промокод в amoCRM
            const isInAmoCRM = amoCRMCodesSet.has(promoCodeKey(promo.code));
            const isAdding = amoAddInFlight.has(promoCodeKey(promo.code));
            const missingBadge = !isInAmoCRM ? `
                <div style="display: flex; align-items: center; gap: 8px; margin-top: 8px; padding: 8px 10px; background: #FCF4E8; border-radius: 10px;">
                    <span style="font-size: 12px; color: #A85F0F; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; font-weight: 600;">Нет в amoCRM</span>
                    <button class="add-to-amocrm-btn" data-promo-code="${escHtml(promo.code)}"${isAdding ? ' disabled' : ''} style="
                        padding: 4px 10px;
                        background: #E6407A;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 11px;
                        font-weight: 600;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        transition: all 0.2s;
                        margin-left: auto;
                    ">${isAdding ? 'Добавляю...' : '+ Добавить в amoCRM'}</button>
                </div>
            ` : '';

            return `
                <div class="promo-card" data-promo-code="${escHtml(promo.code)}" style="background: white; border: 2px solid ${isInAmoCRM ? '#F1F1F4' : '#C77A18'}; border-radius: 10px; padding: 15px; margin-bottom: 10px; transition: all 0.2s; position: relative; cursor: pointer;">
                    <div style="position: absolute; top: 10px; right: 10px; display: flex; align-items: center; gap: 6px; z-index: 10;">
                        <button type="button" class="edit-google-promo-btn pcx-btn pcx-btn--ghost pcx-btn--xs" data-promo-code="${escHtml(promo.code)}">Изменить</button>
                        <button type="button" class="delete-google-promo-btn" data-promo-code="${escHtml(promo.code)}" title="Удалить промокод" style="
                            background: #D64545;
                            color: white;
                            border: none;
                            border-radius: 50%;
                            width: 28px;
                            height: 28px;
                            cursor: pointer;
                            font-size: 16px;
                            display: flex;
                            align-items: center;
                            justify-content: center;
                            font-weight: 600;
                            line-height: 1;
                            padding: 0;
                        ">×</button>
                    </div>
                    <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 10px; padding-right: 120px; gap: 12px;">
                        <div>
                            <div style="font-size: 18px; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-bottom: 5px;">${escHtml(promo.code)}</div>
                            <div style="font-size: 12px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; display: flex; flex-wrap: wrap; align-items: center; gap: 5px;">
                                <span style="display: inline-block; padding: 2px 8px; background: #F1F1F4; border-radius: 4px;">${escHtml(promo.type)}</span>
                                <span style="color: ${statusColor}; font-weight: 600;">${escHtml(promo.status)}</span>
                                <span style="display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 600; ${onSite ? 'background: #EAF6F0; color: #237A4C;' : 'background: #F1F1F4; color: #6E6E7A;'}">${onSite ? 'На сайте' : 'Только amoCRM'}</span>
                                ${promo.showInQuick ? '<span style="display: inline-block; padding: 2px 8px; background: #FDEFF4; color: #E6407A; border-radius: 4px; font-size: 11px; font-weight: 600;">В быстрых акциях</span>' : ''}
                                ${isInAmoCRM ? '<span style="display: inline-block; padding: 2px 8px; background: #EAF6F0; color: #237A4C; border-radius: 4px; font-size: 11px;">amoCRM</span>' : ''}
                            </div>
                        </div>
                        <div style="text-align: right; flex: 0 0 auto;">
                            ${nonDiscount
                                ? `<div style="display: inline-block; padding: 4px 10px; border-radius: 999px; background: #FDEFF4; color: #E6407A; font-size: 13px; font-weight: 700;">Спец. акция</div>`
                                : `<div style="font-size: 20px; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">${escHtml(discountText)}</div>`}
                            <div style="font-size: 11px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-top: 3px;">${escHtml(expiryText)}</div>
                        </div>
                    </div>
                    ${promo.minOrderAmount ? `<div style="font-size: 12px; color: #6E6E7A; margin-top: 6px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Мин. сумма: ${escHtml(String(promo.minOrderAmount))} ₽</div>` : ''}
                    ${promo.maxUsages ? `<div style="font-size: 12px; color: #6E6E7A; margin-top: 4px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Использовано: ${promo.currentUsages || 0} из ${promo.maxUsages}</div>` : ''}
                    ${phonesCount > 0 ? `<div style="font-size: 12px; color: #6E6E7A; margin-top: 4px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Привязано телефонов: <strong>${phonesCount}</strong>${totalUsages > 0 ? ` (использований: ${totalUsages})` : ''}</div>` : ''}
                    ${promo.description ? `<div style="font-size: 13px; color: ${nonDiscount ? '#16161A' : '#52525E'}; font-weight: ${nonDiscount ? '600' : '500'}; margin-top: 10px; padding: ${nonDiscount ? '9px 11px' : '10px 0 0 0'}; ${nonDiscount ? 'background: #F7F7F9; border-radius: 8px;' : 'border-top: 1px solid #F1F1F4;'} font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">${escHtml(promo.description)}</div>` : ''}
                    ${missingBadge}
                    <div style="font-size: 11px; color: #9C9CA8; margin-top: 8px; text-align: center; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Нажмите для просмотра деталей</div>
                </div>
            `;
        }).join('');
    }

    function renderAmoCRMPromosList() {
        const errorBlock = renderListError(promoListErrors.amo);
        if (amoCRMPromoCodes.length === 0) {
            return errorBlock || renderEmptyList();
        }

        // Варианты поля в базу больше не выгружаются (с 3.8.0), поэтому код, заведённый прямо
        // в настройках поля, в базе отсутствует: проверка и сайт его не знают. Помечаем такие.
        // Пока список базы не загружен, плашку не показываем - иначе она висела бы у всех.
        const baseCodesSet = promoCodesCache.length ? new Set(promoCodesCache.map(p => promoCodeKey(p.code))) : null;

        return errorBlock + amoCRMPromoCodes.map(promo => {
            const key = promoCodeKey(promo.value);
            const isMissingInBase = baseCodesSet && !baseCodesSet.has(key) && key !== REPLACEMENT_CODE.toUpperCase();
            const missingBadge = isMissingInBase ? `
                <div style="display: flex; align-items: center; gap: 8px; margin-top: 8px; padding: 8px 10px; background: #FCF4E8; border-radius: 10px;">
                    <span style="font-size: 12px; color: #A85F0F; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; font-weight: 600;">Нет в базе - проверка и сайт его не знают</span>
                    <button class="add-to-base-btn" data-promo-code="${escHtml(parseAmoCRMPromoCode(promo.value).code)}" style="
                        padding: 4px 10px;
                        background: #E6407A;
                        color: white;
                        border: none;
                        border-radius: 4px;
                        cursor: pointer;
                        font-size: 11px;
                        font-weight: 600;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        margin-left: auto;
                    ">Завести в базе</button>
                </div>
            ` : '';
            return `
                <div class="amocrm-promo-card" style="background: white; border: 1px solid #E7E7EC; border-radius: 10px; padding: 15px; margin-bottom: 10px; transition: all 0.2s; position: relative;" 
                     onmouseover="this.style.borderColor='#E6407A'; this.style.boxShadow='0 4px 12px rgba(255, 158, 196, 0.3)'" 
                     onmouseout="this.style.borderColor='#FDEFF4'; this.style.boxShadow='none'">
                    <button class="delete-amocrm-promo-btn" data-promo-code="${promo.value}" data-promo-id="${promo.id}" style="
                        position: absolute;
                        top: 10px;
                        right: 10px;
                        background: #D64545;
                        color: white;
                        border: none;
                        border-radius: 50%;
                        width: 28px;
                        height: 28px;
                        cursor: pointer;
                        font-size: 16px;
                        display: flex;
                        align-items: center;
                        justify-content: center;
                        transition: all 0.2s;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        font-weight: 600;
                        line-height: 1;
                        padding: 0;
                    ">×</button>
                    <div style="display: flex; justify-content: space-between; align-items: center; padding-right: 30px;">
                        <div style="font-size: 16px; font-weight: 600; color: #E6407A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">${promo.value}</div>
                        <div style="font-size: 12px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">ID: ${promo.id}</div>
                    </div>
                    ${missingBadge}
                </div>
            `;
        }).join('');
    }

    // ==================== Статистика друзей сотрудников ====================

    async function loadFriendsStats() {
        if (!webAppUrl) {
            return { total: 0, byEmployee: {} };
        }

        const headers = await promoBackendHeaders();
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'GET',
                url: webAppUrl + '?action=getFriendsStats',
                headers,
                onload: (response) => {
                    // GAS всегда отвечал 200; сервис лояльности без токена отвечает 401
                    if (response.status !== 200) {
                        console.error('[Промокоды] Статистика друзей:', promoBackendHttpError(response.status).message);
                        resolve({ total: 0, byEmployee: {} });
                        return;
                    }
                    try {
                        const data = JSON.parse(response.responseText);
                        resolve(data);
                    } catch (e) {
                        console.error('[Промокоды] Ошибка парсинга статистики друзей:', e);
                        resolve({ total: 0, byEmployee: {} });
                    }
                },
                onerror: (error) => {
                    console.error('[Промокоды] Ошибка загрузки статистики друзей:', error);
                    resolve({ total: 0, byEmployee: {} });
                }
            });
        });
    }

    async function logFriendsUsage(employee, leadUrl) {
        if (!webAppUrl) {
            console.warn('[Промокоды] URL веб-приложения не настроен');
            return { success: false };
        }

        const headers = await promoBackendHeaders({ 'Content-Type': 'application/json' });
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'POST',
                url: webAppUrl,
                data: JSON.stringify({
                    action: 'addFriendsUsage',
                    employee: employee,
                    leadUrl: leadUrl
                }),
                headers,
                onload: (response) => {
                    try {
                        const data = JSON.parse(response.responseText);
                        console.log('[Промокоды] Использование друзей записано:', data);
                        resolve(data);
                    } catch (e) {
                        console.error('[Промокоды] Ошибка записи использования друзей:', e);
                        resolve({ success: false });
                    }
                },
                onerror: (error) => {
                    console.error('[Промокоды] Ошибка записи использования друзей:', error);
                    resolve({ success: false });
                }
            });
        });
    }

    async function loadAndRenderFriendsStats() {
        const statsContent = document.getElementById('friends-stats-content');
        const promoCodeDisplay = document.getElementById('friends-promo-code-display');
        const refreshBtn = document.getElementById('refresh-friends-stats-btn');

        if (!statsContent) return;

        // Показываем промокод из настроек
        const friendsPromoCode = await GM.getValue('friendsPromoCode', '');
        if (promoCodeDisplay) {
            promoCodeDisplay.innerHTML = friendsPromoCode
                ? `Промокод: <strong style="color: #E6407A; font-size: 16px;">${friendsPromoCode}</strong> (15%)`
                : `<span style="color: #9C9CA8;">Промокод не настроен. Настройте в разделе "Настройки"</span>`;
        }

        // Обработчик кнопки обновления
        if (refreshBtn) {
            refreshBtn.onclick = () => loadAndRenderFriendsStats();
        }

        try {
            const stats = await loadFriendsStats();

            if (stats.total === 0) {
                statsContent.innerHTML = `
                    <div style="text-align: center; padding: 30px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                        <div style="font-size: 32px; margin-bottom: 10px;"></div>
                        <div>Пока нет использований промокода друзей</div>
                    </div>
                `;
                return;
            }

            // Формируем таблицу статистики
            const employees = Object.entries(stats.byEmployee).sort((a, b) => b[1].count - a[1].count);

            let tableHTML = `
                <table style="width: 100%; border-collapse: collapse; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                    <thead>
                        <tr style="background: rgba(255, 105, 180, 0.1);">
                            <th style="text-align: left; padding: 12px; border-bottom: 2px solid #E6407A; color: #E6407A; font-size: 14px;">Сотрудник</th>
                            <th style="text-align: center; padding: 12px; border-bottom: 2px solid #E6407A; color: #E6407A; font-size: 14px;">Клиентов</th>
                            <th style="text-align: left; padding: 12px; border-bottom: 2px solid #E6407A; color: #E6407A; font-size: 14px;">Сделки</th>
                        </tr>
                    </thead>
                    <tbody>
            `;

            employees.forEach(([employee, data], index) => {
                const leadsLinks = data.leads.map((url, i) => {
                    if (url) {
                        return `<a href="${url}" target="_blank" style="display: inline-block; margin: 2px; padding: 3px 8px; background: #E6407A; color: white; text-decoration: none; border-radius: 4px; font-size: 11px;" title="${url}">${i + 1}</a>`;
                    }
                    return '';
                }).filter(l => l).join('');

                tableHTML += `
                    <tr style="background: ${index % 2 === 0 ? 'white' : 'rgba(255, 240, 245, 0.5)'};">
                        <td style="padding: 12px; border-bottom: 1px solid #FDEFF4; font-weight: 600; color: #16161A;">${employee}</td>
                        <td style="padding: 12px; border-bottom: 1px solid #FDEFF4; text-align: center;">
                            <span style="display: inline-block; background: #E6407A; color: white; padding: 4px 12px; border-radius: 12px; font-weight: 600;">${data.count}</span>
                        </td>
                        <td style="padding: 12px; border-bottom: 1px solid #FDEFF4;">${leadsLinks || '<span style="color: #9C9CA8;">-</span>'}</td>
                    </tr>
                `;
            });

            tableHTML += `
                    </tbody>
                </table>
                <div style="margin-top: 15px; padding-top: 15px; border-top: 1px solid #E7E7EC; text-align: center; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                    <span style="font-size: 14px; color: #6E6E7A;">Всего клиентов: </span>
                    <span style="font-size: 20px; font-weight: 600; color: #E6407A;">${stats.total}</span>
                </div>
            `;

            statsContent.innerHTML = tableHTML;

        } catch (error) {
            console.error('[Промокоды] Ошибка загрузки статистики друзей:', error);
            statsContent.innerHTML = `
                <div style="text-align: center; padding: 30px; color: #D64545; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                    <div style="font-size: 32px; margin-bottom: 10px;"></div>
                    <div>Ошибка загрузки статистики</div>
                </div>
            `;
        }
    }

    function attachDeleteButtonsListeners() {
        const googleDeleteButtons = document.querySelectorAll('.delete-google-promo-btn');
        console.log('Найдено кнопок удаления Google:', googleDeleteButtons.length);

        googleDeleteButtons.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.getAttribute('data-promo-code');
                console.log('Нажата кнопка удаления Google промокода:', code);
                deleteGooglePromoCode(code);
            });
        });

        const amoCRMDeleteButtons = document.querySelectorAll('.delete-amocrm-promo-btn');
        console.log('Найдено кнопок удаления amoCRM:', amoCRMDeleteButtons.length);

        amoCRMDeleteButtons.forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.getAttribute('data-promo-code');
                const id = parseInt(btn.getAttribute('data-promo-id'));
                console.log('Нажата кнопка удаления amoCRM промокода:', code, 'ID:', id);
                deleteAmoCRMPromoCode(code, id);
            });
        });

        // Обработчик клика на карточки промокодов для открытия деталей
        document.querySelectorAll('.promo-card[data-promo-code]').forEach(card => {
            card.addEventListener('click', (e) => {
                if (e.target.closest('.delete-google-promo-btn')) return;
                if (e.target.closest('.edit-google-promo-btn')) return;
                if (e.target.closest('.add-to-amocrm-btn')) return;

                const code = card.getAttribute('data-promo-code');
                const promo = findPromoInCache(code);
                if (promo) {
                    showPromoDetailsModal(promo);
                }
            });
        });

        document.querySelectorAll('.edit-google-promo-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.getAttribute('data-promo-code');
                const promo = findPromoInCache(code);
                if (promo) {
                    openPromoEditorModal({
                        mode: 'edit',
                        promo,
                        onSaved: () => rerenderPromoLists()
                    });
                }
            });
        });

        // Обработчик кнопок "Добавить в amoCRM"
        const addToAmoCRMButtons = document.querySelectorAll('.add-to-amocrm-btn');
        console.log('Найдено кнопок добавления в amoCRM:', addToAmoCRMButtons.length);

        addToAmoCRMButtons.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const code = btn.getAttribute('data-promo-code');
                console.log('Нажата кнопка добавления в amoCRM:', code);

                if (amoAddInFlight.has(promoCodeKey(code))) return;
                btn.disabled = true;
                btn.textContent = 'Добавляю...';

                try {
                    // Списки перерисует сама addPromoCodeToAmoCRM (через syncWithAmoCRM)
                    await addPromoCodeToAmoCRM(code);
                    showNotification(`Промокод "${code}" добавлен в amoCRM`, 'success');
                } catch (error) {
                    console.error('Ошибка добавления в amoCRM:', error);
                    showNotification(`Ошибка: ${error.message}`, 'error');
                    // Кнопка могла уже смениться при перерисовке - возвращаем её через список
                    rerenderPromoLists();
                }
            });
        });

        // «Завести в базе» у варианта поля, которого нет в базе: открываем единую модалку с этим кодом.
        // Галочку amoCRM снимаем - в поле сделки код уже есть.
        document.querySelectorAll('.add-to-base-btn').forEach(btn => {
            btn.addEventListener('click', (e) => {
                e.stopPropagation();
                const code = btn.getAttribute('data-promo-code');
                openPromoEditorModal({
                    mode: 'create',
                    prefillCode: code,
                    toAmoCRMDefault: false,
                    onSaved: () => rerenderPromoLists()
                });
            });
        });
    }

    function renderSettingsTab(container) {
        loadSettings();

        container.innerHTML = `
            <div style="max-width: 600px; margin: 0 auto; display: flex; flex-direction: column; gap: 18px;">
                <div id="loyalty-settings-box"></div>
                <section class="pcx-vx pcx-vx-block">
                    <h3 class="pcx-vx-block__title">Промокод для друзей сотрудников</h3>
                    <div class="pcx-vx-field">
                        <label>Код промокода</label>
                        <input type="text" id="friends-promo-code-input" placeholder="ДРУЗЬЯ15">
                        <div class="pcx-vx-muted">Промокод, который выдаётся друзьям сотрудников (скидка 15%).</div>
                    </div>
                    <div class="pcx-vx-field">
                        <label>Список сотрудников (по одному на строку)</label>
                        <textarea id="employees-list-input" rows="5" placeholder="Иванов Иван
Петрова Мария
Сидоров Алексей"></textarea>
                    </div>
                    <div class="pcx-vx-row">
                        <button type="button" id="save-friends-settings-btn" class="pcx-btn pcx-btn--primary">Сохранить настройки друзей</button>
                    </div>
                </section>
            </div>
        `;

        renderLoyaltySettings(document.getElementById('loyalty-settings-box'));
        loadFriendsSettings();
        const saveFriendsBtn = document.getElementById('save-friends-settings-btn');
        if (saveFriendsBtn) {
            saveFriendsBtn.onclick = saveFriendsSettings;
        }
    }

    async function checkPromoCode() {
        const code = document.getElementById('promo-code-input').value.trim().toUpperCase();
        const phone = document.getElementById('client-phone-input').value.trim();
        const orderAmount = parseFloat(document.getElementById('order-amount-input').value) || 0;
        const resultDiv = document.getElementById('promo-result');

        if (!code) {
            showResult(resultDiv, 'Введите промокод', 'warning');
            return;
        }

        showResult(resultDiv, 'Проверяю промокод...', 'info');

        try {
            await syncWithGoogleSheet(true);
            
            const promo = findPromoInCache(code);

            if (!promo) {
                const inAmo = amoCRMPromoCodes.find(p => promoCodeKey(p.value) === promoCodeKey(code));
                if (inAmo) {
                    showResult(resultDiv, `Промокод «${escHtml(code)}» есть в поле сделки amoCRM, но не заведён в базе (условия и скидка не заданы). Откройте вкладку «Промокоды» и нажмите «Завести в базе».`, 'warning');
                } else {
                    showResult(resultDiv, `Промокод «${escHtml(code)}» не найден`, 'error');
                }
                return;
            }

            const validation = validatePromoCode(promo, phone, orderAmount);

            if (validation.valid) {
                const nonDiscount = isNonDiscountPromo(promo);
                const upgradePromo = isUpgradePromo(promo);
                const discountText = formatPromoBenefit(promo);
                const expiryYmd = promoExpiryToYmd(promo.expiryDate);

                let detailsHtml = nonDiscount
                    ? `
                        <div style="font-size: 16px; font-weight: 700; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; color: #E6407A;">Акция активна!</div>
                        <div class="pcx-promo-desc-box" style="margin-bottom: 12px;">${escHtml(promo.description || 'Акция без денежной скидки')}</div>
                        <div style="margin-bottom: 8px; font-size: 13px; color: #6E6E7A;"><strong>Где работает:</strong> Только в amoCRM (на сайте не действует)</div>
                        <div style="margin-bottom: 8px; font-size: 13px;"><strong>Тип:</strong> ${escHtml(promo.type)}</div>
                    `
                    : `
                        <div style="font-size: 16px; font-weight: 700; margin-bottom: 12px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; color: #E6407A;">Промокод активен!</div>
                        <div style="margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;"><strong>${upgradePromo ? 'Бонус:' : 'Скидка:'}</strong> ${escHtml(upgradePromo ? 'Увеличение букета (+1 размер)' : discountText)}</div>
                        <div style="margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;"><strong>Тип:</strong> ${escHtml(promo.type)}</div>
                        <div style="margin-bottom: 8px; font-size: 13px; color: #6E6E7A;"><strong>Где работает:</strong> ${promoWorksOnSite(promo) ? 'На сайте и в amoCRM' : 'Только в amoCRM'}</div>
                    `;

                if (promo.minOrderAmount) {
                    detailsHtml += `<div style="margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;"><strong>Минимальная сумма заказа:</strong> ${escHtml(String(promo.minOrderAmount))} ₽</div>`;
                }

                if (expiryYmd) {
                    detailsHtml += `<div style="margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;"><strong>Срок действия:</strong> до ${escHtml(formatDate(expiryYmd))}</div>`;
                }

                if (promo.maxUsages) {
                    const remaining = promo.maxUsages - (promo.currentUsages || 0);
                    detailsHtml += `<div style="margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;"><strong>Осталось использований:</strong> ${remaining} из ${promo.maxUsages}</div>`;
                }

                if (!nonDiscount && promo.description) {
                    detailsHtml += `<div style="margin-top: 12px; padding: 10px; background: #FAFAFB; border-radius: 8px; font-size: 13px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">${escHtml(promo.description)}</div>`;
                }

                detailsHtml += `
                    <button id="apply-promo-btn" style="
                        width: 100%;
                        padding: 12px;
                        background: #2E9E63;
                        color: white;
                        border: none;
                        border-radius: 10px;
                        cursor: pointer;
                        font-size: 14px;
                        font-weight: 600;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        margin-top: 15px;
                    ">Применить промокод</button>
                `;

                showResult(resultDiv, detailsHtml, 'success');

                document.getElementById('apply-promo-btn').onclick = () => applyPromoCode(promo, phone);
            } else {
                showResult(resultDiv, validation.reason, 'error');
            }
        } catch (error) {
            console.error('Ошибка проверки промокода:', error);
            showResult(resultDiv, `Ошибка: ${error.message}`, 'error');
        }
    }

    function validatePromoCode(promo, phone, orderAmount) {
        if (promo.status !== 'активен') {
            return { valid: false, reason: 'Промокод неактивен' };
        }

        if (promo.expiryDate) {
            const expiry = new Date(promo.expiryDate);
            const today = new Date();
            today.setHours(0, 0, 0, 0);
            
            if (expiry < today) {
                return { valid: false, reason: `Срок действия истек ${formatDate(promo.expiryDate)}` };
            }
        }

        if (promo.maxUsages && promo.currentUsages >= promo.maxUsages) {
            return { valid: false, reason: 'Превышен лимит использований' };
        }

        if (promo.type === 'одноразовый') {
            if (promo.currentUsages > 0) {
                return { valid: false, reason: 'Одноразовый промокод уже использован' };
            }
        }

        // Проверка привязки телефонов для всех типов с привязкой (персонализированный, сотрудника и др.)
        const phoneBindings = promo.phoneBindings || parsePhoneBindings(promo.phoneBinding);
        if (phoneBindings && phoneBindings.length > 0) {
            if (!phone) {
                return { valid: false, reason: 'Введите номер телефона для проверки промокода' };
            }
            const cleanPhone = phone.replace(/\D/g, '');
            const found = phoneBindings.find(b => b.phone.replace(/\D/g, '') === cleanPhone);
            if (!found) {
                return { valid: false, reason: 'Промокод не доступен для этого номера телефона' };
            }
        }

        if (promo.minOrderAmount && orderAmount > 0 && orderAmount < promo.minOrderAmount) {
            return { valid: false, reason: `Минимальная сумма заказа: ${promo.minOrderAmount} ₽` };
        }

        return { valid: true };
    }

    async function applyPromoCode(promo, phone) {
        console.log('[Промокоды] applyPromoCode вызван:', {
            promoCode: promo.code,
            promoType: promo.type,
            phone: phone,
            phoneClean: phone ? phone.replace(/\D/g, '') : null,
            phoneBindingsCount: promo.phoneBindings ? promo.phoneBindings.length : 0,
            phoneBindings: promo.phoneBindings
        });

        try {
            showNotification('Применяю промокод...', 'info');

            const leadIdMatch = window.location.href.match(/\/leads\/detail\/(\d+)/);
            if (!leadIdMatch) {
                throw new Error('Не удалось определить ID сделки');
            }
            const leadId = leadIdMatch[1];

            const promoEnumItem = findPromoEnumItem(promo.code);

            if (!promoEnumItem) {
                throw new Error('Этого промокода нет в поле «Промокод» сделки amoCRM. Добавьте его кнопкой «+ Добавить в amoCRM» во вкладке «Промокоды».');
            }

            const domain = window.location.hostname;
            const apiUrl = `https://${domain}/api/v4/leads/${leadId}`;
            const leadPageUrl = `https://${domain}/leads/detail/${leadId}`;

            const payload = {
                custom_fields_values: [
                    {
                        field_id: PROMO_FIELD_ID,
                        values: [
                            {
                                enum_id: promoEnumItem.id
                            }
                        ]
                    }
                ]
            };

            const response = await fetch(apiUrl, {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            if (!response.ok) {
                throw new Error(`Ошибка обновления сделки: HTTP ${response.status}`);
            }

            await updateUsageCounter(promo.code, phone, leadPageUrl);

            // Проверяем, это промокод для друзей сотрудников?
            const friendsCode = await GM.getValue('friendsPromoCode', '');
            if (friendsCode && promo.code.toUpperCase() === friendsCode.toUpperCase()) {
                const employeeSelect = document.getElementById('employee-referral-select');
                const selectedEmployee = employeeSelect ? employeeSelect.value : '';

                if (selectedEmployee) {
                    console.log('[Промокоды] Записываем использование промокода друзей:', selectedEmployee);
                    await logFriendsUsage(selectedEmployee, leadPageUrl);
                    showNotification(`Промокод успешно применен! Записан от сотрудника: ${selectedEmployee}`, 'success');
                } else {
                    showNotification('Промокод применен, но сотрудник не выбран!', 'warning');
                }
            } else {
                showNotification('Промокод успешно применен!', 'success');
            }

            setTimeout(() => {
                document.getElementById('promo-code-input').value = '';
                document.getElementById('order-amount-input').value = '';
                document.getElementById('promo-result').style.display = 'none';
                // Скрываем блок выбора сотрудника
                const employeeBlock = document.getElementById('employee-referral-block');
                if (employeeBlock) employeeBlock.style.display = 'none';
            }, 2000);
        } catch (error) {
            console.error('Ошибка применения промокода:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }

    async function addPromoCodeToAmoCRM(code) {
        console.log('addPromoCodeToAmoCRM вызвана с кодом:', code);
        const key = promoCodeKey(code);
        amoAddInFlight.add(key);
        try {
            return await withPromoFieldLock(() => addPromoCodeToAmoCRMLocked(code));
        } finally {
            amoAddInFlight.delete(key);
        }
    }

    async function addPromoCodeToAmoCRMLocked(code) {
        const fieldUrl = `${window.location.origin}/api/v4/leads/custom_fields/${PROMO_FIELD_ID}`;

        console.log('Получаю текущие значения поля...');
        const getResponse = await fetch(fieldUrl, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json'
            }
        });

        if (!getResponse.ok) {
            const errorText = await getResponse.text();
            console.error('Ошибка получения поля:', errorText);
            throw new Error(`Ошибка получения поля: HTTP ${getResponse.status}`);
        }

        const fieldData = await getResponse.json();
        console.log('Текущие данные поля:', fieldData);

        const existingEnums = fieldData.enums || [];
        console.log('Существующие промокоды:', existingEnums.length);
        
        // Вариант «ЛЕТО (скидка 10%)» - тот же код ЛЕТО: точное сравнение пропускало его и плодило дубль
        const enumExists = existingEnums.some(e => promoCodeKey(e.value) === promoCodeKey(code));
        if (enumExists) {
            console.warn('Промокод уже существует');
            throw new Error('Промокод уже существует в amoCRM');
        }

        const maxSort = existingEnums.length > 0 
            ? Math.max(...existingEnums.map(e => e.sort || 0)) 
            : 0;

        const newEnums = [
            ...existingEnums,
            {
                value: code,
                sort: maxSort + 10
            }
        ];

        console.log('Отправляю обновление с новыми значениями:', newEnums.length);
        const updatePayload = { enums: newEnums };
        console.log('Payload:', JSON.stringify(updatePayload));

        const updateResponse = await fetch(fieldUrl, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(updatePayload)
        });

        if (!updateResponse.ok) {
            const errorText = await updateResponse.text();
            console.error('Ошибка обновления поля:', errorText);
            throw new Error(`Ошибка добавления промокода: HTTP ${updateResponse.status} - ${errorText}`);
        }

        console.log('Промокод успешно добавлен в amoCRM');
        await syncWithAmoCRM(true);

        return await updateResponse.json();
    }

    // Бэкенд промокодов - GAS или его перенос в сервисе лояльности (адрес .../loyalty/gas).
    // Сервис пускает скрипт по тому же токену, что и вкладку сертификатов: секретный адрес
    // в скрипт класть нельзя, репозиторий скриптов публичный.
    function isLoyaltyGasUrl(url) {
        return /^https:\/\/[^/]+\/loyalty\/gas\/?$/.test(String(url || '').trim());
    }

    async function promoBackendHeaders(extra = {}) {
        if (!isLoyaltyGasUrl(webAppUrl)) return extra;
        const { token } = await getLoyaltySettings();
        return token ? { ...extra, 'Authorization': 'Bearer ' + token } : extra;
    }

    function promoBackendHttpError(status) {
        if (isLoyaltyGasUrl(webAppUrl) && (status === 401 || status === 403)) {
            return new Error(status === 401
                ? 'Нужен токен доступа - укажите его во вкладке «Настройки», раздел «Доступ к сервису лояльности»'
                : 'Токен не подходит для промокодов - нужен токен менеджера или администратора');
        }
        return new Error(`HTTP ${status}`);
    }

    // Имя историческое: запрос идёт в бэкенд промокодов (сервис лояльности или пересылка GAS)
    function makeGoogleScriptRequest(method, data = null) {
        return new Promise(async (resolve, reject) => {
            if (!webAppUrl) {
                reject(new Error('Web App URL не настроен'));
                return;
            }

            const config = {
                method: method,
                url: webAppUrl + (method === 'GET' && data ? '?' + new URLSearchParams(data).toString() : ''),
                timeout: 120000,
                headers: await promoBackendHeaders(),
                onload: function(response) {
                    if (response.status !== 200) {
                        reject(promoBackendHttpError(response.status));
                        return;
                    }
                    const text = response.responseText || '';
                    try {
                        resolve(JSON.parse(text));
                    } catch (error) {
                        // Чаще всего сюда попадает оборванный или слишком большой ответ -
                        // без длины и начала текста причину не отличить от сбоя сети
                        console.error('Не разобран ответ сервера промокодов:', text.slice(0, 300));
                        reject(new Error(`ответ не разобран (получено ${text.length} символов)`));
                    }
                },
                ontimeout: function() {
                    reject(new Error('Сервер промокодов не ответил за 2 минуты'));
                },
                onerror: function(error) {
                    reject(new Error('Нет связи с сервером промокодов'));
                }
            };

            if (method === 'POST' && data) {
                config.headers = { ...config.headers, 'Content-Type': 'application/json' };
                config.data = JSON.stringify(data);
            }

            GM.xmlHttpRequest(config);
        });
    }

    // Перерисовка обоих списков вкладки «Промокоды» разом: attachDeleteButtonsListeners вешает
    // обработчики через addEventListener, и список, который не перерисовали, получал их повторно.
    function rerenderPromoLists() {
        const activeTab = document.querySelector('.promo-tab.active');
        if (!activeTab || activeTab.dataset.tab !== 'list') return;
        const googleList = document.getElementById('google-promos-list');
        const amoCRMList = document.getElementById('amocrm-promos-list');
        if (googleList) googleList.innerHTML = renderGooglePromosList();
        if (amoCRMList) amoCRMList.innerHTML = renderAmoCRMPromosList();
        attachDeleteButtonsListeners();
    }

    async function syncWithGoogleSheet(silent = false, forceRefresh = false) {
        if (!webAppUrl) {
            if (!silent) showNotification('Не задан адрес сервера промокодов', 'warning');
            return;
        }

        // Загружаем кэш (всегда, для отображения)
        const cachedData = getCachedPromoCodes();
        // Проверяем, устарел ли кэш
        const freshCacheData = getCachedPromoCodes(true);

        // Если кэш свежий и это тихая загрузка без принудительного обновления
        if (freshCacheData && silent && !forceRefresh) {
            promoCodesCache = freshCacheData;
            updateStatistics();
            return;
        }

        // Если кэш устарел, но данные есть - сначала показываем их
        if (cachedData && !promoCodesCache.length) {
            promoCodesCache = cachedData;
            updateStatistics();
        }

        if (!silent) showNotification('Загружаю промокоды...', 'info');

        try {
            const response = await makeGoogleScriptRequest('GET', { action: 'getAll' });

            if (response.promoCodes) {
                promoCodesCache = response.promoCodes;
                cachePromoCodes(promoCodesCache);
                promoListErrors.base = '';
                updateStatistics();
                rerenderPromoLists();

                if (!silent) showNotification(`Загружено промокодов: ${promoCodesCache.length}`, 'success');
            } else {
                promoListErrors.base = response.error || 'пустой ответ сервера';
                rerenderPromoLists();
                if (!silent) showNotification('Ошибка загрузки промокодов: ' + promoListErrors.base, 'error');
            }
        } catch (error) {
            console.error('Ошибка синхронизации:', error);
            promoListErrors.base = error.message;
            rerenderPromoLists();
            if (!silent) showNotification('Ошибка загрузки промокодов: ' + error.message, 'error');
        }
    }

    function parseAmoCRMPromoCode(value) {
        const bracketMatch = value.match(/^(.+?)\s*\((.+)\)$/);
        
        if (bracketMatch) {
            return {
                code: bracketMatch[1].trim(),
                description: bracketMatch[2].trim()
            };
        }
        
        return {
            code: value.trim(),
            description: ''
        };
    }

    // Ключ сравнения кода с вариантом поля: «ЛЕТО (скидка 10%)», «лето» и «ЛЕТО» - один код
    function promoCodeKey(value) {
        return parseAmoCRMPromoCode(String(value || '')).code.toUpperCase();
    }

    // Вариант поля для кода: сначала точное совпадение по ключу. Запасной вариант - значение,
    // которое начинается с кода и дальше идёт не буква и не цифра («ЛЕТО - 10%»). Голый
    // startsWith отдавал коду SALE вариант SALE10, если тот стоял в списке раньше.
    function findPromoEnumItem(code) {
        const key = promoCodeKey(code);
        const exact = amoCRMPromoCodes.find(p => promoCodeKey(p.value) === key);
        if (exact) return exact;
        return amoCRMPromoCodes.find(p => {
            const value = String(p.value || '').toUpperCase();
            return value.startsWith(key) && !/^[\p{L}\p{N}]/u.test(value.slice(key.length));
        });
    }

    // Запись в поле промокода - строго по одной. PATCH шлёт полный список вариантов, и amoCRM
    // удаляет те, которых в нём нет: две параллельные записи по одному и тому же GET теряли
    // вариант, добавленный первой (а с ним и значение в сделках).
    function withPromoFieldLock(task) {
        const run = promoFieldQueue.then(task, task);
        promoFieldQueue = run.catch(() => {});
        return run;
    }

    // silent - не показывать уведомление об ошибке (она всё равно видна над списком).
    // forceRefresh=false - взять свежий кэш (10 минут) без запроса в amoCRM.
    async function syncWithAmoCRM(silent = false, forceRefresh = true) {
        if (!forceRefresh) {
            const fresh = getCachedAmoCRMPromoCodes(true);
            if (fresh) {
                amoCRMPromoCodes = fresh;
                updateStatistics();
                return;
            }
        }

        try {
            const apiUrl = `${window.location.origin}/api/v4/leads/custom_fields/${PROMO_FIELD_ID}`;

            const response = await fetch(apiUrl, {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/json'
                }
            });

            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }

            const data = await response.json();

            if (data.enums && Array.isArray(data.enums)) {
                amoCRMPromoCodes = data.enums.map(e => ({
                    id: e.id,
                    value: e.value,
                    sort: e.sort
                }));
                
                cacheAmoCRMPromoCodes(amoCRMPromoCodes);
                promoListErrors.amo = '';
                updateStatistics();

                // Обратно в базу варианты поля больше не выгружаются (с 3.8.0): выгрузка
                // заводила каждый вариант как код со скидкой 0. Недостающие в базе помечает список.
                rerenderPromoLists();
            } else {
                throw new Error('в ответе amoCRM нет списка вариантов');
            }
        } catch (error) {
            console.error('Ошибка загрузки из amoCRM:', error);
            promoListErrors.amo = error.message;
            rerenderPromoLists();
            if (!silent) showNotification('Ошибка загрузки из amoCRM: ' + error.message, 'error');
        }
    }

    function cacheAmoCRMPromoCodes(promoCodes) {
        try {
            localStorage.setItem('amocrm_promo_codes_cache', JSON.stringify({ promoCodes, timestamp: Date.now() }));
            console.log('amoCRM промокоды закэшированы:', promoCodes.length);
        } catch (error) {
            console.error('Ошибка кэширования amoCRM промокодов:', error);
        }
    }

    // checkExpiration=true - только свежий кэш (CACHE_DURATION). Старый формат (голый массив,
    // до 3.8.1) годится лишь для показа: времени у него нет.
    function getCachedAmoCRMPromoCodes(checkExpiration = false) {
        try {
            const cached = localStorage.getItem('amocrm_promo_codes_cache');
            if (cached) {
                const data = JSON.parse(cached);
                const promoCodes = Array.isArray(data) ? data : data.promoCodes;
                const timestamp = Array.isArray(data) ? 0 : data.timestamp;
                if (!Array.isArray(promoCodes)) return null;
                if (checkExpiration && Date.now() - timestamp >= CACHE_DURATION) return null;
                return promoCodes;
            }
        } catch (error) {
            console.error('Ошибка чтения кэша amoCRM:', error);
        }
        return null;
    }

    // ==================== Аналитика применения промокодов ====================
    // Источник данных - живой поиск сделок в amoCRM по значению поля промокода
    // (PROMO_FIELD_ID). Ничего не пишем в Google Sheets, только читаем API amoCRM.

    // Единый шрифт интерфейса (как в остальном скрипте)
    const AN_FONT = `Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif`;
    // Системные статусы amoCRM: 142 - успешно реализовано, 143 - закрыто и не реализовано
    const AMO_STATUS_WON = 142;
    const AMO_STATUS_LOST = 143;

    // --- Кэш воронок (соответствие status_id -> название этапа, основная воронка)
    function cachePipelines(obj) {
        try {
            localStorage.setItem('promo_pipelines_cache_v1', JSON.stringify({ ts: Date.now(), data: obj }));
        } catch (e) {
            console.error('Ошибка кэширования воронок:', e);
        }
    }

    function getCachedPipelines() {
        try {
            const raw = localStorage.getItem('promo_pipelines_cache_v1');
            if (!raw) return null;
            const parsed = JSON.parse(raw);
            if (parsed && (Date.now() - parsed.ts < CACHE_DURATION)) return parsed.data;
        } catch (e) {
            console.error('Ошибка чтения кэша воронок:', e);
        }
        return null;
    }

    // --- Кэш результатов аналитики промокодов
    function cachePromoAnalytics(obj) {
        try {
            localStorage.setItem('promo_analytics_cache_v2', JSON.stringify(obj));
        } catch (e) {
            console.error('Ошибка кэширования аналитики промокодов:', e);
        }
    }

    function getCachedPromoAnalytics() {
        try {
            const raw = localStorage.getItem('promo_analytics_cache_v2');
            if (!raw) return null;
            return JSON.parse(raw);
        } catch (e) {
            console.error('Ошибка чтения кэша аналитики промокодов:', e);
        }
        return null;
    }

    // Получаем основную воронку и карту статусов (одним запросом, кэш 10 мин)
    async function getMainPipelineAndStatuses() {
        const cached = getCachedPipelines();
        if (cached) return cached;

        const domain = window.location.hostname;
        const resp = await fetch(`https://${domain}/api/v4/leads/pipelines`, {
            method: 'GET',
            headers: { 'Content-Type': 'application/json' }
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status} (воронки)`);
        const data = await resp.json();
        const pipelines = (data && data._embedded && data._embedded.pipelines) || [];
        const main = pipelines.find(p => p.is_main) || pipelines[0];

        const statusMap = {};
        if (main && main._embedded && main._embedded.statuses) {
            main._embedded.statuses.forEach(s => { statusMap[s.id] = s.name; });
        }
        // Подписываем системные статусы, если их нет в карте воронки
        if (!statusMap[AMO_STATUS_WON]) statusMap[AMO_STATUS_WON] = 'Успешно реализовано';
        if (!statusMap[AMO_STATUS_LOST]) statusMap[AMO_STATUS_LOST] = 'Закрыто и не реализовано';

        const result = {
            mainPipelineId: main ? main.id : null,
            pipelineName: main ? main.name : '',
            statusMap
        };
        cachePipelines(result);
        return result;
    }

    // Проходим все страницы выдачи /api/v4/leads по baseUrl
    async function fetchLeadsPaged(baseUrl, onPage) {
        const leads = [];
        let page = 1;
        while (true) {
            const url = baseUrl + `&page=${page}`;
            const resp = await fetch(url, {
                method: 'GET',
                headers: { 'Content-Type': 'application/json' }
            });
            if (resp.status === 204) break;            // нет данных
            if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
            const data = await resp.json();
            const batch = (data && data._embedded && data._embedded.leads) || [];
            leads.push(...batch);
            if (typeof onPage === 'function') onPage(page, leads.length);
            if (!data || !data._links || !data._links.next) break;   // последняя страница
            page++;
            if (page > 60) break;                       // предохранитель (60*250=15000)
        }
        return leads;
    }

    // Основной способ: один проход по основной воронке за период,
    // чтение поля промокода у каждой сделки и группировка по enum_id.
    // Это ровно то, что делает фильтр по промокоду в интерфейсе amoCRM (надёжно,
    // в отличие от точечного filter[custom_fields_values], который для списковых
    // полей отдаёт часть значений некорректно).
    async function fetchAllMainPipelineLeadsGrouped(period, mainId) {
        const domain = window.location.hostname;
        let base = `https://${domain}/api/v4/leads?limit=250`;
        if (mainId) base += `&filter[pipeline_id]=${mainId}`;
        if (period && period.from) base += `&filter[created_at][from]=${period.from}`;
        if (period && period.to) base += `&filter[created_at][to]=${period.to}`;
        base += `&order[created_at]=desc`;

        const leads = await fetchLeadsPaged(base, (page, total) => {
            updateAnalyticsProgress(0, 0, `Обхожу основную воронку: загружено ${total} сделок`);
        });

        const grouped = {};
        let withPromo = 0;
        leads.forEach(lead => {
            const cf = (lead.custom_fields_values || []).find(f => f.field_id === PROMO_FIELD_ID);
            if (!cf || !cf.values || !cf.values.length) return;
            const val = cf.values[0];
            const enumId = val.enum_id;
            if (enumId == null) return;
            withPromo++;
            // Название промокода берём прямо из сделки (не зависим от кэша enum-значений)
            if (!grouped[enumId]) grouped[enumId] = { value: val.value || '', leads: [] };
            grouped[enumId].leads.push(lead);
        });
        console.log(`[Аналитика промокодов] Воронка ${mainId}: всего сделок ${leads.length}, с промокодом ${withPromo}, различных промокодов ${Object.keys(grouped).length}`);
        return grouped;
    }

    // Оставляем в кэше только нужные поля сделки
    function pickLeadFields(lead) {
        // Флорист - списковое поле сделки, достаём по образцу поля промокода
        const ff = (lead.custom_fields_values || []).find(f => f.field_id === FLORIST_FIELD_ID);
        const florist = (ff && ff.values && ff.values[0] && ff.values[0].value) || '';
        return {
            id: lead.id,
            name: lead.name || ('Сделка ' + lead.id),
            price: Number(lead.price) || 0,
            created_at: lead.created_at,
            status_id: lead.status_id,
            pipeline_id: lead.pipeline_id,
            florist: florist
        };
    }

    // Метрики по одному коду
    function computeCodeMetrics(leads) {
        const count = leads.length;
        const sumBudget = leads.reduce((s, l) => s + (Number(l.price) || 0), 0);
        const won = leads.filter(l => l.status_id === AMO_STATUS_WON).length;
        const conversion = count ? (won / count) * 100 : 0;
        return { count, sumBudget, won, conversion };
    }

    // Строит аналитику по всем промокодам: один обход основной воронки за период
    // и группировка сделок по значению поля промокода (enum_id).
    async function buildPromoAnalytics(period) {
        // Обновляем список значений поля промокода, чтобы перечень «без применений»
        // был полным и актуальным. Ошибки внутри проглатываются самой функцией.
        await syncWithAmoCRM(true);
        const pinfo = await getMainPipelineAndStatuses();
        const mainId = pinfo.mainPipelineId;
        const codes = amoCRMPromoCodes || [];
        const result = {
            ts: Date.now(),
            period,
            mainPipelineId: mainId,
            pipelineName: pinfo.pipelineName,
            statusMap: pinfo.statusMap,
            byCode: {},
            totalCodes: codes.length
        };

        // Карта enum_id -> текст промокода (для подписи строк)
        const nameByEnum = {};
        codes.forEach(c => { nameByEnum[c.id] = c.value; });

        const grouped = await fetchAllMainPipelineLeadsGrouped(period, mainId);

        const byCode = {};
        Object.keys(grouped).forEach(enumId => {
            const g = grouped[enumId];
            byCode[enumId] = {
                code: g.value || nameByEnum[enumId] || ('Промокод #' + enumId),
                enumId: Number(enumId),
                leads: g.leads.map(pickLeadFields)
            };
        });

        result.byCode = byCode;
        cachePromoAnalytics(result);
        return result;
    }

    // Определяем активный период фильтра -> строки дат и unix-границы (секунды)
    function getPromoAnalyticsPeriod() {
        const active = document.querySelector('.promo-an-period-btn.active');
        const key = active ? active.dataset.period : 'month';
        let startStr, endStr;
        const today = new Date();

        if (key === 'today') {
            startStr = formatDateForInput(today);
            endStr = startStr;
        } else if (key === 'week') {
            const d = new Date(today);
            d.setDate(today.getDate() - 7);
            startStr = formatDateForInput(d);
            endStr = formatDateForInput(today);
        } else if (key === 'custom') {
            startStr = document.getElementById('promo-an-start')?.value;
            endStr = document.getElementById('promo-an-end')?.value;
        } else {
            // month (по умолчанию)
            const d = new Date(today);
            d.setMonth(today.getMonth() - 1);
            startStr = formatDateForInput(d);
            endStr = formatDateForInput(today);
        }

        const from = startStr ? Math.floor(new Date(startStr + 'T00:00:00').getTime() / 1000) : null;
        const to = endStr ? Math.floor(new Date(endStr + 'T23:59:59').getTime() / 1000) : null;
        return { key, startStr, endStr, from, to };
    }

    // HTML блока аналитики (вставляется в renderListTab только для админа)
    function renderPromoAnalyticsBlockHtml() {
        const today = new Date();
        const todayStr = formatDateForInput(today);
        const monthAgo = new Date(today);
        monthAgo.setMonth(today.getMonth() - 1);
        const monthAgoStr = formatDateForInput(monthAgo);

        const mkPeriodBtn = (key, label, active) => `
            <button class="promo-an-period-btn${active ? ' active' : ''}" data-period="${key}" style="
                padding: 10px; border: none; border-radius: 10px; cursor: pointer; font-size: 13px; font-weight: 600; font-family: ${AN_FONT}; transition: all 0.2s;
                background: ${active ? '#E6407A' : '#fff'};
                color: ${active ? 'white' : '#6E6E7A'};">${label}</button>`;

        return `
            <hr style="border: none; border-top: 1px solid #E7E7EC; margin: 30px 0;">
            <div id="promo-analytics-section" style="background: #F7F7F9; border-radius: 12px; padding: 20px; border: 1px solid #E7E7EC;">
                <h3 style="margin: 0 0 15px 0; font-size: 18px; color: #E6407A; font-family: ${AN_FONT}; display: flex; align-items: center; gap: 10px;">
                     Аналитика применения промокодов
                    <button id="refresh-promo-analytics-btn" style="padding: 5px 12px; background: #E6407A; color: white; border: none; border-radius: 10px; cursor: pointer; font-size: 12px; font-family: ${AN_FONT}; margin-left: auto;">Обновить</button>
                </h3>
                <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 12px; font-family: ${AN_FONT};">Поднимает сделки по значению поля промокода прямо из amoCRM.</div>
                <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 8px; margin-bottom: 12px;">
                    ${mkPeriodBtn('today', 'Сегодня', false)}
                    ${mkPeriodBtn('week', 'Неделя', false)}
                    ${mkPeriodBtn('month', 'Месяц', true)}
                    ${mkPeriodBtn('custom', 'Произвольный', false)}
                </div>
                <div id="promo-an-custom-block" style="display: none; grid-template-columns: 1fr 1fr; gap: 12px; margin-bottom: 12px;">
                    <div>
                        <label style="display:block; margin-bottom:5px; font-size:12px; color:#6E6E7A; font-family:${AN_FONT};">Начало:</label>
                        <input type="date" id="promo-an-start" value="${monthAgoStr}" style="width:100%; padding:10px; border:2px solid #FDEFF4; border-radius:6px; font-size:13px; box-sizing:border-box; font-family:${AN_FONT};">
                    </div>
                    <div>
                        <label style="display:block; margin-bottom:5px; font-size:12px; color:#6E6E7A; font-family:${AN_FONT};">Конец:</label>
                        <input type="date" id="promo-an-end" value="${todayStr}" style="width:100%; padding:10px; border:2px solid #FDEFF4; border-radius:6px; font-size:13px; box-sizing:border-box; font-family:${AN_FONT};">
                    </div>
                </div>
                <button id="load-promo-analytics-btn" style="width:100%; padding:12px; background: #E6407A; color:white; border:none; border-radius:8px; cursor:pointer; font-size:15px; font-weight:bold; font-family:${AN_FONT};">Загрузить аналитику</button>
                <div id="promo-analytics-progress" style="margin-top:12px; font-size:13px; color:#E6407A; font-family:${AN_FONT}; text-align:center;"></div>
                <div id="promo-analytics-summary" style="margin-top:15px;"></div>
                <div id="promo-analytics-details" style="margin-top:15px;"></div>
                <div id="promo-florist-summary" style="margin-top:20px;"></div>
                <div id="promo-florist-details" style="margin-top:15px;"></div>
            </div>`;
    }

    // Подсветка активной кнопки периода (используется при отрисовке из кэша)
    function setActivePromoPeriodButton(key) {
        const buttons = document.querySelectorAll('.promo-an-period-btn');
        buttons.forEach(b => {
            const on = b.dataset.period === key;
            b.classList.toggle('active', on);
            b.style.background = on ? '#E6407A' : '#fff';
            b.style.color = on ? 'white' : '#6E6E7A';
        });
        const customBlock = document.getElementById('promo-an-custom-block');
        if (customBlock) customBlock.style.display = (key === 'custom') ? 'grid' : 'none';
    }

    // Навешиваем обработчики блока аналитики
    function initPromoAnalyticsBlock() {
        const section = document.getElementById('promo-analytics-section');
        if (!section) return;

        const periodButtons = section.querySelectorAll('.promo-an-period-btn');
        periodButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                periodButtons.forEach(b => {
                    b.classList.remove('active');
                    b.style.background = '#fff';
                    b.style.color = '#6E6E7A';
                });
                btn.classList.add('active');
                btn.style.background = '#E6407A';
                btn.style.color = 'white';
                const customBlock = document.getElementById('promo-an-custom-block');
                if (customBlock) customBlock.style.display = (btn.dataset.period === 'custom') ? 'grid' : 'none';
            });
        });

        const loadBtn = document.getElementById('load-promo-analytics-btn');
        if (loadBtn) loadBtn.onclick = () => loadPromoAnalytics(true);
        const refreshBtn = document.getElementById('refresh-promo-analytics-btn');
        if (refreshBtn) refreshBtn.onclick = () => loadPromoAnalytics(true);

        // При наличии свежего кэша сразу показываем данные (без запроса)
        loadPromoAnalytics(false);
    }

    // Обновление строки прогресса
    function updateAnalyticsProgress(done, total, label) {
        const el = document.getElementById('promo-analytics-progress');
        if (!el) return;
        if (!total && !label) { el.textContent = ''; return; }
        if (total) el.textContent = `${label || 'Загрузка'}: ${done} из ${total}...`;
        else el.textContent = `${label || 'Загрузка'}...`;
    }

    // Главная точка входа блока: грузит из кэша или запрашивает заново
    async function loadPromoAnalytics(forceRefresh) {
        const summaryEl = document.getElementById('promo-analytics-summary');
        const detailsEl = document.getElementById('promo-analytics-details');
        const floristDetailsEl = document.getElementById('promo-florist-details');
        if (!summaryEl) return;
        if (detailsEl) detailsEl.innerHTML = '';
        if (floristDetailsEl) floristDetailsEl.innerHTML = '';

        const period = getPromoAnalyticsPeriod();
        if (period.key === 'custom' && (!period.from || !period.to)) {
            showNotification('Укажите даты произвольного периода', 'warning');
            return;
        }

        // Попытка отдать из кэша (только если период совпадает и кэш свежий)
        if (!forceRefresh) {
            const cached = getCachedPromoAnalytics();
            if (cached && (Date.now() - cached.ts < CACHE_DURATION) && cached.period &&
                cached.period.key === period.key && cached.period.startStr === period.startStr &&
                cached.period.endStr === period.endStr) {
                setActivePromoPeriodButton(cached.period.key);
                renderPromoSummaryTable(cached);
                renderFloristReplacements(cached);
                updateAnalyticsProgress(0, 0);
                return;
            }
            summaryEl.innerHTML = `<div style="text-align:center; padding:25px; color:#9C9CA8; font-family:${AN_FONT}; font-size:14px;">Нажмите «Загрузить аналитику» для просмотра статистики по промокодам</div>`;
            return;
        }

        if (!amoCRMPromoCodes || amoCRMPromoCodes.length === 0) {
            summaryEl.innerHTML = `<div style="text-align:center; padding:25px; color:#A85F0F; font-family:${AN_FONT}; font-size:14px;">Промокоды из amoCRM не загружены. Нажмите «Обновить» вверху вкладки «Промокоды».</div>`;
            return;
        }

        updateAnalyticsProgress(0, 0, 'Обхожу основную воронку');
        try {
            const analytics = await buildPromoAnalytics(period);
            updateAnalyticsProgress(0, 0);
            renderPromoSummaryTable(analytics);
            renderFloristReplacements(analytics);
            const totalLeads = Object.values(analytics.byCode).reduce((s, c) => s + c.leads.length, 0);
            showNotification(`Аналитика промокодов загружена: сделок ${totalLeads}`, 'success');
        } catch (e) {
            console.error('[Аналитика промокодов] Ошибка:', e);
            updateAnalyticsProgress(0, 0);
            summaryEl.innerHTML = `<div style="text-align:center; padding:25px; color:#B23B3B; font-family:${AN_FONT}; font-size:14px;">Ошибка загрузки: ${e.message}</div>`;
            showNotification('Ошибка загрузки аналитики промокодов', 'error');
        }
    }

    // Сводная таблица по всем кодам (строки кликабельны -> детализация)
    function renderPromoSummaryTable(analytics) {
        const summaryEl = document.getElementById('promo-analytics-summary');
        if (!summaryEl) return;

        const rows = Object.values(analytics.byCode)
            .map(c => ({ ...c, metrics: computeCodeMetrics(c.leads) }))
            .filter(c => c.metrics.count > 0)
            .sort((a, b) => b.metrics.count - a.metrics.count);

        // Промокоды без применений за период = значения поля, которых нет среди применённых
        const appliedEnumIds = new Set(rows.map(c => String(c.enumId)));
        const zeroCodes = (amoCRMPromoCodes || [])
            .filter(c => !appliedEnumIds.has(String(c.id)))
            .map(c => parseAmoCRMPromoCode(c.value));
        const zeroCount = zeroCodes.length;
        const totalApplies = rows.reduce((s, c) => s + c.metrics.count, 0);
        const totalBudget = rows.reduce((s, c) => s + c.metrics.sumBudget, 0);

        if (rows.length === 0) {
            summaryEl.innerHTML = `<div style="text-align:center; padding:25px; color:#9C9CA8; font-family:${AN_FONT}; font-size:14px;">За выбранный период сделок с промокодами не найдено</div>`;
            return;
        }

        const rowsHtml = rows.map(c => {
            const m = c.metrics;
            const parsed = parseAmoCRMPromoCode(c.code);
            return `
                <tr class="promo-an-row" data-enum-id="${c.enumId}" style="cursor:pointer; border-bottom:1px solid #FDEFF4; transition:background 0.15s;">
                    <td style="padding:10px 8px; font-family:${AN_FONT}; font-size:13px; color:#16161A; font-weight:600;">${parsed.code}${parsed.description ? ` <span style="color:#9C9CA8; font-weight:400;">(${parsed.description})</span>` : ''}</td>
                    <td style="padding:10px 8px; text-align:center; font-family:${AN_FONT}; font-size:14px; color:#CF356B; font-weight:bold;">${m.count}</td>
                    <td style="padding:10px 8px; text-align:right; font-family:${AN_FONT}; font-size:13px; color:#16161A;">${m.sumBudget.toLocaleString('ru-RU')} ₽</td>
                    <td style="padding:10px 8px; text-align:center; font-family:${AN_FONT}; font-size:13px; color:#237A4C;">${m.conversion.toFixed(1)}% <span style="color:#9C9CA8; font-size:11px;">(${m.won}/${m.count})</span></td>
                </tr>`;
        }).join('');

        summaryEl.innerHTML = `
            <div style="background:white; border-radius:10px; padding:12px; border:2px solid #FDEFF4;">
                <div style="display:flex; gap:15px; flex-wrap:wrap; margin-bottom:10px; font-family:${AN_FONT}; font-size:12px; color:#6E6E7A;">
                    <span>Воронка: <strong style="color:#E6407A;">${analytics.pipelineName || '-'}</strong></span>
                    <span>Промокодов с применением: <strong style="color:#E6407A;">${rows.length}</strong></span>
                    <span>Всего применений: <strong style="color:#E6407A;">${totalApplies}</strong></span>
                    <span>Сумма бюджетов: <strong style="color:#E6407A;">${totalBudget.toLocaleString('ru-RU')} ₽</strong></span>
                </div>
                <table style="width:100%; border-collapse:collapse;">
                    <thead>
                        <tr style="border-bottom:2px solid #E6407A;">
                            <th style="padding:8px; text-align:left; font-family:${AN_FONT}; font-size:12px; color:#E6407A;">Промокод</th>
                            <th style="padding:8px; text-align:center; font-family:${AN_FONT}; font-size:12px; color:#E6407A;">Применений</th>
                            <th style="padding:8px; text-align:right; font-family:${AN_FONT}; font-size:12px; color:#E6407A;">Сумма бюджетов</th>
                            <th style="padding:8px; text-align:center; font-family:${AN_FONT}; font-size:12px; color:#E6407A;">Конверсия</th>
                        </tr>
                    </thead>
                    <tbody>${rowsHtml}</tbody>
                </table>
                ${zeroCount > 0 ? `
                <div style="margin-top:10px;">
                    <button id="promo-an-zero-toggle" style="background:none; border:none; cursor:pointer; padding:0; font-family:${AN_FONT}; font-size:12px; color:#E6407A; text-decoration:underline;">Промокодов без применений за период: ${zeroCount} - показать</button>
                    <div id="promo-an-zero-list" style="display:none; margin-top:8px; padding:10px; background:#FFF7FA; border:1px dashed #E6407A; border-radius:8px;">
                        ${zeroCodes.map(p => `<span style="display:inline-block; margin:3px 5px 3px 0; padding:3px 8px; background:#fff; border:1px solid #FDEFF4; border-radius:12px; font-size:12px; font-family:${AN_FONT}; color:#6E6E7A;">${p.code}${p.description ? ` <span style="color:#C6C6D0;">(${p.description})</span>` : ''}</span>`).join('')}
                    </div>
                </div>` : ''}
                <div style="margin-top:8px; font-size:11px; color:#C6C6D0; font-family:${AN_FONT};">Нажмите на строку, чтобы увидеть сделки конкретного промокода</div>
            </div>`;

        summaryEl.querySelectorAll('.promo-an-row').forEach(row => {
            row.addEventListener('click', () => renderPromoCodeDetails(row.dataset.enumId, analytics));
        });

        // Кнопка «показать/скрыть» список промокодов без применений
        const zeroToggle = document.getElementById('promo-an-zero-toggle');
        if (zeroToggle) {
            zeroToggle.addEventListener('click', () => {
                const list = document.getElementById('promo-an-zero-list');
                if (!list) return;
                const shown = list.style.display !== 'none';
                list.style.display = shown ? 'none' : 'block';
                zeroToggle.textContent = `Промокодов без применений за период: ${zeroCount} - ${shown ? 'показать' : 'скрыть'}`;
            });
        }
    }

    // Детализация: список сделок конкретного кода со ссылками
    function renderPromoCodeDetails(enumId, analytics) {
        const detailsEl = document.getElementById('promo-analytics-details');
        if (!detailsEl) return;

        const entry = analytics.byCode[enumId];
        if (!entry) { detailsEl.innerHTML = ''; return; }

        const domain = window.location.hostname;
        const statusMap = analytics.statusMap || {};
        const parsed = parseAmoCRMPromoCode(entry.code);
        const leads = (entry.leads || []).slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

        if (leads.length === 0) {
            detailsEl.innerHTML = `<div style="text-align:center; padding:20px; color:#9C9CA8; font-family:${AN_FONT}; font-size:13px;">Сделок не найдено</div>`;
            return;
        }

        const items = leads.map(l => {
            const url = `https://${domain}/leads/detail/${l.id}`;
            const stage = statusMap[l.status_id] || ('Этап ' + l.status_id);
            const isWon = l.status_id === AMO_STATUS_WON;
            const isLost = l.status_id === AMO_STATUS_LOST;
            const stageColor = isWon ? '#237A4C' : isLost ? '#B23B3B' : '#C77A18';
            const dateStr = l.created_at ? formatDate(l.created_at * 1000) : '';
            return `
                <div style="background:#fff; border-left:4px solid ${stageColor}; border-radius:8px; padding:12px; margin-bottom:8px;">
                    <div style="display:flex; justify-content:space-between; align-items:start; gap:10px;">
                        <div style="flex:1;">
                            <div style="font-size:14px; font-family:${AN_FONT};"><a href="${url}" target="_blank" style="color:#E6407A; text-decoration:none; font-weight:600;" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${l.name}</a></div>
                            <div style="font-size:12px; color:#6E6E7A; font-family:${AN_FONT}; margin-top:4px;">${stage} • ${analytics.pipelineName || ''}</div>
                            <div style="font-size:11px; color:#9C9CA8; font-family:${AN_FONT}; margin-top:3px;">${dateStr}</div>
                        </div>
                        <div style="text-align:right; font-size:14px; font-weight:bold; color:#16161A; font-family:${AN_FONT}; white-space:nowrap;">${(Number(l.price) || 0).toLocaleString('ru-RU')} ₽</div>
                    </div>
                </div>`;
        }).join('');

        detailsEl.innerHTML = `
            <div style="background:#FDEFF4; border-radius:10px; padding:15px; border:2px solid #E6407A;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                    <h4 style="margin:0; font-size:15px; color:#E6407A; font-family:${AN_FONT};">Сделки по промокоду «${parsed.code}» (${leads.length})</h4>
                    <button id="promo-an-close-details" style="background:#E6407A; color:white; border:none; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:12px; font-family:${AN_FONT};">Скрыть</button>
                </div>
                <div style="max-height:400px; overflow-y:auto;">${items}</div>
            </div>`;

        const closeBtn = document.getElementById('promo-an-close-details');
        if (closeBtn) closeBtn.onclick = () => { detailsEl.innerHTML = ''; };
        detailsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    // Отдельный блок «Замены по флористам»: берёт сделки промокода «замена»
    // и группирует их по флористу, который изначально собирал букет.
    function renderFloristReplacements(analytics) {
        const summaryEl = document.getElementById('promo-florist-summary');
        const detailsEl = document.getElementById('promo-florist-details');
        if (!summaryEl) return;
        if (detailsEl) detailsEl.innerHTML = '';

        // Находим запись промокода «замена» среди применённых кодов (регистронезависимо)
        const entry = Object.values(analytics.byCode).find(c => {
            const parsed = parseAmoCRMPromoCode(c.code);
            return (parsed.code || '').trim().toLowerCase() === REPLACEMENT_CODE;
        });

        const wrap = (inner) => `
            <div style="background:#FCF4E8; border-radius:12px; padding:20px; border:2px solid #F0D8B0;">
                <h3 style="margin:0 0 12px 0; font-size:17px; color:#C77A18; font-family:${AN_FONT}; display:flex; align-items:center; gap:8px;">Замены по флористам</h3>
                ${inner}
            </div>`;

        if (!entry || !entry.leads || entry.leads.length === 0) {
            summaryEl.innerHTML = wrap(`<div style="text-align:center; padding:15px; color:#9C9CA8; font-family:${AN_FONT}; font-size:14px;">За выбранный период сделок с промокодом «замена» не найдено</div>`);
            return;
        }

        // Группируем сделки-замены по флористу
        const byFlorist = {};
        entry.leads.forEach(l => {
            const name = (l.florist && String(l.florist).trim()) || 'Не указан';
            if (!byFlorist[name]) byFlorist[name] = [];
            byFlorist[name].push(l);
        });

        const rows = Object.keys(byFlorist)
            .map(name => ({ name, leads: byFlorist[name], metrics: computeCodeMetrics(byFlorist[name]) }))
            .sort((a, b) => b.metrics.count - a.metrics.count);

        const totalReplacements = entry.leads.length;
        const totalBudget = rows.reduce((s, r) => s + r.metrics.sumBudget, 0);

        const rowsHtml = rows.map(r => {
            const isUnknown = r.name === 'Не указан';
            return `
                <tr class="promo-florist-row" data-florist="${encodeURIComponent(r.name)}" style="cursor:pointer; border-bottom:1px solid #FFE0B2; transition:background 0.15s;">
                    <td style="padding:10px 8px; font-family:${AN_FONT}; font-size:13px; color:${isUnknown ? '#9C9CA8' : '#16161A'}; font-weight:600;">${r.name}</td>
                    <td style="padding:10px 8px; text-align:center; font-family:${AN_FONT}; font-size:14px; color:#C77A18; font-weight:bold;">${r.metrics.count}</td>
                    <td style="padding:10px 8px; text-align:right; font-family:${AN_FONT}; font-size:13px; color:#16161A;">${r.metrics.sumBudget.toLocaleString('ru-RU')} ₽</td>
                </tr>`;
        }).join('');

        summaryEl.innerHTML = wrap(`
            <div style="display:flex; gap:15px; flex-wrap:wrap; margin-bottom:10px; font-family:${AN_FONT}; font-size:12px; color:#6E6E7A;">
                <span>Флористов с заменами: <strong style="color:#C77A18;">${rows.length}</strong></span>
                <span>Всего замен: <strong style="color:#C77A18;">${totalReplacements}</strong></span>
                <span>Сумма бюджетов: <strong style="color:#C77A18;">${totalBudget.toLocaleString('ru-RU')} ₽</strong></span>
            </div>
            <table style="width:100%; border-collapse:collapse; background:#fff; border-radius:8px;">
                <thead>
                    <tr style="border-bottom:2px solid #F0D8B0;">
                        <th style="padding:8px; text-align:left; font-family:${AN_FONT}; font-size:12px; color:#C77A18;">Флорист</th>
                        <th style="padding:8px; text-align:center; font-family:${AN_FONT}; font-size:12px; color:#C77A18;">Замен</th>
                        <th style="padding:8px; text-align:right; font-family:${AN_FONT}; font-size:12px; color:#C77A18;">Сумма бюджетов</th>
                    </tr>
                </thead>
                <tbody>${rowsHtml}</tbody>
            </table>
            <div style="margin-top:8px; font-size:11px; color:#C6C6D0; font-family:${AN_FONT};">Нажмите на флориста, чтобы увидеть сделки, по которым были замены</div>`);

        summaryEl.querySelectorAll('.promo-florist-row').forEach(row => {
            row.addEventListener('click', () => {
                const name = decodeURIComponent(row.dataset.florist);
                renderFloristDetails(name, byFlorist[name] || [], analytics);
            });
        });
    }

    // Детализация: список сделок-замен конкретного флориста со ссылками
    function renderFloristDetails(floristName, leads, analytics) {
        const detailsEl = document.getElementById('promo-florist-details');
        if (!detailsEl) return;

        const domain = window.location.hostname;
        const statusMap = analytics.statusMap || {};
        const sorted = (leads || []).slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));

        if (sorted.length === 0) {
            detailsEl.innerHTML = `<div style="text-align:center; padding:20px; color:#9C9CA8; font-family:${AN_FONT}; font-size:13px;">Сделок не найдено</div>`;
            return;
        }

        const items = sorted.map(l => {
            const url = `https://${domain}/leads/detail/${l.id}`;
            const stage = statusMap[l.status_id] || ('Этап ' + l.status_id);
            const isWon = l.status_id === AMO_STATUS_WON;
            const isLost = l.status_id === AMO_STATUS_LOST;
            const stageColor = isWon ? '#237A4C' : isLost ? '#B23B3B' : '#C77A18';
            const dateStr = l.created_at ? formatDate(l.created_at * 1000) : '';
            return `
                <div style="background:#fff; border-left:4px solid ${stageColor}; border-radius:8px; padding:12px; margin-bottom:8px;">
                    <div style="display:flex; justify-content:space-between; align-items:start; gap:10px;">
                        <div style="flex:1;">
                            <div style="font-size:14px; font-family:${AN_FONT};"><a href="${url}" target="_blank" style="color:#C77A18; text-decoration:none; font-weight:600;" onmouseover="this.style.textDecoration='underline'" onmouseout="this.style.textDecoration='none'">${l.name}</a></div>
                            <div style="font-size:12px; color:#6E6E7A; font-family:${AN_FONT}; margin-top:4px;">${stage} • ${analytics.pipelineName || ''}</div>
                            <div style="font-size:11px; color:#9C9CA8; font-family:${AN_FONT}; margin-top:3px;">${dateStr}</div>
                        </div>
                        <div style="text-align:right; font-size:14px; font-weight:bold; color:#16161A; font-family:${AN_FONT}; white-space:nowrap;">${(Number(l.price) || 0).toLocaleString('ru-RU')} ₽</div>
                    </div>
                </div>`;
        }).join('');

        detailsEl.innerHTML = `
            <div style="background:#FCF4E8; border-radius:10px; padding:15px; border:2px solid #F0D8B0;">
                <div style="display:flex; justify-content:space-between; align-items:center; margin-bottom:10px;">
                    <h4 style="margin:0; font-size:15px; color:#C77A18; font-family:${AN_FONT};">Замены флориста «${floristName}» (${sorted.length})</h4>
                    <button id="promo-florist-close-details" style="background:#C77A18; color:white; border:none; border-radius:6px; padding:4px 10px; cursor:pointer; font-size:12px; font-family:${AN_FONT};">Скрыть</button>
                </div>
                <div style="max-height:400px; overflow-y:auto;">${items}</div>
            </div>`;

        const closeBtn = document.getElementById('promo-florist-close-details');
        if (closeBtn) closeBtn.onclick = () => { detailsEl.innerHTML = ''; };
        detailsEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }

    async function updateUsageCounter(code, phone, leadUrl) {
        if (!webAppUrl) {
            console.warn('[Промокоды] updateUsageCounter: webAppUrl не настроен');
            return;
        }

        console.log('[Промокоды] updateUsageCounter вызван:', {
            code: code,
            phone: phone,
            phoneClean: phone ? phone.replace(/\D/g, '') : null,
            leadUrl: leadUrl
        });

        try {
            const response = await makeGoogleScriptRequest('POST', {
                action: 'updateUsage',
                code: code,
                phone: phone,
                leadUrl: leadUrl || ''
            });

            console.log('[Промокоды] Ответ от сервера updateUsage:', response);

            if (response.success) {
                if (response.bindingFound) {
                    console.log('[Промокоды] Использование привязано к телефону');
                } else {
                    console.warn('[Промокоды] Телефон НЕ найден в привязках!', response.debug);
                    showNotification('Внимание: телефон не найден в списке сотрудников промокода', 'warning');
                }
                // forceRefresh=true чтобы загрузить актуальные данные после обновления счётчика
                await syncWithGoogleSheet(true, true);
            } else {
                console.error('[Промокоды] Ошибка от сервера:', response);
            }
        } catch (error) {
            console.error('[Промокоды] Ошибка обновления счетчика:', error);
            throw error;
        }
    }

    async function deleteGooglePromoCode(code) {
        console.log('deleteGooglePromoCode вызвана с кодом:', code);

        if (!loyaltyMe) await loadLoyaltyMe().catch(() => null);
        if (!isLoyaltyAdmin()) {
            showNotification('Для удаления промокодов нужен токен администратора (вкладка «Настройки»)', 'warning');
            return;
        }
        
        if (!confirm(`Вы уверены, что хотите удалить промокод "${code}" из базы промокодов?`)) {
            console.log('Пользователь отменил удаление');
            return;
        }

        if (!webAppUrl) {
            console.error('Web App URL не настроен');
            showNotification('Не задан адрес сервера промокодов', 'warning');
            return;
        }

        console.log('Отправляю запрос на удаление...');
        showNotification('Удаляю промокод...', 'info');

        try {
            const response = await makeGoogleScriptRequest('POST', {
                action: 'delete',
                code: code
            });

            console.log('Ответ от сервера:', response);

            if (response.success) {
                promoCodesCache = promoCodesCache.filter(p => p.code.toUpperCase() !== code.toUpperCase());
                cachePromoCodes(promoCodesCache);
                
                showNotification('Промокод удалён из базы', 'success');
                
                switchTab('list');
            } else {
                console.error('Ошибка от сервера:', response.error);
                showNotification(`Ошибка: ${response.error || 'Не удалось удалить промокод'}`, 'error');
            }
        } catch (error) {
            console.error('Ошибка удаления промокода:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }

    async function deleteAmoCRMPromoCode(code, enumId) {
        if (!loyaltyMe) await loadLoyaltyMe().catch(() => null);
        if (!isLoyaltyAdmin()) {
            showNotification('Для удаления промокодов нужен токен администратора (вкладка «Настройки»)', 'warning');
            return;
        }
        
        if (!confirm(`Вы уверены, что хотите удалить промокод "${code}"?\n\nВнимание: Промокод будет удалён из поля сделки amoCRM и из базы промокодов.`)) {
            return;
        }

        showNotification('Удаляю промокод...', 'info');

        try {
            await withPromoFieldLock(() => removePromoEnum(enumId));

            amoCRMPromoCodes = amoCRMPromoCodes.filter(p => p.id !== enumId);
            cacheAmoCRMPromoCodes(amoCRMPromoCodes);

            if (webAppUrl) {
                const parsed = parseAmoCRMPromoCode(code);
                const cleanCode = parsed.code;
                
                try {
                    const deleteFromGoogleResponse = await makeGoogleScriptRequest('POST', {
                        action: 'delete',
                        code: cleanCode
                    });
                    
                    if (deleteFromGoogleResponse.success) {
                        console.log('Промокод также удалён из базы');
                        promoCodesCache = promoCodesCache.filter(p => p.code.toUpperCase() !== cleanCode.toUpperCase());
                        cachePromoCodes(promoCodesCache);
                    }
                } catch (googleError) {
                    console.warn('Не удалось удалить промокод из базы:', googleError);
                }
            }
            
            showNotification('Промокод удалён из amoCRM и из базы', 'success');
            
            switchTab('list');

        } catch (error) {
            console.error('Ошибка удаления из amoCRM:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }

    // Удаление варианта из поля промокода (вызывать только через withPromoFieldLock)
    async function removePromoEnum(enumId) {
        const fieldUrl = `${window.location.origin}/api/v4/leads/custom_fields/${PROMO_FIELD_ID}`;

        const getResponse = await fetch(fieldUrl, {
            method: 'GET',
            headers: {
                'Content-Type': 'application/json'
            }
        });

        if (!getResponse.ok) {
            throw new Error(`Ошибка получения поля: HTTP ${getResponse.status}`);
        }

        const fieldData = await getResponse.json();
        const existingEnums = fieldData.enums || [];

        const updatedEnums = existingEnums.filter(e => e.id !== enumId);

        const updateResponse = await fetch(fieldUrl, {
            method: 'PATCH',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({
                enums: updatedEnums
            })
        });

        if (!updateResponse.ok) {
            throw new Error(`Ошибка удаления промокода: HTTP ${updateResponse.status}`);
        }
    }

    function loadCurrentBonusPoints() {
        const bonusInput = document.querySelector(`input[name="CFV[${BONUS_FIELD_ID}]"]`);
        
        if (bonusInput && bonusInput.value) {
            currentBonusPoints = parseFloat(bonusInput.value) || 0;
        } else {
            currentBonusPoints = 0;
        }
        
        const firstNameInput = document.querySelector('input[name="contact[FN]"]');
        const lastNameInput = document.querySelector('input[name="contact[LN]"]');
        
        if (firstNameInput || lastNameInput) {
            const firstName = firstNameInput?.value || '';
            const lastName = lastNameInput?.value || '';
            currentContactName = `${firstName} ${lastName}`.trim() || 'Без имени';
        } else {
            currentContactName = 'Без имени';
        }
        
        const leadIdMatch = window.location.href.match(/\/leads\/detail\/(\d+)/);
        if (leadIdMatch) {
            const leadId = leadIdMatch[1];
            fetchContactIdFromLead(leadId);
        }
    }

    async function fetchContactIdFromLead(leadId) {
        try {
            const domain = window.location.hostname;
            const apiUrl = `https://${domain}/api/v4/leads/${leadId}?with=contacts`;
            
            const response = await fetch(apiUrl, {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/json'
                }
            });

            if (response.ok) {
                const data = await response.json();
                if (data._embedded && data._embedded.contacts && data._embedded.contacts.length > 0) {
                    const contact = data._embedded.contacts[0];
                    currentContactId = contact.id;
                    await fetchBonusPointsFromAPI();
                }
            }
        } catch (error) {
            console.error('Ошибка получения ID контакта:', error);
        }
    }

    async function fetchBonusPointsFromAPI() {
        if (!currentContactId) return;

        try {
            const domain = window.location.hostname;
            const apiUrl = `https://${domain}/api/v4/contacts/${currentContactId}`;
            
            const response = await fetch(apiUrl, {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/json'
                }
            });

            if (response.ok) {
                const data = await response.json();
                if (data.custom_fields_values) {
                    const bonusField = data.custom_fields_values.find(field => field.field_id === BONUS_FIELD_ID);
                    if (bonusField && bonusField.values && bonusField.values.length > 0) {
                        currentBonusPoints = parseFloat(bonusField.values[0].value) || 0;
                    }
                }
            }
        } catch (error) {
            console.error('Ошибка получения баллов из API:', error);
        }
    }

    async function modifyBonusPoints(action, inputId = 'bonus-points-input', resultId = 'bonus-result') {
        const resultDiv = document.getElementById(resultId);

        // Проверка роли: прямое начисление требует токен администратора, списание - нет
        if (action === 'add') {
            if (!loyaltyMe) await loadLoyaltyMe().catch(() => null);
            if (!isLoyaltyAdmin()) {
                showResult(resultDiv, 'Для прямого начисления баллов нужен токен администратора (вкладка «Настройки»)', 'warning');
                return;
            }
        }

        if (!currentContactId) {
            showResult(resultDiv, 'Контакт не определен. Откройте сделку с привязанным контактом.', 'error');
            return;
        }

        const pointsInput = document.getElementById(inputId);
        const points = parseFloat(pointsInput.value);

        if (!points || points <= 0) {
            showResult(resultDiv, 'Введите корректное количество баллов', 'warning');
            return;
        }

        let newBalance;
        if (action === 'add') {
            newBalance = currentBonusPoints + points;
        } else if (action === 'subtract') {
            newBalance = currentBonusPoints - points;
            if (newBalance < 0) {
                showResult(resultDiv, 'Недостаточно баллов для списания', 'error');
                return;
            }
        }

        showResult(resultDiv, 'Обновляю баланс баллов...', 'info');

        try {
            const domain = window.location.hostname;
            const apiUrl = `https://${domain}/api/v4/contacts/${currentContactId}`;
            
            const payload = {
                custom_fields_values: [
                    {
                        field_id: BONUS_FIELD_ID,
                        values: [
                            {
                                value: newBalance.toFixed(2)
                            }
                        ]
                    }
                ]
            };

            const response = await fetch(apiUrl, {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });

            if (response.ok) {
                currentBonusPoints = newBalance;
                
                const displayElement = document.getElementById('current-bonus-display');
                if (displayElement) {
                    displayElement.textContent = newBalance.toFixed(2);
                }
                
                const contactInfoElement = document.getElementById('contact-info');
                if (contactInfoElement && currentContactName) {
                    contactInfoElement.textContent = currentContactName;
                }
                
                const domInput = document.querySelector(`input[name="CFV[${BONUS_FIELD_ID}]"]`);
                if (domInput) {
                    domInput.value = newBalance.toFixed(2);
                }
                
                pointsInput.value = '';
                
                const actionText = action === 'add' ? 'начислено' : 'списано';
                const transactionType = action === 'add' ? 'начисление' : 'списание';
                const leadIdMatch = window.location.href.match(/\/leads\/detail\/(\d+)/);
                const leadId = leadIdMatch ? leadIdMatch[1] : '';
                const leadName = document.querySelector('.card-name__name')?.textContent || '';
                const txSource = isLoyaltyAdmin() ? 'админ' : 'менеджер';

                let resultMsg = `Успешно ${actionText} ${points.toFixed(2)} баллов. Новый баланс: ${newBalance.toFixed(2)}`;
                let resultKind = 'success';

                // Уменьшение бюджета сделки при списании баллов (замена кнопки F5 "Списать бонусы")
                const deductCb = document.getElementById('bonus-deduct-budget');
                if (action === 'subtract' && leadId && resultId === 'subtract-result' && deductCb && deductCb.checked) {
                    try {
                        const leadResp = await fetch(`https://${domain}/api/v4/leads/${leadId}`, { method: 'GET' });
                        if (!leadResp.ok) {
                            throw new Error(`HTTP ${leadResp.status}`);
                        }
                        const leadData = await leadResp.json();
                        const oldPrice = Number(leadData.price || 0);
                        const newPrice = Math.max(0, Math.round(oldPrice - points));
                        const patchResp = await fetch(`https://${domain}/api/v4/leads/${leadId}`, {
                            method: 'PATCH',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ price: newPrice })
                        });
                        if (!patchResp.ok) {
                            throw new Error(`HTTP ${patchResp.status}`);
                        }
                        const budgetInput = document.querySelector('input[name="lead[PRICE]"]');
                        if (budgetInput) {
                            budgetInput.value = String(newPrice);
                            budgetInput.dispatchEvent(new Event('change', { bubbles: true }));
                        }
                        const budgetSpan = document.querySelector('.card-budget__value');
                        if (budgetSpan) {
                            budgetSpan.textContent = newPrice.toLocaleString('ru-RU');
                        }
                        resultMsg += `. Бюджет сделки обновлён: ${oldPrice} -> ${newPrice}`;
                    } catch (budgetErr) {
                        console.error('Ошибка обновления бюджета сделки:', budgetErr);
                        resultMsg += `. Баллы списаны, но бюджет сделки не удалось обновить автоматически (${budgetErr.message}) - поправьте вручную`;
                        resultKind = 'warning';
                    }
                }

                showResult(resultDiv, resultMsg, resultKind);
                showNotification(`Баллы успешно ${actionText}!`, resultKind);

                await logBonusTransaction(transactionType, points, currentContactId, currentContactName, leadId, leadName, txSource);
            } else {
                const errorText = await response.text();
                console.error('Ошибка обновления баллов:', errorText);
                showResult(resultDiv, `Ошибка обновления баллов: HTTP ${response.status}`, 'error');
            }
        } catch (error) {
            console.error('Ошибка изменения баллов:', error);
            showResult(resultDiv, `Ошибка: ${error.message}`, 'error');
        }
    }

    // Дата заявки приходит из таблицы ISO-строкой ("2026-09-11T11:22:25.000Z"),
    // показывать её как есть нельзя - переводим в привычный вид
    function formatRequestDate(value) {
        const ts = parseTransactionDate(value);
        if (!isFinite(ts)) return value || '';
        return new Date(ts).toLocaleString('ru-RU', {
            day: '2-digit', month: '2-digit', year: 'numeric',
            hour: '2-digit', minute: '2-digit'
        });
    }

    function renderBonusRequestsList() {
        if (bonusRequestsCache.length === 0) {
            return `<div style="text-align: center; padding: 40px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                <div style="font-size: 48px; margin-bottom: 15px;"></div>
                <div style="font-size: 16px; margin-bottom: 10px;">Заявок пока нет</div>
                <div style="font-size: 14px;">Нажмите «Синхронизировать», чтобы загрузить заявки</div>
            </div>`;
        }
        
        // Новые заявки сверху: в Google Таблице строки идут в порядке добавления,
        // поэтому свежие заявки оказывались в самом низу списка
        const requests = bonusRequestsCache
            .slice()
            .sort((a, b) => parseTransactionDate(b.createdAt) - parseTransactionDate(a.createdAt));

        return requests.map(request => {
            const statusColors = {
                'ожидает': { bg: '#FCF4E8', text: '#856404' },
                'одобрено': { bg: '#E6F4EC', text: '#1E6B44' },
                'отклонено': { bg: '#FBECEC', text: '#721c24' }
            };
            
            const statusStyle = statusColors[request.status] || statusColors['ожидает'];
            
            return `
                <div style="background: #FAFAFB; border: 1px solid #E7E7EC; border-radius: 10px; padding: 15px; margin-bottom: 15px;">
                    <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 10px;">
                        <div style="flex: 1;">
                            <div style="font-size: 16px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-bottom: 5px;">
                                ${request.contactName || 'Без имени'} 
                                <span style="font-size: 20px; color: #E6407A; margin-left: 10px;">+${request.points}</span>
                            </div>
                            <div style="font-size: 12px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                                ${formatRequestDate(request.createdAt)} • ${request.manager || 'Неизвестный менеджер'}
                            </div>
                        </div>
                        <div style="display: inline-block; padding: 5px 12px; background: ${statusStyle.bg}; color: ${statusStyle.text}; border-radius: 15px; font-size: 12px; font-weight: 600; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            ${request.status}
                        </div>
                    </div>
                    
                    <div style="background: white; padding: 10px; border-radius: 10px; margin-bottom: 10px;">
                        <div style="font-size: 13px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            <strong>Причина:</strong> ${request.reason}
                        </div>
                    </div>
                    
                    <div style="display: flex; justify-content: space-between; align-items: center;">
                        <a href="${request.leadUrl}" target="_blank" style="
                            font-size: 12px;
                            color: #E6407A;
                            text-decoration: none;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            font-weight: 600;
                        ">Перейти в сделку</a>
                        
                        ${isLoyaltyAdmin() && request.status === 'ожидает' ? `
                            <div style="display: flex; gap: 10px;">
                                <button class="approve-request-btn" data-request-id="${request.requestId}" data-contact-id="${request.contactId}" data-points="${request.points}" style="
                                    padding: 8px 16px;
                                    background: #2E9E63;
                                    color: white;
                                    border: none;
                                    border-radius: 10px;
                                    cursor: pointer;
                                    font-size: 13px;
                                    font-weight: 600;
                                    font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                                    transition: all 0.2s;
                                ">Одобрить</button>
                                
                                <button class="reject-request-btn" data-request-id="${request.requestId}" style="
                                    padding: 8px 16px;
                                    background: #D64545;
                                    color: white;
                                    border: none;
                                    border-radius: 10px;
                                    cursor: pointer;
                                    font-size: 13px;
                                    font-weight: 600;
                                    font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                                    transition: all 0.2s;
                                ">Отклонить</button>
                            </div>
                        ` : ''}
                    </div>
                </div>
            `;
        }).join('');
    }
    
    function attachBonusRequestsButtonsListeners() {
        const approveButtons = document.querySelectorAll('.approve-request-btn');
        const rejectButtons = document.querySelectorAll('.reject-request-btn');
        
        approveButtons.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const requestId = btn.getAttribute('data-request-id');
                const contactId = btn.getAttribute('data-contact-id');
                const points = parseFloat(btn.getAttribute('data-points'));
                await approveBonusRequest(requestId, contactId, points);
            });
        });
        
        rejectButtons.forEach(btn => {
            btn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const requestId = btn.getAttribute('data-request-id');
                await rejectBonusRequest(requestId);
            });
        });
    }

    let analyticsCache = {
        totalAdded: 0,
        totalSubtracted: 0,
        totalAddedRub: 0,
        totalSubtractedRub: 0,
        avgAdded: 0,
        avgAddedRub: 0,
        avgSubtracted: 0,
        avgSubtractedRub: 0,
        countAdded: 0,
        countSubtracted: 0,
        f5Added: 0,
        f5AddedRub: 0,
        adminOperations: 0,
        adminOperationsRub: 0,
        transactions: []
    };

    function renderAnalyticsTab(container) {
        const today = new Date();
        const todayStr = formatDateForInput(today);
        
        container.innerHTML = `
            <div style="max-width: 1000px; margin: 0 auto;">
                <div style="background: white; padding: 20px; border-radius: 12px; margin-bottom: 20px; border: 1px solid #E7E7EC;">
                    <h3 style="margin: 0 0 20px 0; font-size: 18px; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Выберите период и фильтры</h3>
                    
                    <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 15px;">
                        <button class="period-btn is-active" data-period="today" style="
                            padding: 12px;
                            background: #E6407A;
                            color: white;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 14px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            transition: all 0.2s;
                        ">Сегодня</button>
                        
                        <button class="period-btn" data-period="week" style="
                            padding: 12px;
                            background: #F7F7F9;
                            color: #6E6E7A;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 14px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            transition: all 0.2s;
                        ">Неделя</button>
                        
                        <button class="period-btn" data-period="month" style="
                            padding: 12px;
                            background: #F7F7F9;
                            color: #6E6E7A;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 14px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            transition: all 0.2s;
                        ">Месяц</button>
                        
                        <button class="period-btn" data-period="custom" style="
                            padding: 12px;
                            background: #F7F7F9;
                            color: #6E6E7A;
                            border: none;
                            border-radius: 10px;
                            cursor: pointer;
                            font-size: 14px;
                            font-weight: 600;
                            font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                            transition: all 0.2s;
                        ">Произвольный</button>
                    </div>
                    
                    <div style="margin-bottom: 20px;">
                        <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Источник:</label>
                        <select id="source-filter" style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            <option value="all">Все источники</option>
                            <option value="F5">Автоматические (Триггеры F5)</option>
                            <option value="админ">Ручные (Администратор)</option>
                        </select>
                    </div>
                    
                    <div id="custom-period-block" style="display: none; margin-bottom: 20px;">
                        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px;">
                            <div>
                                <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Начало периода:</label>
                                <input type="date" id="custom-start-date" value="${todayStr}"
                                    style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            </div>
                            <div>
                                <label style="display: block; margin-bottom: 8px; font-weight: 600; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Конец периода:</label>
                                <input type="date" id="custom-end-date" value="${todayStr}"
                                    style="width: 100%; padding: 12px; border: 1px solid #E7E7EC; border-radius: 10px; font-size: 14px; box-sizing: border-box; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            </div>
                        </div>
                    </div>
                    
                    <button id="load-analytics-btn" style="
                        width: 100%;
                        padding: 15px;
                        background: #E6407A;
                        color: white;
                        border: none;
                        border-radius: 10px;
                        cursor: pointer;
                        font-size: 16px;
                        font-weight: 600;
                        font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;
                        transition: all 0.3s cubic-bezier(0.4, 0, 0.2, 1);
                    ">Загрузить аналитику</button>
                </div>
                
                <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px; margin-bottom: 20px;">
                    <div style="background: #EAF6F0; padding: 22px; border-radius: 14px; text-align: center;">
                        <div style="font-size: 14px; color: #237A4C; margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.9;">Начислено</div>
                        <div id="total-added-display" style="font-size: 32px; font-weight: 700; color: #237A4C; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            0
                        </div>
                        <div style="font-size: 14px; color: #237A4C; margin-top: 4px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.8;" id="total-added-rub">0 ₽</div>
                    </div>
                    
                    <div style="background: #FBECEC; padding: 22px; border-radius: 14px; text-align: center;">
                        <div style="font-size: 14px; color: #B23B3B; margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.9;">Списано</div>
                        <div id="total-subtracted-display" style="font-size: 32px; font-weight: 700; color: #B23B3B; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            0
                        </div>
                        <div style="font-size: 14px; color: #B23B3B; margin-top: 4px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.8;" id="total-subtracted-rub">0 ₽</div>
                    </div>
                    
                    <div style="background: #EDF3FC; padding: 22px; border-radius: 14px; text-align: center;">
                        <div style="font-size: 14px; color: #3169BC; margin-bottom: 8px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.9;">Итого баллов</div>
                        <div id="total-balance-display" style="font-size: 32px; font-weight: 700; color: #3169BC; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            0
                        </div>
                        <div style="font-size: 14px; color: #3169BC; margin-top: 4px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; opacity: 0.8;" id="total-balance-rub">0 ₽</div>
                    </div>
                </div>
                
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px; margin-bottom: 30px;">
                    <div style="background: #F7F7F9; padding: 20px; border-radius: 14px;">
                        <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Автоматические начисления (F5)</div>
                        <div id="f5-added-display" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                        <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="f5-added-rub">0 ₽</div>
                        <div style="font-size: 11px; color: #9C9CA8; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="count-f5">Транзакций: 0</div>
                    </div>
                    
                    <div style="background: #F7F7F9; padding: 20px; border-radius: 14px;">
                        <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Ручные операции (Админ)</div>
                        <div id="admin-operations-display" style="font-size: 28px; font-weight: 700; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                        <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="admin-operations-rub">0 ₽</div>
                        <div style="font-size: 11px; color: #9C9CA8; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="count-admin">Транзакций: 0</div>
                    </div>
                </div>
                
                <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px; margin-bottom: 30px;">
                    <div style="background: #F7F7F9; padding: 20px; border-radius: 14px;">
                        <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Среднее начисление</div>
                        <div id="avg-added-display" style="font-size: 28px; font-weight: 600; color: #2E9E63; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                        <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="avg-added-rub">0 ₽</div>
                        <div style="font-size: 11px; color: #9C9CA8; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="count-added">Транзакций: 0</div>
                    </div>
                    
                    <div style="background: #F7F7F9; padding: 20px; border-radius: 14px;">
                        <div style="font-size: 13px; color: #6E6E7A; margin-bottom: 10px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">Среднее списание</div>
                        <div id="avg-subtracted-display" style="font-size: 28px; font-weight: 600; color: #D64545; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">0</div>
                        <div style="font-size: 12px; color: #9C9CA8; margin-top: 3px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="avg-subtracted-rub">0 ₽</div>
                        <div style="font-size: 11px; color: #9C9CA8; margin-top: 5px; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;" id="count-subtracted">Транзакций: 0</div>
                    </div>
                </div>
                
                <div style="background: white; padding: 20px; border-radius: 12px; border: 1px solid #E7E7EC;">
                    <h3 style="margin: 0 0 20px 0; font-size: 18px; color: #16161A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">История транзакций</h3>
                    
                    <div id="analytics-transactions-list" style="max-height: 500px; overflow-y: auto;">
                        <div style="text-align: center; padding: 40px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            <div style="font-size: 48px; margin-bottom: 15px;"></div>
                            <div style="font-size: 16px;">Нажмите "Загрузить аналитику" для просмотра данных</div>
                        </div>
                    </div>
                </div>
            </div>
        `;
        
        const periodButtons = container.querySelectorAll('.period-btn');
        periodButtons.forEach(btn => {
            btn.addEventListener('click', () => {
                periodButtons.forEach(b => {
                    b.classList.remove('is-active');
                    b.style.background = '#F7F7F9';
                    b.style.color = '#6E6E7A';
                });
                btn.classList.add('is-active');
                btn.style.background = '#E6407A';
                btn.style.color = 'white';
                
                const customBlock = document.getElementById('custom-period-block');
                if (btn.dataset.period === 'custom') {
                    customBlock.style.display = 'block';
                } else {
                    customBlock.style.display = 'none';
                }
            });
        });
        
        const loadAnalyticsBtn = document.getElementById('load-analytics-btn');
        loadAnalyticsBtn.onclick = loadAnalytics;

        
        loadAnalytics();
    }

    async function loadAnalytics() {
        if (!webAppUrl) {
            showNotification('Не задан адрес сервера промокодов', 'warning');
            return;
        }
        
        const activePeriod = document.querySelector('.period-btn.is-active');
        const period = activePeriod ? activePeriod.dataset.period : 'today';
        
        let startDate, endDate;
        const today = new Date();
        
        if (period === 'today') {
            startDate = formatDateForInput(today);
            endDate = formatDateForInput(today);
        } else if (period === 'week') {
            const weekAgo = new Date(today);
            weekAgo.setDate(today.getDate() - 7);
            startDate = formatDateForInput(weekAgo);
            endDate = formatDateForInput(today);
        } else if (period === 'month') {
            const monthAgo = new Date(today);
            monthAgo.setMonth(today.getMonth() - 1);
            startDate = formatDateForInput(monthAgo);
            endDate = formatDateForInput(today);
        } else if (period === 'custom') {
            startDate = document.getElementById('custom-start-date').value;
            endDate = document.getElementById('custom-end-date').value;
        }
        
        const sourceFilter = document.getElementById('source-filter')?.value || 'all';
        
        console.log('Загружаю аналитику за период:', startDate, '-', endDate, 'Источник:', sourceFilter);
        showNotification('Загружаю аналитику...', 'info');
        
        try {
            const response = await makeGoogleScriptRequest('GET', { 
                action: 'getAnalytics',
                startDate: startDate,
                endDate: endDate,
                source: sourceFilter
            });
            
            console.log('Ответ от сервера:', response);
            
            if (!response) {
                showNotification('Аналитика: пустой ответ сервера', 'error');
                return;
            }

            // Google Apps Script отдаёт свои сбои как {error: "..."} с кодом 200,
            // раньше такой ответ превращался в безымянную «Ошибку загрузки аналитики»
            if (response.error) {
                console.error('Бэкенд вернул ошибку:', response.error);
                showNotification(`Аналитика: ${response.error}`, 'error');
                return;
            }

            if (response.debug) {
                console.log('Debug info:', response.debug);
            }
            analyticsCache = response;
            updateAnalyticsDisplay();
            const transCount = response.transactions ? response.transactions.length : 0;
            showNotification(`Аналитика загружена: ${transCount} транзакций`, 'success');
        } catch (error) {
            console.error('Ошибка загрузки аналитики:', error);
            const reason = error && error.message ? error.message : String(error);
            showNotification(`Ошибка загрузки аналитики: ${reason}`, 'error');
        }
    }

    function updateAnalyticsDisplay() {
        // Любое поле ответа может не прийти - тогда показываем 0,
        // иначе падал весь блок аналитики целиком
        const num = value => {
            const parsed = typeof value === 'number' ? value : parseFloat(value);
            return isFinite(parsed) ? parsed : 0;
        };

        const addedDisplay = document.getElementById('total-added-display');
        const subtractedDisplay = document.getElementById('total-subtracted-display');
        const balanceDisplay = document.getElementById('total-balance-display');
        const addedRubDisplay = document.getElementById('total-added-rub');
        const subtractedRubDisplay = document.getElementById('total-subtracted-rub');
        const balanceRubDisplay = document.getElementById('total-balance-rub');
        
        if (addedDisplay) addedDisplay.textContent = num(analyticsCache.totalAdded).toFixed(2);
        if (subtractedDisplay) subtractedDisplay.textContent = num(analyticsCache.totalSubtracted).toFixed(2);
        if (balanceDisplay) {
            const balance = num(analyticsCache.totalAdded) - num(analyticsCache.totalSubtracted);
            balanceDisplay.textContent = balance.toFixed(2);
        }
        if (addedRubDisplay) addedRubDisplay.textContent = `${num(analyticsCache.totalAddedRub).toFixed(2)} ₽`;
        if (subtractedRubDisplay) subtractedRubDisplay.textContent = `${num(analyticsCache.totalSubtractedRub).toFixed(2)} ₽`;
        if (balanceRubDisplay) {
            const balanceRub = num(analyticsCache.totalAddedRub) - num(analyticsCache.totalSubtractedRub);
            balanceRubDisplay.textContent = `${balanceRub.toFixed(2)} ₽`;
        }
        
        const f5AddedDisplay = document.getElementById('f5-added-display');
        const f5AddedRubDisplay = document.getElementById('f5-added-rub');
        const adminOpsDisplay = document.getElementById('admin-operations-display');
        const adminOpsRubDisplay = document.getElementById('admin-operations-rub');
        
        if (f5AddedDisplay && analyticsCache.f5Added !== undefined) {
            f5AddedDisplay.textContent = num(analyticsCache.f5Added).toFixed(2);
        }
        if (f5AddedRubDisplay && analyticsCache.f5AddedRub !== undefined) {
            f5AddedRubDisplay.textContent = `${num(analyticsCache.f5AddedRub).toFixed(2)} ₽`;
        }
        if (adminOpsDisplay && analyticsCache.adminOperations !== undefined) {
            adminOpsDisplay.textContent = num(analyticsCache.adminOperations).toFixed(2);
        }
        if (adminOpsRubDisplay && analyticsCache.adminOperationsRub !== undefined) {
            adminOpsRubDisplay.textContent = `${num(analyticsCache.adminOperationsRub).toFixed(2)} ₽`;
        }

        const countF5Display = document.getElementById('count-f5');
        const countAdminDisplay = document.getElementById('count-admin');

        if (countF5Display && analyticsCache.countF5 !== undefined) {
            countF5Display.textContent = `Транзакций: ${analyticsCache.countF5}`;
        }
        if (countAdminDisplay && analyticsCache.countAdmin !== undefined) {
            countAdminDisplay.textContent = `Транзакций: ${analyticsCache.countAdmin}`;
        }

        const avgAddedDisplay = document.getElementById('avg-added-display');
        const avgAddedRubDisplay = document.getElementById('avg-added-rub');
        const countAddedDisplay = document.getElementById('count-added');
        const avgSubtractedDisplay = document.getElementById('avg-subtracted-display');
        const avgSubtractedRubDisplay = document.getElementById('avg-subtracted-rub');
        const countSubtractedDisplay = document.getElementById('count-subtracted');
        
        if (avgAddedDisplay && analyticsCache.avgAdded !== undefined) {
            avgAddedDisplay.textContent = num(analyticsCache.avgAdded).toFixed(2);
        }
        if (avgAddedRubDisplay && analyticsCache.avgAddedRub !== undefined) {
            avgAddedRubDisplay.textContent = `${num(analyticsCache.avgAddedRub).toFixed(2)} ₽`;
        }
        if (countAddedDisplay && analyticsCache.countAdded !== undefined) {
            countAddedDisplay.textContent = `Транзакций: ${analyticsCache.countAdded}`;
        }
        if (avgSubtractedDisplay && analyticsCache.avgSubtracted !== undefined) {
            avgSubtractedDisplay.textContent = num(analyticsCache.avgSubtracted).toFixed(2);
        }
        if (avgSubtractedRubDisplay && analyticsCache.avgSubtractedRub !== undefined) {
            avgSubtractedRubDisplay.textContent = `${num(analyticsCache.avgSubtractedRub).toFixed(2)} ₽`;
        }
        if (countSubtractedDisplay && analyticsCache.countSubtracted !== undefined) {
            countSubtractedDisplay.textContent = `Транзакций: ${analyticsCache.countSubtracted}`;
        }
        
        const transactionsList = document.getElementById('analytics-transactions-list');
        if (transactionsList) {
            transactionsList.innerHTML = renderAnalyticsTransactions();
        }
    }

    // Разбор даты транзакции из таблицы: "07.09.2026, 12:57:42" (секунды необязательны).
    // Штатный new Date() такой формат не понимает, поэтому разбираем вручную.
    // Нераспознанная дата уходит в конец списка, а не всплывает наверх.
    function parseTransactionDate(dateStr) {
        if (!dateStr) return -Infinity;

        const match = String(dateStr).match(/(\d{1,2})\.(\d{1,2})\.(\d{4}),?\s*(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/);
        if (match) {
            const parsed = new Date(
                parseInt(match[3], 10),
                parseInt(match[2], 10) - 1,
                parseInt(match[1], 10),
                parseInt(match[4], 10),
                parseInt(match[5], 10),
                match[6] ? parseInt(match[6], 10) : 0
            );
            if (!isNaN(parsed.getTime())) return parsed.getTime();
        }

        // Запасной вариант на случай ISO-строки
        const fallback = new Date(dateStr);
        return isNaN(fallback.getTime()) ? -Infinity : fallback.getTime();
    }

    function renderAnalyticsTransactions() {
        if (!analyticsCache.transactions || analyticsCache.transactions.length === 0) {
            return `
                <div style="text-align: center; padding: 40px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                    <div style="font-size: 48px; margin-bottom: 15px;"></div>
                    <div style="font-size: 16px;">Транзакций за выбранный период не найдено</div>
                </div>
            `;
        }

        const domain = window.location.hostname;

        // Новые события сверху: порядок строк в таблице хронологию не гарантирует,
        // поэтому сортируем копию массива по фактической дате
        const transactions = analyticsCache.transactions
            .slice()
            .sort((a, b) => parseTransactionDate(b.date) - parseTransactionDate(a.date));

        return transactions.map(transaction => {
            const isAddition = transaction.type === 'начисление';
            const bgColor = isAddition ? '#EAF6F0' : '#ffebee';
            const textColor = isAddition ? '#237A4C' : '#B23B3B';
            const icon = isAddition ? '+': '';
            

            // Формируем ссылку на контакт
            let contactHtml = '';
            if (transaction.contactName || transaction.contactId) {
                const contactName = transaction.contactName || `Контакт ${transaction.contactId}`;
                if (transaction.contactId) {
                    const contactUrl = `https://${domain}/contacts/detail/${transaction.contactId}`;
                    contactHtml = `
                        <div style="font-size: 13px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            <a href="${contactUrl}" target="_blank" style="color: #E6407A; text-decoration: none; font-weight: 600; transition: all 0.2s;" onmouseover="this.style.color='#E6407A'; this.style.textDecoration='underline'" onmouseout="this.style.color='#E6407A'; this.style.textDecoration='none'">${contactName}</a>
                        </div>
                    `;
                } else {
                    contactHtml = `
                        <div style="font-size: 13px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                            ${contactName}
                        </div>
                    `;
                }
            }

            // Формируем ссылку на сделку
            let leadHtml = '';
            if (transaction.leadName || transaction.leadId) {
                const leadName = transaction.leadName || `Сделка ${transaction.leadId}`;
                if (transaction.leadId) {
                    const leadUrl = `https://${domain}/leads/detail/${transaction.leadId}`;
                    leadHtml = `
                        <div style="font-size: 13px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-top: 3px;">
                            <a href="${leadUrl}" target="_blank" style="color: #E6407A; text-decoration: none; font-weight: 600; transition: all 0.2s;" onmouseover="this.style.color='#E6407A'; this.style.textDecoration='underline'" onmouseout="this.style.color='#E6407A'; this.style.textDecoration='none'">${leadName}</a>
                        </div>
                    `;
                } else {
                    leadHtml = `
                        <div style="font-size: 13px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-top: 3px;">
                            ${leadName}
                        </div>
                    `;
                }
            }

            return `
                <div style="background: ${bgColor}; border-radius: 12px; padding: 15px; margin-bottom: 10px;">
                    <div style="display: flex; justify-content: space-between; align-items: start; margin-bottom: 8px;">
                        <div style="flex: 1;">
                            <div style="font-size: 16px; font-weight: 600; color: ${textColor}; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                                ${icon} ${transaction.type} • ${transaction.points} баллов (${transaction.points} ₽)
                            </div>
                            <div style="font-size: 12px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-top: 5px;">
                                ${transaction.date}
                            </div>
                        </div>
                        <div style="text-align: right;">
                            <div style="font-size: 12px; color: #6E6E7A; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif;">
                                ${transaction.source}
                            </div>
                        </div>
                    </div>
                    ${contactHtml}
                    ${leadHtml}
                    ${transaction.manager ? `
                        <div style="font-size: 12px; color: #9C9CA8; font-family: Manrope, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif; margin-top: 5px;">
                            Менеджер: ${transaction.manager}
                        </div>
                    ` : ''}
                </div>
            `;
        }).join('');
    }

    function formatDateForInput(date) {
        const year = date.getFullYear();
        const month = String(date.getMonth() + 1).padStart(2, '0');
        const day = String(date.getDate()).padStart(2, '0');
        return `${year}-${month}-${day}`;
    }
    
    async function createBonusRequest() {
        const pointsInput = document.getElementById('request-points-input');
        const noteInput = document.getElementById('request-note-input');
        const customReasonInput = document.getElementById('custom-reason-input');
        const resultDiv = document.getElementById('request-result');

        const points = parseFloat(pointsInput.value);
        const note = noteInput ? noteInput.value.trim() : '';
        const customReason = customReasonInput ? customReasonInput.value.trim() : '';

        // Собираем выбранные категории
        const selectedCheckboxes = document.querySelectorAll('input[name="reason-category"]:checked');
        const selectedCategories = [];

        selectedCheckboxes.forEach(checkbox => {
            const key = checkbox.value;
            if (key === 'custom') {
                if (customReason) {
                    selectedCategories.push({
                        key: key,
                        label: REASON_CATEGORIES[key].label,
                        customText: customReason
                    });
                }
            } else if (REASON_CATEGORIES[key]) {
                selectedCategories.push({
                    key: key,
                    label: REASON_CATEGORIES[key].label
                });
            }
        });

        if (!points || points <= 0) {
            showResult(resultDiv, 'Введите корректное количество баллов', 'warning');
            return;
        }

        if (selectedCategories.length === 0) {
            showResult(resultDiv, 'Выберите хотя бы одну причину начисления', 'warning');
            return;
        }

        // Проверяем, что если выбрано "Другое", то указан текст
        const customCheckbox = document.getElementById('custom-reason-checkbox');
        if (customCheckbox && customCheckbox.checked && !customReason) {
            showResult(resultDiv, 'Укажите текст для причины "Другое"', 'warning');
            return;
        }

        if (!currentContactId) {
            showResult(resultDiv, 'Контакт не определен. Откройте сделку с привязанным контактом.', 'error');
            return;
        }

        if (!webAppUrl) {
            showResult(resultDiv, 'Не задан адрес сервера промокодов', 'warning');
            return;
        }

        // Формируем текстовое описание причины
        const reasonParts = [];

        // Добавляем выбранные категории
        const categoryLabels = selectedCategories.map(cat => {
            if (cat.customText) {
                return `${cat.label}: ${cat.customText}`;
            }
            return `${cat.label}`;
        });
        if (categoryLabels.length > 0) {
            reasonParts.push(categoryLabels.join('; '));
        }

        // Добавляем примечание если есть
        if (note) {
            reasonParts.push(`Примечание: ${note}`);
        }

        const reason = reasonParts.join(' | ');

        showResult(resultDiv, 'Создаю заявку...', 'info');

        try {
            const managerName = document.querySelector('.user-link__name')?.textContent || 'Неизвестный менеджер';
            const currentLeadUrl = window.location.href;

            const requestData = {
                action: 'addBonusRequest',
                contactId: currentContactId,
                contactName: currentContactName,
                leadUrl: currentLeadUrl,
                points: points,
                reason: reason,
                categories: selectedCategories,
                manager: managerName
            };
            
            const response = await makeGoogleScriptRequest('POST', requestData);
            
            if (response.success) {
                showResult(resultDiv, 'Заявка успешно создана! Ожидайте одобрения администратора.', 'success');
                // Очищаем все поля формы
                pointsInput.value = '';
                if (noteInput) noteInput.value = '';
                if (customReasonInput) customReasonInput.value = '';
                // Снимаем все чекбоксы
                document.querySelectorAll('input[name="reason-category"]:checked').forEach(cb => {
                    cb.checked = false;
                });

                await syncBonusRequests(false);
            } else {
                showResult(resultDiv, `Ошибка: ${response.error || 'Не удалось создать заявку'}`, 'error');
            }
        } catch (error) {
            console.error('Ошибка создания заявки:', error);
            showResult(resultDiv, `Ошибка: ${error.message}`, 'error');
        }
    }
    
    async function syncBonusRequests(silent = false) {
        if (!webAppUrl) {
            if (!silent) showNotification('Не задан адрес сервера промокодов', 'warning');
            return;
        }
        
        if (!silent) showNotification('Загружаю заявки...', 'info');
        
        try {
            const response = await makeGoogleScriptRequest('GET', { action: 'getBonusRequests' });
            
            if (response.bonusRequests) {
                bonusRequestsCache = response.bonusRequests;
                localStorage.setItem('bonus_requests_cache', JSON.stringify(bonusRequestsCache));
                
                const requestsList = document.getElementById('bonus-requests-list');
                if (requestsList) {
                    requestsList.innerHTML = renderBonusRequestsList();
                    attachBonusRequestsButtonsListeners();
                }
                
                if (!silent) showNotification(`Загружено ${bonusRequestsCache.length} заявок`, 'success');
            }
        } catch (error) {
            console.error('Ошибка синхронизации заявок:', error);
            if (!silent) showNotification('Ошибка загрузки заявок', 'error');
        }
    }

    async function loadCategoryAnalytics() {
        if (!webAppUrl) {
            showNotification('Не задан адрес сервера промокодов', 'warning');
            return;
        }

        showNotification('Загружаю аналитику по категориям...', 'info');

        try {
            const response = await makeGoogleScriptRequest('GET', { action: 'getCategoryAnalytics' });

            if (response.categories) {
                const categories = response.categories;

                // Обновляем значения в блоках
                const categoryKeys = ['delivery', 'quality', 'card', 'other_problems', 'custom'];

                categoryKeys.forEach(key => {
                    const countEl = document.getElementById(`category-${key}-count`);
                    const pointsEl = document.getElementById(`category-${key}-points`);

                    if (countEl && categories[key]) {
                        countEl.textContent = categories[key].count || 0;
                    }
                    if (pointsEl && categories[key]) {
                        pointsEl.textContent = `${(categories[key].points || 0).toFixed(2)} баллов`;
                    }
                });

                // Обновляем итого
                const totalRequestsEl = document.getElementById('category-total-requests');
                const totalPointsEl = document.getElementById('category-total-points');

                if (totalRequestsEl) {
                    totalRequestsEl.textContent = response.totalRequests || 0;
                }
                if (totalPointsEl) {
                    totalPointsEl.textContent = `${(response.totalPoints || 0).toFixed(2)} баллов`;
                }

                showNotification('Аналитика загружена', 'success');
            } else {
                showNotification('Не удалось загрузить аналитику', 'error');
            }
        } catch (error) {
            console.error('Ошибка загрузки аналитики по категориям:', error);
            showNotification('Ошибка загрузки аналитики', 'error');
        }
    }

    async function approveBonusRequest(requestId, contactId, points) {
        if (!confirm(`Одобрить начисление ${points} баллов?`)) {
            return;
        }
        
        showNotification('Начисляю баллы...', 'info');
        
        try {
            const domain = window.location.hostname;
            const apiUrl = `https://${domain}/api/v4/contacts/${contactId}`;
            
            const getResponse = await fetch(apiUrl, {
                method: 'GET',
                headers: {
                    'Content-Type': 'application/json'
                }
            });
            
            if (!getResponse.ok) {
                throw new Error('Не удалось получить данные контакта');
            }
            
            const contactData = await getResponse.json();
            let currentPoints = 0;
            
            if (contactData.custom_fields_values) {
                const bonusField = contactData.custom_fields_values.find(field => field.field_id === BONUS_FIELD_ID);
                if (bonusField && bonusField.values && bonusField.values.length > 0) {
                    currentPoints = parseFloat(bonusField.values[0].value) || 0;
                }
            }
            
            const newBalance = currentPoints + points;
            
            const payload = {
                custom_fields_values: [
                    {
                        field_id: BONUS_FIELD_ID,
                        values: [{ value: newBalance.toFixed(2) }]
                    }
                ]
            };
            
            const updateResponse = await fetch(apiUrl, {
                method: 'PATCH',
                headers: {
                    'Content-Type': 'application/json'
                },
                body: JSON.stringify(payload)
            });
            
            if (!updateResponse.ok) {
                throw new Error('Не удалось начислить баллы');
            }
            
            await makeGoogleScriptRequest('POST', {
                action: 'updateBonusRequestStatus',
                requestId: requestId,
                status: 'одобрено'
            });
            
            const request = bonusRequestsCache.find(r => r.requestId === requestId);
            if (request) {
                await logBonusTransaction(
                    'начисление',
                    points,
                    contactId,
                    request.contactName || '',
                    request.leadUrl ? request.leadUrl.match(/\/leads\/detail\/(\d+)/)?.[1] : '',
                    '',
                    'админ'
                );
            }
            
            showNotification('Баллы успешно начислены!', 'success');
            await syncBonusRequests(false);
        } catch (error) {
            console.error('Ошибка одобрения заявки:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }
    
    async function rejectBonusRequest(requestId) {
        if (!confirm('Отклонить эту заявку?')) {
            return;
        }
        
        showNotification('Обновляю статус заявки...', 'info');
        
        try {
            const response = await makeGoogleScriptRequest('POST', {
                action: 'updateBonusRequestStatus',
                requestId: requestId,
                status: 'отклонено'
            });
            
            if (response.success) {
                showNotification('Заявка отклонена', 'success');
                await syncBonusRequests(false);
            } else {
                showNotification('Ошибка обновления статуса', 'error');
            }
        } catch (error) {
            console.error('Ошибка отклонения заявки:', error);
            showNotification(`Ошибка: ${error.message}`, 'error');
        }
    }

    async function logBonusTransaction(type, points, contactId, contactName, leadId, leadName, source) {
        if (!webAppUrl) return;
        
        try {
            const managerName = document.querySelector('.user-link__name')?.textContent || 'Неизвестный менеджер';
            
            const transactionData = {
                action: 'logBonusTransaction',
                type: type,
                points: points,
                contactId: contactId || '',
                contactName: contactName || '',
                leadId: leadId || '',
                leadName: leadName || '',
                source: source || 'админ',
                manager: managerName
            };
            
            await makeGoogleScriptRequest('POST', transactionData);
        } catch (error) {
            console.error('Ошибка логирования транзакции:', error);
        }
    }

    // ===================== Подписки и сертификаты =====================
    // Бэкенд - сервис лояльности на Go (папка loyalty-service, сервер int109), а не GAS.
    // Права задаёт токен из «Настроек»: менеджер проверяет и списывает, администратор ещё
    // выпускает, возвращает, пополняет и блокирует. Сервер проверяет права сам, поэтому
    // скрытие кнопок по роли здесь - только удобство. Токен лежит в хранилище Tampermonkey,
    // а не в localStorage страницы amoCRM.

    const LOYALTY_DEFAULT_URL = 'https://myskladandamocrm.ru/loyalty';
    const LOYALTY_URL_KEY = 'loyalty_api_url';
    const LOYALTY_TOKEN_KEY = 'loyalty_api_token';
    const VOUCHER_KINDS = [
        { key: 'certificate', label: 'Сертификаты', title: 'Сертификат', issueTitle: 'Новый сертификат', nominal: 'Номинал' },
        { key: 'flower_subscription', label: 'Цветочные подписки', title: 'Цветочная подписка', issueTitle: 'Новая цветочная подписка', nominal: 'Стоимость' },
        { key: 'wedding_subscription', label: 'Свадебные подписки', title: 'Свадебная подписка', issueTitle: 'Новая свадебная подписка', nominal: 'Внесено' }
    ];
    const VOUCHER_OPS = { issue: 'Выпуск', topup: 'Пополнение', redeem: 'Списание', refund: 'Возврат', block: 'Блокировка', unblock: 'Разблокировка', link: 'Точка СБП' };
    const VOUCHER_SOURCES = { amo: 'amoCRM', site: 'сайт', paykeeper: 'PayKeeper', api: 'API', sbp: 'оплата по QR' };
    const LOYALTY_ROLES = { admin: 'администратор', manager: 'менеджер', server: 'сервер сайта' };
    const VX_PERIODS = [
        { key: 'week', label: 'Неделя', days: 7 },
        { key: 'month', label: 'Месяц', days: 30 },
        { key: 'year', label: 'Год', days: 365 },
        { key: 'all', label: 'Всё время', days: 0 }
    ];

    let loyaltyMe = null;        // ответ /api/v1/me: роль и права текущего токена
    let vxSubtab = 'certificate';
    let vxPeriod = 'month';
    let vxLeadCtxCache = null;   // телефон, имя, бюджет и промокод открытой сделки
    let vxList = { items: [], total: 0 };
    let vxListSeq = 0;

    // ---------- связь с сервисом ----------

    async function getLoyaltySettings() {
        const url = (await GM.getValue(LOYALTY_URL_KEY, '')) || LOYALTY_DEFAULT_URL;
        const own = String((await GM.getValue(LOYALTY_TOKEN_KEY, '')) || '').trim();
        // own - вставлен руками в «Настройках», embedded - вписан сервисом при раздаче
        return { url: String(url).replace(/\/+$/, ''), token: own || LOYALTY_EMBEDDED_TOKEN, own, embedded: !!LOYALTY_EMBEDDED_TOKEN };
    }

    // Скачивание файла из сервиса (PDF сертификата) с токеном: ответ - blob, сохраняем через ссылку.
    async function loyaltyDownload(path, filename) {
        const { url, token } = await getLoyaltySettings();
        if (!token) {
            throw new Error('Не задан токен доступа - укажите его во вкладке «Настройки»');
        }
        const blob = await new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'GET',
                url: url + path,
                headers: { 'Authorization': 'Bearer ' + token },
                responseType: 'blob',
                timeout: 60000,
                onload: async (res) => {
                    if (res.status === 200 && res.response) {
                        resolve(res.response);
                        return;
                    }
                    let message = `Сервис ответил ошибкой ${res.status}`;
                    try {
                        const text = res.response && res.response.text ? await res.response.text() : (res.responseText || '');
                        const data = JSON.parse(text);
                        if (data && data.error && data.error.message) message = data.error.message;
                    } catch (e) { /* не JSON - оставляем общий текст */ }
                    reject(new Error(message));
                },
                onerror: () => reject(new Error('Нет связи с сервисом сертификатов')),
                ontimeout: () => reject(new Error('Сервис не ответил за минуту'))
            });
        });
        const href = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = href;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(href), 10000);
    }

    async function loyaltyRequest(method, path, body) {
        const { url, token } = await getLoyaltySettings();
        if (!token) {
            throw new Error('Не задан токен доступа - укажите его во вкладке «Настройки»');
        }
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method,
                url: url + path,
                headers: { 'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json' },
                data: body ? JSON.stringify(body) : undefined,
                timeout: 20000,
                onload: (res) => {
                    let data = null;
                    try {
                        data = JSON.parse(res.responseText || 'null');
                    } catch (e) { /* не JSON - ниже будет общая ошибка */ }
                    if (res.status >= 200 && res.status < 300 && data) {
                        resolve(data);
                        return;
                    }
                    const apiErr = data && data.error;
                    const err = new Error((apiErr && apiErr.message) || `Сервис сертификатов ответил ошибкой ${res.status}`);
                    err.status = res.status;
                    err.code = apiErr && apiErr.code;
                    err.details = apiErr || null;
                    reject(err);
                },
                onerror: () => reject(new Error('Нет связи с сервисом сертификатов')),
                ontimeout: () => reject(new Error('Сервис сертификатов не ответил за 20 секунд'))
            });
        });
    }

    async function loadLoyaltyMe(force) {
        if (loyaltyMe && !force) return loyaltyMe;
        loyaltyMe = await loyaltyRequest('GET', '/api/v1/me');
        return loyaltyMe;
    }

    function canLoyalty(perm) {
        return !!(loyaltyMe && Array.isArray(loyaltyMe.perms) && loyaltyMe.perms.includes(perm));
    }

    function isLoyaltyAdmin() {
        return !!(loyaltyMe && loyaltyMe.role === 'admin');
    }

    // ---------- мелочи ----------

    function escHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function rubToKop(value) {
        const n = parseFloat(String(value == null ? '' : value).replace(/[\s ]/g, '').replace(',', '.'));
        return isFinite(n) ? Math.round(n * 100) : NaN;
    }

    function formatKop(kop) {
        const rub = (kop || 0) / 100;
        const hasKop = Math.round(Math.abs(kop || 0)) % 100 !== 0;
        return rub.toLocaleString('ru-RU', { minimumFractionDigits: hasKop ? 2 : 0, maximumFractionDigits: 2 }) + ' ₽';
    }

    function vxPhone(phone) {
        const d = String(phone || '').replace(/\D/g, '');
        if (d.length === 11 && d[0] === '7') return `+7 ${d.slice(1, 4)} ${d.slice(4, 7)}-${d.slice(7, 9)}-${d.slice(9)}`;
        return phone || '';
    }

    function vxPlural(n, one, few, many) {
        const a = Math.abs(n) % 100, b = a % 10;
        if (a > 10 && a < 20) return `${n} ${many}`;
        if (b === 1) return `${n} ${one}`;
        if (b >= 2 && b <= 4) return `${n} ${few}`;
        return `${n} ${many}`;
    }

    function vxDate(iso, withTime) {
        if (!iso) return '';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return escHtml(iso);
        return withTime ? formatDateTime(d) : d.toLocaleDateString('ru-RU');
    }

    // Дата графика ГГГГ-ММ-ДД -> «12.10, пн». Без new Date(строка): она сдвинула бы день по поясу.
    function vxPlanDate(ymd) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd || '');
        if (!m) return escHtml(ymd || '');
        const wd = ['вс', 'пн', 'вт', 'ср', 'чт', 'пт', 'сб'][new Date(+m[1], m[2] - 1, +m[3]).getDay()];
        return `${m[3]}.${m[2]}, ${wd}`;
    }

    // График цветочной подписки: доставленные букеты отмечены, следующий выделен.
    function vxFlowerSchedule(f) {
        const done = f.bouquets_total - f.bouquets_left;
        return (f.deliveries || []).map((d, i) => i < done
            ? `<span class="pcx-vx-muted">${vxPlanDate(d)} ✓</span>`
            : (i === done ? `<b>${vxPlanDate(d)}</b>` : vxPlanDate(d))).join(' &nbsp;·&nbsp; ');
    }

    function vxFlowerTierText(t) {
        return `${t.tier} - ${formatKop(t.price_kop)} (${vxPlural(t.bouquets, 'букет', 'букета', 'букетов')} по ${formatKop(t.bouquet_kop)})`;
    }

    function vxKindDef(key) {
        return VOUCHER_KINDS.find(k => k.key === key) || VOUCHER_KINDS[0];
    }

    function vxUuid() {
        if (window.crypto && crypto.randomUUID) return crypto.randomUUID();
        return Date.now().toString(36) + Math.random().toString(36).slice(2);
    }

    function getCurrentLeadId() {
        const m = window.location.href.match(/\/leads\/detail\/(\d+)/);
        return m ? parseInt(m[1], 10) : 0;
    }

    function getCurrentManagerName() {
        return (document.querySelector('.user-link__name')?.textContent || '').trim() || 'Менеджер';
    }

    function vxLeadLink(id) {
        if (!id) return '';
        return `<a href="https://${window.location.hostname}/leads/detail/${id}" target="_blank" rel="noopener">№${id}</a>`;
    }

    function vxNote(type, html) {
        return `<div class="pcx-vx-note pcx-vx-note--${type}">${html}</div>`;
    }

    function vxStat(label, value, sub, tone) {
        return `
            <div class="pcx-vx-stat">
                <div class="pcx-vx-stat__label">${label}</div>
                <div class="pcx-vx-stat__value${tone ? ' pcx-vx-stat__value--' + tone : ''}">${value}</div>
                ${sub ? `<div class="pcx-vx-stat__sub">${sub}</div>` : ''}
            </div>`;
    }

    // Подписи без рода: «сертификат» мужского рода, «подписка» - женского.
    function vxBadge(v) {
        let label = { active: 'Действует', exhausted: 'Остаток 0', blocked: 'Блокировка' }[v.state] || v.state;
        if (v.state === 'exhausted' && !v.spent_kop) label = 'Без баланса';
        return `<span class="pcx-vx-badge pcx-vx-badge--${escHtml(v.state)}">${label}</span>`;
    }

    async function vxCopy(text) {
        try {
            await navigator.clipboard.writeText(text);
        } catch (e) {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position: fixed; opacity: 0;';
            document.body.appendChild(ta);
            ta.select();
            document.execCommand('copy');
            ta.remove();
        }
        showNotification('Скопировано', 'success');
    }

    // Текст для клиента после выпуска - менеджер вставляет его в переписку.
    function vxClientText(v) {
        const lines = [];
        if (v.flower) {
            const f = v.flower;
            lines.push(`Цветочная подписка ${f.tier}: ${vxPlural(f.bouquets_total, 'букет', 'букета', 'букетов')}, букет раз в неделю`);
            lines.push(`Номер: ${v.code}`);
            if (f.deliveries && f.deliveries.length) lines.push(`Первая доставка: ${vxPlanDate(f.deliveries[0])}`);
            lines.push('Остаток букетов можно проверить по номеру на ship-shop.ru/certificate/');
            return lines.join('\n');
        }
        if (v.kind === 'certificate') {
            lines.push(`Подарочный сертификат на ${formatKop(v.nominal_kop)}`);
            lines.push(`Номер: ${v.code}`);
            lines.push('Сертификат бессрочный, его можно тратить частями - остаток не сгорает.');
        } else {
            lines.push(v.kind_title);
            lines.push(`Номер: ${v.code}`);
            if (v.balance_kop) lines.push(`Баланс: ${formatKop(v.balance_kop)}`);
        }
        lines.push('При заказе назовите этот номер менеджеру.');
        return lines.join('\n');
    }

    // Данные открытой сделки: бюджет, промокод, контакт. Телефон и имя сначала из карточки,
    // если их там нет - через API amoCRM.
    async function getVxLeadContext(force) {
        const leadId = getCurrentLeadId();
        if (!leadId) return { leadId: 0, budget: 0, phone: '', contactName: '', contactId: 0, promoCode: '' };
        if (!force && vxLeadCtxCache && vxLeadCtxCache.leadId === leadId) return vxLeadCtxCache;

        const fn = document.querySelector('input[name="contact[FN]"]')?.value || '';
        const ln = document.querySelector('input[name="contact[LN]"]')?.value || '';
        const ctx = {
            leadId,
            budget: getLeadBudget(),
            phone: getContactPhoneFromPage() || '',
            contactName: `${fn} ${ln}`.trim(),
            contactId: 0,
            promoCode: ''
        };
        try {
            const base = `${window.location.origin}/api/v4`;
            const res = await fetch(`${base}/leads/${leadId}?with=contacts`, { headers: { 'Content-Type': 'application/json' } });
            if (res.ok) {
                const lead = await res.json();
                if (!ctx.budget && lead.price) ctx.budget = lead.price;
                const promo = (lead.custom_fields_values || []).find(f => f.field_id === PROMO_FIELD_ID);
                if (promo && promo.values && promo.values[0]) ctx.promoCode = String(promo.values[0].value || '').trim();
                const contacts = (lead._embedded && lead._embedded.contacts) || [];
                const main = contacts.find(c => c.is_main) || contacts[0];
                if (main) {
                    ctx.contactId = main.id;
                    if (!ctx.phone || !ctx.contactName) {
                        const cr = await fetch(`${base}/contacts/${main.id}`, { headers: { 'Content-Type': 'application/json' } });
                        if (cr.ok) {
                            const contact = await cr.json();
                            if (!ctx.contactName) ctx.contactName = contact.name || '';
                            const phoneField = (contact.custom_fields_values || []).find(f => f.field_code === 'PHONE');
                            if (!ctx.phone && phoneField && phoneField.values && phoneField.values[0]) {
                                ctx.phone = String(phoneField.values[0].value || '');
                            }
                        }
                    }
                }
            }
        } catch (error) {
            console.warn('[Сертификаты] Не удалось получить данные сделки:', error);
        }
        vxLeadCtxCache = ctx;
        return ctx;
    }

    // ---------- вкладка ----------

    async function renderVouchersTab(container) {
        container.innerHTML = `<div class="pcx-vx">${vxNote('info', 'Подключаюсь к сервису сертификатов...')}</div>`;
        try {
            await loadLoyaltyMe(true);
        } catch (error) {
            container.innerHTML = `
                <div class="pcx-vx"><section class="pcx-vx-block">
                    <h3 class="pcx-vx-block__title">Подписки и сертификаты</h3>
                    ${vxNote(error.status ? 'err' : 'warn', escHtml(error.message))}
                    <div class="pcx-vx-muted">Токен доступа выдаёт администратор. Вставьте его во вкладке «Настройки», в блоке «Доступ к сервису лояльности».</div>
                    <button class="pcx-btn pcx-btn--primary" data-vx="to-settings">Открыть настройки</button>
                </section></div>`;
            container.querySelector('[data-vx="to-settings"]').onclick = () => switchTab('settings');
            return;
        }

        container.innerHTML = `
            <div class="pcx-vx">
                <section class="pcx-vx-block">
                    <h3 class="pcx-vx-block__title">Проверка по номеру</h3>
                    <div class="pcx-vx-row">
                        <input type="text" id="vx-code-input" class="pcx-vx-code-input" placeholder="XXXX-XXXX-XXXX" autocomplete="off" spellcheck="false">
                        <button id="vx-find-btn" class="pcx-btn pcx-btn--primary">Найти</button>
                    </div>
                    <div id="vx-find-result"></div>
                </section>

                <section class="pcx-vx-block">
                    <h3 class="pcx-vx-block__title">В этой сделке</h3>
                    <div id="vx-lead-content"><div class="pcx-vx-muted">Загружаю...</div></div>
                </section>

                <div class="pcx-vx-pills pcx-vx-kinds" id="vx-kinds">
                    ${VOUCHER_KINDS.map(k => `<button class="pcx-vx-pill${k.key === vxSubtab ? ' is-active' : ''}" data-kind="${k.key}">${k.label}</button>`).join('')}
                </div>
                <div id="vx-kind-panel"></div>
            </div>`;

        const codeInput = document.getElementById('vx-code-input');
        document.getElementById('vx-find-btn').onclick = () => vxFind(codeInput.value);
        codeInput.addEventListener('keypress', (e) => {
            if (e.key === 'Enter') vxFind(codeInput.value);
        });
        document.querySelectorAll('#vx-kinds [data-kind]').forEach(btn => {
            btn.onclick = () => {
                vxSubtab = btn.dataset.kind;
                document.querySelectorAll('#vx-kinds [data-kind]').forEach(b => b.classList.toggle('is-active', b === btn));
                renderVxKindPanel();
            };
        });

        renderVxLeadBlock();
        renderVxKindPanel();
    }

    async function vxFind(raw) {
        const out = document.getElementById('vx-find-result');
        if (!out) return;
        const code = String(raw || '').trim();
        if (!code) {
            document.getElementById('vx-code-input')?.focus();
            return;
        }
        out.innerHTML = '<div class="pcx-vx-muted">Ищу...</div>';
        try {
            const data = await loyaltyRequest('GET', '/api/v1/vouchers/' + encodeURIComponent(code));
            out.dataset.code = data.voucher.code;
            renderVoucherCard(out, data, vxRefreshAll);
        } catch (error) {
            delete out.dataset.code;
            out.innerHTML = vxNote(error.code === 'not_found' || error.code === 'bad_code' ? 'warn' : 'err', escHtml(error.message));
        }
    }

    // После любой операции обновляем всё, что могло измениться.
    function vxRefreshAll() {
        renderVxLeadBlock();
        const panel = document.getElementById('vx-kind-panel');
        if (panel && panel.firstElementChild) {
            loadVxStats(panel);
            loadVxList(panel, false);
        }
        const found = document.getElementById('vx-find-result');
        if (found && found.dataset.code) vxFind(found.dataset.code);
    }

    function vxBindOpen(root) {
        root.querySelectorAll('[data-vx-open]').forEach(el => {
            el.addEventListener('click', (e) => {
                if (e.target.closest('a[target="_blank"]')) return; // ссылка на сделку открывается сама
                e.preventDefault();
                openVoucherModal(el.dataset.vxOpen);
            });
        });
    }

    async function renderVxLeadBlock() {
        const box = document.getElementById('vx-lead-content');
        if (!box) return;
        const leadId = getCurrentLeadId();
        if (!leadId) {
            box.innerHTML = '<div class="pcx-vx-muted">Откройте сделку, чтобы видеть её списания и сертификаты клиента</div>';
            return;
        }
        const ctx = await getVxLeadContext();
        const [opsRes, clientRes] = await Promise.all([
            loyaltyRequest('GET', `/api/v1/operations?lead_id=${leadId}&limit=100`).catch(error => ({ error })),
            ctx.phone
                ? loyaltyRequest('GET', '/api/v1/vouchers?limit=20&phone=' + encodeURIComponent(ctx.phone)).catch(error => ({ error }))
                : Promise.resolve({ items: [] })
        ]);
        if (opsRes.error) {
            box.innerHTML = vxNote('err', escHtml(opsRes.error.message));
            return;
        }

        const parts = [];
        if (ctx.promoCode) {
            parts.push(vxNote('warn', `В сделке указан промокод «${escHtml(ctx.promoCode)}». Сертификаты и подписки с промокодом не совмещаются.`));
        }
        const ops = opsRes.items || [];
        const spent = ops.reduce((sum, o) => sum + (o.type === 'redeem' || o.type === 'refund' ? -o.amount_kop : 0), 0);
        ctx.leadPaidKop = spent; // карточка учитывает это в подсказке «к оплате по сделке»
        if (ops.length) {
            parts.push(`<div class="pcx-vx-subtitle">Операции по сделке${spent ? ' - списано ' + formatKop(spent) : ''}</div>${vxOpsTable(ops, true)}`);
        }
        const clientItems = (clientRes && clientRes.items) || [];
        if (clientItems.length) {
            parts.push(`<div class="pcx-vx-subtitle">У клиента ${escHtml(vxPhone(ctx.phone))}</div>
                <div class="pcx-vx-minilist">${clientItems.map(v => `
                    <button class="pcx-vx-mini" data-vx-open="${escHtml(v.code)}">
                        <span><span class="pcx-vx-code">${escHtml(v.code)}</span> <span class="pcx-vx-muted">${escHtml(v.kind_title)}</span></span>
                        <span>${vxBadge(v)}<b>${formatKop(v.balance_kop)}</b></span>
                    </button>`).join('')}
                </div>`);
        } else if (clientRes && clientRes.error) {
            parts.push(vxNote('err', escHtml(clientRes.error.message)));
        }
        if (!ops.length && !clientItems.length) {
            parts.push(`<div class="pcx-vx-muted">По этой сделке операций не было${ctx.phone ? ', у клиента нет сертификатов и подписок' : ''}.</div>`);
        }
        box.innerHTML = parts.join('');
        vxBindOpen(box);
    }

    // ---------- плашка «у клиента есть сертификат» ----------
    // Чтобы менеджер не провёл заказ мимо сервиса: при открытии сделки ищем действующие
    // сертификаты и подписки по телефону контакта и показываем плашку справа сверху.

    const VX_ALERT_SEEN_KEY = 'promo_voucher_alert_seen';   // { leadId: время «Понятно» }
    const VX_ALERT_SEEN_TTL = 24 * 60 * 60 * 1000;
    let vxAlertSeq = 0;

    function vxAlertSeen() {
        try {
            const all = JSON.parse(localStorage.getItem(VX_ALERT_SEEN_KEY) || '{}') || {};
            const now = Date.now();
            Object.keys(all).forEach(id => { if (now - all[id] > VX_ALERT_SEEN_TTL) delete all[id]; });
            return all;
        } catch (e) {
            return {};
        }
    }

    function hideVoucherAlert() {
        document.getElementById('pcx-voucher-alert')?.remove();
        stackSideBanners();
    }

    async function checkClientVouchers() {
        const seq = ++vxAlertSeq;
        const leadId = getCurrentLeadId();
        if (!leadId || vxAlertSeen()[leadId]) return;
        try {
            const { token } = await getLoyaltySettings();
            if (!token) return;
            const ctx = await getVxLeadContext(true);
            if (!ctx.phone || seq !== vxAlertSeq) return;
            const [list, ops] = await Promise.all([
                loyaltyRequest('GET', '/api/v1/vouchers?limit=20&state=active&phone=' + encodeURIComponent(ctx.phone)),
                loyaltyRequest('GET', `/api/v1/operations?lead_id=${leadId}&limit=100`)
            ]);
            // Пока ждали ответ, менеджер ушёл в другую сделку - этот ответ уже не нужен
            if (seq !== vxAlertSeq || getCurrentLeadId() !== leadId) return;
            const items = ((list && list.items) || []).filter(v => v.state === 'active');
            if (!items.length) return;
            if (((ops && ops.items) || []).some(o => o.type === 'redeem')) return; // списание уже сделали
            showVoucherAlert(ctx, items);
        } catch (error) {
            console.warn('[Сертификаты] Проверка сертификатов клиента не удалась:', error);
        }
    }

    function showVoucherAlert(ctx, items) {
        hideVoucherAlert();
        injectStyles();

        const flowers = items.filter(v => v.flower).length;
        const what = flowers === items.length
            ? (items.length > 1 ? 'подписки' : 'подписка')
            : (flowers ? 'сертификаты и подписки' : (items.length > 1 ? 'сертификаты' : 'сертификат'));
        const rows = items.slice(0, 3).map(v => {
            const rest = v.flower
                ? `осталось ${v.flower.bouquets_left} из ${v.flower.bouquets_total}`
                : formatKop(v.balance_kop);
            return `<div class="pcx-vx-alert__row">
                <span><span class="pcx-vx-alert__kind">${escHtml(v.kind_title)}</span><span class="pcx-vx-code">${escHtml(v.code)}</span></span>
                <b>${escHtml(rest)}</b>
            </div>`;
        }).join('');
        const more = items.length > 3 ? `<div class="pcx-vx-muted">и ещё ${items.length - 3}</div>` : '';

        const alert = document.createElement('div');
        alert.id = 'pcx-voucher-alert';
        alert.className = 'pcx pcx-update pcx-vx-alert';
        alert.innerHTML = `
            <div class="pcx-update__title">У клиента есть ${what}</div>
            <div class="pcx-update__text">Спишите оплату во вкладке «Подписки и сертификаты», иначе у клиента ничего не потратится.</div>
            <div class="pcx-vx-alert__list">${rows}${more}</div>
            <div class="pcx-update__actions">
                <button class="pcx-btn pcx-btn--ghost" data-act="seen">Понятно</button>
                <button class="pcx-btn pcx-btn--primary" data-act="open">Открыть</button>
            </div>
        `;

        alert.querySelector('[data-act="open"]').onclick = () => {
            hideVoucherAlert();
            // Окно открывается сразу, загрузка промокодов идёт фоном - вкладку не ждём
            openPromoModal();
            switchTab('vouchers');
        };
        alert.querySelector('[data-act="seen"]').onclick = () => {
            try {
                const seen = vxAlertSeen();
                seen[ctx.leadId] = Date.now();
                localStorage.setItem(VX_ALERT_SEEN_KEY, JSON.stringify(seen));
            } catch (error) { /* не критично */ }
            hideVoucherAlert();
        };

        document.body.appendChild(alert);
        stackSideBanners();
    }

    function vxOpsTable(ops, showCode) {
        return `
            <div class="pcx-vx-tablewrap"><table class="pcx-vx-table">
                <thead><tr>
                    <th>Дата</th>${showCode ? '<th>Номер</th>' : ''}<th>Операция</th>
                    <th class="pcx-vx-num">Сумма</th><th class="pcx-vx-num">Остаток</th><th>Сделка</th><th>Кто</th>
                </tr></thead>
                <tbody>${ops.map(o => `
                    <tr>
                        <td class="pcx-vx-nowrap">${vxDate(o.created_at, true)}</td>
                        ${showCode ? `<td><a href="#" class="pcx-vx-code" data-vx-open="${escHtml(o.code)}">${escHtml(o.code)}</a></td>` : ''}
                        <td>${VOUCHER_OPS[o.type] || escHtml(o.type)}${o.comment ? `<div class="pcx-vx-muted">${escHtml(o.comment)}</div>` : ''}</td>
                        <td class="pcx-vx-num${o.amount_kop > 0 ? ' pcx-vx-plus' : ''}">${o.amount_kop ? (o.amount_kop > 0 ? '+' : '-') + formatKop(Math.abs(o.amount_kop)) : ''}</td>
                        <td class="pcx-vx-num">${formatKop(o.balance_after_kop)}</td>
                        <td>${o.lead_id ? vxLeadLink(o.lead_id) : escHtml(o.order_ref || '')}</td>
                        <td>${escHtml(o.actor || '')}<div class="pcx-vx-muted">${VOUCHER_SOURCES[o.source] || escHtml(o.source || '')}</div></td>
                    </tr>`).join('')}
                </tbody>
            </table></div>`;
    }

    // ---------- карточка носителя ----------

    function renderVoucherCard(container, data, onChange) {
        const v = data.voucher;
        const opsDesc = (data.operations || []).slice().reverse();
        const meta = v.meta || {};
        const flower = v.flower || null; // цветочная подписка по тарифу: списание - ровно один букет
        const leadId = getCurrentLeadId();
        const ctx = (vxLeadCtxCache && vxLeadCtxCache.leadId === leadId) ? vxLeadCtxCache : { budget: getLeadBudget(), promoCode: '' };
        const budgetKop = Math.round((ctx.budget || 0) * 100);
        const canRedeemHere = canLoyalty('redeem') && v.state === 'active' && leadId > 0;
        // Сколько в этой сделке уже оплачено сертификатами и подписками: этим носителем
        // (свежие данные карточки) или всеми сразу (сводка блока «В этой сделке»).
        let paidHereKop = 0;
        opsDesc.forEach(o => {
            if (o.lead_id === leadId && (o.type === 'redeem' || o.type === 'refund')) paidHereKop -= o.amount_kop;
        });
        paidHereKop = Math.max(paidHereKop, ctx.leadPaidKop || 0);
        const dueKop = Math.max(0, budgetKop - paidHereKop);
        const defaultKop = dueKop > 0 ? Math.min(dueKop, v.balance_kop) : 0;

        const rows = [];
        const addRow = (label, value) => {
            if (value) rows.push(`<dt>${label}</dt><dd>${value}</dd>`);
        };
        addRow('Покупатель', [escHtml(v.buyer_name), escHtml(vxPhone(v.buyer_phone))].filter(Boolean).join(', '));
        addRow(v.kind === 'wedding_subscription' ? 'Пара' : 'Получатель', escHtml(v.recipient_name));
        addRow('Пожелание', escHtml(v.message));
        addRow('График доставок', flower ? vxFlowerSchedule(flower) : escHtml(meta.schedule || ''));
        addRow('Дата свадьбы', meta.wedding_date ? vxDate(meta.wedding_date) : '');
        addRow('Точка СБП', v.sbp_merchant_id ? escHtml(v.sbp_merchant_id) + ' - оплаты по её QR зачисляются сами' : '');
        const qrPayload = meta.sbp_qr_payload || '';
        addRow('QR для гостей', qrPayload ? `${escHtml(meta.sbp_brand || '')}${meta.sbp_brand ? ', ' : ''}<a href="${escHtml(qrPayload)}" target="_blank" rel="noopener">${escHtml(meta.sbp_qr_id || qrPayload)}</a>` : '');
        addRow('Выпущен', [vxDate(v.created_at, true), escHtml(v.created_by), v.lead_id ? 'сделка ' + vxLeadLink(v.lead_id) : ''].filter(Boolean).join(', '));
        addRow('Последнее списание', v.last_used_at ? vxDate(v.last_used_at, true) : '');
        addRow('Комментарий', escHtml(v.comment));

        const adminBtns = [];
        if (canLoyalty('refund') && v.spent_kop > 0) {
            adminBtns.push(`<button class="pcx-btn pcx-btn--ghost" data-vx-admin="refund">${flower ? 'Вернуть букет' : 'Вернуть на баланс'}</button>`);
        }
        // Пополняется только свадебная подписка: цветочную покупают разово по тарифу.
        if (canLoyalty('topup') && v.kind === 'wedding_subscription' && v.status !== 'blocked') {
            adminBtns.push('<button class="pcx-btn pcx-btn--ghost" data-vx-admin="topup">Пополнить</button>');
        }
        if (canLoyalty('issue') && v.kind === 'wedding_subscription' && !qrPayload) {
            adminBtns.push(`<button class="pcx-btn pcx-btn--primary" data-vx-admin="sbp-auto">${v.sbp_merchant_id ? 'Создать QR для точки' : 'Создать точку и QR'}</button>`);
            if (v.sbp_merchant_id) adminBtns.push('<button class="pcx-btn pcx-btn--ghost" data-vx-admin="sbp-qr">Привязать готовый QR</button>');
        }
        if (canLoyalty('issue') && (v.kind === 'wedding_subscription' || v.sbp_merchant_id)) {
            adminBtns.push(`<button class="pcx-btn pcx-btn--ghost" data-vx-admin="link">${v.sbp_merchant_id ? 'Сменить точку СБП' : 'Привязать точку СБП'}</button>`);
        }
        if (canLoyalty('block')) {
            adminBtns.push(v.status === 'blocked'
                ? '<button class="pcx-btn pcx-btn--ghost" data-vx-admin="unblock">Разблокировать</button>'
                : '<button class="pcx-btn pcx-btn--danger" data-vx-admin="block">Заблокировать</button>');
        }

        container.innerHTML = `
            <div class="pcx-vx-card">
                <div class="pcx-vx-card__head">
                    <div>
                        <div class="pcx-vx-muted">${escHtml(v.kind_title)}</div>
                        <div class="pcx-vx-card__code">${escHtml(v.code)}</div>
                    </div>
                    ${vxBadge(v)}
                </div>
                <div class="pcx-vx-stats">
                    ${flower ? `
                    ${vxStat('Осталось букетов', `${flower.bouquets_left} из ${flower.bouquets_total}`, 'остаток ' + formatKop(v.balance_kop), v.state === 'active' ? 'ok' : '')}
                    ${vxStat('Тариф', escHtml(flower.tier), formatKop(v.nominal_kop) + ', букет ' + formatKop(flower.bouquet_kop))}
                    ${vxStat('Доставлено', String(flower.bouquets_total - flower.bouquets_left), '')}
                    ` : `
                    ${vxStat('Остаток', formatKop(v.balance_kop), '', v.state === 'active' ? 'ok' : '')}
                    ${vxStat(v.kind === 'certificate' ? 'Номинал' : 'Начальный взнос', formatKop(v.nominal_kop), v.topup_kop ? 'пополнено на ' + formatKop(v.topup_kop) : '')}
                    ${vxStat('Потрачено', formatKop(v.spent_kop), v.uses ? vxPlural(v.uses, 'списание', 'списания', 'списаний') : '')}
                    `}
                </div>
                <dl class="pcx-vx-kv">${rows.join('')}</dl>
                ${canRedeemHere && flower ? `
                    <div class="pcx-vx-action">
                        <div class="pcx-vx-action__title">Доставка по подписке в сделке №${leadId}</div>
                        ${ctx.promoCode ? vxNote('warn', `В сделке указан промокод «${escHtml(ctx.promoCode)}» - с ним списывать нельзя.`) : ''}
                        <div class="pcx-vx-row">
                            <input type="text" data-vx="comment" placeholder="Комментарий (необязательно)">
                            <button class="pcx-btn pcx-btn--primary" data-vx="redeem">Букет доставлен</button>
                        </div>
                        <div class="pcx-vx-muted">Спишется один букет тарифа ${escHtml(flower.tier)} (${formatKop(flower.bouquet_kop)}), останется ${flower.bouquets_left - 1} из ${flower.bouquets_total}. Если клиент выбрал букет дороже - разницу он доплачивает в сделке.</div>
                    </div>` : ''}
                ${canRedeemHere && !flower ? `
                    <div class="pcx-vx-action">
                        <div class="pcx-vx-action__title">Списать в этой сделке №${leadId}</div>
                        ${ctx.promoCode ? vxNote('warn', `В сделке указан промокод «${escHtml(ctx.promoCode)}» - с ним списывать нельзя.`) : ''}
                        <div class="pcx-vx-row">
                            <input type="text" inputmode="decimal" class="pcx-vx-amount" data-vx="amount" placeholder="Сумма, ₽" value="${defaultKop ? defaultKop / 100 : ''}">
                            <input type="text" data-vx="comment" placeholder="Комментарий (необязательно)">
                            <button class="pcx-btn pcx-btn--primary" data-vx="redeem">Списать</button>
                        </div>
                        <div class="pcx-vx-muted" data-vx="hint"></div>
                        <div class="pcx-vx-muted">Сертификаты и подписки не совмещаются с бонусными баллами и промокодами.</div>
                    </div>` : ''}
                ${!leadId && v.state === 'active' && canLoyalty('redeem') ? vxNote('info', 'Списывать можно только из карточки сделки') : ''}
                ${flower && canLoyalty('read') ? `<div class="pcx-vx-row"><button class="pcx-btn pcx-btn--ghost" data-vx="pdf">Скачать PDF</button><span class="pcx-vx-muted">карточка в подарок, евро 210×99 мм, QR ведёт на проверку остатка букетов</span></div>` : ''}
                ${v.kind === 'certificate' && canLoyalty('read') ? `<div class="pcx-vx-row"><button class="pcx-btn pcx-btn--ghost" data-vx="pdf">Скачать PDF</button><span class="pcx-vx-muted">евро 210×99 мм, QR ведёт на проверку остатка</span></div>` : ''}
                ${v.kind === 'wedding_subscription' && qrPayload && canLoyalty('read') ? `<div class="pcx-vx-row"><button class="pcx-btn pcx-btn--ghost" data-vx="pdf">Скачать табличку PDF</button><span class="pcx-vx-muted">A6 105×148 мм для гостей, QR пополняет подписку</span></div>` : ''}
                ${adminBtns.length ? `<div class="pcx-vx-row">${adminBtns.join('')}</div>` : ''}
                <div data-vx="admin-form"></div>
                <div>
                    <div class="pcx-vx-subtitle">История операций</div>
                    ${opsDesc.length ? vxOpsTable(opsDesc, false) : '<div class="pcx-vx-muted">Операций нет</div>'}
                </div>
            </div>`;

        const pdfBtn = container.querySelector('[data-vx="pdf"]');
        if (pdfBtn) {
            pdfBtn.onclick = async () => {
                pdfBtn.disabled = true;
                const label = pdfBtn.textContent;
                pdfBtn.textContent = 'Готовим PDF...';
                try {
                    if (v.kind === 'wedding_subscription') await vxDownloadPlate(v);
                    else await loyaltyDownload('/api/v1/vouchers/' + encodeURIComponent(v.code) + '/pdf', (flower ? 'Цветочная подписка ' : 'Сертификат ') + v.code + '.pdf');
                } catch (e) {
                    showNotification('PDF не получился: ' + e.message, 'error');
                } finally {
                    pdfBtn.disabled = false;
                    pdfBtn.textContent = label;
                }
            };
        }

        if (canRedeemHere && flower) {
            const commentInput = container.querySelector('[data-vx="comment"]');
            const redeemBtn = container.querySelector('[data-vx="redeem"]');
            let redeemKey = 'amo:redeem:' + vxUuid();
            redeemBtn.onclick = async () => {
                const left = flower.bouquets_left - 1;
                const question = `Отметить доставку букета по подписке ${v.code} в сделке №${leadId}?\n` +
                    `Спишется ${formatKop(flower.bouquet_kop)}, останется ${left} из ${flower.bouquets_total}.` +
                    (ctx.promoCode ? `\n\nВнимание: в сделке указан промокод «${ctx.promoCode}».` : '');
                if (!confirm(question)) return;
                redeemBtn.disabled = true;
                try {
                    await loyaltyRequest('POST', `/api/v1/vouchers/${encodeURIComponent(v.code)}/redeem`, {
                        amount_kop: flower.bouquet_kop,
                        lead_id: leadId,
                        comment: commentInput.value.trim(),
                        actor: getCurrentManagerName(),
                        idempotency_key: redeemKey
                    });
                    showNotification(`Букет отмечен. Осталось ${left} из ${flower.bouquets_total}`, 'success');
                    if (onChange) onChange();
                } catch (error) {
                    // Как у обычного списания: новый ключ - только после отказа сервиса (4xx).
                    if (error.status && error.status < 500) redeemKey = 'amo:redeem:' + vxUuid();
                    showNotification(error.message, 'error');
                    redeemBtn.disabled = false;
                }
            };
        }

        if (canRedeemHere && !flower) {
            const amountInput = container.querySelector('[data-vx="amount"]');
            const commentInput = container.querySelector('[data-vx="comment"]');
            const hint = container.querySelector('[data-vx="hint"]');
            const redeemBtn = container.querySelector('[data-vx="redeem"]');
            // Один ключ на одну попытку: двойной клик и повтор после обрыва связи не спишут дважды.
            let redeemKey = 'amo:redeem:' + vxUuid();

            const paidNote = paidHereKop > 0 ? `В этой сделке уже оплачено сертификатами и подписками: ${formatKop(paidHereKop)}. ` : '';
            const updateHint = () => {
                const kop = rubToKop(amountInput.value);
                if (!kop || kop <= 0) {
                    hint.textContent = paidNote + `Доступно ${formatKop(v.balance_kop)}` +
                        (budgetKop ? `, к оплате по сделке ${formatKop(dueKop)}` : '');
                    return;
                }
                if (kop > v.balance_kop) {
                    hint.innerHTML = `<span class="pcx-vx-danger">Больше остатка - списать можно не больше ${formatKop(v.balance_kop)}</span>`;
                    return;
                }
                let text = paidNote + `Останется ${formatKop(v.balance_kop - kop)}`;
                if (budgetKop && dueKop > kop) text += `. Доплата клиента: ${formatKop(dueKop - kop)}`;
                if (budgetKop && kop > dueKop) text += `. Это больше, чем осталось оплатить по сделке (${formatKop(dueKop)})`;
                hint.textContent = text;
            };
            amountInput.addEventListener('input', updateHint);
            updateHint();

            redeemBtn.onclick = async () => {
                const kop = rubToKop(amountInput.value);
                if (!kop || kop <= 0) {
                    showNotification('Укажите сумму списания', 'warning');
                    amountInput.focus();
                    return;
                }
                if (kop > v.balance_kop) {
                    showNotification(`Списать можно не больше ${formatKop(v.balance_kop)}`, 'warning');
                    return;
                }
                const question = `Списать ${formatKop(kop)} (${v.kind_title.toLowerCase()} ${v.code}) в сделке №${leadId}?\n` +
                    `Останется ${formatKop(v.balance_kop - kop)}.` +
                    (ctx.promoCode ? `\n\nВнимание: в сделке указан промокод «${ctx.promoCode}».` : '');
                if (!confirm(question)) return;
                redeemBtn.disabled = true;
                try {
                    await loyaltyRequest('POST', `/api/v1/vouchers/${encodeURIComponent(v.code)}/redeem`, {
                        amount_kop: kop,
                        lead_id: leadId,
                        comment: commentInput.value.trim(),
                        actor: getCurrentManagerName(),
                        idempotency_key: redeemKey
                    });
                    showNotification(`Списано ${formatKop(kop)}. Остаток ${formatKop(v.balance_kop - kop)}`, 'success');
                    if (onChange) onChange();
                } catch (error) {
                    // Отказ сервиса (4xx) - операции не было, следующая попытка с новым ключом.
                    // Обрыв связи или 5xx - ключ сохраняем: если списание прошло, повтор его не задвоит.
                    if (error.status && error.status < 500) redeemKey = 'amo:redeem:' + vxUuid();
                    showNotification(error.message, 'error');
                    redeemBtn.disabled = false;
                }
            };
        }

        container.querySelectorAll('[data-vx-admin]').forEach(btn => {
            btn.onclick = () => showVxAdminForm(container, v, opsDesc, btn.dataset.vxAdmin, onChange);
        });
    }

    // Фамилия пары -> подпись точки и таблички («Для Антоновых») и назначение платежа
    // («Подарок Антоновым»). Несклоняемые (Рябошапко, Ким) остаются как есть; поля после
    // подстановки можно поправить руками.
    function vxSurnameForms(raw) {
        const words = String(raw || '').trim().split(/\s+/).filter(Boolean);
        const s = words.length ? words[words.length - 1] : '';
        if (!s) return { gen: '', dat: '' };
        const low = s.toLowerCase();
        const pair = (stem) => /[кгхжшчщ]$/i.test(stem) ? [stem + 'их', stem + 'им'] : [stem + 'ых', stem + 'ым'];
        let r = null;
        if (/(ые|ие)$/.test(low)) r = pair(s.slice(0, -2));
        else if (/ы$/.test(low)) r = pair(s.slice(0, -1));
        else if (/(ова|ева|ёва|ина|ына)$/.test(low)) r = pair(s.slice(0, -1));
        else if (/(ов|ев|ёв|ин|ын)$/.test(low)) r = pair(s);
        else if (/(ий|ый|ой|ая)$/.test(low)) r = pair(s.slice(0, -2));
        return r ? { gen: r[0], dat: r[1] } : { gen: s, dat: s };
    }

    function vxPlateTexts(surname) {
        const f = vxSurnameForms(surname);
        return {
            brand: f.gen ? 'Для ' + f.gen : '',
            purpose: f.dat ? 'Подарок ' + f.dat + ' - цветочная подписка SHIP SHOP' : ''
        };
    }

    // Поля для точки и QR: фамилия -> подпись и назначение (пока их не правили руками).
    function vxSbpAutoFieldsHtml(surname) {
        const t = vxPlateTexts(surname);
        return `
            <div class="pcx-vx-field" data-f="sbp-field">
                <label>Фамилия пары (кто? - Антоновы)</label>
                <input type="text" data-f="surname" value="${escHtml(surname || '')}" placeholder="Антоновы">
            </div>
            <div class="pcx-vx-field" data-f="sbp-field">
                <label>Название точки и подпись таблички</label>
                <input type="text" data-f="brand" maxlength="35" value="${escHtml(t.brand)}" placeholder="Для Антоновых">
            </div>
            <div class="pcx-vx-field pcx-vx-field--wide" data-f="sbp-field">
                <label>Назначение платежа (гости видят его в банке)</label>
                <input type="text" data-f="purpose" maxlength="140" value="${escHtml(t.purpose)}">
            </div>`;
    }

    function vxBindSbpAutoFields(root) {
        const sn = root.querySelector('[data-f="surname"]');
        const brand = root.querySelector('[data-f="brand"]');
        const purpose = root.querySelector('[data-f="purpose"]');
        let touchedBrand = false, touchedPurpose = false;
        brand.addEventListener('input', () => { touchedBrand = true; });
        if (purpose) purpose.addEventListener('input', () => { touchedPurpose = true; });
        sn.addEventListener('input', () => {
            const t = vxPlateTexts(sn.value);
            if (!touchedBrand) brand.value = t.brand;
            if (purpose && !touchedPurpose) purpose.value = t.purpose;
        });
    }

    // Подпись и назначение из полей или текст ошибки.
    function vxReadSbpAuto(root) {
        const brand = root.querySelector('[data-f="brand"]').value.trim();
        const purpose = root.querySelector('[data-f="purpose"]').value.trim();
        if (!brand) return { error: 'Укажите фамилию пары или название точки - например «Для Антоновых»' };
        if (brand.length > 35) return { error: 'Название точки длиннее 35 символов - так требует банк, сократите' };
        if (!purpose) return { error: 'Укажите назначение платежа' };
        return { brand_name: brand, payment_purpose: purpose };
    }

    // Точка и QR в Точке для свадебной подписки -> обновлённая подписка.
    async function vxCreateSbp(code, fields) {
        const res = await loyaltyRequest('POST', `/api/v1/vouchers/${encodeURIComponent(code)}/sbp/auto`,
            { ...fields, actor: getCurrentManagerName() });
        return res.voucher;
    }

    async function vxDownloadPlate(v) {
        const brand = (v.meta && v.meta.sbp_brand) || v.code;
        await loyaltyDownload('/api/v1/vouchers/' + encodeURIComponent(v.code) + '/pdf', 'Табличка ' + brand + '.pdf');
    }

    function showVxAdminForm(container, v, opsDesc, action, onChange) {
        if (action === 'sbp-auto' || action === 'sbp-qr') {
            showVxSbpForm(container, v, action, onChange);
            return;
        }
        const box = container.querySelector('[data-vx="admin-form"]');
        const leadId = getCurrentLeadId();
        // Сколько списано в открытой сделке и ещё не возвращено - по умолчанию возвращаем это.
        let leadNet = 0;
        opsDesc.forEach(o => {
            if (leadId && o.lead_id === leadId && (o.type === 'redeem' || o.type === 'refund')) leadNet -= o.amount_kop;
        });

        const flower = v.flower || null;
        const cfg = {
            refund: flower ? {
                title: 'Вернуть букет', submit: 'Вернуть букет', path: 'refund', lead: true, bouquet: true,
                note: `Если доставку отменили: на подписку вернётся один букет (${formatKop(flower.bouquet_kop)}). Если указана сделка - только списанный в ней.`
            } : {
                title: 'Возврат на баланс', submit: 'Вернуть', path: 'refund', amount: true, lead: true,
                defaultKop: leadNet > 0 ? leadNet : v.spent_kop,
                note: 'Вернуть можно не больше, чем списано. Если указана сделка - не больше, чем списано в ней.'
            },
            topup: {
                title: 'Пополнение', submit: 'Пополнить', path: 'topup', amount: true,
                note: 'Ручное пополнение, например при оплате наличными.'
            },
            block: {
                title: 'Блокировка', submit: 'Заблокировать', path: 'block',
                note: 'Пока номер заблокирован, списать с него нельзя. Например, если клиент сообщил, что номер увидели посторонние.'
            },
            unblock: { title: 'Разблокировка', submit: 'Разблокировать', path: 'block' },
            link: {
                title: 'Торговая точка СБП', submit: 'Сохранить', path: 'sbp', merchant: true, noComment: true,
                note: 'ID точки из интернет-банка Точки: «QR-платежи» -> точка «Для фамилия», номер под названием, ' +
                    'например MA0004772653. Оплаты гостей по QR этой точки будут сами зачисляться на подписку. ' +
                    'Пустое поле - отвязать точку.'
            }
        }[action];
        if (!cfg) return;

        box.innerHTML = `
            <div class="pcx-vx-action">
                <div class="pcx-vx-action__title">${cfg.title}</div>
                ${cfg.note ? `<div class="pcx-vx-muted">${cfg.note}</div>` : ''}
                <div class="pcx-vx-row">
                    ${cfg.amount ? `<input type="text" inputmode="decimal" class="pcx-vx-amount" data-f="amount" placeholder="Сумма, ₽" value="${cfg.defaultKop ? cfg.defaultKop / 100 : ''}">` : ''}
                    ${cfg.lead ? `<input type="text" inputmode="numeric" class="pcx-vx-lead" data-f="lead" placeholder="№ сделки" value="${leadNet > 0 ? leadId : ''}">` : ''}
                    ${cfg.merchant ? `<input type="text" data-f="merchant" placeholder="MA0004772653" autocomplete="off" spellcheck="false" value="${escHtml(v.sbp_merchant_id || '')}">` : ''}
                    ${cfg.noComment ? '' : '<input type="text" data-f="comment" placeholder="Причина (обязательно)">'}
                </div>
                <div class="pcx-vx-actions">
                    <button class="pcx-btn pcx-btn--ghost" data-f="cancel">Отмена</button>
                    <button class="pcx-btn pcx-btn--primary" data-f="submit">${cfg.submit}</button>
                </div>
            </div>`;

        let key = `amo:${action}:${vxUuid()}`;
        box.querySelector('[data-f="cancel"]').onclick = () => { box.innerHTML = ''; };
        const submitBtn = box.querySelector('[data-f="submit"]');
        submitBtn.onclick = async () => {
            const commentInput = box.querySelector('[data-f="comment"]');
            const comment = commentInput ? commentInput.value.trim() : '';
            if (commentInput && !comment) {
                showNotification('Укажите причину', 'warning');
                commentInput.focus();
                return;
            }
            const body = { comment, actor: getCurrentManagerName() };
            let question = `${cfg.submit}: ${v.kind_title.toLowerCase()} ${v.code}?`;
            if (cfg.merchant) {
                const merchant = box.querySelector('[data-f="merchant"]').value.replace(/\s+/g, '').toUpperCase();
                if (merchant && !/^[A-Z]{2}[0-9]{6,14}$/.test(merchant)) {
                    showNotification('ID точки выглядит как MA0004772653 - две латинские буквы и цифры', 'warning');
                    return;
                }
                body.merchant_id = merchant;
                question = merchant
                    ? `Привязать точку ${merchant} к подписке ${v.code}? Оплаты по её QR будут зачисляться сюда.`
                    : `Отвязать торговую точку от подписки ${v.code}? Оплаты по её QR перестанут зачисляться.`;
            }
            if (cfg.amount) {
                const kop = rubToKop(box.querySelector('[data-f="amount"]').value);
                if (!kop || kop <= 0) {
                    showNotification('Укажите сумму', 'warning');
                    return;
                }
                body.amount_kop = kop;
                body.idempotency_key = key;
                question = `${cfg.submit} ${formatKop(kop)} (${v.kind_title.toLowerCase()} ${v.code})?`;
            }
            if (cfg.bouquet) {
                body.amount_kop = flower.bouquet_kop;
                body.idempotency_key = key;
                question = `Вернуть один букет (${formatKop(flower.bouquet_kop)}) на подписку ${v.code}?`;
            }
            if (cfg.lead) {
                const lead = parseInt(box.querySelector('[data-f="lead"]').value, 10);
                if (lead > 0) body.lead_id = lead;
            }
            if (cfg.path === 'block') body.blocked = action === 'block';
            if (!confirm(question)) return;

            submitBtn.disabled = true;
            try {
                await loyaltyRequest('POST', `/api/v1/vouchers/${encodeURIComponent(v.code)}/${cfg.path}`, body);
                showNotification('Готово', 'success');
                if (onChange) onChange();
            } catch (error) {
                if (error.status && error.status < 500) key = `amo:${action}:${vxUuid()}`;
                showNotification(error.message, 'error');
                submitBtn.disabled = false;
            }
        };
    }

    // Создать точку и QR (или только QR, если точка уже привязана) либо привязать готовый QR.
    function showVxSbpForm(container, v, action, onChange) {
        const box = container.querySelector('[data-vx="admin-form"]');
        const surname = (v.recipient_name || '').trim().split(/\s+/).pop() || '';
        const isAttach = action === 'sbp-qr';
        const title = isAttach ? 'Привязать готовый QR'
            : v.sbp_merchant_id ? 'Создать QR для точки ' + escHtml(v.sbp_merchant_id) : 'Создать точку и QR в Точке';
        const note = isAttach
            ? 'Если QR этой точки уже выпускали вручную: номер QR - часть ссылки после qr.nspk.ru/. Сервис проверит в Точке, что он действует и принадлежит привязанной точке.'
            : 'Точка «Для фамилия» и многоразовый QR на счёт подписок: гость сканирует, вводит любую сумму, деньги сами зачисляются на подписку.';
        box.innerHTML = `
            <div class="pcx-vx-action">
                <div class="pcx-vx-action__title">${title}</div>
                <div class="pcx-vx-muted">${note}</div>
                <div class="pcx-vx-form">
                    ${isAttach ? `
                        <div class="pcx-vx-field pcx-vx-field--wide">
                            <label>Номер QR (qrcId) или ссылка qr.nspk.ru</label>
                            <input type="text" data-f="qrc" placeholder="BS2A00426Q70NC1V9HF87VUNQQM6EJRC" autocomplete="off" spellcheck="false">
                        </div>` : ''}
                    ${vxSbpAutoFieldsHtml(surname)}
                </div>
                <div class="pcx-vx-actions">
                    <button class="pcx-btn pcx-btn--ghost" data-f="cancel">Отмена</button>
                    <button class="pcx-btn pcx-btn--primary" data-f="submit">${isAttach ? 'Привязать QR' : 'Создать'}</button>
                </div>
            </div>`;
        if (isAttach) box.querySelector('[data-f="purpose"]').closest('[data-f="sbp-field"]').remove();
        vxBindSbpAutoFields(box);
        box.querySelector('[data-f="cancel"]').onclick = () => { box.innerHTML = ''; };
        const submitBtn = box.querySelector('[data-f="submit"]');
        const label = submitBtn.textContent;
        submitBtn.onclick = async () => {
            let fields;
            if (isAttach) {
                const brand = box.querySelector('[data-f="brand"]').value.trim();
                const qrc = box.querySelector('[data-f="qrc"]').value.trim().replace(/^https?:\/\/qr\.nspk\.ru\//i, '');
                if (!qrc) { showNotification('Укажите номер QR', 'warning'); return; }
                if (!brand || brand.length > 35) { showNotification('Название точки - от 1 до 35 символов', 'warning'); return; }
                fields = { qrc_id: qrc, brand_name: brand };
            } else {
                fields = vxReadSbpAuto(box);
                if (fields.error) { showNotification(fields.error, 'warning'); return; }
                const what = v.sbp_merchant_id ? `QR для точки ${v.sbp_merchant_id}` : `точку «${fields.brand_name}» и её QR`;
                if (!confirm(`Создать в Точке ${what}?`)) return;
            }
            submitBtn.disabled = true;
            submitBtn.textContent = isAttach ? 'Проверяем QR...' : 'Создаём в Точке...';
            try {
                if (isAttach) {
                    await loyaltyRequest('POST', `/api/v1/vouchers/${encodeURIComponent(v.code)}/sbp/qr`, { ...fields, actor: getCurrentManagerName() });
                } else {
                    await vxCreateSbp(v.code, fields);
                }
                showNotification(isAttach ? 'QR привязан' : 'Точка и QR готовы - можно скачать табличку', 'success');
                if (onChange) onChange();
            } catch (error) {
                showNotification(error.message, 'error');
                submitBtn.disabled = false;
                submitBtn.textContent = label;
            }
        };
    }

    // ---------- окна поверх вкладки ----------

    function openVxModal() {
        const host = document.getElementById('promo-codes-overlay') || document.body;
        const wrap = document.createElement('div');
        wrap.className = 'pcx-vx-modal-overlay';
        wrap.innerHTML = `
            <div class="pcx-vx-modal">
                <button class="pcx-iconbtn pcx-vx-modal__close" title="Закрыть">${ICONS.close}</button>
                <div class="pcx-vx" data-vx="modal-body"></div>
            </div>`;
        host.appendChild(wrap);
        const close = () => wrap.remove();
        wrap.querySelector('.pcx-vx-modal__close').onclick = close;
        wrap.addEventListener('click', (e) => {
            if (e.target === wrap) close();
        });
        return { body: wrap.querySelector('[data-vx="modal-body"]'), close };
    }

    async function openVoucherModal(code) {
        const { body } = openVxModal();
        const load = async () => {
            body.innerHTML = '<div class="pcx-vx-muted">Загружаю...</div>';
            try {
                const data = await loyaltyRequest('GET', '/api/v1/vouchers/' + encodeURIComponent(code));
                renderVoucherCard(body, data, () => {
                    load();
                    vxRefreshAll();
                });
            } catch (error) {
                body.innerHTML = vxNote('err', escHtml(error.message));
            }
        };
        await load();
    }

    async function openIssueModal(kindKey) {
        const kind = vxKindDef(kindKey);
        const leadId = getCurrentLeadId();
        const ctx = await getVxLeadContext();
        const idemKey = 'amo:issue:' + vxUuid(); // повторный клик не выпустит второй номер
        const { body, close } = openVxModal();
        const isWedding = kind.key === 'wedding_subscription';
        const isFlower = kind.key === 'flower_subscription';
        let tiers = [];
        if (isFlower) {
            // Тарифы и цены - из сервиса, в скрипте их копии нет.
            try {
                tiers = (await loyaltyRequest('GET', '/api/v1/flower-tiers')).tiers || [];
            } catch (e) {
                showNotification('Не удалось получить тарифы подписки: ' + e.message, 'error');
                return;
            }
        }
        const tomorrow = new Date(Date.now() + 86400000);
        const tomorrowYmd = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, '0')}-${String(tomorrow.getDate()).padStart(2, '0')}`;

        body.innerHTML = `
            <div>
                <h3 class="pcx-vx-modal__title">${kind.issueTitle}</h3>
                <div class="pcx-vx-muted">${leadId ? 'Сделка №' + leadId + '. ' : ''}Номер сгенерируется автоматически.</div>
            </div>
            <div class="pcx-vx-form">
                ${isFlower ? `
                    <div class="pcx-vx-field pcx-vx-field--wide">
                        <label>Тариф</label>
                        ${tiers.map((t, i) => `<label class="pcx-vx-check"><input type="radio" name="vx-flower-tier" data-f="tier" value="${escHtml(t.tier)}"${i === 1 ? ' checked' : ''}><span>${vxFlowerTierText(t)}</span></label>`).join('')}
                    </div>
                    <div class="pcx-vx-field">
                        <label>Первая доставка</label>
                        <input type="date" data-f="start_date" value="${tomorrowYmd}">
                        <div class="pcx-vx-muted">Дальше - раз в неделю в тот же день</div>
                    </div>` : ''}
                <div class="pcx-vx-field"${isFlower ? ' style="display:none"' : ''}>
                    <label>${isWedding ? 'Начальная сумма, ₽' : 'Сумма, ₽'}</label>
                    <input type="text" inputmode="decimal" data-f="amount" placeholder="${isWedding ? '0' : '3000'}">
                    ${isWedding ? '<div class="pcx-vx-muted">Можно оставить 0 - подписку пополнят гости</div>' : ''}
                </div>
                <div class="pcx-vx-field">
                    <label>Телефон покупателя</label>
                    <input type="tel" data-f="phone" value="${escHtml(ctx.phone)}" placeholder="+7 900 000-00-00">
                </div>
                <div class="pcx-vx-field">
                    <label>Имя покупателя</label>
                    <input type="text" data-f="name" value="${escHtml(ctx.contactName)}">
                </div>
                <div class="pcx-vx-field">
                    <label>${isWedding ? 'Пара' : 'Кому (получатель)'}</label>
                    <input type="text" data-f="recipient" placeholder="${isWedding ? 'Анна и Сергей' : 'Необязательно'}">
                </div>
                ${isWedding ? `
                    <div class="pcx-vx-field">
                        <label>Дата свадьбы</label>
                        <input type="date" data-f="wedding_date">
                    </div>` : ''}
                ${isWedding && canLoyalty('issue') ? `
                    <div class="pcx-vx-field pcx-vx-field--wide">
                        <label class="pcx-vx-check"><input type="checkbox" data-f="auto" checked> Создать торговую точку и QR в Точке автоматически</label>
                        <div class="pcx-vx-muted">Точка «Для фамилия» и многоразовый QR на счёт подписок. После выпуска можно сразу скачать табличку для гостей.</div>
                    </div>
                    ${vxSbpAutoFieldsHtml('')}` : ''}
                ${isWedding ? `
                    <div class="pcx-vx-field pcx-vx-field--wide" data-f="manual-merchant">
                        <label>Торговая точка СБП (для оплат по QR)</label>
                        <input type="text" data-f="merchant" placeholder="MA0004772653" autocomplete="off" spellcheck="false">
                        <div class="pcx-vx-muted">Интернет-банк Точки: «QR-платежи» -> точка «Для фамилия», номер под названием. Оплаты гостей по её QR будут сами зачисляться на подписку. Можно добавить позже.</div>
                    </div>` : ''}
                <div class="pcx-vx-field pcx-vx-field--wide">
                    <label>Пожелание</label>
                    <textarea rows="2" data-f="message" placeholder="Текст для получателя, необязательно"></textarea>
                </div>
                <div class="pcx-vx-field pcx-vx-field--wide">
                    <label>Служебный комментарий</label>
                    <input type="text" data-f="comment" placeholder="Например, оплачен переводом, видит только команда">
                </div>
            </div>
            <div data-f="error"></div>
            <div class="pcx-vx-actions">
                <button class="pcx-btn pcx-btn--ghost" data-f="cancel">Отмена</button>
                <button class="pcx-btn pcx-btn--primary" data-f="submit">Выпустить</button>
            </div>`;

        const field = (name) => body.querySelector(`[data-f="${name}"]`);
        field('cancel').onclick = close;
        if (!isFlower) field('amount').focus();
        const autoOn = () => !!(field('auto') && field('auto').checked);
        if (field('auto')) {
            vxBindSbpAutoFields(body);
            const toggle = () => {
                body.querySelectorAll('[data-f="sbp-field"]').forEach(el => { el.style.display = autoOn() ? '' : 'none'; });
                field('manual-merchant').style.display = autoOn() ? 'none' : '';
            };
            field('auto').onchange = toggle;
            toggle();
        }

        field('submit').onclick = async () => {
            const errBox = field('error');
            const rawAmount = field('amount').value.trim();
            const tierEl = body.querySelector('[data-f="tier"]:checked');
            const tier = isFlower && tierEl ? tiers.find(t => t.tier === tierEl.value) : null;
            if (isFlower && !tier) {
                errBox.innerHTML = vxNote('warn', 'Выберите тариф');
                return;
            }
            if (isFlower && !field('start_date').value) {
                errBox.innerHTML = vxNote('warn', 'Укажите дату первой доставки');
                field('start_date').focus();
                return;
            }
            const kop = tier ? tier.price_kop : (rawAmount === '' && isWedding ? 0 : rubToKop(rawAmount));
            if (!isFinite(kop) || kop < 0 || (!isWedding && kop === 0)) {
                errBox.innerHTML = vxNote('warn', 'Укажите сумму больше нуля');
                field('amount').focus();
                return;
            }
            if (!field('phone').value.trim()) {
                errBox.innerHTML = vxNote('warn', 'Укажите телефон покупателя - по нему сертификат найдётся у клиента');
                field('phone').focus();
                return;
            }
            let sbpFields = null;
            if (autoOn()) {
                sbpFields = vxReadSbpAuto(body);
                if (sbpFields.error) {
                    errBox.innerHTML = vxNote('warn', escHtml(sbpFields.error));
                    field('surname').focus();
                    return;
                }
            }
            const merchant = field('merchant') && !autoOn() ? field('merchant').value.replace(/\s+/g, '').toUpperCase() : '';
            if (merchant && !/^[A-Z]{2}[0-9]{6,14}$/.test(merchant)) {
                errBox.innerHTML = vxNote('warn', 'ID торговой точки выглядит как MA0004772653 - две латинские буквы и цифры');
                field('merchant').focus();
                return;
            }
            const meta = {};
            if (field('wedding_date') && field('wedding_date').value) meta.wedding_date = field('wedding_date').value;

            const what = tier
                ? `цветочная подписка ${tier.tier} на ${formatKop(kop)}, первая доставка ${vxPlanDate(field('start_date').value)}`
                : `${kind.title.toLowerCase()} на ${formatKop(kop)}`;
            if (!confirm(`Выпустить: ${what}?` +
                (sbpFields ? `\nИ создать в Точке точку «${sbpFields.brand_name}» с QR для гостей.` : ''))) return;

            field('submit').disabled = true;
            errBox.innerHTML = '';
            try {
                const res = await loyaltyRequest('POST', '/api/v1/vouchers', {
                    kind: kind.key,
                    nominal_kop: kop,
                    buyer_phone: field('phone').value.trim(),
                    buyer_name: field('name').value.trim(),
                    contact_id: ctx.contactId || 0,
                    lead_id: leadId || 0,
                    sbp_merchant_id: merchant,
                    flower_tier: tier ? tier.tier : '',
                    start_date: tier ? field('start_date').value : '',
                    recipient_name: field('recipient').value.trim(),
                    message: field('message').value.trim(),
                    comment: field('comment').value.trim(),
                    meta: Object.keys(meta).length ? meta : null,
                    actor: getCurrentManagerName(),
                    idempotency_key: idemKey
                });
                const v = res.voucher;
                body.innerHTML = `
                    <div>
                        <h3 class="pcx-vx-modal__title">${escHtml(v.kind_title)} выпущен${kind.key === 'certificate' ? '' : 'а'}</h3>
                        <div class="pcx-vx-muted">${v.flower ? 'Тариф ' + escHtml(v.flower.tier) + ', ' : ''}${formatKop(v.nominal_kop)}${v.buyer_name ? ', ' + escHtml(v.buyer_name) : ''}${v.buyer_phone ? ', ' + escHtml(vxPhone(v.buyer_phone)) : ''}</div>
                    </div>
                    <div class="pcx-vx-codebig">${escHtml(v.code)}</div>
                    <div data-f="sbp-status"></div>
                    <div class="pcx-vx-actions pcx-vx-actions--center">
                        ${v.flower ? '<button class="pcx-btn pcx-btn--ghost" data-f="flower-pdf" title="Карточка в подарок, QR ведёт на проверку остатка букетов">Скачать PDF</button>' : ''}
                        <button class="pcx-btn pcx-btn--ghost" data-f="copy-code">Копировать номер</button>
                        <button class="pcx-btn pcx-btn--ghost" data-f="copy-text" title="Номер и условия - вставить в переписку с клиентом">Текст для клиента</button>
                        <button class="pcx-btn pcx-btn--primary" data-f="open">Открыть карточку</button>
                    </div>`;
                if (sbpFields) {
                    // точка и QR - отдельным шагом: подписка уже выпущена, сбой Точки её не отменяет
                    const st = field('sbp-status');
                    const runSbp = async () => {
                        st.innerHTML = vxNote('info', 'Создаём точку и QR в Точке...');
                        try {
                            const sv = await vxCreateSbp(v.code, sbpFields);
                            st.innerHTML = vxNote('ok', `Точка «${escHtml(sbpFields.brand_name)}» ${escHtml(sv.sbp_merchant_id || '')} и QR готовы. Оплаты гостей будут сами зачисляться на подписку.`) +
                                '<div class="pcx-vx-row"><button class="pcx-btn pcx-btn--primary" data-f="plate">Скачать табличку PDF</button></div>';
                            const plateBtn = field('plate');
                            plateBtn.onclick = async () => {
                                plateBtn.disabled = true;
                                try { await vxDownloadPlate(sv); } catch (e) { showNotification('PDF не получился: ' + e.message, 'error'); }
                                plateBtn.disabled = false;
                            };
                        } catch (e) {
                            st.innerHTML = vxNote('err', 'Подписка выпущена, но точку и QR создать не удалось: ' + escHtml(e.message)) +
                                '<div class="pcx-vx-row"><button class="pcx-btn pcx-btn--ghost" data-f="sbp-retry">Повторить</button><span class="pcx-vx-muted">или позже - кнопкой «Создать точку и QR» в карточке</span></div>';
                            field('sbp-retry').onclick = runSbp;
                        }
                    };
                    runSbp();
                }
                if (field('flower-pdf')) {
                    const pdfBtn = field('flower-pdf');
                    pdfBtn.onclick = async () => {
                        pdfBtn.disabled = true;
                        try { await loyaltyDownload('/api/v1/vouchers/' + encodeURIComponent(v.code) + '/pdf', 'Цветочная подписка ' + v.code + '.pdf'); } catch (e) { showNotification('PDF не получился: ' + e.message, 'error'); }
                        pdfBtn.disabled = false;
                    };
                }
                field('copy-code').onclick = () => vxCopy(v.code);
                field('copy-text').onclick = () => vxCopy(vxClientText(v));
                field('open').onclick = () => {
                    close();
                    openVoucherModal(v.code);
                };
                showNotification(`Выпущен номер ${v.code}`, 'success');
                vxRefreshAll();
            } catch (error) {
                errBox.innerHTML = vxNote('err', escHtml(error.message));
                field('submit').disabled = false;
            }
        };
    }

    // ---------- разделы по видам: сводка и список ----------

    function renderVxKindPanel() {
        const panel = document.getElementById('vx-kind-panel');
        if (!panel) return;
        const kind = vxKindDef(vxSubtab);
        panel.innerHTML = `
            <section class="pcx-vx-block">
                <div class="pcx-vx-block__title">
                    <span>${kind.label}</span>
                    ${canLoyalty('issue') ? `<button class="pcx-btn pcx-btn--primary" data-vx="issue">${ICONS.plus}<span>Выпустить</span></button>` : ''}
                </div>
                <div class="pcx-vx-row pcx-vx-between">
                    <div class="pcx-vx-pills" data-vx="periods">
                        ${VX_PERIODS.map(p => `<button class="pcx-vx-pill${p.key === vxPeriod ? ' is-active' : ''}" data-period="${p.key}">${p.label}</button>`).join('')}
                    </div>
                    <button class="pcx-iconbtn" data-vx="refresh" title="Обновить">${ICONS.refresh}</button>
                </div>
                <div class="pcx-vx-stats" data-vx="stats"></div>
                <div class="pcx-vx-filters">
                    <select data-vx="state">
                        <option value="">Все состояния</option>
                        <option value="active">Действуют</option>
                        <option value="exhausted">Остаток 0</option>
                        <option value="blocked">Заблокированы</option>
                    </select>
                    <input type="text" data-vx="q" placeholder="Поиск: номер, телефон, имя или № сделки">
                </div>
                <div data-vx="list"></div>
            </section>`;

        const issueBtn = panel.querySelector('[data-vx="issue"]');
        if (issueBtn) issueBtn.onclick = () => openIssueModal(vxSubtab);
        panel.querySelectorAll('[data-period]').forEach(btn => {
            btn.onclick = () => {
                vxPeriod = btn.dataset.period;
                panel.querySelectorAll('[data-period]').forEach(b => b.classList.toggle('is-active', b === btn));
                loadVxStats(panel);
            };
        });
        panel.querySelector('[data-vx="refresh"]').onclick = () => {
            loadVxStats(panel);
            loadVxList(panel, false);
        };
        panel.querySelector('[data-vx="state"]').onchange = () => loadVxList(panel, false);
        let searchTimer = null;
        panel.querySelector('[data-vx="q"]').addEventListener('input', () => {
            clearTimeout(searchTimer);
            searchTimer = setTimeout(() => loadVxList(panel, false), 400);
        });

        loadVxStats(panel);
        loadVxList(panel, false);
    }

    async function loadVxStats(panel) {
        const box = panel.querySelector('[data-vx="stats"]');
        if (!box) return;
        const kindKey = vxSubtab;
        const period = VX_PERIODS.find(p => p.key === vxPeriod) || VX_PERIODS[1];
        const from = period.days ? new Date(Date.now() - period.days * 864e5) : new Date('2020-01-01T00:00:00Z');
        box.innerHTML = '<div class="pcx-vx-muted">Считаю...</div>';
        try {
            const res = await loyaltyRequest('GET', '/api/v1/stats?from=' + encodeURIComponent(from.toISOString()));
            if (kindKey !== vxSubtab) return; // пока считали, переключили раздел
            const s = (res.kinds || []).find(k => k.kind === kindKey) || {};
            const isSub = kindKey !== 'certificate';
            box.innerHTML = [
                vxStat('Остаток у клиентов', formatKop(s.balance_kop), vxPlural(s.active || 0, 'действует', 'действуют', 'действуют'), 'accent'),
                vxStat('Выпущено за период', formatKop(s.period_issued_kop),
                    `${s.period_issued_count || 0} шт.` + (isSub && s.period_topup_kop ? `, пополнено на ${formatKop(s.period_topup_kop)}` : '')),
                vxStat('Потрачено за период', formatKop(s.period_spent_kop)),
                vxStat('За всё время', formatKop((s.issued_kop || 0) + (s.topup_kop || 0)), `${s.count || 0} шт., потрачено ${formatKop(s.spent_kop)}`),
                vxStat('Не действуют', String((s.exhausted || 0) + (s.blocked || 0)),
                    `${s.exhausted || 0} пустых, ${s.blocked || 0} в блоке`)
            ].join('');
        } catch (error) {
            box.innerHTML = vxNote('err', escHtml(error.message));
        }
    }

    async function loadVxList(panel, more) {
        const box = panel.querySelector('[data-vx="list"]');
        if (!box) return;
        const kindKey = vxSubtab;
        const state = panel.querySelector('[data-vx="state"]').value;
        const q = panel.querySelector('[data-vx="q"]').value.trim();
        const seq = ++vxListSeq;
        const params = new URLSearchParams({ kind: kindKey, limit: '50', offset: String(more ? vxList.items.length : 0) });
        if (state) params.set('state', state);
        if (q) params.set('q', q);
        if (!more) box.innerHTML = '<div class="pcx-vx-muted">Загружаю...</div>';
        try {
            const res = await loyaltyRequest('GET', '/api/v1/vouchers?' + params.toString());
            if (seq !== vxListSeq) return; // уже пришёл более свежий запрос
            vxList = { items: more ? vxList.items.concat(res.items || []) : (res.items || []), total: res.total || 0 };
            if (!vxList.items.length) {
                const kindDef = vxKindDef(kindKey);
                box.innerHTML = (q || state)
                    ? `<div class="pcx-vx-empty"><div class="pcx-vx-empty__title">Ничего не нашлось</div>
                        <div class="pcx-vx-empty__text">Попробуйте другой номер, телефон или уберите фильтр</div></div>`
                    : `<div class="pcx-vx-empty"><div class="pcx-vx-empty__title">${kindDef.label}: пока ни одного</div>
                        <div class="pcx-vx-empty__text">${canLoyalty('issue')
                            ? 'Нажмите «Выпустить» - номер появится здесь'
                            : 'Выпускает администратор, выпущенные появятся здесь'}</div></div>`;
                return;
            }
            const kind = vxKindDef(kindKey);
            const rest = vxList.total - vxList.items.length;
            box.innerHTML = `
                <div class="pcx-vx-tablewrap"><table class="pcx-vx-table">
                    <thead><tr>
                        <th>Номер</th><th>Покупатель</th><th>Выпущен</th>
                        <th class="pcx-vx-num">${kind.nominal}</th><th class="pcx-vx-num">Потрачено</th><th class="pcx-vx-num">Остаток</th><th>Состояние</th>
                    </tr></thead>
                    <tbody>${vxList.items.map(v => `
                        <tr class="is-click" data-vx-open="${escHtml(v.code)}">
                            <td class="pcx-vx-code">${escHtml(v.code)}</td>
                            <td>${escHtml(v.buyer_name || '')}<div class="pcx-vx-muted">${escHtml(vxPhone(v.buyer_phone))}</div></td>
                            <td class="pcx-vx-nowrap">${vxDate(v.created_at)}${v.lead_id ? `<div class="pcx-vx-muted">${vxLeadLink(v.lead_id)}</div>` : ''}</td>
                            <td class="pcx-vx-num">${formatKop(v.nominal_kop + (v.topup_kop || 0))}</td>
                            <td class="pcx-vx-num">${formatKop(v.spent_kop)}</td>
                            <td class="pcx-vx-num"><b>${formatKop(v.balance_kop)}</b>${v.flower ? `<div class="pcx-vx-muted">${escHtml(v.flower.tier)}: ${v.flower.bouquets_left} из ${v.flower.bouquets_total}</div>` : ''}</td>
                            <td>${vxBadge(v)}</td>
                        </tr>`).join('')}
                    </tbody>
                </table></div>
                ${rest > 0 ? `<button class="pcx-btn pcx-btn--ghost pcx-vx-more" data-vx="more">Показать ещё ${rest}</button>` : ''}
                <div class="pcx-vx-muted pcx-vx-hint">Показано ${vxList.items.length} из ${vxList.total}</div>`;
            vxBindOpen(box);
            const moreBtn = box.querySelector('[data-vx="more"]');
            if (moreBtn) moreBtn.onclick = () => loadVxList(panel, true);
        } catch (error) {
            if (seq === vxListSeq) box.innerHTML = vxNote('err', escHtml(error.message));
        }
    }

    // ---------- Акции и рассылки (pcx-cmp) ----------

    let cmpSubtab = 'send';
    let cmpList = [];
    let cmpAudiences = null;
    let cmpMediaUrls = new Map();
    let cmpPollTimer = null;
    let cmpPollInFlight = false;
    let cmpSelectedStatsId = 0;
    let cmpStatsCache = new Map();
    let cmpRunStateByCamp = new Map();
    let cmpQuickCache = null;
    let cmpQuickCacheTs = 0;
    let cmpShowArchive = false;

    function cmpStopPolling() {
        if (cmpPollTimer) {
            clearInterval(cmpPollTimer);
            cmpPollTimer = null;
        }
        cmpPollInFlight = false;
    }

    function cmpRenderRunsHtml(runs) {
        return (runs || []).slice(0, 5).map(r => {
            const pct = r.total_count > 0 ? Math.min(100, Math.round(((r.sent_count + r.skipped_count + r.error_count) / r.total_count) * 100)) : 0;
            const chName = { vk: 'ВКонтакте', tg: 'Telegram', max: 'MAX' }[r.channel] || r.channel;
            let modeName = r.mode === 'test' ? 'Тест' : 'Рассылка';
            if (r.channel === 'vk' && r.mode === 'live' && r.target_json) {
                try {
                    const t = JSON.parse(r.target_json);
                    if (t.vk_outside_senler) modeName = 'Рассылка - вне Senler';
                    else if (t.vk_live_all) modeName = 'Рассылка - все живые';
                    else if (t.vk_all_active || (Array.isArray(t.vk_group_ids) && t.vk_group_ids.length)) modeName = 'Рассылка - Senler';
                } catch (e) {}
            }
            const activeRun = r.state === 'queued' || r.state === 'running';
            return `
                <div class="pcx-cmp-run">
                    <div>
                        <b>${chName} (${modeName})</b> ${cmpRunStateBadge(r.state)}
                        <span class="pcx-vx-muted" style="margin-left: 6px;">Отправлено: ${r.sent_count}${r.total_count ? ' из ' + r.total_count : ''}${r.skipped_count ? ', пропущено: ' + r.skipped_count : ''}${r.error_count ? ', ошибок: ' + r.error_count : ''}</span>
                        ${r.last_error ? `<div class="pcx-vx-muted pcx-vx-danger">${escHtml(r.last_error)}</div>` : ''}
                    </div>
                    ${activeRun ? `<button class="pcx-btn pcx-btn--danger" data-cmp-cancel-run="${r.id}">Остановить</button>` : ''}
                </div>
                ${activeRun ? `<div class="pcx-cmp-progress"><div class="pcx-cmp-progress__bar" style="width:${pct}%"></div></div>` : ''}`;
        }).join('');
    }

    function cmpBindCancelRunButtons(root, campId) {
        if (!root) return;
        root.querySelectorAll('[data-cmp-cancel-run]').forEach(btn => {
            btn.onclick = async () => {
                const runId = Number(btn.dataset.cmpCancelRun);
                if (!confirm('Остановить эту рассылку?')) return;
                try {
                    await loyaltyRequest('POST', `/api/v1/campaign-runs/${runId}/cancel`);
                    showNotification('Рассылка остановлена', 'info');
                    await cmpRefreshRunsInPlace([campId]);
                } catch (err) {
                    showNotification('Ошибка: ' + err.message, 'error');
                }
            };
        });
    }

    async function cmpRefreshRunsInPlace(campIds) {
        const panelEl = document.getElementById('cmp-panel');
        if (!panelEl || cmpSubtab !== 'manage') {
            cmpStopPolling();
            return;
        }
        const visible = cmpList.filter(c => c.status !== 'archived').slice(0, 12);
        const ids = Array.isArray(campIds) && campIds.length > 0
            ? campIds
            : visible.filter(c => (c.runs || []).some(r => r.state === 'queued' || r.state === 'running')).map(c => c.id);
        if (ids.length === 0) {
            cmpStopPolling();
            return;
        }
        await Promise.all(ids.map(async cid => {
            try {
                const r = await loyaltyRequest('GET', `/api/v1/campaigns/${cid}/runs`);
                const runs = r.runs || [];
                const camp = cmpList.find(x => x.id === cid);
                if (camp) camp.runs = runs;
                const box = panelEl.querySelector(`[data-cmp-runs="${cid}"]`);
                if (box) {
                    const html = cmpRenderRunsHtml(runs);
                    box.innerHTML = html;
                    box.style.display = html ? 'flex' : 'none';
                    cmpBindCancelRunButtons(box, cid);
                }
            } catch (e) {}
        }));

        const hasActive = visible.some(c => (c.runs || []).some(r => r.state === 'queued' || r.state === 'running'));
        if (!hasActive) cmpStopPolling();
    }

    function cmpStartRunsPolling() {
        const visible = cmpList.filter(c => c.status !== 'archived').slice(0, 12);
        const hasActive = visible.some(c => (c.runs || []).some(r => r.state === 'queued' || r.state === 'running'));
        if (!hasActive) {
            cmpStopPolling();
            return;
        }
        if (cmpPollTimer) return;
        cmpPollTimer = setInterval(async () => {
            if (cmpPollInFlight) return;
            cmpPollInFlight = true;
            try {
                await cmpRefreshRunsInPlace();
            } finally {
                cmpPollInFlight = false;
            }
        }, 4000);
    }

    const CMP_TEST_KEYS = {
        vk: 'promo_cmp_test_vk',
        tg: 'promo_cmp_test_tg',
        max: 'promo_cmp_test_max'
    };

    function cmpGetTestTarget(ch) {
        try {
            const raw = localStorage.getItem(CMP_TEST_KEYS[ch]);
            if (!raw) return null;
            return ch === 'vk' ? JSON.parse(raw) : raw;
        } catch (e) {
            return null;
        }
    }

    function cmpSetTestTarget(ch, val) {
        try {
            if (!val) localStorage.removeItem(CMP_TEST_KEYS[ch]);
            else localStorage.setItem(CMP_TEST_KEYS[ch], ch === 'vk' ? JSON.stringify(val) : String(val));
        } catch (e) {}
    }

    function cmpRunSelection(campId) {
        if (!cmpRunStateByCamp.has(campId)) {
            cmpRunStateByCamp.set(campId, {
                vkMode: 'all',
                vkGroups: new Set(),
                vkFilter: '',
                tgSegment: 'all',
                maxSegment: 'all',
                useVK: true,
                useTG: true,
                useMAX: true
            });
        }
        return cmpRunStateByCamp.get(campId);
    }

    async function loyaltyUploadMedia(campaignId, kind, file, buttonId = 0, stepId = 0) {
        const { url, token } = await getLoyaltySettings();
        if (!token) throw new Error('Не задан токен доступа');
        const fd = new FormData();
        fd.append('kind', kind);
        if (buttonId > 0) fd.append('button_id', String(buttonId));
        if (stepId > 0) fd.append('step_id', String(stepId));
        fd.append('file', file, file.name || 'photo.jpg');
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'POST',
                url: `${url}/api/v1/campaigns/${campaignId}/media`,
                headers: { 'Authorization': 'Bearer ' + token },
                data: fd,
                timeout: 60000,
                onload: (res) => {
                    let data = null;
                    try { data = JSON.parse(res.responseText || 'null'); } catch (e) {}
                    if (res.status >= 200 && res.status < 300 && data) {
                        resolve(data);
                        return;
                    }
                    const msg = (data && data.error && data.error.message) || `Ошибка загрузки фото (HTTP ${res.status})`;
                    reject(new Error(msg));
                },
                onerror: () => reject(new Error('Нет связи с сервисом при загрузке фото')),
                ontimeout: () => reject(new Error('Загрузка фото заняла слишком много времени'))
            });
        });
    }

    async function cmpFetchMediaBlob(mediaId) {
        const { url, token } = await getLoyaltySettings();
        if (!token) throw new Error('Не задан токен доступа');
        return new Promise((resolve, reject) => {
            GM.xmlHttpRequest({
                method: 'GET',
                url: `${url}/api/v1/campaign-media/${mediaId}`,
                headers: { 'Authorization': 'Bearer ' + token },
                responseType: 'blob',
                timeout: 25000,
                onload: (res) => {
                    if (res.status === 200 && res.response) {
                        resolve(res.response);
                        return;
                    }
                    reject(new Error(`Не удалось загрузить фото (HTTP ${res.status})`));
                },
                onerror: () => reject(new Error('Нет связи при загрузке фото')),
                ontimeout: () => reject(new Error('Таймаут загрузки фото'))
            });
        });
    }

    async function cmpGetMediaObjectUrl(mediaId) {
        if (cmpMediaUrls.has(mediaId)) return cmpMediaUrls.get(mediaId);
        const blob = await cmpFetchMediaBlob(mediaId);
        const objUrl = URL.createObjectURL(blob);
        cmpMediaUrls.set(mediaId, objUrl);
        return objUrl;
    }

    function cmpHydrateImages(root) {
        if (!root) return;
        root.querySelectorAll('img[data-cmp-media]').forEach(img => {
            const id = parseInt(img.dataset.cmpMedia, 10);
            if (!id) return;
            cmpGetMediaObjectUrl(id).then(u => {
                if (img.isConnected) img.src = u;
            }).catch(() => {});
        });
    }

    function cmpSleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }

    function cmpFindAttachButton() {
        const selectors = [
            'button[title*="прикрепить"]', 'button[title*="Прикрепить"]', 'button[title*="файл"]',
            'label[for*="attach"]', '.feed-compose__attach', '.talks__attach-button', '.js-feed-compose-attach'
        ];
        for (const s of selectors) {
            const el = document.querySelector(s);
            if (el && el.offsetParent !== null) return el;
        }
        return null;
    }

    function cmpFindChatFileInput() {
        const selectors = [
            'input#note-edit-attach-filenew', 'input[id*="attach"]', 'input[name="UserFile"]',
            'input[type="file"]', '.talks input[type="file"]', '[data-entity="talks"] input[type="file"]',
            '.messenger input[type="file"]', '.feed-compose input[type="file"]'
        ];
        for (const s of selectors) {
            const inputs = document.querySelectorAll(s);
            for (const inp of inputs) return inp;
        }
        return null;
    }

    function cmpFindChatMessageInput() {
        const selectors = [
            'textarea[name="NOTE[PARAMS][TEXT]"]', 'textarea.feed-compose__message',
            'textarea.note-edit-message', 'textarea.talks__message-input',
            '.talks textarea', '[data-entity="talks"] textarea', '.messenger textarea',
            '.talks__wrapper textarea', '.messenger__wrapper textarea', '.feed-compose textarea',
            'textarea[placeholder*="сообщение"]', 'textarea[placeholder*="Сообщение"]',
            'textarea[placeholder*="введите"]', 'div[contenteditable="true"]', '[contenteditable="true"][role="textbox"]'
        ];
        for (const s of selectors) {
            const inputs = document.querySelectorAll(s);
            for (const inp of inputs) {
                if (inp.offsetParent !== null || inp.contentEditable === 'true') return inp;
            }
        }
        return null;
    }

    function cmpFindChatSendButton() {
        const selectors = [
            'button.button-input-submit', 'button.feed-compose__send', 'button[type="submit"].talks__send',
            '.talks button[type="submit"]', 'button.messenger-send', '.talks__send-button',
            '.feed-compose button[type="submit"]', 'button.js-feed-compose-submit'
        ];
        for (const s of selectors) {
            const btn = document.querySelector(s);
            if (btn && btn.offsetParent !== null) return btn;
        }
        return null;
    }

    function cmpIsChatOpened() {
        const inp = cmpFindChatMessageInput();
        const send = cmpFindChatSendButton();
        const att = cmpFindAttachButton();
        if (inp && (send || att)) return true;
        const chatSelectors = ['.feed-compose', '.feed-amojo_actions', '.widget_talks__wrapper', '[data-entity="talks"]', '.talks__wrapper', '.messenger__wrapper'];
        for (const s of chatSelectors) {
            const el = document.querySelector(s);
            if (el && el.offsetParent !== null) {
                const vis = el.querySelector('textarea, input[type="text"], [contenteditable="true"]');
                if (vis && vis.offsetParent !== null) return true;
            }
        }
        return false;
    }

    async function cmpTriggerChatSend() {
        const sendBtn = cmpFindChatSendButton();
        if (sendBtn && sendBtn.offsetParent !== null) {
            sendBtn.click();
            await cmpSleep(500);
            return;
        }
        const msgInput = cmpFindChatMessageInput();
        if (msgInput) {
            msgInput.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true
            }));
            await cmpSleep(500);
        }
    }

    async function cmpSendFileToChat(blob, filename) {
        const fileInput = cmpFindChatFileInput();
        if (!fileInput) throw new Error('Не найден input загрузки файла в чате');
        const file = new File([blob], filename || 'photo.jpg', { type: blob.type || 'image/jpeg' });
        const dt = new DataTransfer();
        dt.items.add(file);
        fileInput.files = dt.files;
        fileInput.dispatchEvent(new Event('change', { bubbles: true }));
        fileInput.dispatchEvent(new Event('input', { bubbles: true }));
        await cmpSleep(1200);
        await cmpTriggerChatSend();
    }

    async function cmpSendTextToChat(text) {
        const msgInput = cmpFindChatMessageInput();
        if (!msgInput) throw new Error('Не найдено поле ввода сообщения в чате');
        msgInput.focus();
        if (msgInput.contentEditable === 'true') {
            msgInput.textContent = text;
        } else {
            msgInput.value = text;
        }
        msgInput.dispatchEvent(new Event('input', { bubbles: true }));
        msgInput.dispatchEvent(new Event('change', { bubbles: true }));
        await cmpSleep(150);
        await cmpTriggerChatSend();
    }

    async function cmpApplyPromoToLead(leadId, camp) {
        if (!leadId || !camp.promo_code) return false;
        let enumId = camp.promo_amo_enum_id || 0;
        if (!enumId) {
            let item = findPromoEnumItem(camp.promo_code);
            if (!item) {
                await syncWithAmoCRM(true, true);
                item = findPromoEnumItem(camp.promo_code);
            }
            if (!item) {
                await addPromoCodeToAmoCRM(camp.promo_code);
                item = findPromoEnumItem(camp.promo_code);
            }
            if (item) enumId = item.id;
        }
        if (!enumId) throw new Error(`Промокод «${camp.promo_code}» не найден в поле amoCRM`);
        const res = await fetch(`${window.location.origin}/api/v4/leads/${leadId}`, {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                custom_fields_values: [{ field_id: PROMO_FIELD_ID, values: [{ enum_id: enumId }] }]
            })
        });
        if (!res.ok) throw new Error(`Ошибка записи промокода в сделку (HTTP ${res.status})`);
        return true;
    }

    const CMP_VAR_PLACEHOLDERS = new Set([
        'без имени', 'клиент', 'клиент telegram', 'не указан', 'deleted', 'user', 'пользователь', 'unknown'
    ]);

    function cmpCleanFirstName(raw) {
        const s = String(raw || '').trim();
        if (!s) return '';
        if (CMP_VAR_PLACEHOLDERS.has(s.toLowerCase())) return '';
        const first = (s.split(/\s+/)[0] || '').trim();
        if (!first || first.startsWith('@') || first.startsWith('+')) return '';
        if (/^id\d+$/i.test(first) || !/\p{L}/u.test(first)) return '';
        if (CMP_VAR_PLACEHOLDERS.has(first.toLowerCase())) return '';
        return first;
    }

    function cmpRenderVariables(text, firstName = '', promoCode = '') {
        const src = String(text || '');
        const hasPromo = /\{(?:промокод|promo)\}/i.test(src);
        const hasName = /(\{(?:имя|name)(?:\|([^}]*))?\}|%username%)/i.test(src);
        if (!hasPromo && !hasName) return src;

        let out = hasPromo ? src.replace(/\{(?:промокод|promo)\}/gi, String(promoCode || '').trim()) : src;
        if (!/(\{(?:имя|name)(?:\|([^}]*))?\}|%username%)/i.test(out)) return out;

        const cleanName = cmpCleanFirstName(firstName);
        let hasSentinel = false;
        out = out.replace(/(\{(?:имя|name)(?:\|([^}]*))?\}|%username%)/gi, (_, __, fallbackRaw) => {
            if (cleanName) return cleanName;
            const fb = String(fallbackRaw || '').trim();
            if (fb) return fb;
            hasSentinel = true;
            return '\x00';
        });
        if (!hasSentinel) return out;

        out = out.replace(/,[\t ]*\x00[\t ]*,/g, ',');
        out = out.replace(/,[\t ]*\x00/g, '');
        out = out.replace(/(^|\n|[.!?][\t ]+)\x00[\t ]*,[\t ]*(\p{L})/gu, (_, p1, ch) => p1 + ch.toLocaleUpperCase('ru-RU'));
        out = out.replace(/\x00[\t ]*,[\t ]*/g, '');
        out = out.replace(/[\t ]+\x00[\t ]+/g, ' ');
        out = out.replace(/(^|\n|[.!?][\t ]+)\x00[\t ]+(\p{L})/gu, (_, p1, ch) => p1 + ch.toLocaleUpperCase('ru-RU'));
        out = out.replace(/\x00[\t ]+/g, '');
        out = out.replace(/[\t ]+\x00/g, '');
        return out.replaceAll('\x00', '');
    }

    function cmpGetContactFirstName() {
        const domFn = document.querySelector('input[name="contact[FN]"]')?.value;
        return cmpCleanFirstName(domFn || currentContactName || '');
    }

    function cmpInsertAtCursor(el, token) {
        if (!el) return;
        const start = typeof el.selectionStart === 'number' ? el.selectionStart : el.value.length;
        const end = typeof el.selectionEnd === 'number' ? el.selectionEnd : el.value.length;
        el.value = el.value.slice(0, start) + token + el.value.slice(end);
        const pos = start + token.length;
        el.focus();
        if (typeof el.setSelectionRange === 'function') {
            el.setSelectionRange(pos, pos);
        }
        el.dispatchEvent(new Event('input', { bubbles: true }));
    }

    async function cmpSendToChat(camp, btn = null) {
        const media = btn ? (btn.reply_media || []) : (camp.reply_media || []);
        const rawReplyText = String(btn ? (btn.reply_text || '') : (camp.reply_text || '')).trim();
        const replyText = rawReplyText ? cmpRenderVariables(rawReplyText, cmpGetContactFirstName(), camp.promo_code || '') : '';
        if (!replyText && media.length === 0 && !camp.promo_code) {
            showNotification('У этой акции нет текста или фото для отправки', 'warning');
            return;
        }
        if ((replyText || media.length > 0) && !cmpIsChatOpened()) {
            showNotification('Откройте чат в сделке перед отправкой', 'warning');
            return;
        }
        const leadId = getCurrentLeadId();
        let promoSet = false;
        try {
            if (camp.promo_code && leadId > 0) {
                showNotification(`Ставлю промокод ${camp.promo_code}...`, 'info');
                promoSet = await cmpApplyPromoToLead(leadId, camp);
            }
            if (replyText || media.length > 0) {
                closePromoModal();
                for (let i = 0; i < media.length; i++) {
                    const m = media[i];
                    showNotification(`Отправляю фото ${i + 1} из ${media.length}...`, 'info');
                    const blob = await cmpFetchMediaBlob(m.id);
                    await cmpSendFileToChat(blob, m.filename);
                    if (i + 1 < media.length || replyText) await cmpSleep(1400);
                }
                if (replyText) {
                    await cmpSendTextToChat(replyText);
                }
            }
            await loyaltyRequest('POST', `/api/v1/campaigns/${camp.id}/manager-send`, {
                lead_id: leadId,
                promo_set: promoSet
            }).catch(() => {});
            showNotification(promoSet ? `Отправлено в чат, промокод ${camp.promo_code} проставлен` : 'Отправлено в чат', 'success');
        } catch (err) {
            showNotification('Ошибка: ' + err.message, 'error');
        }
    }

    async function renderCampaignsTab(container) {
        cmpStopPolling();
        container.innerHTML = '<div class="pcx-vx"><div class="pcx-vx-muted">Загружаю акции и права...</div></div>';
        try {
            await loadLoyaltyMe(true);
        } catch (err) {
            container.innerHTML = `<div class="pcx-vx">${vxNote('err', escHtml(err.message) + ' Проверьте токен во вкладке «Настройки».')}</div>`;
            return;
        }
        const isCampAdmin = canLoyalty('campaigns');
        if (!isCampAdmin && cmpSubtab !== 'send') cmpSubtab = 'send';

        const subtabs = [{ key: 'send', label: 'Отправить в чат' }];
        if (isCampAdmin) {
            subtabs.push({ key: 'manage', label: 'Рассылки и создание' });
            subtabs.push({ key: 'stats', label: 'Статистика' });
        }

        container.innerHTML = `
            <div class="pcx-vx">
                <div class="pcx-vx-row pcx-vx-between">
                    <div class="pcx-vx-pills pcx-vx-kinds" id="cmp-subtabs">
                        ${subtabs.map(t => `<button class="pcx-vx-pill${t.key === cmpSubtab ? ' is-active' : ''}" data-cmp-tab="${t.key}">${t.label}</button>`).join('')}
                    </div>
                    <div class="pcx-vx-row">
                        <button class="pcx-btn pcx-btn--secondary" id="cmp-refresh-btn">Обновить</button>
                        ${isCampAdmin ? '<button class="pcx-btn pcx-btn--primary" id="cmp-new-btn">+ Новая акция</button>' : ''}
                    </div>
                </div>
                <div id="cmp-panel"></div>
            </div>`;

        container.querySelectorAll('[data-cmp-tab]').forEach(btn => {
            btn.onclick = () => {
                cmpStopPolling();
                cmpSubtab = btn.dataset.cmpTab;
                container.querySelectorAll('[data-cmp-tab]').forEach(b => b.classList.toggle('is-active', b === btn));
                renderCampaignsSubpanel(isCampAdmin);
            };
        });
        document.getElementById('cmp-refresh-btn').onclick = () => renderCampaignsSubpanel(isCampAdmin, true);
        const newBtn = document.getElementById('cmp-new-btn');
        if (newBtn) newBtn.onclick = () => openCampaignEditorModal(null, () => renderCampaignsSubpanel(isCampAdmin, true));

        await renderCampaignsSubpanel(isCampAdmin, false);
    }

    async function renderCampaignsSubpanel(isCampAdmin, forceRefresh = false) {
        const panel = document.getElementById('cmp-panel');
        if (!panel) return;
        cmpStopPolling();
        if (panel.children.length === 0) {
            panel.innerHTML = '<div class="pcx-vx-muted">Загрузка...</div>';
        }
        try {
            const statusParam = isCampAdmin ? 'all' : 'active';
            const [data] = await Promise.all([
                loyaltyRequest('GET', `/api/v1/campaigns?status=${statusParam}`),
                (promoCodesCache.length === 0 || forceRefresh) ? syncWithGoogleSheet(true, forceRefresh).catch(() => {}) : Promise.resolve()
            ]);
            cmpList = data.campaigns || [];
            if (forceRefresh) cmpQuickCache = null;
            if (isCampAdmin && (cmpSubtab === 'manage') && (!cmpAudiences || cmpAudiences.vk_stats_updating || forceRefresh)) {
                cmpAudiences = await loyaltyRequest('GET', `/api/v1/campaigns/audiences${forceRefresh ? '?refresh=1' : ''}`).catch(() => cmpAudiences);
            }
        } catch (err) {
            panel.innerHTML = vxNote('err', escHtml(err.message));
            return;
        }

        if (cmpSubtab === 'send') {
            renderCampaignsSendPanel(panel);
        } else if (cmpSubtab === 'manage') {
            await renderCampaignsManagePanel(panel);
        } else if (cmpSubtab === 'stats') {
            await renderCampaignsStatsPanel(panel, forceRefresh);
        }
    }

    function cmpStatusBadge(c) {
        const map = { active: ['Активна', 'active'], draft: ['Черновик', 'exhausted'], archived: ['Архив', 'exhausted'] };
        const [label, cls] = map[c.status] || [c.status, 'exhausted'];
        return `<span class="pcx-vx-badge pcx-vx-badge--${cls}">${label}</span>`;
    }

    function cmpRunStateBadge(st) {
        const map = {
            queued: ['В очереди', 'exhausted'],
            running: ['Отправляется', 'active'],
            done: ['Готово', 'active'],
            cancelled: ['Остановлена', 'exhausted'],
            failed: ['Ошибка', 'blocked']
        };
        const [label, cls] = map[st] || [st, 'exhausted'];
        return `<span class="pcx-vx-badge pcx-vx-badge--${cls}">${label}</span>`;
    }

    function cmpEffectiveButtons(c) {
        if (Array.isArray(c.buttons) && c.buttons.length > 0) {
            return c.buttons.filter(b => b && String(b.label || '').trim() !== '');
        }
        if (c.button_label && String(c.button_label).trim() !== '') {
            return [{ id: 0, label: c.button_label, reply_text: c.reply_text || '', reply_media: c.reply_media || [] }];
        }
        return [];
    }

    function cmpRenderSendBranchesHtml(c, compact) {
        const btns = cmpEffectiveButtons(c);
        if (btns.length <= 1) {
            const b = btns[0] || null;
            const rText = String(b ? (b.reply_text || '') : (c.reply_text || '')).trim();
            const rMedia = b ? (b.reply_media || []) : (c.reply_media || []);
            return `
                ${rText ? (compact ? `<div class="pcx-cmp-quick__text">${escHtml(rText)}</div>` : `<pre class="pcx-cmp-pre">${escHtml(rText)}</pre>`) : ''}
                ${rMedia.length ? `<div class="pcx-cmp-thumbs">${rMedia.map(m => `<div class="pcx-cmp-thumb"><img data-cmp-media="${m.id}" alt=""></div>`).join('')}</div>` : ''}`;
        }
        return `
            <div class="pcx-cmp-send-branches">
                ${btns.map((b, idx) => {
                    const mCnt = (b.reply_media || []).length;
                    const txt = String(b.reply_text || '').trim();
                    const subParts = [];
                    if (mCnt) subParts.push(`фото: ${mCnt}`);
                    if (txt) subParts.push(txt);
                    const sub = subParts.join(' - ') || 'только промокод и фиксация в чате';
                    return `
                        <div class="pcx-cmp-send-branch">
                            <div class="pcx-cmp-send-branch__info">
                                <span class="pcx-cmp-send-branch__title">${escHtml(b.label)}</span>
                                <span class="pcx-cmp-send-branch__sub">${escHtml(sub)}</span>
                            </div>
                            <button type="button" class="pcx-btn pcx-btn--primary pcx-btn--sm" data-cmp-send-branch="${c.id}:${idx}">Отправить${c.promo_code ? ' и код' : ''}</button>
                        </div>`;
                }).join('')}
            </div>`;
    }

    function cmpBindSendButtons(root, campaigns) {
        root.querySelectorAll('[data-cmp-send], [data-cmp-quick-send]').forEach(btn => {
            btn.onclick = async () => {
                const cid = Number(btn.dataset.cmpSend || btn.dataset.cmpQuickSend);
                const c = campaigns.find(x => x.id === cid);
                if (!c) return;
                const btns = cmpEffectiveButtons(c);
                btn.disabled = true;
                try {
                    await cmpSendToChat(c, btns[0] || null);
                } finally {
                    if (btn.isConnected) btn.disabled = false;
                }
            };
        });
        root.querySelectorAll('[data-cmp-send-branch]').forEach(btn => {
            btn.onclick = async () => {
                const [cidRaw, idxRaw] = String(btn.dataset.cmpSendBranch || '').split(':');
                const c = campaigns.find(x => x.id === Number(cidRaw));
                if (!c) return;
                const b = cmpEffectiveButtons(c)[Number(idxRaw)] || null;
                btn.disabled = true;
                try {
                    await cmpSendToChat(c, b);
                } finally {
                    if (btn.isConnected) btn.disabled = false;
                }
            };
        });
    }

    function renderCampaignsSendPanel(panel) {
        const active = cmpList.filter(c => c.status === 'active' && (!c.valid_until || c.valid_until >= new Date().toISOString().slice(0, 10)));
        if (active.length === 0) {
            panel.innerHTML = `<div class="pcx-vx-empty"><div class="pcx-vx-empty__title">Активных акций пока нет</div>
                <div class="pcx-vx-empty__text">Когда администратор создаст акцию, её можно будет отправить клиенту отсюда в один клик</div></div>`;
            return;
        }
        const leadId = getCurrentLeadId();
        panel.innerHTML = `
            <div class="pcx-vx-block">
                <div class="pcx-vx-muted">${leadId ? `Сделка №${leadId}: нажмите кнопку на нужной акции (или ветке ответа), чтобы поставить промокод в сделку и отправить подборку в открытый чат.` : 'Откройте сделку с чатом, чтобы отправлять подборки клиентам.'}</div>
                ${active.map(c => {
                    const multi = cmpEffectiveButtons(c).length > 1;
                    const linkedPromo = c.promo_code ? findPromoInCache(c.promo_code) : null;
                    const promoSummary = linkedPromo ? formatPromoShortSummary(linkedPromo) : '';
                    return `
                        <div class="pcx-vx-card">
                            <div class="pcx-vx-card__head">
                                <div>
                                    <div class="pcx-vx-action__title">${escHtml(c.title)}</div>
                                    <div class="pcx-vx-row" style="margin-top: 6px;">
                                        ${c.promo_code ? `<span class="pcx-vx-badge pcx-vx-badge--active">Промокод: ${escHtml(c.promo_code)}</span>` : '<span class="pcx-vx-muted">Без промокода</span>'}
                                        ${promoSummary ? `<span class="pcx-vx-muted">${escHtml(promoSummary)}</span>` : ''}
                                        ${c.valid_until ? `<span class="pcx-vx-muted">до ${escHtml(vxPlanDate(c.valid_until))}</span>` : ''}
                                    </div>
                                </div>
                                ${multi ? '' : `<button class="pcx-btn pcx-btn--primary" data-cmp-send="${c.id}">Отправить в чат${c.promo_code ? ' и поставить код' : ''}</button>`}
                            </div>
                            ${cmpRenderSendBranchesHtml(c, false)}
                        </div>`;
                }).join('')}
            </div>`;
        cmpHydrateImages(panel);
        cmpBindSendButtons(panel, active);
    }

    async function quickApplyPromoCode(promo) {
        if (!promo) return;
        const codeInput = document.getElementById('promo-code-input');
        const phoneInput = document.getElementById('client-phone-input');
        const orderInput = document.getElementById('order-amount-input');
        const phone = (phoneInput ? phoneInput.value.trim() : '') || getContactPhoneFromPage() || '';
        const orderAmount = orderInput ? (parseFloat(orderInput.value) || 0) : (currentLeadBudget || 0);

        const friendsCode = await GM.getValue('friendsPromoCode', '');
        if (friendsCode && promoCodeKey(promo.code) === promoCodeKey(friendsCode)) {
            if (codeInput) {
                codeInput.value = promo.code;
                codeInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            await checkPromoCode();
            return;
        }

        const validation = validatePromoCode(promo, phone, orderAmount);
        if (!validation.valid) {
            if (codeInput) {
                codeInput.value = promo.code;
                codeInput.dispatchEvent(new Event('input', { bubbles: true }));
            }
            await checkPromoCode();
            return;
        }

        let enumItem = findPromoEnumItem(promo.code);
        if (!enumItem) {
            await syncWithAmoCRM(true, true).catch(() => {});
            enumItem = findPromoEnumItem(promo.code);
        }
        if (!enumItem) {
            if (codeInput) codeInput.value = promo.code;
            showNotification(`Промокод «${promo.code}» не найден в поле amoCRM. Добавьте его во вкладке «Промокоды».`, 'warning');
            return;
        }

        await applyPromoCode(promo, phone);
    }

    async function loadQuickCampaignsForCheckTab() {
        const layout = document.getElementById('pcx-check-layout');
        const box = document.getElementById('pcx-check-campaigns');
        if (!layout || !box) return;
        let list = null;
        const promoSyncPromise = syncWithGoogleSheet(true).catch(() => {});
        if (cmpQuickCache && (Date.now() - cmpQuickCacheTs) < 60000) {
            list = cmpQuickCache;
            await promoSyncPromise;
        } else {
            try {
                const { token } = await getLoyaltySettings();
                if (token) {
                    const [data] = await Promise.all([
                        loyaltyRequest('GET', '/api/v1/campaigns?status=active'),
                        promoSyncPromise
                    ]);
                    list = data.campaigns || [];
                    cmpQuickCache = list;
                    cmpQuickCacheTs = Date.now();
                } else {
                    list = [];
                    await promoSyncPromise;
                }
            } catch (e) {
                list = [];
                await promoSyncPromise;
            }
        }
        if (!layout.isConnected || !box.isConnected) return;
        const today = new Date().toISOString().slice(0, 10);
        const active = (list || []).filter(c => c.status === 'active' && (!c.valid_until || c.valid_until >= today));
        const usedCodes = new Set(active.map(c => promoCodeKey(c.promo_code)).filter(Boolean));
        const quickPromos = promoCodesCache.filter(p => p.showInQuick && isPromoActiveNow(p) && !usedCodes.has(promoCodeKey(p.code)));
        const totalCount = active.length + quickPromos.length;

        if (totalCount === 0) {
            layout.classList.remove('has-quick');
            box.style.display = 'none';
            box.innerHTML = '';
            return;
        }
        layout.classList.add('has-quick');
        box.style.display = '';
        box.innerHTML = `
            <div class="pcx-cmp-quick__head">
                <h3 class="pcx-cmp-quick__title">Активные акции (${totalCount})</h3>
                ${active.length > 0 ? '<button type="button" class="pcx-cmp-link" data-cmp-quick-all>Все рассылки</button>' : ''}
            </div>
            <div class="pcx-cmp-quick__list">
                ${active.map(c => {
                    const multi = cmpEffectiveButtons(c).length > 1;
                    const linkedPromo = c.promo_code ? findPromoInCache(c.promo_code) : null;
                    const promoSummary = linkedPromo ? formatPromoShortSummary(linkedPromo) : '';
                    return `
                        <div class="pcx-cmp-quick__card">
                            <div class="pcx-cmp-quick__top">
                                <div style="min-width: 0;">
                                    <div class="pcx-cmp-quick__name">${escHtml(c.title)}</div>
                                    <div class="pcx-cmp-quick__meta">
                                        ${c.promo_code ? `<span class="pcx-vx-badge pcx-vx-badge--active">Промокод: ${escHtml(c.promo_code)}</span>` : '<span class="pcx-vx-muted">Без промокода</span>'}
                                        ${c.valid_until ? `<span class="pcx-vx-muted">до ${escHtml(vxPlanDate(c.valid_until))}</span>` : ''}
                                    </div>
                                    ${promoSummary ? `<div class="pcx-cmp-quick__text" style="margin-top: 4px; color: #16161A; font-weight: 600;">${escHtml(promoSummary)}</div>` : ''}
                                </div>
                                ${multi ? '' : `<button type="button" class="pcx-btn pcx-btn--primary pcx-btn--sm" data-cmp-quick-send="${c.id}">Отправить в чат${c.promo_code ? ' и код' : ''}</button>`}
                            </div>
                            ${cmpRenderSendBranchesHtml(c, true)}
                        </div>`;
                }).join('')}
                ${quickPromos.map(p => {
                    const expiryYmd = promoExpiryToYmd(p.expiryDate);
                    const nonDiscount = isNonDiscountPromo(p);
                    const summary = formatPromoShortSummary(p);
                    return `
                        <div class="pcx-cmp-quick__card">
                            <div class="pcx-cmp-quick__top">
                                <div style="min-width: 0;">
                                    <div class="pcx-cmp-quick__name">${escHtml(summary)}</div>
                                    <div class="pcx-cmp-quick__meta">
                                        <span class="pcx-vx-badge pcx-promo-badge-accent">Промокод: ${escHtml(p.code)}</span>
                                        <span class="pcx-vx-badge ${nonDiscount ? 'pcx-promo-badge-local' : (promoWorksOnSite(p) ? 'pcx-promo-badge-site' : 'pcx-promo-badge-local')}">${nonDiscount ? 'Спец. акция' : formatPromoBenefit(p)}</span>
                                        ${expiryYmd ? `<span class="pcx-vx-muted">до ${escHtml(formatDate(expiryYmd))}</span>` : ''}
                                    </div>
                                </div>
                                <button type="button" class="pcx-btn pcx-btn--primary pcx-btn--sm" data-pcx-quick-apply="${escHtml(p.code)}">Применить код</button>
                            </div>
                        </div>`;
                }).join('')}
            </div>`;
        cmpHydrateImages(box);
        const allBtn = box.querySelector('[data-cmp-quick-all]');
        if (allBtn) allBtn.onclick = () => switchTab('campaigns');
        cmpBindSendButtons(box, active);
        box.querySelectorAll('[data-pcx-quick-apply]').forEach(btn => {
            btn.onclick = async () => {
                const p = findPromoInCache(btn.dataset.pcxQuickApply);
                if (!p) return;
                btn.disabled = true;
                try {
                    await quickApplyPromoCode(p);
                } finally {
                    if (btn.isConnected) btn.disabled = false;
                }
            };
        });
    }

    async function renderCampaignsManagePanel(panel) {
        const activeList = cmpList.filter(c => c.status !== 'archived');
        const archivedList = cmpList.filter(c => c.status === 'archived');
        if (cmpList.length === 0) {
            panel.innerHTML = `<div class="pcx-vx-empty"><div class="pcx-vx-empty__title">Акций пока нет</div>
                <div class="pcx-vx-empty__text">Нажмите «+ Новая акция», чтобы создать промокод, текст и подборку сразу для всех каналов</div></div>`;
            return;
        }
        // Подгружаем актуальные запуски только для неархивных акций (первых 12).
        const visible = activeList.slice(0, 12);
        await Promise.all(visible.map(async c => {
            try {
                const r = await loyaltyRequest('GET', `/api/v1/campaigns/${c.id}/runs`);
                c.runs = r.runs || [];
            } catch (e) {
                c.runs = [];
            }
        }));

        const vkGroups = (cmpAudiences && cmpAudiences.vk_groups) || [];
        const vkAllActive = cmpAudiences && cmpAudiences.vk_all_active != null ? cmpAudiences.vk_all_active : null;
        const vkUpdating = !!(cmpAudiences && cmpAudiences.vk_stats_updating);
        const vkLiveAll = cmpAudiences && cmpAudiences.vk_live_all != null ? cmpAudiences.vk_live_all : null;
        const vkOutsideSenler = cmpAudiences && cmpAudiences.vk_outside_senler != null ? cmpAudiences.vk_outside_senler : null;
        const vkLiveUpdating = !!(cmpAudiences && cmpAudiences.vk_live_updating);
        const formatVkModeCount = (sel) => {
            if (sel.vkMode === 'vk_outside_senler') return vkOutsideSenler != null ? vkOutsideSenler.toLocaleString('ru-RU') + ' чел.' : 'подсчёт...';
            if (sel.vkMode === 'vk_live_all') return vkLiveAll != null ? vkLiveAll.toLocaleString('ru-RU') + ' чел.' : 'подсчёт...';
            if (sel.vkMode === 'all') return vkAllActive != null ? vkAllActive.toLocaleString('ru-RU') + ' чел.' : 'подсчёт...';
            return `выбрано: ${sel.vkGroups.size}`;
        };
        const formatVkModeHintHtml = (mode) => {
            if (mode === 'vk_outside_senler') {
                const base = vkOutsideSenler != null
                    ? `Живые диалоги ВК, которых нет в активной базе Senler: <b>${vkOutsideSenler.toLocaleString('ru-RU')}</b>`
                    : 'Идёт фоновый подсчёт живых диалогов ВК...';
                return `<div class="pcx-vx-muted">${base}${(vkLiveUpdating || vkUpdating) ? ' (обновляется)' : ''}</div>`;
            }
            if (mode === 'vk_live_all') {
                const base = vkLiveAll != null
                    ? `Все живые диалоги ВК с разрешением на отправку (минус отписки): <b>${vkLiveAll.toLocaleString('ru-RU')}</b>`
                    : 'Идёт фоновый подсчёт живых диалогов ВК...';
                return `<div class="pcx-vx-muted">${base}${vkLiveUpdating ? ' (обновляется)' : ''}</div>`;
            }
            const base = vkAllActive != null
                ? `Всего активных подписчиков Senler: <b>${vkAllActive.toLocaleString('ru-RU')}</b>`
                : 'Идёт фоновый подсчёт подписчиков Senler...';
            return `<div class="pcx-vx-muted">${base}${vkUpdating ? ' (обновляется)' : ''}</div>`;
        };
        const tgAud = (cmpAudiences && cmpAudiences.tg) || {};
        const maxAud = (cmpAudiences && cmpAudiences.max) || {};
        const tgAdmins = Array.isArray(tgAud.admins) ? tgAud.admins : [];
        const maxAdmins = Array.isArray(maxAud.admins) ? maxAud.admins : [];

        const savedTg = cmpGetTestTarget('tg');
        const activeTgTest = tgAdmins.some(a => String(a.chat_id) === String(savedTg)) ? String(savedTg) : (tgAdmins[0] ? String(tgAdmins[0].chat_id) : '');
        const savedMax = cmpGetTestTarget('max');
        const activeMaxTest = maxAdmins.some(a => String(a.chat_id) === String(savedMax)) ? String(savedMax) : (maxAdmins[0] ? String(maxAdmins[0].chat_id) : '');

        const renderVkTestInner = (vkTest) => {
            const hasSaved = !!(vkTest && vkTest.id);
            return `
                <div class="pcx-cmp-testbox__lbl">Получатель теста ВК (только вы)</div>
                ${hasSaved ? `
                    <div class="pcx-vx-row pcx-vx-between" data-cmp-vk-saved>
                        <span style="font-size:12.5px;font-weight:600;color:var(--pcx-ok);">Тест -> ${escHtml(vkTest.name || ('id' + vkTest.id))}</span>
                        <button type="button" class="pcx-cmp-link" data-cmp-vk-edit>Изменить</button>
                    </div>` : ''}
                <div class="pcx-cmp-testbox__row" data-cmp-vk-form style="display:${hasSaved ? 'none' : 'flex'};">
                    <input type="text" data-cmp-vk-input placeholder="vk.com/id... или @ник" value="${escHtml(vkTest && vkTest.raw ? vkTest.raw : '')}">
                    <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--sm" data-cmp-vk-save>ОК</button>
                </div>`;
        };
        const initVkTest = cmpGetTestTarget('vk');

        const activeHtml = visible.length ? visible.map(c => {
            const sel = cmpRunSelection(c.id);
            const filteredGroups = vkGroups.filter(g => !sel.vkFilter || g.name.toLowerCase().includes(sel.vkFilter.toLowerCase()));
            const runsHtml = cmpRenderRunsHtml(c.runs || []);

            return `
                <div class="pcx-vx-block" data-cmp-card="${c.id}">
                    <div class="pcx-vx-card__head">
                        <div>
                            <div class="pcx-vx-row">
                                <span class="pcx-vx-action__title">${escHtml(c.title)}</span>
                                ${cmpStatusBadge(c)}
                                ${c.promo_code ? `<span class="pcx-vx-badge pcx-vx-badge--active">${escHtml(c.promo_code)}</span>` : ''}
                                ${c.valid_until ? `<span class="pcx-vx-muted">до ${escHtml(vxPlanDate(c.valid_until))}</span>` : ''}
                            </div>
                        </div>
                        <div class="pcx-vx-row">
                            <button class="pcx-btn pcx-btn--secondary" data-cmp-edit="${c.id}">Редактировать</button>
                            <button class="pcx-btn pcx-btn--danger" data-cmp-del="${c.id}">В архив</button>
                        </div>
                    </div>

                    <div class="pcx-vx-card">
                        <div class="pcx-vx-muted">Текст рассылки:</div>
                        <pre class="pcx-cmp-pre">${escHtml(c.broadcast_text || '(не задан)')}</pre>
                        ${(() => {
                            const cardBtns = cmpEffectiveButtons(c);
                            if (cardBtns.length === 1) {
                                return `<div class="pcx-vx-muted">Кнопка: <b>${escHtml(cardBtns[0].label)}</b></div>`;
                            }
                            if (cardBtns.length > 1) {
                                return `<div class="pcx-vx-row" style="margin-top: 4px;"><span class="pcx-vx-muted">Кнопки (${cardBtns.length}, ${cardBtns.length <= 6 ? 'по 1 в ряд' : 'по 2 в ряд'}):</span> ${cardBtns.map(b => `<span class="pcx-vx-badge pcx-vx-badge--exhausted">${escHtml(b.label)}</span>`).join('')}</div>`;
                            }
                            return '';
                        })()}
                        ${(c.broadcast_media && c.broadcast_media.length) ? `<div class="pcx-cmp-thumbs">${c.broadcast_media.map(m => `<div class="pcx-cmp-thumb"><img data-cmp-media="${m.id}" alt=""></div>`).join('')}</div>` : ''}
                    </div>

                    <div class="pcx-cmp-channels">
                        <div class="pcx-cmp-chan">
                            <div class="pcx-cmp-chan__head">
                                <label class="pcx-vx-check"><input type="checkbox" data-cmp-ch="${c.id}:vk" ${sel.useVK ? 'checked' : ''}> ВКонтакте</label>
                                <span class="pcx-vx-muted" data-cmp-vk-cnt="${c.id}">${formatVkModeCount(sel)}</span>
                            </div>
                            <div class="pcx-vx-field">
                                <label>Кому отправлять</label>
                                <select data-cmp-vk-mode="${c.id}">
                                    <option value="vk_outside_senler" ${sel.vkMode === 'vk_outside_senler' ? 'selected' : ''}>Живые ВК вне Senler${vkOutsideSenler != null ? ' (' + vkOutsideSenler.toLocaleString('ru-RU') + ')' : ''}</option>
                                    <option value="vk_live_all" ${sel.vkMode === 'vk_live_all' ? 'selected' : ''}>Все живые ВК${vkLiveAll != null ? ' (' + vkLiveAll.toLocaleString('ru-RU') + ')' : ''}</option>
                                    <option value="all" ${sel.vkMode === 'all' ? 'selected' : ''}>Все активные Senler${vkAllActive != null ? ' (' + vkAllActive.toLocaleString('ru-RU') + ')' : ''}</option>
                                    <option value="groups" ${sel.vkMode === 'groups' ? 'selected' : ''}>Выбранные группы Senler (${vkGroups.length})</option>
                                </select>
                            </div>
                            <div data-cmp-vk-allbox="${c.id}" style="display:${sel.vkMode !== 'groups' ? 'block' : 'none'};">
                                ${formatVkModeHintHtml(sel.vkMode)}
                            </div>
                            <div data-cmp-vk-grpbox="${c.id}" style="display:${sel.vkMode === 'groups' ? 'flex' : 'none'}; flex-direction:column; gap:6px;">
                                <input type="text" placeholder="Поиск группы..." value="${escHtml(sel.vkFilter)}" data-cmp-vk-filter="${c.id}">
                                <div class="pcx-cmp-tools">
                                    <button type="button" class="pcx-cmp-link" data-cmp-vk-all="${c.id}">Выбрать все</button>
                                    <button type="button" class="pcx-cmp-link" data-cmp-vk-none="${c.id}">Снять все</button>
                                </div>
                                <div class="pcx-cmp-groups">
                                    ${filteredGroups.length ? filteredGroups.map(g => `
                                        <label class="pcx-cmp-group">
                                            <input type="checkbox" data-cmp-vk-grp="${c.id}:${g.subscription_id}" ${sel.vkGroups.has(g.subscription_id) ? 'checked' : ''}>
                                            <span>${escHtml(g.name)}</span>
                                            ${g.subscribers_count > 0 ? `<span class="pcx-cmp-group__cnt">${g.subscribers_count.toLocaleString('ru-RU')}</span>` : ''}
                                        </label>`).join('') : '<div class="pcx-vx-muted">Группы не найдены</div>'}
                                </div>
                            </div>
                            <div class="pcx-cmp-testbox" data-cmp-vk-testbox>${renderVkTestInner(initVkTest)}</div>
                            <div class="pcx-vx-row">
                                <button class="pcx-btn pcx-btn--secondary" data-cmp-run="${c.id}:vk:test">Отправить тест</button>
                                <button class="pcx-btn pcx-btn--primary" data-cmp-run="${c.id}:vk:live">Запустить ВК</button>
                            </div>
                        </div>

                        <div class="pcx-cmp-chan">
                            <div class="pcx-cmp-chan__head">
                                <label class="pcx-vx-check"><input type="checkbox" data-cmp-ch="${c.id}:tg" ${sel.useTG ? 'checked' : ''}> Telegram (@shipshop_ru_bot)</label>
                            </div>
                            <div class="pcx-vx-field">
                                <label>Сегмент получателей</label>
                                <select data-cmp-tg-seg="${c.id}">
                                    <option value="all" ${sel.tgSegment === 'all' ? 'selected' : ''}>Вся база${tgAud.all != null ? ' (' + tgAud.all + ')' : ''}</option>
                                    <option value="won" ${sel.tgSegment === 'won' ? 'selected' : ''}>Покупали${tgAud.won != null ? ' (' + tgAud.won + ')' : ''}</option>
                                    <option value="not_bought" ${sel.tgSegment === 'not_bought' ? 'selected' : ''}>Не покупали${(tgAud.not_bought ?? tgAud.lost) != null ? ' (' + (tgAud.not_bought ?? tgAud.lost) + ')' : ''}</option>
                                </select>
                            </div>
                            <div class="pcx-vx-muted">${tgAud.marketable != null ? `Доступно чатов: ${tgAud.marketable}` : 'Размеры сегментов обновятся автоматически'}</div>
                            <div class="pcx-cmp-testbox">
                                <div class="pcx-cmp-testbox__lbl">Тест (только админы)</div>
                                <select data-cmp-tg-test="${c.id}">
                                    ${tgAdmins.length ? tgAdmins.map(a => `<option value="${escHtml(a.chat_id)}" ${String(a.chat_id) === activeTgTest ? 'selected' : ''}>${escHtml(a.label)}</option>`).join('') : '<option value="">Нет доступных админов</option>'}
                                </select>
                            </div>
                            <div class="pcx-vx-row">
                                <button class="pcx-btn pcx-btn--secondary" data-cmp-run="${c.id}:tg:test">Отправить тест</button>
                                <button class="pcx-btn pcx-btn--primary" data-cmp-run="${c.id}:tg:live">Запустить ТГ</button>
                            </div>
                        </div>

                        <div class="pcx-cmp-chan">
                            <div class="pcx-cmp-chan__head">
                                <label class="pcx-vx-check"><input type="checkbox" data-cmp-ch="${c.id}:max" ${sel.useMAX ? 'checked' : ''}> MAX Messenger</label>
                            </div>
                            <div class="pcx-vx-field">
                                <label>Сегмент получателей</label>
                                <select data-cmp-max-seg="${c.id}">
                                    <option value="all" ${sel.maxSegment === 'all' ? 'selected' : ''}>Вся база${(maxAud.all ?? maxAud.active_chats) != null ? ' (' + (maxAud.all ?? maxAud.active_chats) + ')' : ''}</option>
                                    <option value="won" ${sel.maxSegment === 'won' ? 'selected' : ''}>Покупали${maxAud.won != null ? ' (' + maxAud.won + ')' : ''}</option>
                                    <option value="not_bought" ${maxAud.not_bought != null ? 'selected' : ''}>Не покупали${maxAud.not_bought != null ? ' (' + maxAud.not_bought + ')' : ''}</option>
                                </select>
                            </div>
                            <div class="pcx-vx-muted">${maxAud.active_chats != null ? `Активных чатов: <b>${maxAud.active_chats}</b>${maxAud.segments_updating ? ' - считаем сегменты...' : (maxAud.won == null ? ' - сегменты считаются в фоне' : '')}` : 'База чатов MAX'}</div>
                            <div class="pcx-cmp-testbox">
                                <div class="pcx-cmp-testbox__lbl">Тест (только админы)</div>
                                <select data-cmp-max-test="${c.id}">
                                    ${maxAdmins.length ? maxAdmins.map(a => `<option value="${escHtml(a.chat_id)}" ${String(a.chat_id) === activeMaxTest ? 'selected' : ''}>${escHtml(a.label)}</option>`).join('') : '<option value="">Нет доступных админов</option>'}
                                </select>
                            </div>
                            <div class="pcx-vx-row">
                                <button class="pcx-btn pcx-btn--secondary" data-cmp-run="${c.id}:max:test">Отправить тест</button>
                                <button class="pcx-btn pcx-btn--primary" data-cmp-run="${c.id}:max:live">Запустить MAX</button>
                            </div>
                        </div>
                    </div>

                    <div class="pcx-vx-row pcx-vx-between">
                        <span class="pcx-vx-muted">Отметьте нужные каналы галочками выше для единого запуска</span>
                        <button class="pcx-btn pcx-btn--primary" data-cmp-run-all="${c.id}">Запустить по выбранным каналам</button>
                    </div>

                    <div class="pcx-cmp-runs" data-cmp-runs="${c.id}"${runsHtml ? '' : ' style="display:none;"'}>${runsHtml}</div>
                </div>`;
        }).join('') : `<div class="pcx-vx-empty"><div class="pcx-vx-empty__title">Активных акций нет</div>
            <div class="pcx-vx-empty__text">Нажмите «+ Новая акция» или верните нужную акцию из архива ниже</div></div>`;

        const archiveHtml = archivedList.length ? `
            <div class="pcx-cmp-arch">
                <button type="button" class="pcx-cmp-arch__toggle" data-cmp-arch-toggle>
                    <span>Архив (${archivedList.length})</span>
                    <span class="pcx-vx-muted" data-cmp-arch-lbl>${cmpShowArchive ? 'Скрыть' : 'Показать'}</span>
                </button>
                <div class="pcx-cmp-arch__list" data-cmp-arch-list style="display:${cmpShowArchive ? 'flex' : 'none'};">
                    ${archivedList.map(c => `
                        <div class="pcx-cmp-arch__row">
                            <div class="pcx-cmp-arch__info">
                                <span class="pcx-cmp-arch__title">${escHtml(c.title)}</span>
                                ${cmpStatusBadge(c)}
                                ${c.promo_code ? `<span class="pcx-vx-badge pcx-vx-badge--active">${escHtml(c.promo_code)}</span>` : ''}
                                ${c.valid_until ? `<span class="pcx-vx-muted">до ${escHtml(vxPlanDate(c.valid_until))}</span>` : ''}
                            </div>
                            <div class="pcx-vx-row">
                                <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--sm" data-cmp-restore="${c.id}">Вернуть</button>
                                <button type="button" class="pcx-btn pcx-btn--ghost pcx-btn--sm" data-cmp-arch-stats="${c.id}">Статистика</button>
                                <button type="button" class="pcx-btn pcx-btn--ghost pcx-btn--sm" data-cmp-edit="${c.id}">Редактировать</button>
                            </div>
                        </div>`).join('')}
                </div>
            </div>` : '';

        panel.innerHTML = activeHtml + archiveHtml;

        cmpHydrateImages(panel);

        const archToggle = panel.querySelector('[data-cmp-arch-toggle]');
        if (archToggle) {
            archToggle.onclick = () => {
                cmpShowArchive = !cmpShowArchive;
                const listEl = panel.querySelector('[data-cmp-arch-list]');
                const labelEl = panel.querySelector('[data-cmp-arch-lbl]');
                if (listEl) listEl.style.display = cmpShowArchive ? 'flex' : 'none';
                if (labelEl) labelEl.textContent = cmpShowArchive ? 'Скрыть' : 'Показать';
            };
        }
        panel.querySelectorAll('[data-cmp-restore]').forEach(btn => {
            btn.onclick = async () => {
                const c = cmpList.find(x => x.id === Number(btn.dataset.cmpRestore));
                if (!c) return;
                btn.disabled = true;
                try {
                    await loyaltyRequest('PUT', `/api/v1/campaigns/${c.id}`, {
                        title: c.title,
                        promo_code: c.promo_code || '',
                        status: 'active',
                        valid_until: c.valid_until || '',
                        broadcast_text: c.broadcast_text || '',
                        button_label: c.button_label || '',
                        reply_text: c.reply_text || ''
                    });
                    cmpQuickCache = null;
                    showNotification('Акция возвращена в активные', 'success');
                    await renderCampaignsSubpanel(true, true);
                } catch (err) {
                    showNotification('Ошибка: ' + err.message, 'error');
                    if (btn.isConnected) btn.disabled = false;
                }
            };
        });
        panel.querySelectorAll('[data-cmp-arch-stats]').forEach(btn => {
            btn.onclick = async () => {
                cmpStopPolling();
                cmpSelectedStatsId = Number(btn.dataset.cmpArchStats);
                cmpSubtab = 'stats';
                const tabRoot = document.getElementById('cmp-subtabs');
                if (tabRoot) {
                    tabRoot.querySelectorAll('[data-cmp-tab]').forEach(b => b.classList.toggle('is-active', b.dataset.cmpTab === 'stats'));
                }
                await renderCampaignsSubpanel(true, false);
            };
        });

        // Привязываем события карточек.
        panel.querySelectorAll('[data-cmp-edit]').forEach(btn => {
            btn.onclick = () => {
                const c = cmpList.find(x => x.id === Number(btn.dataset.cmpEdit));
                if (c) openCampaignEditorModal(c, () => renderCampaignsSubpanel(true, true));
            };
        });
        panel.querySelectorAll('[data-cmp-del]').forEach(btn => {
            btn.onclick = async () => {
                const cid = Number(btn.dataset.cmpDel);
                if (!confirm('Убрать акцию в архив?')) return;
                try {
                    await loyaltyRequest('DELETE', `/api/v1/campaigns/${cid}`);
                    cmpQuickCache = null;
                    showNotification('Акция перенесена в архив', 'success');
                    await renderCampaignsSubpanel(true, false);
                } catch (err) {
                    showNotification('Ошибка: ' + err.message, 'error');
                }
            };
        });
        panel.querySelectorAll('[data-cmp-ch]').forEach(cb => {
            cb.onchange = () => {
                const [cid, ch] = cb.dataset.cmpCh.split(':');
                const sel = cmpRunSelection(Number(cid));
                if (ch === 'vk') sel.useVK = cb.checked;
                if (ch === 'tg') sel.useTG = cb.checked;
                if (ch === 'max') sel.useMAX = cb.checked;
            };
        });
        const updateVkCountLabel = (cid) => {
            const sel = cmpRunSelection(cid);
            const cntEl = panel.querySelector(`[data-cmp-vk-cnt="${cid}"]`);
            if (!cntEl) return;
            cntEl.textContent = formatVkModeCount(sel);
        };
        panel.querySelectorAll('[data-cmp-vk-mode]').forEach(selEl => {
            selEl.onchange = () => {
                const cid = Number(selEl.dataset.cmpVkMode);
                const sel = cmpRunSelection(cid);
                sel.vkMode = selEl.value;
                const allBox = panel.querySelector(`[data-cmp-vk-allbox="${cid}"]`);
                const grpBox = panel.querySelector(`[data-cmp-vk-grpbox="${cid}"]`);
                if (allBox) {
                    allBox.style.display = sel.vkMode !== 'groups' ? 'block' : 'none';
                    allBox.innerHTML = formatVkModeHintHtml(sel.vkMode);
                }
                if (grpBox) grpBox.style.display = sel.vkMode === 'groups' ? 'flex' : 'none';
                updateVkCountLabel(cid);
            };
            pcxEnhanceSelect(selEl);
        });
        panel.querySelectorAll('[data-cmp-vk-filter]').forEach(inp => {
            inp.oninput = () => {
                const cid = Number(inp.dataset.cmpVkFilter);
                const sel = cmpRunSelection(cid);
                sel.vkFilter = inp.value;
                const box = panel.querySelector(`[data-cmp-vk-grpbox="${cid}"] .pcx-cmp-groups`);
                if (!box) return;
                const q = sel.vkFilter.toLowerCase();
                box.querySelectorAll('.pcx-cmp-group').forEach(row => {
                    const txt = row.textContent.toLowerCase();
                    row.style.display = !q || txt.includes(q) ? 'flex' : 'none';
                });
            };
        });
        panel.querySelectorAll('[data-cmp-vk-all]').forEach(btn => {
            btn.onclick = () => {
                const cid = Number(btn.dataset.cmpVkAll);
                const sel = cmpRunSelection(cid);
                panel.querySelectorAll(`[data-cmp-vk-grp^="${cid}:"]`).forEach(cb => {
                    cb.checked = true;
                    sel.vkGroups.add(Number(cb.dataset.cmpVkGrp.split(':')[1]));
                });
                updateVkCountLabel(cid);
            };
        });
        panel.querySelectorAll('[data-cmp-vk-none]').forEach(btn => {
            btn.onclick = () => {
                const cid = Number(btn.dataset.cmpVkNone);
                const sel = cmpRunSelection(cid);
                sel.vkGroups.clear();
                panel.querySelectorAll(`[data-cmp-vk-grp^="${cid}:"]`).forEach(cb => { cb.checked = false; });
                updateVkCountLabel(cid);
            };
        });
        panel.querySelectorAll('[data-cmp-vk-grp]').forEach(cb => {
            cb.onchange = () => {
                const [cid, gid] = cb.dataset.cmpVkGrp.split(':').map(Number);
                const sel = cmpRunSelection(cid);
                if (cb.checked) sel.vkGroups.add(gid);
                else sel.vkGroups.delete(gid);
                updateVkCountLabel(cid);
            };
        });

        const bindVkTestBoxes = () => {
            panel.querySelectorAll('[data-cmp-vk-testbox]').forEach(box => {
                const editBtn = box.querySelector('[data-cmp-vk-edit]');
                const form = box.querySelector('[data-cmp-vk-form]');
                const savedRow = box.querySelector('[data-cmp-vk-saved]');
                const inp = box.querySelector('[data-cmp-vk-input]');
                const saveBtn = box.querySelector('[data-cmp-vk-save]');
                if (editBtn && form) {
                    editBtn.onclick = () => {
                        if (savedRow) savedRow.style.display = 'none';
                        form.style.display = 'flex';
                        if (inp) inp.focus();
                    };
                }
                if (saveBtn && inp) {
                    const submitVk = async () => {
                        const q = inp.value.trim();
                        if (!q) {
                            showNotification('Вставьте ссылку на страницу ВК или ID', 'warning');
                            return;
                        }
                        saveBtn.disabled = true;
                        try {
                            const res = await loyaltyRequest('GET', '/api/v1/campaigns/vk-resolve?q=' + encodeURIComponent(q));
                            const saved = { id: res.vk_user_id, name: res.name, raw: q };
                            cmpSetTestTarget('vk', saved);
                            panel.querySelectorAll('[data-cmp-vk-testbox]').forEach(b => {
                                b.innerHTML = renderVkTestInner(saved);
                            });
                            bindVkTestBoxes();
                            showNotification(`Получатель теста ВК: ${res.name}`, 'success');
                        } catch (err) {
                            showNotification(err.message, 'error');
                        } finally {
                            if (saveBtn.isConnected) saveBtn.disabled = false;
                        }
                    };
                    saveBtn.onclick = submitVk;
                    inp.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); submitVk(); } };
                }
            });
        };
        bindVkTestBoxes();

        panel.querySelectorAll('[data-cmp-tg-seg]').forEach(selEl => {
            selEl.onchange = () => {
                cmpRunSelection(Number(selEl.dataset.cmpTgSeg)).tgSegment = selEl.value;
            };
            pcxEnhanceSelect(selEl);
        });
        panel.querySelectorAll('[data-cmp-max-seg]').forEach(selEl => {
            selEl.onchange = () => {
                cmpRunSelection(Number(selEl.dataset.cmpMaxSeg)).maxSegment = selEl.value;
            };
            pcxEnhanceSelect(selEl);
        });
        panel.querySelectorAll('[data-cmp-tg-test]').forEach(selEl => {
            selEl.onchange = () => {
                cmpSetTestTarget('tg', selEl.value);
                panel.querySelectorAll('[data-cmp-tg-test]').forEach(other => {
                    if (other !== selEl && other.value !== selEl.value) {
                        other.value = selEl.value;
                        other.dispatchEvent(new Event('change'));
                    }
                });
            };
            pcxEnhanceSelect(selEl);
        });
        panel.querySelectorAll('[data-cmp-max-test]').forEach(selEl => {
            selEl.onchange = () => {
                cmpSetTestTarget('max', selEl.value);
                panel.querySelectorAll('[data-cmp-max-test]').forEach(other => {
                    if (other !== selEl && other.value !== selEl.value) {
                        other.value = selEl.value;
                        other.dispatchEvent(new Event('change'));
                    }
                });
            };
            pcxEnhanceSelect(selEl);
        });
        panel.querySelectorAll('[data-cmp-run]').forEach(btn => {
            btn.onclick = async () => {
                const [cidStr, channel, mode] = btn.dataset.cmpRun.split(':');
                await cmpLaunchRuns(Number(cidStr), [{ channel, mode }]);
            };
        });
        panel.querySelectorAll('[data-cmp-run-all]').forEach(btn => {
            btn.onclick = async () => {
                const cid = Number(btn.dataset.cmpRunAll);
                const sel = cmpRunSelection(cid);
                const items = [];
                if (sel.useVK) items.push({ channel: 'vk', mode: 'live' });
                if (sel.useTG) items.push({ channel: 'tg', mode: 'live' });
                if (sel.useMAX) items.push({ channel: 'max', mode: 'live' });
                if (items.length === 0) {
                    showNotification('Отметьте хотя бы один канал', 'warning');
                    return;
                }
                await cmpLaunchRuns(cid, items);
            };
        });
        visible.forEach(c => {
            cmpBindCancelRunButtons(panel.querySelector(`[data-cmp-runs="${c.id}"]`), c.id);
        });
        cmpStartRunsPolling();
    }

    async function cmpLaunchRuns(campaignId, items) {
        const sel = cmpRunSelection(campaignId);
        const vkAllActive = cmpAudiences && cmpAudiences.vk_all_active != null ? cmpAudiences.vk_all_active : null;
        const vkLiveAll = cmpAudiences && cmpAudiences.vk_live_all != null ? cmpAudiences.vk_live_all : null;
        const vkOutsideSenler = cmpAudiences && cmpAudiences.vk_outside_senler != null ? cmpAudiences.vk_outside_senler : null;
        const liveItems = items.filter(x => x.mode === 'live');
        if (liveItems.some(x => x.channel === 'vk') && sel.vkMode === 'groups' && sel.vkGroups.size === 0) {
            showNotification('Выберите хотя бы одну группу Senler или другую аудиторию ВКонтакте', 'warning');
            return;
        }
        const testTargets = {};
        for (const it of items) {
            if (it.mode !== 'test') continue;
            if (it.channel === 'vk') {
                const vkTest = cmpGetTestTarget('vk');
                if (!vkTest || !vkTest.id) {
                    showNotification('Укажите ссылку на ваш ВК в блоке ВКонтакте и нажмите ОК', 'warning');
                    return;
                }
                testTargets.vk = vkTest.id;
            } else if (it.channel === 'tg') {
                const selEl = document.querySelector(`[data-cmp-tg-test="${campaignId}"]`);
                const val = (selEl && selEl.value) || cmpGetTestTarget('tg') || '';
                if (!val) {
                    showNotification('Выберите администратора Telegram для теста', 'warning');
                    return;
                }
                cmpSetTestTarget('tg', val);
                testTargets.tg = val;
            } else if (it.channel === 'max') {
                const selEl = document.querySelector(`[data-cmp-max-test="${campaignId}"]`);
                const val = (selEl && selEl.value) || cmpGetTestTarget('max') || '';
                if (!val) {
                    showNotification('Выберите администратора MAX для теста', 'warning');
                    return;
                }
                cmpSetTestTarget('max', val);
                testTargets.max = val;
            }
        }
        if (liveItems.length > 0) {
            const vkLabel = (() => {
                if (sel.vkMode === 'vk_outside_senler') return `ВК (живые вне Senler${vkOutsideSenler != null ? ': ' + vkOutsideSenler : ''})`;
                if (sel.vkMode === 'vk_live_all') return `ВК (все живые${vkLiveAll != null ? ': ' + vkLiveAll : ''})`;
                if (sel.vkMode === 'all') return `ВК (все активные Senler${vkAllActive != null ? ': ' + vkAllActive : ''})`;
                return `ВК (${sel.vkGroups.size} гр.)`;
            })();
            const segNames = { all: 'Вся база', won: 'Покупали', not_bought: 'Не покупали', lost: 'Не покупали' };
            const labels = liveItems.map(x => ({
                vk: vkLabel,
                tg: `Telegram (${segNames[sel.tgSegment] || sel.tgSegment})`,
                max: `MAX (${segNames[sel.maxSegment] || sel.maxSegment})`
            }[x.channel]));
            if (!confirm(`Запустить живую рассылку по каналам: ${labels.join(', ')}?`)) return;
        }
        for (const it of items) {
            const target = {};
            if (it.mode === 'test') {
                if (it.channel === 'vk') target.test_vk_user_id = testTargets.vk;
                else target.test_chat_id = testTargets[it.channel];
            } else {
                if (it.channel === 'vk') {
                    if (sel.vkMode === 'all') target.vk_all_active = true;
                    else if (sel.vkMode === 'vk_live_all') target.vk_live_all = true;
                    else if (sel.vkMode === 'vk_outside_senler') target.vk_outside_senler = true;
                    else target.vk_group_ids = Array.from(sel.vkGroups);
                }
                if (it.channel === 'tg') target.tg_segment = sel.tgSegment;
                if (it.channel === 'max') target.max_segment = sel.maxSegment;
            }
            try {
                await loyaltyRequest('POST', `/api/v1/campaigns/${campaignId}/runs`, {
                    channel: it.channel,
                    mode: it.mode,
                    target
                });
                showNotification(it.mode === 'test' ? `Тест ${it.channel.toUpperCase()} отправлен` : `Рассылка ${it.channel.toUpperCase()} запущена`, 'success');
            } catch (err) {
                showNotification(`Ошибка (${it.channel.toUpperCase()}): ${err.message}`, 'error');
            }
        }
        await cmpRefreshRunsInPlace([campaignId]);
        cmpStartRunsPolling();
    }

    async function renderCampaignsStatsPanel(panel, forceRefresh) {
        if (cmpList.length === 0) {
            panel.innerHTML = `<div class="pcx-vx-empty"><div class="pcx-vx-empty__title">Пока нет акций для отчёта</div></div>`;
            return;
        }
        const sortedForStats = [
            ...cmpList.filter(c => c.status !== 'archived'),
            ...cmpList.filter(c => c.status === 'archived')
        ];
        if (!cmpSelectedStatsId || !sortedForStats.some(c => c.id === cmpSelectedStatsId)) {
            cmpSelectedStatsId = sortedForStats[0].id;
        }
        let st = cmpStatsCache.get(cmpSelectedStatsId);
        if (!st || forceRefresh) {
            try {
                st = await loyaltyRequest('GET', `/api/v1/campaigns/${cmpSelectedStatsId}/stats${forceRefresh ? '?refresh=1' : ''}`);
                cmpStatsCache.set(cmpSelectedStatsId, st);
            } catch (err) {
                panel.innerHTML = vxNote('err', escHtml(err.message));
                return;
            }
        }
        const leads = st.leads || {};
        const convPct = leads.total > 0 ? Math.round((leads.won / leads.total) * 100) : 0;
        const channelsOrder = ['vk', 'tg', 'max', 'amo_manager'];
        const chNames = { vk: 'ВКонтакте', tg: 'Telegram', max: 'MAX', amo_manager: 'Менеджеры в чате' };
        const rows = channelsOrder.map(k => (st.channels && st.channels[k]) || { channel: k, sent: 0, skipped: 0, errors: 0, clicks: 0, manager_sends: 0, amo_promo_set: 0, amo_promo_failed: 0 });

        panel.innerHTML = `
            <div class="pcx-vx-block">
                <div class="pcx-vx-filters">
                    <select id="cmp-stats-select" style="flex: 1 1 260px;">
                        ${sortedForStats.map(c => `<option value="${c.id}" ${c.id === cmpSelectedStatsId ? 'selected' : ''}>${escHtml(c.title)}${c.promo_code ? ' (' + escHtml(c.promo_code) + ')' : ''}${c.status === 'archived' ? ' [архив]' : ''}</option>`).join('')}
                    </select>
                    <button class="pcx-btn pcx-btn--primary" id="cmp-stats-refresh">Обновить продажи из amoCRM</button>
                </div>
                <div class="pcx-vx-stats">
                    ${vxStat('Сделок по акции', String(leads.total || 0), 'уникальных в amoCRM', '')}
                    ${vxStat('Оплачено (won)', String(leads.won || 0), leads.total ? `конверсия ${convPct}%` : '', 'ok')}
                    ${vxStat('Сумма оплат', (leads.won_price || 0).toLocaleString('ru-RU') + ' ₽', 'успешные сделки', 'accent')}
                    ${vxStat('Общий бюджет', (leads.total_price || 0).toLocaleString('ru-RU') + ' ₽', 'все сделки акции', '')}
                </div>
                ${st.leads_error ? vxNote('warn', 'amoCRM: ' + escHtml(st.leads_error)) : ''}
                <div class="pcx-vx-tablewrap">
                    <table class="pcx-vx-table">
                        <thead><tr>
                            <th>Канал</th><th class="pcx-vx-num">Отправлено</th><th class="pcx-vx-num">Пропущено</th>
                            <th class="pcx-vx-num">Ошибок</th><th class="pcx-vx-num">Клики / Менеджеры</th>
                            <th class="pcx-vx-num">Промокод в amoCRM</th>
                        </tr></thead>
                        <tbody>
                            ${rows.map(r => `<tr>
                                <td><b>${chNames[r.channel] || r.channel}</b></td>
                                <td class="pcx-vx-num">${r.sent || 0}</td>
                                <td class="pcx-vx-num">${r.skipped || 0}</td>
                                <td class="pcx-vx-num">${r.errors || 0}</td>
                                <td class="pcx-vx-num">${r.channel === 'amo_manager' ? (r.manager_sends || 0) : (r.clicks || 0)}</td>
                                <td class="pcx-vx-num">${r.amo_promo_set || 0}${r.amo_promo_failed ? ` <span class="pcx-vx-danger">(сбоев: ${r.amo_promo_failed})</span>` : ''}</td>
                            </tr>`).join('')}
                        </tbody>
                    </table>
                </div>
            </div>`;

        const statsSel = document.getElementById('cmp-stats-select');
        statsSel.onchange = async (e) => {
            cmpSelectedStatsId = Number(e.target.value);
            await renderCampaignsStatsPanel(panel, false);
        };
        pcxEnhanceSelect(statsSel);
        document.getElementById('cmp-stats-refresh').onclick = async () => {
            await renderCampaignsStatsPanel(panel, true);
        };
    }

    // ---------- кастомные списки, календарь и выбор промокода ----------

    let pcxActivePopover = null;

    function pcxClosePopovers() {
        if (!pcxActivePopover) return;
        const { el, anchor, onClose, cleanup } = pcxActivePopover;
        pcxActivePopover = null;
        if (cleanup) cleanup();
        if (anchor) anchor.classList.remove('is-open');
        if (el && el.parentNode) el.remove();
        if (onClose) onClose();
    }

    function pcxPopoverHost() {
        return document.getElementById('promo-codes-overlay') || document.body;
    }

    function pcxPositionPopover(anchorEl, popEl, minWidth = 180) {
        const rect = anchorEl.getBoundingClientRect();
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const width = Math.max(rect.width, minWidth);
        popEl.style.minWidth = width + 'px';
        popEl.style.maxWidth = Math.min(vw - 16, Math.max(width, 360)) + 'px';

        // Сначала показываем за кадром, чтобы измерить реальную высоту.
        popEl.style.visibility = 'hidden';
        popEl.style.left = '0px';
        popEl.style.top = '0px';
        const popRect = popEl.getBoundingClientRect();

        let left = rect.left;
        if (left + popRect.width > vw - 8) left = vw - popRect.width - 8;
        if (left < 8) left = 8;

        const spaceBelow = vh - rect.bottom - 8;
        const spaceAbove = rect.top - 8;
        let top = rect.bottom + 6;
        if (spaceBelow < popRect.height && spaceAbove > spaceBelow) {
            top = Math.max(8, rect.top - popRect.height - 6);
        } else if (top + popRect.height > vh - 8) {
            top = Math.max(8, vh - popRect.height - 8);
        }

        popEl.style.left = Math.round(left) + 'px';
        popEl.style.top = Math.round(top) + 'px';
        popEl.style.visibility = 'visible';
    }

    function pcxOpenPopover(anchorEl, popEl, minWidth, onClose) {
        const wasSame = pcxActivePopover && pcxActivePopover.anchor === anchorEl;
        pcxClosePopovers();
        if (wasSame) return false;

        popEl.classList.add('pcx', 'pcx-popover');
        pcxPopoverHost().appendChild(popEl);
        anchorEl.classList.add('is-open');
        pcxPositionPopover(anchorEl, popEl, minWidth);

        const onDown = (e) => {
            if (!popEl.contains(e.target) && !anchorEl.contains(e.target)) pcxClosePopovers();
        };
        const onKey = (e) => {
            if (e.key === 'Escape') {
                e.stopPropagation();
                pcxClosePopovers();
            }
        };
        const onResize = () => pcxClosePopovers();
        document.addEventListener('mousedown', onDown, true);
        document.addEventListener('keydown', onKey, true);
        window.addEventListener('resize', onResize);

        pcxActivePopover = {
            el: popEl,
            anchor: anchorEl,
            onClose,
            cleanup: () => {
                document.removeEventListener('mousedown', onDown, true);
                document.removeEventListener('keydown', onKey, true);
                window.removeEventListener('resize', onResize);
            }
        };
        return true;
    }

    function pcxEnhanceSelect(selectEl, opts = {}) {
        if (!selectEl || selectEl.dataset.pcxEnhanced === '1') return;
        selectEl.dataset.pcxEnhanced = '1';
        selectEl.style.display = 'none';

        const wrap = document.createElement('div');
        wrap.className = 'pcx-sel';
        if (selectEl.style.flex) wrap.style.flex = selectEl.style.flex;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pcx-sel__btn';
        btn.innerHTML = `<span class="pcx-sel__val"><span class="pcx-sel__dot" style="display:none;"></span><span class="pcx-sel__txt"></span></span>`
            + `<span class="pcx-sel__chev"><svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6l4 4 4-4"/></svg></span>`;
        wrap.appendChild(btn);
        selectEl.parentNode.insertBefore(wrap, selectEl.nextSibling);

        const dots = opts.dots || null;
        const syncLabel = () => {
            const opt = selectEl.options[selectEl.selectedIndex];
            const val = selectEl.value;
            btn.querySelector('.pcx-sel__txt').textContent = opt ? opt.textContent : '';
            const dotEl = btn.querySelector('.pcx-sel__dot');
            if (dots && dots[val]) {
                dotEl.style.display = 'inline-block';
                dotEl.style.background = dots[val];
            } else {
                dotEl.style.display = 'none';
            }
        };
        syncLabel();
        selectEl.addEventListener('change', syncLabel);

        btn.onclick = () => {
            const menu = document.createElement('div');
            menu.className = 'pcx-sel__menu';
            Array.from(selectEl.options).forEach(opt => {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'pcx-sel__opt' + (opt.value === selectEl.value ? ' is-selected' : '');
                const dotHtml = dots && dots[opt.value]
                    ? `<span class="pcx-sel__dot" style="background:${dots[opt.value]}"></span>`
                    : '';
                item.innerHTML = `<span class="pcx-sel__val">${dotHtml}<span class="pcx-sel__txt">${escHtml(opt.textContent)}</span></span>`
                    + (opt.value === selectEl.value ? `<span>${ICONS.check}</span>` : '');
                item.onclick = () => {
                    selectEl.value = opt.value;
                    syncLabel();
                    pcxClosePopovers();
                    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
                };
                menu.appendChild(item);
            });
            pcxOpenPopover(btn, menu, Math.max(btn.getBoundingClientRect().width, 190));
        };
    }

    function pcxYmd(year, month0, day) {
        const mm = String(month0 + 1).padStart(2, '0');
        const dd = String(day).padStart(2, '0');
        return `${year}-${mm}-${dd}`;
    }

    function pcxParseYmd(str) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || '').trim());
        if (!m) return null;
        const y = +m[1], mo = +m[2] - 1, d = +m[3];
        const dt = new Date(y, mo, d);
        if (dt.getFullYear() !== y || dt.getMonth() !== mo || dt.getDate() !== d) return null;
        return { y, m: mo, d };
    }

    function pcxEnhanceDateInput(inputEl, opts = {}) {
        if (!inputEl || inputEl.dataset.pcxEnhanced === '1') return;
        inputEl.dataset.pcxEnhanced = '1';
        inputEl.type = 'hidden';

        const placeholder = opts.placeholder || 'Не ограничен';
        const wrap = document.createElement('div');
        wrap.className = 'pcx-date';
        if (inputEl.style.flex) wrap.style.flex = inputEl.style.flex;
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'pcx-date__btn';
        btn.innerHTML = `<span class="pcx-date__val"><span class="pcx-date__txt"></span></span>`
            + `<span class="pcx-date__tools">`
            + `<span class="pcx-date__clear" title="Очистить" style="display:none;">×</span>`
            + `<svg viewBox="0 0 16 16" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><rect x="2.2" y="3.2" width="11.6" height="10.6" rx="2"/><path d="M5.2 1.8v2.5M10.8 1.8v2.5M2.2 6.6h11.6"/></svg>`
            + `</span>`;
        wrap.appendChild(btn);
        inputEl.parentNode.insertBefore(wrap, inputEl.nextSibling);

        const txtEl = btn.querySelector('.pcx-date__txt');
        const clrEl = btn.querySelector('.pcx-date__clear');
        const syncDateLabel = () => {
            const p = pcxParseYmd(inputEl.value);
            if (p) {
                txtEl.textContent = `${String(p.d).padStart(2, '0')}.${String(p.m + 1).padStart(2, '0')}.${p.y}`;
                txtEl.classList.remove('is-placeholder');
                clrEl.style.display = 'inline-flex';
            } else {
                txtEl.textContent = placeholder;
                txtEl.classList.add('is-placeholder');
                clrEl.style.display = 'none';
            }
        };
        syncDateLabel();

        clrEl.onclick = (e) => {
            e.stopPropagation();
            inputEl.value = '';
            syncDateLabel();
            pcxClosePopovers();
            inputEl.dispatchEvent(new Event('change', { bubbles: true }));
        };

        const MONTHS = ['Январь', 'Февраль', 'Март', 'Апрель', 'Май', 'Июнь', 'Июль', 'Август', 'Сентябрь', 'Октябрь', 'Ноябрь', 'Декабрь'];
        const WDAYS = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];

        btn.onclick = () => {
            const now = new Date();
            const todayYmd = pcxYmd(now.getFullYear(), now.getMonth(), now.getDate());
            const init = pcxParseYmd(inputEl.value) || { y: now.getFullYear(), m: now.getMonth(), d: now.getDate() };
            let viewY = init.y;
            let viewM = init.m;

            const cal = document.createElement('div');
            cal.className = 'pcx-cal';

            const renderCal = () => {
                const selectedYmd = inputEl.value.trim();
                const firstWd = (new Date(viewY, viewM, 1).getDay() + 6) % 7;
                const cells = [];
                for (let i = 0; i < 42; i++) {
                    const dt = new Date(viewY, viewM, 1 - firstWd + i);
                    const ymd = pcxYmd(dt.getFullYear(), dt.getMonth(), dt.getDate());
                    const cls = ['pcx-cal__day'];
                    if (dt.getMonth() !== viewM) cls.push('is-out');
                    if (ymd === todayYmd) cls.push('is-today');
                    if (ymd === selectedYmd) cls.push('is-selected');
                    cells.push(`<button type="button" class="${cls.join(' ')}" data-cal-ymd="${ymd}">${dt.getDate()}</button>`);
                }

                cal.innerHTML = `
                    <div class="pcx-cal__head">
                        <button type="button" class="pcx-cal__nav" data-cal-nav="-12" title="Год назад">«</button>
                        <button type="button" class="pcx-cal__nav" data-cal-nav="-1" title="Месяц назад">‹</button>
                        <div class="pcx-cal__title">${MONTHS[viewM]} ${viewY}</div>
                        <button type="button" class="pcx-cal__nav" data-cal-nav="1" title="Месяц вперёд">›</button>
                        <button type="button" class="pcx-cal__nav" data-cal-nav="12" title="Год вперёд">»</button>
                    </div>
                    <div class="pcx-cal__wk">${WDAYS.map(w => `<span>${w}</span>`).join('')}</div>
                    <div class="pcx-cal__days">${cells.join('')}</div>
                    <div class="pcx-cal__foot">
                        <button type="button" class="pcx-cal__quick" data-cal-off="0">Сегодня</button>
                        <button type="button" class="pcx-cal__quick" data-cal-off="7">+7 дн</button>
                        <button type="button" class="pcx-cal__quick" data-cal-off="30">+30 дн</button>
                        <button type="button" class="pcx-cal__quick" data-cal-clr="1">Очистить</button>
                    </div>`;

                cal.querySelectorAll('[data-cal-nav]').forEach(nb => {
                    nb.onclick = () => {
                        const d = new Date(viewY, viewM + Number(nb.dataset.calNav), 1);
                        viewY = d.getFullYear();
                        viewM = d.getMonth();
                        renderCal();
                    };
                });
                cal.querySelectorAll('[data-cal-ymd]').forEach(db => {
                    db.onclick = () => {
                        inputEl.value = db.dataset.calYmd;
                        syncDateLabel();
                        pcxClosePopovers();
                        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                    };
                });
                cal.querySelectorAll('[data-cal-off]').forEach(qb => {
                    qb.onclick = () => {
                        const dt = new Date();
                        dt.setDate(dt.getDate() + Number(qb.dataset.calOff));
                        inputEl.value = pcxYmd(dt.getFullYear(), dt.getMonth(), dt.getDate());
                        syncDateLabel();
                        pcxClosePopovers();
                        inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                    };
                });
                cal.querySelector('[data-cal-clr]').onclick = () => {
                    inputEl.value = '';
                    syncDateLabel();
                    pcxClosePopovers();
                    inputEl.dispatchEvent(new Event('change', { bubbles: true }));
                };
            };

            renderCal();
            pcxOpenPopover(btn, cal, 296);
        };
    }

    function pcxEnhanceCombo(inputEl, itemsOrGetter, opts = {}) {
        if (!inputEl || inputEl.dataset.pcxEnhanced === '1') return;
        inputEl.dataset.pcxEnhanced = '1';

        const getItems = typeof itemsOrGetter === 'function' ? itemsOrGetter : () => (itemsOrGetter || []);
        let menu = null;
        const renderOptions = () => {
            if (!menu) return;
            const q = inputEl.value.trim().toLowerCase();
            const list = (getItems() || []).filter(p => {
                if (!q) return true;
                return String(p.code || '').toLowerCase().includes(q) || String(p.description || '').toLowerCase().includes(q);
            }).slice(0, 40);

            if (list.length === 0) {
                menu.innerHTML = `<div class="pcx-vx-muted" style="padding: 8px 10px;">Промокоды не найдены</div>`;
                return;
            }
            menu.innerHTML = list.map((p, idx) => {
                const disc = isUpgradePromo(p)
                    ? '+1 размер'
                    : (Number(p.discount) > 0
                        ? `-${p.discountType === 'процент' ? `${p.discount}%` : `${p.discount} ₽`}`
                        : (!p.amoOnly && p.discount !== undefined ? 'Акция' : ''));
                const desc = p.description ? `<span class="pcx-combo-opt__desc">${escHtml(p.description)}</span>` : '';
                return `<button type="button" class="pcx-combo-opt" data-combo-idx="${idx}" data-combo-val="${escHtml(p.code)}">
                    <span class="pcx-combo-opt__left"><span class="pcx-combo-opt__code">${escHtml(p.code)}</span>${desc}</span>
                    ${disc ? `<span class="pcx-combo-opt__disc">${escHtml(disc)}</span>` : ''}
                </button>`;
            }).join('');
            menu.querySelectorAll('[data-combo-val]').forEach(opt => {
                opt.onclick = () => {
                    const item = list[Number(opt.dataset.comboIdx)] || null;
                    inputEl.value = opt.dataset.comboVal;
                    pcxClosePopovers();
                    inputEl.dispatchEvent(new Event('input', { bubbles: true }));
                    if (opts && typeof opts.onSelect === 'function') opts.onSelect(item);
                };
            });
        };

        const openMenu = () => {
            if (pcxActivePopover && pcxActivePopover.anchor === inputEl && menu) {
                renderOptions();
                pcxPositionPopover(inputEl, menu, Math.max(inputEl.getBoundingClientRect().width, 280));
                return;
            }
            menu = document.createElement('div');
            menu.className = 'pcx-combo-menu';
            renderOptions();
            pcxOpenPopover(inputEl, menu, Math.max(inputEl.getBoundingClientRect().width, 280), () => {
                menu = null;
            });
        };

        inputEl.addEventListener('focus', openMenu);
        inputEl.addEventListener('click', () => {
            if (!pcxActivePopover || pcxActivePopover.anchor !== inputEl) openMenu();
        });
        inputEl.addEventListener('input', openMenu);
    }

    async function openCampaignEditorModal(existing, onSaved) {
        // Подгружаем список существующих промокодов из базы и amoCRM, если он ещё пуст.
        if (promoCodesCache.length === 0) {
            try { await syncWithGoogleSheet(true, false); } catch (e) {}
        }
        if (amoCRMPromoCodes.length === 0) {
            try { await syncWithAmoCRM(true); } catch (e) {}
        }
        const getCampaignComboItems = () => {
            const seenPromoKeys = new Set();
            const out = [];
            promoCodesCache.forEach(p => {
                const k = promoCodeKey(p.code);
                if (!k || seenPromoKeys.has(k)) return;
                seenPromoKeys.add(k);
                out.push(p);
            });
            amoCRMPromoCodes.forEach(a => {
                const parsed = parseAmoCRMPromoCode(a.value);
                const k = promoCodeKey(parsed.code);
                if (!k || seenPromoKeys.has(k)) return;
                seenPromoKeys.add(k);
                out.push({ code: parsed.code, description: 'только amoCRM', amoOnly: true });
            });
            return out;
        };
        const isEdit = !!existing;
        const c = existing || {
            title: '', promo_code: '', status: 'active',
            broadcast_text: '', button_label: '', reply_text: '', valid_until: '',
            broadcast_media: [], reply_media: [], buttons: []
        };
        let promoMode = c.promo_code ? 'existing' : 'none';
        let keptBroadcast = [...(c.broadcast_media || [])];
        let removedMediaIds = [];
        let pendingBroadcast = [];

        const initBtns = (Array.isArray(c.buttons) && c.buttons.length > 0)
            ? c.buttons
            : (c.button_label ? [{ id: 0, label: c.button_label, reply_text: c.reply_text || '', reply_media: c.reply_media || [] }] : []);
        const mapEditorBtn = (b) => ({
            id: b.id || 0,
            label: String(b.label || ''),
            reply_text: String(b.reply_text || ''),
            next_step_key: String(b.next_step_key || ''),
            notify_amo: b.notify_amo !== false,
            kept: [...(b.reply_media || [])],
            pending: []
        });
        const editorButtons = initBtns.map(mapEditorBtn);
        const initSteps = Array.isArray(c.steps) ? c.steps : [];
        const editorSteps = initSteps.map((s, i) => ({
            id: s.id || 0,
            key: String(s.key || `s_${i + 1}`),
            title: String(s.title || ''),
            body_text: String(s.body_text || ''),
            kept: [...(s.media || [])],
            pending: [],
            buttons: (Array.isArray(s.buttons) ? s.buttons : []).map(mapEditorBtn)
        }));
        let nextStepSeq = editorSteps.length + 1;
        const allocStepKey = () => {
            while (editorSteps.some(s => s.key === `s_${nextStepSeq}`)) nextStepSeq++;
            return `s_${nextStepSeq++}`;
        };
        const createStepObj = (title = '') => ({
            id: 0,
            key: allocStepKey(),
            title,
            body_text: '',
            kept: [],
            pending: [],
            buttons: []
        });
        let fallbackReplyText = editorButtons.length === 0 ? String(c.reply_text || '') : '';
        let keptFallbackReply = editorButtons.length === 0 ? [...(c.reply_media || [])] : [];
        let pendingFallbackReply = [];

        const host = document.getElementById('promo-codes-overlay') || document.body;
        const overlay = document.createElement('div');
        overlay.className = 'pcx pcx-vx-modal-overlay';
        const modal = document.createElement('div');
        modal.className = 'pcx-vx-modal pcx-cmp-modal';
        overlay.appendChild(modal);
        host.appendChild(overlay);
        const close = () => {
            pcxClosePopovers();
            overlay.remove();
        };
        overlay.onclick = (e) => { if (e.target === overlay) close(); };

        modal.innerHTML = `
            <div class="pcx-cmp-modal__head">
                <h3 class="pcx-vx-modal__title">${isEdit ? 'Редактировать акцию' : 'Новая акция и рассылка'}</h3>
                <button type="button" class="pcx-iconbtn" id="cmp-ed-x" title="Закрыть">${ICONS.close}</button>
            </div>
            <div class="pcx-cmp-modal__body pcx-vx">
                <div class="pcx-cmp-sec">
                    <h4 class="pcx-cmp-sec__title">Основное</h4>
                    <div class="pcx-cmp-grid-3">
                        <div class="pcx-vx-field">
                            <label>Название акции</label>
                            <input type="text" id="cmp-ed-title" placeholder="Весенняя акция 15%" value="${escHtml(c.title)}">
                        </div>
                        <div class="pcx-vx-field">
                            <label>Статус</label>
                            <select id="cmp-ed-status">
                                <option value="active" ${c.status === 'active' ? 'selected' : ''}>Активна</option>
                                <option value="draft" ${c.status === 'draft' ? 'selected' : ''}>Черновик</option>
                                <option value="archived" ${c.status === 'archived' ? 'selected' : ''}>Архив</option>
                            </select>
                        </div>
                        <div class="pcx-vx-field">
                            <label>Показывать менеджерам до</label>
                            <input type="text" id="cmp-ed-valid" value="${escHtml(c.valid_until || '')}">
                        </div>
                    </div>
                </div>

                <div class="pcx-cmp-sec">
                    <div class="pcx-cmp-sec__head">
                        <h4 class="pcx-cmp-sec__title">Промокод акции</h4>
                        <div class="pcx-cmp-seg" id="cmp-ed-promo-mode">
                            <button type="button" class="pcx-vx-pill${promoMode === 'none' ? ' is-active' : ''}" data-pm="none">Без промокода</button>
                            <button type="button" class="pcx-vx-pill${promoMode === 'existing' ? ' is-active' : ''}" data-pm="existing">Выбрать промокод</button>
                        </div>
                    </div>
                    <div id="cmp-ed-promo-existing" style="display:${promoMode === 'existing' ? 'flex' : 'none'}; flex-direction: column; gap: 10px;">
                        <div class="pcx-vx-field">
                            <label>Выберите код из базы или создайте новый</label>
                            <div class="pcx-promo-edit-row">
                                <input type="text" id="cmp-ed-promo-code" placeholder="Начните вводить код или описание..." autocomplete="off" value="${escHtml(c.promo_code)}">
                                <button type="button" class="pcx-btn pcx-btn--secondary" id="cmp-ed-create-promo-btn" style="flex: 0 0 auto; white-space: nowrap;">+ Новый промокод</button>
                            </div>
                        </div>
                        <div id="cmp-ed-promo-preview" class="pcx-promo-preview" style="display:none;"></div>
                    </div>
                </div>

                <div class="pcx-cmp-sec">
                    <h4 class="pcx-cmp-sec__title">Сообщение рассылки (ВК, Telegram и MAX)</h4>
                    <div class="pcx-vx-field">
                        <label>Текст рассылки</label>
                        <textarea id="cmp-ed-btext" rows="5" placeholder="Текст акции...">${escHtml(c.broadcast_text)}</textarea>
                        <div class="pcx-cmp-vars" data-vars-for="cmp-ed-btext">
                            <span class="pcx-cmp-vars__lbl">Вставить:</span>
                            <button type="button" class="pcx-cmp-var-chip" data-ins="{имя}">+ {имя}</button>
                            <button type="button" class="pcx-cmp-var-chip" data-ins="{имя|друг}">+ {имя|друг}</button>
                            <button type="button" class="pcx-cmp-var-chip" data-ins="{промокод}">+ {промокод}</button>
                        </div>
                        <div class="pcx-vx-muted">Переменные: {имя} - имя клиента (если имя не указано, запятая и пробел уберутся сами), {имя|друг} - с запасным словом, {промокод} - код акции. Работает в ВК, Telegram, MAX и чате amoCRM.</div>
                    </div>
                    <div class="pcx-vx-field">
                        <div class="pcx-vx-row">
                            <label class="pcx-btn pcx-btn--secondary">+ Фото рассылки (до 3)<input type="file" id="cmp-ed-bfiles" accept="image/jpeg,image/png,image/webp" multiple style="display:none;"></label>
                            <span class="pcx-vx-muted">JPG, PNG или WebP до 10 МБ</span>
                        </div>
                        <div class="pcx-cmp-thumbs" id="cmp-ed-bthumbs"></div>
                    </div>
                </div>

                <div class="pcx-cmp-sec">
                    <div class="pcx-cmp-sec__head">
                        <h4 class="pcx-cmp-sec__title">Кнопки первого сообщения (до 10 шт.)</h4>
                        <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--sm" id="cmp-ed-add-btn">+ Добавить кнопку</button>
                    </div>
                    <div class="pcx-vx-muted">До 6 кнопок - по 1 в ряд, 7-10 кнопок - автоматически по 2 в ряд (максимум для ВК - 10 кнопок). Кнопка может выдать простой ответ (текст/фото) или перевести клиента на следующий шаг цепочки. Снимите галочку «Отправлять в amoCRM» для промежуточных шагов опроса.</div>
                    <div class="pcx-cmp-btn-list" id="cmp-ed-buttons-list"></div>
                    <div id="cmp-ed-fallback-reply" style="display:none; flex-direction:column; gap:10px;">
                        <div class="pcx-vx-field">
                            <label>Ответ для менеджеров в чате (без кнопок в рассылке)</label>
                            <textarea id="cmp-ed-rtext" rows="4" placeholder="Вот наша весенняя подборка!">${escHtml(fallbackReplyText)}</textarea>
                            <div class="pcx-cmp-vars" data-vars-for="cmp-ed-rtext">
                                <span class="pcx-cmp-vars__lbl">Вставить:</span>
                                <button type="button" class="pcx-cmp-var-chip" data-ins="{имя}">+ {имя}</button>
                                <button type="button" class="pcx-cmp-var-chip" data-ins="{имя|друг}">+ {имя|друг}</button>
                                <button type="button" class="pcx-cmp-var-chip" data-ins="{промокод}">+ {промокод}</button>
                            </div>
                        </div>
                        <div class="pcx-vx-field">
                            <div class="pcx-vx-row">
                                <label class="pcx-btn pcx-btn--secondary">+ Фото ответа / каталога (до 5)<input type="file" id="cmp-ed-rfiles" accept="image/jpeg,image/png,image/webp" multiple style="display:none;"></label>
                                <span class="pcx-vx-muted">Отправляются менеджерами из сделки</span>
                            </div>
                            <div class="pcx-cmp-thumbs" id="cmp-ed-rthumbs"></div>
                        </div>
                    </div>
                </div>

                <div class="pcx-cmp-sec" id="cmp-ed-steps-sec">
                    <div class="pcx-cmp-sec__head">
                        <h4 class="pcx-cmp-sec__title">Шаги цепочки (продолжение по кнопкам, до 25)</h4>
                        <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--sm" id="cmp-ed-add-step">+ Добавить шаг</button>
                    </div>
                    <div class="pcx-vx-muted">Добавляйте следующие сообщения сценария и направляйте в них любые кнопки (можно вести сразу несколько кнопок в один и тот же шаг). Названия шагов видны только вам.</div>
                    <div class="pcx-cmp-step-list" id="cmp-ed-steps-list"></div>
                </div>

                <div id="cmp-ed-err"></div>
            </div>
            <div class="pcx-cmp-modal__foot">
                <button type="button" class="pcx-btn pcx-btn--secondary" id="cmp-ed-cancel">Отмена</button>
                <button type="button" class="pcx-btn pcx-btn--primary" id="cmp-ed-save">Сохранить акцию</button>
            </div>`;

        document.getElementById('cmp-ed-x').onclick = close;
        document.getElementById('cmp-ed-cancel').onclick = close;
        modal.querySelector('.pcx-cmp-modal__body').addEventListener('scroll', pcxClosePopovers);

        pcxEnhanceSelect(document.getElementById('cmp-ed-status'), {
            dots: { active: '#2E9E63', draft: '#9C9CA8', archived: '#D64545' }
        });
        pcxEnhanceDateInput(document.getElementById('cmp-ed-valid'), { placeholder: 'Без ограничения' });
        const cmpPromoInput = document.getElementById('cmp-ed-promo-code');
        const cmpPromoPreview = document.getElementById('cmp-ed-promo-preview');
        const cmpPromoBox = document.getElementById('cmp-ed-promo-existing');
        const syncCampaignPromoPreview = () => {
            if (!cmpPromoPreview) return;
            const code = cmpPromoInput.value.trim();
            if (promoMode !== 'existing' || !code) {
                cmpPromoPreview.style.display = 'none';
                cmpPromoPreview.innerHTML = '';
                return;
            }
            const found = findPromoInCache(code);
            cmpPromoPreview.style.display = 'block';
            if (found) {
                const exp = promoExpiryToYmd(found.expiryDate);
                const where = promoWorksOnSite(found) ? 'На сайте и в amoCRM' : 'Только в amoCRM';
                cmpPromoPreview.innerHTML = `<strong>${escHtml(found.code)}</strong> - ${escHtml(formatPromoShortSummary(found))} <span class="pcx-vx-muted">(${escHtml(found.status)}, ${where}${exp ? `, до ${escHtml(formatDate(exp))}` : ''})</span>`;
                return;
            }
            const inAmo = amoCRMPromoCodes.some(a => promoCodeKey(a.value) === promoCodeKey(code));
            cmpPromoPreview.innerHTML = inAmo
                ? `Код <strong>${escHtml(code.toUpperCase())}</strong> есть только в поле amoCRM (условия в базе не заданы).`
                : `Код <strong>${escHtml(code.toUpperCase())}</strong> не найден в базе. Нажмите «+ Новый промокод», чтобы задать скидку или описание.`;
        };
        pcxEnhanceCombo(cmpPromoInput, getCampaignComboItems, { onSelect: syncCampaignPromoPreview });
        cmpPromoInput.addEventListener('input', syncCampaignPromoPreview);
        syncCampaignPromoPreview();

        modal.querySelectorAll('[data-vars-for] [data-ins]').forEach(chip => {
            chip.onclick = () => {
                const targetId = chip.closest('[data-vars-for]')?.dataset.varsFor;
                if (targetId) cmpInsertAtCursor(document.getElementById(targetId), chip.dataset.ins);
            };
        });

        const drawMediaBox = (box, kept, pending, onChange) => {
            if (!box) return;
            box.innerHTML = [
                ...kept.map((m, idx) => `<div class="pcx-cmp-thumb"><img data-cmp-media="${m.id}" alt=""><button type="button" class="pcx-cmp-thumb__del" data-rm-kept="${idx}">x</button></div>`),
                ...pending.map((f, idx) => {
                    const u = URL.createObjectURL(f);
                    return `<div class="pcx-cmp-thumb"><img src="${u}" alt=""><button type="button" class="pcx-cmp-thumb__del" data-rm-pend="${idx}">x</button></div>`;
                })
            ].join('');
            cmpHydrateImages(box);
            box.querySelectorAll('[data-rm-kept]').forEach(b => {
                b.onclick = () => {
                    const [rm] = kept.splice(Number(b.dataset.rmKept), 1);
                    if (rm && rm.id) removedMediaIds.push(rm.id);
                    onChange();
                };
            });
            box.querySelectorAll('[data-rm-pend]').forEach(b => {
                b.onclick = () => {
                    pending.splice(Number(b.dataset.rmPend), 1);
                    onChange();
                };
            });
        };

        const renderBroadcastThumbs = () => {
            drawMediaBox(document.getElementById('cmp-ed-bthumbs'), keptBroadcast, pendingBroadcast, renderBroadcastThumbs);
        };
        renderBroadcastThumbs();

        const buttonsListEl = document.getElementById('cmp-ed-buttons-list');
        const fallbackBoxEl = document.getElementById('cmp-ed-fallback-reply');
        const addBtnEl = document.getElementById('cmp-ed-add-btn');
        const fallbackTextEl = document.getElementById('cmp-ed-rtext');
        const stepsListEl = document.getElementById('cmp-ed-steps-list');
        const addStepEl = document.getElementById('cmp-ed-add-step');
        const autoGrowTextarea = (ta) => {
            if (!ta) return;
            const fit = () => {
                const cur = ta.offsetHeight || 0;
                const need = Math.min(420, Math.max(96, ta.scrollHeight + 4));
                if (need > cur) ta.style.height = need + 'px';
            };
            requestAnimationFrame(fit);
            ta.addEventListener('input', fit);
        };
        autoGrowTextarea(document.getElementById('cmp-ed-btext'));
        autoGrowTextarea(fallbackTextEl);
        fallbackTextEl.addEventListener('input', () => { fallbackReplyText = fallbackTextEl.value; });

        const renderFallbackThumbs = () => {
            drawMediaBox(document.getElementById('cmp-ed-rthumbs'), keptFallbackReply, pendingFallbackReply, renderFallbackThumbs);
        };

        const stepDisplayName = (step, idx) => {
            const t = String(step.title || '').trim();
            return t ? `Шаг ${idx + 1}: ${t}` : `Шаг ${idx + 1}`;
        };

        const scrollToStepCard = (stepKey) => {
            const card = stepsListEl.querySelector(`[data-step-card="${CSS.escape(stepKey)}"]`);
            if (!card) return;
            card.scrollIntoView({ behavior: 'smooth', block: 'center' });
            card.classList.add('is-flash');
            setTimeout(() => card.classList.remove('is-flash'), 1200);
        };

        const collectStepBacklinks = (stepKey) => {
            const links = [];
            editorButtons.forEach((b, bi) => {
                if (b.next_step_key === stepKey) {
                    const lbl = b.label.trim() || `Кнопка ${bi + 1}`;
                    links.push(`Начало -> «${lbl}»`);
                }
            });
            editorSteps.forEach((st, si) => {
                st.buttons.forEach((b, bi) => {
                    if (b.next_step_key === stepKey) {
                        const lbl = b.label.trim() || `Кнопка ${bi + 1}`;
                        links.push(`${stepDisplayName(st, si)} -> «${lbl}»`);
                    }
                });
            });
            return links;
        };

        const renderButtonCards = (containerEl, btnList, selfStepKey, onStructuralChange) => {
            const renderSelf = () => renderButtonCards(containerEl, btnList, selfStepKey, onStructuralChange);
            containerEl.innerHTML = btnList.map((b, idx) => {
                const len = b.label.trim().length;
                const cntCls = 'pcx-cmp-counter' + (len > 40 ? ' is-over' : (len >= 34 ? ' is-warn' : ''));
                const targetIdx = b.next_step_key ? editorSteps.findIndex(s => s.key === b.next_step_key) : -1;
                if (b.next_step_key && targetIdx < 0) b.next_step_key = '';
                const stepOptions = editorSteps
                    .map((s, si) => ({ s, si }))
                    .filter(({ s }) => !selfStepKey || s.key !== selfStepKey)
                    .map(({ s, si }) => `<option value="${escHtml(s.key)}" ${b.next_step_key === s.key ? 'selected' : ''}>Перейти к: ${escHtml(stepDisplayName(s, si))}</option>`)
                    .join('');
                const newOption = editorSteps.length < 25 ? '<option value="__new__">+ Создать новый шаг...</option>' : '';
                const targetName = targetIdx >= 0 ? stepDisplayName(editorSteps[targetIdx], targetIdx) : '';
                return `
                    <div class="pcx-cmp-btn-card" data-btn-idx="${idx}">
                        <div class="pcx-cmp-btn-card__head">
                            <span class="pcx-cmp-btn-card__num">Кнопка ${idx + 1}</span>
                            <div class="pcx-cmp-btn-card__acts">
                                <span class="${cntCls}" data-btn-cnt="${idx}">${len} / 40 для ВК</span>
                                <button type="button" class="pcx-btn pcx-btn--ghost pcx-btn--xs" data-btn-up="${idx}" ${idx === 0 ? 'disabled' : ''} title="Выше">↑</button>
                                <button type="button" class="pcx-btn pcx-btn--ghost pcx-btn--xs" data-btn-down="${idx}" ${idx === btnList.length - 1 ? 'disabled' : ''} title="Ниже">↓</button>
                                <button type="button" class="pcx-btn pcx-btn--danger pcx-btn--xs" data-btn-rm="${idx}">Удалить</button>
                            </div>
                        </div>
                        <div class="pcx-vx-field">
                            <input type="text" maxlength="64" data-btn-label="${idx}" placeholder="Текст на кнопке (например: Букеты до 3000)" value="${escHtml(b.label)}">
                        </div>
                        <div class="pcx-cmp-btn-row">
                            <label>После нажатия:</label>
                            <select data-btn-action="${idx}">
                                <option value="" ${!b.next_step_key ? 'selected' : ''}>Простой ответ (текст / фото и конец ветки)</option>
                                ${stepOptions}
                                ${newOption}
                            </select>
                        </div>
                        ${b.next_step_key ? `
                            <div class="pcx-cmp-step-jump">
                                <span>Клиент получит сообщение <strong>${escHtml(targetName)}</strong></span>
                                <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--xs" data-btn-jump="${escHtml(b.next_step_key)}">К шагу →</button>
                            </div>` : `
                            <div class="pcx-vx-field">
                                <textarea rows="4" data-btn-reply="${idx}" placeholder="Текст ответа (необяз. - если пусто и есть фото, уйдут только фото)">${escHtml(b.reply_text)}</textarea>
                                <div class="pcx-cmp-vars" data-btn-vars="${idx}">
                                    <span class="pcx-cmp-vars__lbl">Вставить:</span>
                                    <button type="button" class="pcx-cmp-var-chip" data-ins="{имя}">+ {имя}</button>
                                    <button type="button" class="pcx-cmp-var-chip" data-ins="{имя|друг}">+ {имя|друг}</button>
                                    <button type="button" class="pcx-cmp-var-chip" data-ins="{промокод}">+ {промокод}</button>
                                </div>
                            </div>
                            <div class="pcx-vx-field">
                                <div class="pcx-vx-row">
                                    <label class="pcx-btn pcx-btn--secondary pcx-btn--xs">+ Фото ответа (до 5)<input type="file" data-btn-files="${idx}" accept="image/jpeg,image/png,image/webp" multiple style="display:none;"></label>
                                    <span class="pcx-vx-muted">Загружено: ${b.kept.length + b.pending.length} / 5</span>
                                </div>
                                <div class="pcx-cmp-thumbs" data-btn-thumbs="${idx}"></div>
                            </div>`}
                        <label class="pcx-cmp-check">
                            <input type="checkbox" data-btn-amo="${idx}" ${b.notify_amo ? 'checked' : ''}>
                            Отправлять в amoCRM (заявка и промокод)
                        </label>
                    </div>`;
            }).join('');

            btnList.forEach((b, idx) => {
                const lblEl = containerEl.querySelector(`[data-btn-label="${idx}"]`);
                const cntEl = containerEl.querySelector(`[data-btn-cnt="${idx}"]`);
                const actEl = containerEl.querySelector(`[data-btn-action="${idx}"]`);
                const amoEl = containerEl.querySelector(`[data-btn-amo="${idx}"]`);
                const repEl = containerEl.querySelector(`[data-btn-reply="${idx}"]`);
                const filesEl = containerEl.querySelector(`[data-btn-files="${idx}"]`);
                const thumbsEl = containerEl.querySelector(`[data-btn-thumbs="${idx}"]`);
                lblEl.oninput = () => {
                    b.label = lblEl.value;
                    const len = b.label.trim().length;
                    cntEl.textContent = `${len} / 40 для ВК`;
                    cntEl.className = 'pcx-cmp-counter' + (len > 40 ? ' is-over' : (len >= 34 ? ' is-warn' : ''));
                };
                lblEl.onblur = () => { onStructuralChange('label'); };
                actEl.onchange = () => {
                    const val = actEl.value;
                    if (val === '__new__') {
                        if (editorSteps.length >= 25) {
                            showNotification('Максимум 25 шагов в цепочке', 'warning');
                            actEl.value = b.next_step_key || '';
                            return;
                        }
                        const ns = createStepObj(b.label.trim() ? `После «${b.label.trim().slice(0, 32)}»` : '');
                        editorSteps.push(ns);
                        b.next_step_key = ns.key;
                        onStructuralChange('steps', ns.key);
                        return;
                    }
                    b.next_step_key = val;
                    onStructuralChange('links');
                };
                amoEl.onchange = () => { b.notify_amo = amoEl.checked; };
                if (repEl) {
                    autoGrowTextarea(repEl);
                    repEl.oninput = () => { b.reply_text = repEl.value; };
                    containerEl.querySelectorAll(`[data-btn-vars="${idx}"] [data-ins]`).forEach(chip => {
                        chip.onclick = () => cmpInsertAtCursor(repEl, chip.dataset.ins);
                    });
                }
                if (filesEl && thumbsEl) {
                    filesEl.onchange = (e) => {
                        for (const f of Array.from(e.target.files || [])) {
                            if (b.kept.length + b.pending.length < 5) b.pending.push(f);
                        }
                        e.target.value = '';
                        renderSelf();
                    };
                    drawMediaBox(thumbsEl, b.kept, b.pending, renderSelf);
                }
            });

            containerEl.querySelectorAll('[data-btn-jump]').forEach(el => {
                el.onclick = () => scrollToStepCard(el.dataset.btnJump);
            });
            containerEl.querySelectorAll('[data-btn-up]').forEach(el => {
                el.onclick = () => {
                    const i = Number(el.dataset.btnUp);
                    if (i <= 0) return;
                    [btnList[i - 1], btnList[i]] = [btnList[i], btnList[i - 1]];
                    onStructuralChange('buttons');
                };
            });
            containerEl.querySelectorAll('[data-btn-down]').forEach(el => {
                el.onclick = () => {
                    const i = Number(el.dataset.btnDown);
                    if (i >= btnList.length - 1) return;
                    [btnList[i], btnList[i + 1]] = [btnList[i + 1], btnList[i]];
                    onStructuralChange('buttons');
                };
            });
            containerEl.querySelectorAll('[data-btn-rm]').forEach(el => {
                el.onclick = () => {
                    const i = Number(el.dataset.btnRm);
                    const [removed] = btnList.splice(i, 1);
                    if (removed && removed.kept) {
                        removed.kept.forEach(m => { if (m && m.id) removedMediaIds.push(m.id); });
                    }
                    onStructuralChange('links');
                };
            });
        };

        const refreshStepBacklinksOnly = () => {
            editorSteps.forEach((st) => {
                const linksBox = stepsListEl.querySelector(`[data-step-links="${CSS.escape(st.key)}"]`);
                if (!linksBox) return;
                const links = collectStepBacklinks(st.key);
                linksBox.innerHTML = links.length
                    ? `Сюда ведут: ${links.map(l => `<span class="pcx-cmp-link-pill">${escHtml(l)}</span>`).join('')}`
                    : 'Пока ни одна кнопка сюда не ведёт - выберите этот шаг в действии любой кнопки выше.';
            });
        };

        const renderEditorButtons = () => {
            addBtnEl.disabled = editorButtons.length >= 10;
            addBtnEl.textContent = `+ Добавить кнопку (${editorButtons.length}/10)`;
            if (editorButtons.length === 0) {
                buttonsListEl.style.display = 'none';
                buttonsListEl.innerHTML = '';
                fallbackBoxEl.style.display = 'flex';
                renderFallbackThumbs();
                return;
            }
            fallbackBoxEl.style.display = 'none';
            buttonsListEl.style.display = 'flex';
            renderButtonCards(buttonsListEl, editorButtons, '', (reason, focusKey) => {
                if (reason === 'steps') {
                    renderAllChainEditors();
                    if (focusKey) setTimeout(() => scrollToStepCard(focusKey), 30);
                } else if (reason === 'label' || reason === 'links') {
                    refreshStepBacklinksOnly();
                    if (reason === 'links') renderEditorButtons();
                } else {
                    renderEditorButtons();
                }
            });
        };

        const renderEditorSteps = () => {
            addStepEl.disabled = editorSteps.length >= 25;
            addStepEl.textContent = `+ Добавить шаг (${editorSteps.length}/25)`;
            if (editorSteps.length === 0) {
                stepsListEl.innerHTML = '<div class="pcx-vx-muted">Шагов пока нет - можно ограничиться простыми ответами кнопок выше или нажать «+ Добавить шаг» для многошагового бота.</div>';
                return;
            }
            stepsListEl.innerHTML = editorSteps.map((st, sIdx) => {
                const links = collectStepBacklinks(st.key);
                return `
                    <div class="pcx-cmp-step-card" data-step-card="${escHtml(st.key)}">
                        <div class="pcx-cmp-step-head">
                            <span class="pcx-cmp-step-badge">Шаг ${sIdx + 1}</span>
                            <div class="pcx-cmp-btn-card__acts">
                                <button type="button" class="pcx-btn pcx-btn--ghost pcx-btn--xs" data-step-up="${sIdx}" ${sIdx === 0 ? 'disabled' : ''} title="Выше">↑</button>
                                <button type="button" class="pcx-btn pcx-btn--ghost pcx-btn--xs" data-step-down="${sIdx}" ${sIdx === editorSteps.length - 1 ? 'disabled' : ''} title="Ниже">↓</button>
                                <button type="button" class="pcx-btn pcx-btn--danger pcx-btn--xs" data-step-rm="${sIdx}">Удалить шаг</button>
                            </div>
                        </div>
                        <div class="pcx-cmp-step-links" data-step-links="${escHtml(st.key)}">
                            ${links.length
                                ? `Сюда ведут: ${links.map(l => `<span class="pcx-cmp-link-pill">${escHtml(l)}</span>`).join('')}`
                                : 'Пока ни одна кнопка сюда не ведёт - выберите этот шаг в действии любой кнопки выше.'}
                        </div>
                        <div class="pcx-vx-field">
                            <label>Название шага (только для вас)</label>
                            <input type="text" maxlength="100" data-step-title="${sIdx}" placeholder="Например: Что раздражает? или Подача + СЕКРЕТ" value="${escHtml(st.title)}">
                        </div>
                        <div class="pcx-vx-field">
                            <label>Текст сообщения</label>
                            <textarea rows="4" data-step-body="${sIdx}" placeholder="Текст сообщения для этого шага...">${escHtml(st.body_text)}</textarea>
                            <div class="pcx-cmp-vars" data-step-vars="${sIdx}">
                                <span class="pcx-cmp-vars__lbl">Вставить:</span>
                                <button type="button" class="pcx-cmp-var-chip" data-ins="{имя}">+ {имя}</button>
                                <button type="button" class="pcx-cmp-var-chip" data-ins="{имя|друг}">+ {имя|друг}</button>
                                <button type="button" class="pcx-cmp-var-chip" data-ins="{промокод}">+ {промокод}</button>
                            </div>
                        </div>
                        <div class="pcx-vx-field">
                            <div class="pcx-vx-row">
                                <label class="pcx-btn pcx-btn--secondary pcx-btn--xs">+ Фото шага (до 5)<input type="file" data-step-files="${sIdx}" accept="image/jpeg,image/png,image/webp" multiple style="display:none;"></label>
                                <span class="pcx-vx-muted">Загружено: ${st.kept.length + st.pending.length} / 5</span>
                            </div>
                            <div class="pcx-cmp-thumbs" data-step-thumbs="${sIdx}"></div>
                        </div>
                        <div class="pcx-cmp-step-subhead">
                            <span class="pcx-cmp-step-subhead__title">Кнопки в этом шаге (${st.buttons.length}/10)</span>
                            <button type="button" class="pcx-btn pcx-btn--secondary pcx-btn--xs" data-step-add-btn="${sIdx}" ${st.buttons.length >= 10 ? 'disabled' : ''}>+ Добавить кнопку</button>
                        </div>
                        <div class="pcx-cmp-btn-list" data-step-btns="${sIdx}"></div>
                    </div>`;
            }).join('');

            editorSteps.forEach((st, sIdx) => {
                const titleEl = stepsListEl.querySelector(`[data-step-title="${sIdx}"]`);
                const bodyEl = stepsListEl.querySelector(`[data-step-body="${sIdx}"]`);
                const filesEl = stepsListEl.querySelector(`[data-step-files="${sIdx}"]`);
                const thumbsEl = stepsListEl.querySelector(`[data-step-thumbs="${sIdx}"]`);
                const addStepBtnEl = stepsListEl.querySelector(`[data-step-add-btn="${sIdx}"]`);
                const stepBtnsEl = stepsListEl.querySelector(`[data-step-btns="${sIdx}"]`);

                titleEl.oninput = () => { st.title = titleEl.value; };
                titleEl.onblur = () => { renderAllChainEditors(); };
                autoGrowTextarea(bodyEl);
                bodyEl.oninput = () => { st.body_text = bodyEl.value; };
                stepsListEl.querySelectorAll(`[data-step-vars="${sIdx}"] [data-ins]`).forEach(chip => {
                    chip.onclick = () => cmpInsertAtCursor(bodyEl, chip.dataset.ins);
                });
                filesEl.onchange = (e) => {
                    for (const f of Array.from(e.target.files || [])) {
                        if (st.kept.length + st.pending.length < 5) st.pending.push(f);
                    }
                    e.target.value = '';
                    renderEditorSteps();
                };
                drawMediaBox(thumbsEl, st.kept, st.pending, renderEditorSteps);

                addStepBtnEl.onclick = () => {
                    if (st.buttons.length >= 10) return;
                    st.buttons.push(mapEditorBtn({}));
                    renderEditorSteps();
                };
                renderButtonCards(stepBtnsEl, st.buttons, st.key, (reason, focusKey) => {
                    if (reason === 'steps') {
                        renderAllChainEditors();
                        if (focusKey) setTimeout(() => scrollToStepCard(focusKey), 30);
                    } else if (reason === 'label' || reason === 'links') {
                        refreshStepBacklinksOnly();
                        if (reason === 'links') renderEditorSteps();
                    } else {
                        renderEditorSteps();
                    }
                });
            });

            stepsListEl.querySelectorAll('[data-step-up]').forEach(el => {
                el.onclick = () => {
                    const i = Number(el.dataset.stepUp);
                    if (i <= 0) return;
                    [editorSteps[i - 1], editorSteps[i]] = [editorSteps[i], editorSteps[i - 1]];
                    renderAllChainEditors();
                };
            });
            stepsListEl.querySelectorAll('[data-step-down]').forEach(el => {
                el.onclick = () => {
                    const i = Number(el.dataset.stepDown);
                    if (i >= editorSteps.length - 1) return;
                    [editorSteps[i], editorSteps[i + 1]] = [editorSteps[i + 1], editorSteps[i]];
                    renderAllChainEditors();
                };
            });
            stepsListEl.querySelectorAll('[data-step-rm]').forEach(el => {
                el.onclick = () => {
                    const i = Number(el.dataset.stepRm);
                    const [rm] = editorSteps.splice(i, 1);
                    if (rm) {
                        (rm.kept || []).forEach(m => { if (m && m.id) removedMediaIds.push(m.id); });
                        (rm.buttons || []).forEach(b => (b.kept || []).forEach(m => { if (m && m.id) removedMediaIds.push(m.id); }));
                        editorButtons.forEach(b => { if (b.next_step_key === rm.key) b.next_step_key = ''; });
                        editorSteps.forEach(s => s.buttons.forEach(b => { if (b.next_step_key === rm.key) b.next_step_key = ''; }));
                    }
                    renderAllChainEditors();
                };
            });
        };

        const renderAllChainEditors = () => {
            renderEditorButtons();
            renderEditorSteps();
        };

        addBtnEl.onclick = () => {
            if (editorButtons.length >= 10) return;
            if (editorButtons.length === 0 && (fallbackReplyText.trim() || keptFallbackReply.length || pendingFallbackReply.length)) {
                editorButtons.push({
                    id: 0,
                    label: '',
                    reply_text: fallbackReplyText.trim(),
                    next_step_key: '',
                    notify_amo: true,
                    kept: [...keptFallbackReply],
                    pending: [...pendingFallbackReply]
                });
                fallbackReplyText = '';
                fallbackTextEl.value = '';
                keptFallbackReply = [];
                pendingFallbackReply = [];
            } else {
                editorButtons.push(mapEditorBtn({}));
            }
            renderEditorButtons();
        };
        addStepEl.onclick = () => {
            if (editorSteps.length >= 25) return;
            const ns = createStepObj('');
            editorSteps.push(ns);
            renderAllChainEditors();
            setTimeout(() => scrollToStepCard(ns.key), 30);
        };
        renderAllChainEditors();

        document.getElementById('cmp-ed-bfiles').onchange = (e) => {
            for (const f of Array.from(e.target.files || [])) {
                if (keptBroadcast.length + pendingBroadcast.length < 3) pendingBroadcast.push(f);
            }
            e.target.value = '';
            renderBroadcastThumbs();
        };
        document.getElementById('cmp-ed-rfiles').onchange = (e) => {
            for (const f of Array.from(e.target.files || [])) {
                if (keptFallbackReply.length + pendingFallbackReply.length < 5) pendingFallbackReply.push(f);
            }
            e.target.value = '';
            renderFallbackThumbs();
        };

        modal.querySelectorAll('[data-pm]').forEach(btn => {
            btn.onclick = () => {
                promoMode = btn.dataset.pm;
                modal.querySelectorAll('[data-pm]').forEach(b => b.classList.toggle('is-active', b === btn));
                cmpPromoBox.style.display = promoMode === 'existing' ? 'flex' : 'none';
                syncCampaignPromoPreview();
            };
        });

        document.getElementById('cmp-ed-create-promo-btn').onclick = () => {
            const cur = cmpPromoInput.value.trim().toUpperCase();
            openPromoEditorModal({
                mode: 'create',
                prefillCode: cur && !findPromoInCache(cur) ? cur : '',
                onSaved: (created) => {
                    if (!created || !created.code) return;
                    promoMode = 'existing';
                    modal.querySelectorAll('[data-pm]').forEach(b => b.classList.toggle('is-active', b.dataset.pm === 'existing'));
                    cmpPromoBox.style.display = 'flex';
                    cmpPromoInput.value = created.code;
                    syncCampaignPromoPreview();
                }
            });
        };

        document.getElementById('cmp-ed-save').onclick = async () => {
            const errBox = document.getElementById('cmp-ed-err');
            const saveBtn = document.getElementById('cmp-ed-save');
            errBox.innerHTML = '';
            for (let i = 0; i < editorButtons.length; i++) {
                if (!editorButtons[i].label.trim()) {
                    errBox.innerHTML = vxNote('warn', `Укажите текст на кнопке №${i + 1} или удалите её`);
                    return;
                }
            }
            for (let si = 0; si < editorSteps.length; si++) {
                const st = editorSteps[si];
                for (let bi = 0; bi < st.buttons.length; bi++) {
                    if (!st.buttons[bi].label.trim()) {
                        errBox.innerHTML = vxNote('warn', `Шаг ${si + 1}: укажите текст на кнопке №${bi + 1} или удалите её`);
                        return;
                    }
                }
                const hasContent = st.body_text.trim() || st.kept.length || st.pending.length || st.buttons.length;
                if (!hasContent) {
                    errBox.innerHTML = vxNote('warn', `Шаг ${si + 1}: заполните текст, фото или кнопки, либо удалите пустой шаг`);
                    return;
                }
            }
            const serializeEditorBtn = (b) => ({
                id: b.id || 0,
                label: b.label.trim(),
                reply_text: b.next_step_key ? '' : b.reply_text.trim(),
                next_step_key: b.next_step_key || '',
                notify_amo: !!b.notify_amo
            });
            const payload = {
                title: document.getElementById('cmp-ed-title').value.trim(),
                status: document.getElementById('cmp-ed-status').value,
                valid_until: document.getElementById('cmp-ed-valid').value.trim(),
                broadcast_text: document.getElementById('cmp-ed-btext').value.trim(),
                button_label: editorButtons[0] ? editorButtons[0].label.trim() : '',
                reply_text: editorButtons[0] ? (editorButtons[0].next_step_key ? '' : editorButtons[0].reply_text.trim()) : fallbackReplyText.trim(),
                buttons: editorButtons.map(serializeEditorBtn),
                steps: editorSteps.map(st => ({
                    id: st.id || 0,
                    key: st.key,
                    title: st.title.trim(),
                    body_text: st.body_text.trim(),
                    buttons: st.buttons.map(serializeEditorBtn)
                })),
                promo_code: ''
            };
            if (promoMode === 'existing') {
                payload.promo_code = cmpPromoInput.value.trim();
            }
            saveBtn.disabled = true;
            try {
                const res = isEdit
                    ? await loyaltyRequest('PUT', `/api/v1/campaigns/${c.id}`, payload)
                    : await loyaltyRequest('POST', '/api/v1/campaigns', payload);
                const savedId = res.campaign.id;
                for (const mid of removedMediaIds) {
                    await loyaltyRequest('DELETE', `/api/v1/campaigns/${savedId}/media/${mid}`);
                }
                for (const f of pendingBroadcast) {
                    await loyaltyUploadMedia(savedId, 'broadcast', f);
                }
                if (editorButtons.length === 0) {
                    for (const f of pendingFallbackReply) {
                        await loyaltyUploadMedia(savedId, 'reply', f);
                    }
                } else {
                    const savedBtns = (res.campaign && Array.isArray(res.campaign.buttons)) ? res.campaign.buttons : [];
                    for (let i = 0; i < editorButtons.length; i++) {
                        const btnId = savedBtns[i] ? savedBtns[i].id : 0;
                        for (const f of editorButtons[i].pending) {
                            await loyaltyUploadMedia(savedId, 'reply', f, btnId);
                        }
                    }
                }
                const savedSteps = (res.campaign && Array.isArray(res.campaign.steps)) ? res.campaign.steps : [];
                for (let si = 0; si < editorSteps.length; si++) {
                    const st = editorSteps[si];
                    const savedSt = savedSteps.find(x => x.key === st.key) || savedSteps[si] || null;
                    if (!savedSt) continue;
                    for (const f of st.pending) {
                        await loyaltyUploadMedia(savedId, 'step', f, 0, savedSt.id);
                    }
                    const savedStBtns = Array.isArray(savedSt.buttons) ? savedSt.buttons : [];
                    for (let bi = 0; bi < st.buttons.length; bi++) {
                        const sbId = savedStBtns[bi] ? savedStBtns[bi].id : 0;
                        for (const f of st.buttons[bi].pending) {
                            await loyaltyUploadMedia(savedId, 'reply', f, sbId);
                        }
                    }
                }
                cmpQuickCache = null;
                if (res.warning) showNotification(res.warning, 'warning');
                else showNotification('Акция сохранена', 'success');
                close();
                if (onSaved) await onSaved();
            } catch (err) {
                errBox.innerHTML = vxNote('err', escHtml(err.message));
            } finally {
                if (saveBtn.isConnected) saveBtn.disabled = false;
            }
        };
    }

    // ---------- блок в «Настройках» ----------

    async function renderLoyaltySettings(box) {
        if (!box) return;
        const { url, token, own, embedded } = await getLoyaltySettings();
        const builtInNote = embedded
            ? `<div class="pcx-vx-muted">Токен менеджера уже встроен в скрипт - вставлять ничего не нужно. Поле ниже - для администраторов: их токен главнее встроенного.</div>`
            : '';
        box.innerHTML = `
            <section class="pcx-vx pcx-vx-block">
                <h3 class="pcx-vx-block__title">Доступ к сервису лояльности</h3>
                <div class="pcx-vx-muted">Токен менеджера даёт работу с промокодами (проверка, добавление, аналитика), акциями и рассылками, списанием сертификатов и бонусов. Токен администратора дополнительно открывает выпуск, возврат и блокировку сертификатов, прямое начисление и одобрение бонусов, а также удаление промокодов.</div>
                <div class="pcx-vx-field">
                    <label>Адрес сервиса</label>
                    <input type="text" data-vx="url" value="${escHtml(url)}">
                </div>
                <div class="pcx-vx-field">
                    <label>Токен доступа</label>
                    <input type="password" data-vx="token" value="${escHtml(own)}" placeholder="${embedded ? 'Встроенный токен менеджера' : 'Вставьте токен'}" autocomplete="off">
                </div>
                ${builtInNote}
                <div class="pcx-vx-row">
                    <button class="pcx-btn pcx-btn--primary" data-vx="save">Сохранить и проверить</button>
                    ${own ? '<button class="pcx-btn pcx-btn--ghost" data-vx="forget">Удалить токен</button>' : ''}
                </div>
                <div data-vx="status"></div>
            </section>`;

        const status = box.querySelector('[data-vx="status"]');
        const check = async () => {
            status.innerHTML = vxNote('info', 'Проверяю подключение...');
            try {
                const me = await loadLoyaltyMe(true);
                status.innerHTML = vxNote('ok', `Подключено. Роль: ${escHtml(LOYALTY_ROLES[me.role] || me.role)}.`);
            } catch (error) {
                status.innerHTML = vxNote('err', escHtml(error.message));
            }
        };

        box.querySelector('[data-vx="save"]').onclick = async () => {
            const newUrl = box.querySelector('[data-vx="url"]').value.trim().replace(/\/+$/, '') || LOYALTY_DEFAULT_URL;
            const newToken = box.querySelector('[data-vx="token"]').value.trim();
            if (!/^https:\/\//.test(newUrl)) {
                showNotification('Адрес должен начинаться с https://', 'warning');
                return;
            }
            await GM.setValue(LOYALTY_URL_KEY, newUrl === LOYALTY_DEFAULT_URL ? '' : newUrl);
            await GM.setValue(LOYALTY_TOKEN_KEY, newToken);
            loyaltyMe = null;
            cmpQuickCache = null;
            await refreshPromoBackend();
            if (!newToken && !embedded) {
                status.innerHTML = vxNote('warn', 'Токен не указан');
                return;
            }
            renderLoyaltySettings(box); // перерисовка покажет «Удалить токен» и сама проверит связь
        };
        const forgetBtn = box.querySelector('[data-vx="forget"]');
        if (forgetBtn) {
            forgetBtn.onclick = async () => {
                if (!confirm('Удалить токен доступа с этого компьютера?')) return;
                await GM.setValue(LOYALTY_TOKEN_KEY, '');
                loyaltyMe = null;
                cmpQuickCache = null;
                await refreshPromoBackend();
                renderLoyaltySettings(box);
            };
        }
        if (token) check();
    }

    // Бэкенд промокодов (с 3.5.1): с токеном сервиса лояльности - сам сервис (.../loyalty/gas),
    // без токена - прежний адрес GAS, который сам пересылает запросы в сервис.
    // С 3.8.0 адрес только вычисляется: поле URL из настроек убрано, а сохранённый когда-то
    // вручную адрес (promo_webapp_url) стирается - старое развёртывание GAS писало бы в таблицу.
    let promoBackendHasToken = false;
    let promoBackendLoyaltyBase = 'https://myskladandamocrm.ru/loyalty';

    function resolvePromoBackendUrl() {
        return promoBackendHasToken ? promoBackendLoyaltyBase + '/gas' : DEFAULT_WEBAPP_URL;
    }

    async function refreshPromoBackend() {
        try {
            const { url, token } = await getLoyaltySettings();
            promoBackendHasToken = !!token;
            promoBackendLoyaltyBase = url;
        } catch (e) {
            promoBackendHasToken = false;
        }
        webAppUrl = resolvePromoBackendUrl();
    }

    function loadSettings() {
        localStorage.removeItem('promo_webapp_url');
        localStorage.removeItem('promo_last_sync');   // после 3.8.0 его никто не читает
        localStorage.removeItem('promo_admin_authorized');
        webAppUrl = resolvePromoBackendUrl();
        const cachedPromos = getCachedPromoCodes();
        if (cachedPromos) {
            promoCodesCache = cachedPromos;
        }
        const cachedAmoCRMPromos = getCachedAmoCRMPromoCodes();
        if (cachedAmoCRMPromos) {
            amoCRMPromoCodes = cachedAmoCRMPromos;
        }
        const cachedRequests = localStorage.getItem('bonus_requests_cache');
        if (cachedRequests) {
            try {
                bonusRequestsCache = JSON.parse(cachedRequests);
            } catch (error) {
                console.error('Ошибка загрузки кэша заявок:', error);
            }
        }
    }

    function cachePromoCodes(promoCodes) {
        const cacheData = {
            promoCodes: promoCodes,
            timestamp: Date.now()
        };
        localStorage.setItem('promo_codes_cache', JSON.stringify(cacheData));
    }

    function getCachedPromoCodes(checkExpiration = false) {
        try {
            const cached = localStorage.getItem('promo_codes_cache');
            if (!cached) return null;

            const cacheData = JSON.parse(cached);

            // Если checkExpiration=true, проверяем время жизни кэша
            if (checkExpiration) {
                const age = Date.now() - cacheData.timestamp;
                if (age >= CACHE_DURATION) {
                    return null; // Кэш устарел, нужна синхронизация
                }
            }

            // Всегда возвращаем кэшированные данные для отображения
            // Это предотвращает исчезновение промокодов при обновлении страницы
            return cacheData.promoCodes;
        } catch (error) {
            console.error('Ошибка чтения кэша:', error);
        }
        return null;
    }

    // Счётчики в заголовках списков вкладки «Промокоды» (с 3.8.0; раньше - блок «Статистика» в настройках)
    function updateStatistics() {
        const googleCount = document.getElementById('google-promo-count');
        const amoCRMCount = document.getElementById('amocrm-promo-count');

        if (googleCount) googleCount.textContent = promoCodesCache.length;
        if (amoCRMCount) amoCRMCount.textContent = amoCRMPromoCodes.length;
    }

    function getLeadBudget() {
        const budgetInput = document.getElementById('lead_card_budget');
        if (budgetInput && budgetInput.value) {
            const budget = parseFloat(budgetInput.value.replace(/\s/g, ''));
            return isNaN(budget) ? 0 : budget;
        }
        return 0;
    }

    function formatYKRub(kop) {
        const val = (Number(kop) || 0) / 100;
        return val.toLocaleString('ru-RU', { minimumFractionDigits: val % 1 ? 2 : 0, maximumFractionDigits: 2 }) + ' ₽';
    }

    function formatYKTime(iso) {
        if (!iso) return '';
        try {
            return new Date(iso).toLocaleString('ru-RU', {
                timeZone: 'Europe/Samara', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit'
            });
        } catch (e) {
            return String(iso).slice(0, 16).replace('T', ' ');
        }
    }

    function ykStatusBadge(status) {
        if (status === 'succeeded') {
            return '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#E6F4EC;color:#1E6B44;font-size:12px;font-weight:600;">Оплачен</span>';
        }
        if (status === 'canceled') {
            return '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#FBECEC;color:#A12A2A;font-size:12px;font-weight:600;">Отменён</span>';
        }
        return '<span style="display:inline-block;padding:2px 8px;border-radius:999px;background:#EEF3FF;color:#1D4ED8;font-size:12px;font-weight:600;">Ожидает оплаты</span>';
    }

    async function renderYooKassaTab(container) {
        const leadId = getCurrentLeadId();
        if (!leadId) {
            container.innerHTML = '<div style="padding:20px;color:#6B6B76;font-family:Manrope,-apple-system,Segoe UI,Roboto,Arial,sans-serif;">Откройте карточку сделки, чтобы создать ссылку на оплату ЮKassa.</div>';
            return;
        }
        const initialBudget = getLeadBudget();
        const initialPhone = getContactPhoneFromPage() || '';
        container.innerHTML = `
            <div style="font-family:Manrope,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;max-width:680px;margin:0 auto;">
                <div style="display:grid;grid-template-columns:1fr 1fr;gap:14px;margin-bottom:14px;">
                    <div>
                        <label style="display:block;margin-bottom:6px;font-weight:600;color:#16161A;font-size:13px;">Сумма к оплате, ₽</label>
                        <input type="number" id="yk-amount-input" step="0.01" min="1" value="${initialBudget > 0 ? escHtml(initialBudget) : ''}" placeholder="Например, 3500"
                            style="width:100%;padding:11px 12px;border:1px solid #D9D9E2;border-radius:10px;font-size:16px;font-weight:600;box-sizing:border-box;">
                    </div>
                    <div>
                        <label style="display:block;margin-bottom:6px;font-weight:600;color:#16161A;font-size:13px;">Телефон для чека 54-ФЗ</label>
                        <input type="text" id="yk-phone-input" value="${escHtml(initialPhone)}" placeholder="+7 999 123-45-67"
                            style="width:100%;padding:11px 12px;border:1px solid #D9D9E2;border-radius:10px;font-size:14px;box-sizing:border-box;">
                    </div>
                </div>
                <div style="display:flex;gap:10px;align-items:center;margin-bottom:16px;flex-wrap:wrap;">
                    <button id="yk-create-btn" type="button"
                        style="padding:11px 18px;border:none;border-radius:10px;background:#0070F3;color:#fff;font-size:14px;font-weight:600;cursor:pointer;">
                        Создать ссылку на оплату
                    </button>
                    <button id="yk-refresh-btn" type="button"
                        style="padding:10px 14px;border:1px solid #D9D9E2;border-radius:10px;background:#fff;color:#16161A;font-size:13px;font-weight:500;cursor:pointer;">
                        Обновить статусы
                    </button>
                    <span id="yk-summary" style="font-size:12px;color:#6B6B76;"></span>
                </div>
                <div id="yk-result" style="display:none;margin-bottom:16px;padding:14px;border-radius:12px;border:1px solid #B7D5FF;background:#F2F7FF;"></div>
                <div id="yk-error" style="display:none;margin-bottom:16px;padding:12px;border-radius:10px;border:1px solid #F5C6CB;background:#FBECEC;color:#721C24;font-size:13px;"></div>
                <div>
                    <div style="font-size:13px;font-weight:600;color:#16161A;margin-bottom:8px;">Ссылки по этой сделке</div>
                    <div id="yk-history" style="font-size:13px;color:#6B6B76;">Загрузка...</div>
                </div>
            </div>
        `;

        const amountInput = document.getElementById('yk-amount-input');
        const phoneInput = document.getElementById('yk-phone-input');
        const createBtn = document.getElementById('yk-create-btn');
        const refreshBtn = document.getElementById('yk-refresh-btn');
        const resultBox = document.getElementById('yk-result');
        const errorBox = document.getElementById('yk-error');
        const historyBox = document.getElementById('yk-history');
        const summaryBox = document.getElementById('yk-summary');

        const showResultLink = (p, reused) => {
            if (!p || !p.confirmation_url) return;
            resultBox.style.display = 'block';
            resultBox.innerHTML = `
                <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-bottom:8px;">
                    <strong style="font-size:14px;color:#16161A;">${reused ? 'Найдена активная ссылка' : 'Ссылка готова'} - ${escHtml(formatYKRub(p.amount_kop))}</strong>
                    ${ykStatusBadge(p.status)}
                </div>
                <div style="display:flex;gap:8px;align-items:center;">
                    <input type="text" readonly value="${escHtml(p.confirmation_url)}" id="yk-ready-url"
                        style="flex:1;padding:9px 10px;border:1px solid #C7DBF8;border-radius:8px;background:#fff;font-size:13px;color:#16161A;">
                    <button type="button" id="yk-copy-ready-btn"
                        style="padding:9px 14px;border:none;border-radius:8px;background:#16161A;color:#fff;font-size:13px;font-weight:600;cursor:pointer;white-space:nowrap;">
                        Скопировать
                    </button>
                </div>
                <div style="font-size:11px;color:#5B6B82;margin-top:6px;">Записана в поле сделки «Ссылка на оплату ЮKassa» и в примечание. Оплата проверяется автоматически.</div>
            `;
            document.getElementById('yk-copy-ready-btn').onclick = () => vxCopy(p.confirmation_url);
        };

        const renderHistory = (data) => {
            if (!data) return;
            if (!amountInput.value && data.budget_kop > 0) {
                amountInput.value = String(data.budget_kop / 100);
            }
            if (!phoneInput.value && data.phone) {
                phoneInput.value = '+' + String(data.phone).replace(/^\+/, '');
            }
            const paidText = data.total_paid_kop > 0 ? `Оплачено: ${formatYKRub(data.total_paid_kop)}` : 'Оплат пока нет';
            summaryBox.textContent = paidText + (data.budget_kop > 0 ? ` / бюджет ${formatYKRub(data.budget_kop)}` : '');
            const list = Array.isArray(data.payments) ? data.payments : [];
            if (!list.length) {
                historyBox.innerHTML = '<div style="padding:10px 0;color:#8E8E9A;">Ссылок ЮKassa по этой сделке ещё не было.</div>';
                return;
            }
            historyBox.innerHTML = list.map((p, idx) => `
                <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border:1px solid #ECECF2;border-radius:10px;margin-bottom:8px;background:#fff;">
                    <div style="min-width:0;">
                        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
                            <strong style="color:#16161A;">${escHtml(formatYKRub(p.amount_kop))}</strong>
                            ${ykStatusBadge(p.status)}
                            <span style="font-size:11px;color:#6B6B76;background:#F3F3F7;padding:2px 6px;border-radius:6px;">${p.source === 'manual' ? (p.actor ? escHtml(p.actor) : 'Ручная') : p.source === 'watchdog' ? 'Сторож' : 'Авто'}</span>
                        </div>
                        <div style="font-size:11px;color:#8E8E9A;margin-top:3px;">${escHtml(formatYKTime(p.paid_at || p.created_at))}</div>
                    </div>
                    ${p.confirmation_url ? `<button type="button" data-yk-copy="${idx}" style="padding:6px 10px;border:1px solid #D9D9E2;border-radius:8px;background:#fff;color:#16161A;font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;">Копировать</button>` : ''}
                </div>
            `).join('');
            historyBox.querySelectorAll('[data-yk-copy]').forEach(btn => {
                btn.onclick = () => {
                    const p = list[parseInt(btn.getAttribute('data-yk-copy'), 10)];
                    if (p && p.confirmation_url) vxCopy(p.confirmation_url);
                };
            });
        };

        const loadState = async () => {
            errorBox.style.display = 'none';
            try {
                const data = await loyaltyRequest('GET', `/api/v1/yookassa/leads/${leadId}`);
                renderHistory(data);
            } catch (err) {
                historyBox.innerHTML = '';
                errorBox.style.display = 'block';
                errorBox.textContent = err.message || 'Не удалось загрузить ссылки ЮKassa';
            }
        };

        refreshBtn.onclick = loadState;
        createBtn.onclick = async () => {
            errorBox.style.display = 'none';
            const kop = rubToKop(amountInput.value);
            if (!isFinite(kop) || kop < 100) {
                errorBox.style.display = 'block';
                errorBox.textContent = 'Введите сумму не меньше 1 ₽';
                return;
            }
            createBtn.disabled = true;
            createBtn.textContent = 'Создаём...';
            try {
                const res = await loyaltyRequest('POST', `/api/v1/yookassa/leads/${leadId}/link`, {
                    amount_kop: kop,
                    phone: phoneInput.value.trim(),
                    actor: getCurrentManagerName()
                });
                showResultLink(res.payment, res.reused);
                await loadState();
            } catch (err) {
                errorBox.style.display = 'block';
                errorBox.textContent = err.message || 'Не удалось создать ссылку ЮKassa';
            } finally {
                createBtn.disabled = false;
                createBtn.textContent = 'Создать ссылку на оплату';
            }
        };

        await loadState();
    }

    async function openPromoModal(initialTab = 'check') {
        let overlay = document.getElementById('promo-codes-overlay');

        if (!overlay) {
            createPromoModal();
            overlay = document.getElementById('promo-codes-overlay');
        }

        currentLeadBudget = getLeadBudget();
        overlay.style.display = 'block';
        switchTab(initialTab);
        if (!loyaltyMe) {
            loadLoyaltyMe().catch(() => null);
        }
        
        if (amoCRMPromoCodes.length === 0) {
            await syncWithAmoCRM(true);
        }
    }

    function closePromoModal() {
        pcxClosePopovers();
        cmpStopPolling();
        const overlay = document.getElementById('promo-codes-overlay');
        if (overlay) {
            overlay.style.display = 'none';
        }
    }

    function showResult(container, message, type) {
        container.style.display = 'block';
        container.innerHTML = message;
        
        const colors = {
            success: { bg: '#E6F4EC', border: '#c3e6cb', text: '#1E6B44' },
            error: { bg: '#FBECEC', border: '#f5c6cb', text: '#721c24' },
            warning: { bg: '#FCF4E8', border: '#ffeeba', text: '#856404' },
            info: { bg: '#d1ecf1', border: '#bee5eb', text: '#0c5460' }
        };

        const color = colors[type] || colors.info;
        container.style.background = color.bg;
        container.style.borderRadius = '12px';
        container.style.color = color.text;
    }

    function showNotification(message, type) {
        injectStyles();

        // Одновременно висит только одно уведомление - предыдущее заменяем
        document.querySelectorAll('.pcx-toast').forEach(el => el.remove());

        const notification = document.createElement('div');
        notification.className = `pcx pcx-toast${type === 'error' ? ' pcx-toast--error' : type === 'warning' ? ' pcx-toast--warning' : type === 'info' ? ' pcx-toast--info' : ''}`;
        notification.textContent = message;

        // Если висят плашки справа сверху - становимся под них, а не поверх
        notification.style.top = `${stackSideBanners()}px`;

        document.body.appendChild(notification);
        setTimeout(() => notification.remove(), type === 'error' ? 5000 : 3000);
    }

    function formatDate(dateStr) {
        if (!dateStr) return '';
        const date = new Date(dateStr);
        return date.toLocaleDateString('ru-RU');
    }

    function formatDateTime(date) {
        return date.toLocaleString('ru-RU', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit'
        });
    }

    function init() {
        console.log('Инициализация Promo Codes Manager...');
        injectStyles();
        injectFont();
        loadSettings();
        refreshPromoBackend();
        createPromoButton();
        setTimeout(checkForScriptUpdate, 8000);   // не мешаем загрузке страницы сделки
        setTimeout(checkClientVouchers, 2500);    // карточка контакта успевает прорисоваться
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }

    let lastUrl = location.href;
    new MutationObserver(() => {
        const url = location.href;
        if (url !== lastUrl) {
            lastUrl = url;
            const oldButton = document.getElementById('promo-codes-main-btn');
            if (oldButton) oldButton.remove();
            const oldYKButton = document.getElementById('yookassa-pay-main-btn');
            if (oldYKButton) oldYKButton.remove();
            setTimeout(createPromoButton, 1000);
            // Плашка о сертификатах относится к прошлой сделке - убираем и проверяем заново
            vxAlertSeq++;
            vxLeadCtxCache = null;
            hideVoucherAlert();
            setTimeout(checkClientVouchers, 2000);
        }
    }).observe(document, {subtree: true, childList: true});

})();

