---
"kube-client-web": minor
---

Informers report their watch `open` within about a second in Firefox, and in WebKit over HTTP/2, instead of with the watch's first event, which for a quiet watch could take a minute. These browsers hand over the answer to a watch request only with its first event. When a watch request has had no answer for a second, the informer now sends one request for a single object of the same collection (`limit=1`), with the same token, and takes any answer to it from the API server, a refusal included, as the watch being open, unless the watch request has failed by then. Without an answer, open still waits for the watch's own answer. This extra request shows in the browser's network tab and in the API server's audit log whenever a watch request goes a second without an answer: about once per watch connection in Firefox and in WebKit over HTTP/2. `onOpen` of `watchWithReconnect` works the same way, and only a watch with `onOpen` sends it.
