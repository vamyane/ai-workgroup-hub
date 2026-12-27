(function () {
  'use strict';

  function resolveUiToken() {
    try {
      if (window.desktopBridge && typeof window.desktopBridge.getUiToken === 'function') {
        const tok = String(window.desktopBridge.getUiToken() || '').trim();
        if (tok) return tok;
      }
    } catch (_e) {}
    try {
      const meta = document.querySelector('meta[name="hub-ui-token"]');
      if (meta && meta.content) return String(meta.content).trim();
    } catch (_e) {}
    return '';
  }

  const token = resolveUiToken();
  window.__HUB_UI_TOKEN__ = token;

  const origFetch = window.fetch.bind(window);
  window.fetch = function (input, init) {
    let urlStr = '';
    try {
      if (typeof input === 'string') {
        urlStr = input;
      } else if (input && typeof input.url === 'string') {
        urlStr = input.url;
      } else if (input instanceof URL) {
        urlStr = input.toString();
      }
    } catch (_e) {}

    let isSameOriginApi = false;
    if (urlStr) {
      if (urlStr.startsWith('/api/')) {
        isSameOriginApi = true;
      } else {
        try {
          const parsed = new URL(urlStr, window.location.origin);
          if (parsed.origin === window.location.origin && parsed.pathname.startsWith('/api/')) {
            isSameOriginApi = true;
          }
        } catch (_e) {}
      }
    }

    if (!isSameOriginApi || !window.__HUB_UI_TOKEN__) {
      return origFetch(input, init);
    }

    const nextInit = init ? { ...init } : {};
    const headers = new Headers(
      nextInit.headers || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
    );
    if (!headers.has('X-Hub-Ui-Token')) {
      headers.set('X-Hub-Ui-Token', window.__HUB_UI_TOKEN__);
    }
    nextInit.headers = headers;
    return origFetch(input, nextInit);
  };
})();
