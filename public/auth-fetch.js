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
      const params = new URLSearchParams(window.location.search || '');
      const qsTok = String(params.get('uiToken') || '').trim();
      if (qsTok) {
        try {
          sessionStorage.setItem('hub_ui_token', qsTok);
        } catch (_e) {}
        params.delete('uiToken');
        const nextQuery = params.toString();
        const cleanUrl = window.location.pathname + (nextQuery ? `?${nextQuery}` : '') + (window.location.hash || '');
        window.history.replaceState(null, '', cleanUrl);
        return qsTok;
      }
    } catch (_e) {}
    try {
      const saved = String(sessionStorage.getItem('hub_ui_token') || '').trim();
      if (saved) return saved;
    } catch (_e) {}
    return '';
  }

  const token = resolveUiToken();

  window.createHubEventSource = function () {
    const qs = token ? `?uiToken=${encodeURIComponent(token)}` : '';
    return new EventSource(`/api/events${qs}`);
  };

  window.withHubUiToken = function (url) {
    if (!url || !token) return String(url || '');
    const sep = String(url).includes('?') ? '&' : '?';
    return `${url}${sep}uiToken=${encodeURIComponent(token)}`;
  };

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

    if (!isSameOriginApi || !token) {
      return origFetch(input, init);
    }

    const nextInit = init ? { ...init } : {};
    const headers = new Headers(
      nextInit.headers || (typeof Request !== 'undefined' && input instanceof Request ? input.headers : undefined)
    );
    if (!headers.has('X-Hub-Ui-Token')) {
      headers.set('X-Hub-Ui-Token', token);
    }
    nextInit.headers = headers;
    return origFetch(input, nextInit);
  };
})();
