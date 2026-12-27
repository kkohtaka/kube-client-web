---
"kube-client-web": patch
---

Informers report a watch that fails before the API server's answer to it reached the page as an `error` at once again, also when the list of one object had already made its `connection` `open`. Such a watch counted as an open watch that was lost, so its error was held for five seconds and dropped when the next watch was confirmed open in time. With `idleTimeoutMs` below the bookmark interval, Firefox, and WebKit over HTTP/2, then failed every quiet watch again and again without a single `error`. A lost watch whose own answer had arrived is still held for five seconds as before, and the `connection` states do not change.
