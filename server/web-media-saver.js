'use strict';

const fs = require('fs');
const path = require('path');

function extFromMime(mime) {
  const m = String(mime || '').toLowerCase();
  if (m.includes('png')) return 'png';
  if (m.includes('webp')) return 'webp';
  if (m.includes('gif')) return 'gif';
  if (m.includes('jpeg') || m.includes('jpg')) return 'jpg';
  return 'png';
}

async function enableTabDownloadDir(cdp, workspaceDir) {
  if (!workspaceDir) return null;
  const dlDir = path.join(workspaceDir, 'web-outputs');
  try {
    if (!fs.existsSync(dlDir)) fs.mkdirSync(dlDir, { recursive: true });
  } catch (_e) {
    return null;
  }
  try {
    await cdp.call('Page.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir }, 4000);
    return dlDir;
  } catch (_e) {
    try {
      await cdp.call('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dlDir }, 4000);
      return dlDir;
    } catch (_e2) {
      return dlDir;
    }
  }
}

async function snapshotImageSrcs(cdp, containerSelector) {
  try {
    const res = await cdp.call(
      'Runtime.evaluate',
      {
        expression: `(() => {
          const sel = ${JSON.stringify(containerSelector || 'body')};
          const root = document.querySelectorAll(sel);
          const imgs = [];
          for (const el of root) {
            for (const img of el.querySelectorAll('img')) {
              if (img.naturalWidth >= 180 && img.naturalHeight >= 180 && img.currentSrc) {
                imgs.push(img.currentSrc);
              }
            }
          }
          return [...new Set(imgs)];
        })()`,
        returnByValue: true,
      },
      5000
    );
    const arr = res && res.result && Array.isArray(res.result.value) ? res.result.value : [];
    return new Set(arr);
  } catch (_e) {
    return new Set();
  }
}

async function captureResponseImages(cdp, { containerSelector, saveDir, prefix = 'web', seenSrcs = new Set() }) {
  if (!saveDir) return [];
  const outDir = path.join(saveDir, 'web-outputs');
  try {
    const evalRes = await cdp.call(
      'Runtime.evaluate',
      {
        expression: `(async () => {
          const seen = new Set(${JSON.stringify([...seenSrcs])});
          const containers = [...document.querySelectorAll(${JSON.stringify(containerSelector || 'body')})];
          const target = containers.length ? containers[containers.length - 1] : document.body;
          if (!target) return [];
          const imgs = [...target.querySelectorAll('img')].filter(img => {
            const src = img.currentSrc || img.src || '';
            return src && !seen.has(src) && img.naturalWidth >= 180 && img.naturalHeight >= 180;
          });
          const results = [];
          for (const img of imgs.slice(0, 6)) {
            const src = img.currentSrc || img.src;
            try {
              if (src.startsWith('data:image/')) {
                results.push({ dataUrl: src, mime: src.split(';')[0].replace('data:', '') });
                continue;
              }
              const resp = await fetch(src, { credentials: 'include' });
              if (!resp.ok) throw new Error('fetch failed');
              const blob = await resp.blob();
              if (!blob.type.startsWith('image/')) continue;
              const dataUrl = await new Promise((resolve, reject) => {
                const fr = new FileReader();
                fr.onload = () => resolve(String(fr.result));
                fr.onerror = reject;
                fr.readAsDataURL(blob);
              });
              results.push({ dataUrl, mime: blob.type });
            } catch (_err) {
              try {
                const c = document.createElement('canvas');
                c.width = img.naturalWidth;
                c.height = img.naturalHeight;
                const ctx = c.getContext('2d');
                ctx.drawImage(img, 0, 0);
                results.push({ dataUrl: c.toDataURL('image/png'), mime: 'image/png' });
              } catch (_canvasErr) {}
            }
          }
          return results;
        })()`,
        returnByValue: true,
        awaitPromise: true,
      },
      20000
    );

    const items = evalRes && evalRes.result && Array.isArray(evalRes.result.value) ? evalRes.result.value : [];
    if (!items.length) return [];

    if (!fs.existsSync(outDir)) fs.mkdirSync(outDir, { recursive: true });
    const saved = [];
    const ts = Date.now();
    items.forEach((it, idx) => {
      if (!it || !it.dataUrl) return;
      const m = String(it.dataUrl).match(/^data:image\/([a-zA-Z0-9+.-]+);base64,(.+)$/);
      if (!m) return;
      const ext = extFromMime(it.mime || m[1]);
      const safePrefix = String(prefix || 'web').replace(/[^a-zA-Z0-9_-]/g, '');
      const name = `${safePrefix}_${ts}_${idx + 1}.${ext}`;
      const absPath = path.join(outDir, name);
      try {
        fs.writeFileSync(absPath, Buffer.from(m[2], 'base64'));
        saved.push({ name, relPath: `web-outputs/${name}`, absPath });
      } catch (_e) {}
    });
    return saved;
  } catch (_e) {
    return [];
  }
}

module.exports = { enableTabDownloadDir, snapshotImageSrcs, captureResponseImages };
