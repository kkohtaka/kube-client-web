import type { ProxyOptions } from "vite";

/**
 * For the `configure` of a Vite proxy to the API server: passes on the status
 * and headers of a response as soon as the API server sends them.
 *
 * Vite's proxy sets them on the response that goes to the browser, but Node
 * sends them only with the first piece of the body. A watch that resumes
 * from a list sends nothing until a change or a bookmark, about once a
 * minute, so without this the browser would not hear that the watch opened
 * until then. The API server itself sends them at once.
 */
export const flushHeaders: NonNullable<ProxyOptions["configure"]> = (proxy) => {
  proxy.on("proxyRes", (_proxyRes, _req, res) => {
    // The proxy sets the status and headers right after this event.
    process.nextTick(() => {
      if (!res.headersSent) {
        res.flushHeaders();
      }
    });
  });
};
