const origins = new Set(['https://api.github.com','https://dev.azure.com']);
const timeoutMs = 30000;
const bodyLimitBytes = 8 * 1024 * 1024;

export function httpRead(handles,shutdown) {
  return async (url,{method='GET',headers={}}={}) => {
    let target;
    try { target = new URL(url); }
    catch { throw Error('http-target'); }
    if (target.protocol !== 'https:' || !origins.has(target.origin) || target.username || target.password ||
        !['GET','HEAD'].includes(method)) {
      throw Error('http-target');
    }
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = shutdown ? AbortSignal.any([shutdown,timeout]) : timeout;
    signal.throwIfAborted();
    if (!handles) return fetch(target,{method,headers,redirect:'manual',signal});

    let requestId, finished = false, onAbort;
    function cancel() {
      if (requestId === undefined || finished) return;
      finished = true;
      // Preserve the request failure if best-effort cleanup also fails.
      void Promise.resolve().then(() => handles.cancel({requestId})).catch(() => {});
    }
    const interrupted = new Promise((_,reject) => {
      onAbort = () => { cancel(); reject(signal.reason); };
      signal.addEventListener('abort',onAbort,{once:true});
    });
    async function read() {
      ({requestId} = await handles.create());
      signal.throwIfAborted();
      const {status,statusText,headers:responseHeaders} = await handles.send({
        requestId,url:target.href,method,responseMode:'stream',redirect:'manual',timeoutMs,bodyLimitBytes,
        headers:Array.from(new Headers(headers),([name,value]) => ({name,value}))
      });
      signal.throwIfAborted();
      const init = {status,statusText,headers:responseHeaders.map(({name,value}) => [name,value])};
      if (method === 'HEAD' || [204,205,304].includes(status)) return new Response(null,init);
      const chunks = [];
      for (;;) {
        const page = await handles.read({requestId});
        signal.throwIfAborted();
        if (page.body) chunks.push(Buffer.from(page.body,'base64'));
        if (page.done) {
          finished = true;
          return new Response(Buffer.concat(chunks),init);
        }
      }
    }
    try { return await Promise.race([read().finally(cancel),interrupted]); }
    finally { signal.removeEventListener('abort',onAbort); }
  };
}
