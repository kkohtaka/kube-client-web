---
"kube-client-web": minor
---

Informers and shared informers tell the state of their watch connection: `informer.connection` is `stopped`, `connecting` or `reconnecting` (each with the `error` that ended the last attempt) or `open`, and the new `connection` event reports each change. Use it, not the `error` event, for a status display such as "Live" or "Reconnecting": a lost watch is still reported as an `error`, but only `connection` says when the informer is back. `watchWithReconnect` has a new option `onOpen`, called each time the server has answered a new connection. Nothing else changes.
