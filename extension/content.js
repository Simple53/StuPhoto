(() => {
  const EXT_VERSION = '1.0.0';
  try {
    document.documentElement.dataset.stuphotoExtVersion = EXT_VERSION;
  } catch (e) {}

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const msg = event.data;
    if (!msg || msg.source !== 'STUPHOTO_PAGE' || !msg.action) return;

    const { id, action, payload } = msg;
    chrome.runtime.sendMessage({ action, payload }, (resp) => {
      const err = chrome.runtime.lastError;
      if (err) {
        window.postMessage({
          source: 'STUPHOTO_EXT',
          id,
          ok: false,
          error: err.message || '扩展通信失败，请刷新网页重试'
        }, '*');
        return;
      }
      window.postMessage({
        source: 'STUPHOTO_EXT',
        id,
        ok: Boolean(resp && resp.ok),
        data: resp ? resp.data : null,
        error: resp ? resp.error : '扩展无响应',
        code: resp ? resp.code : undefined
      }, '*');
    });
  });

  window.dispatchEvent(new CustomEvent('stuphoto-ext-ready', { detail: { version: EXT_VERSION } }));
})();
