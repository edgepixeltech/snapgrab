'use strict';
/* Firefox only: loaded in a frame inside SnapGrab's background page while downloads are queued.
 * Its heartbeat messages count as activity, so Firefox doesn't stop the background page (and the
 * queue) when the tab that started the downloads is closed. The background removes the frame
 * when the queue is done. */
const api = globalThis.browser ?? globalThis.chrome;
const beat = () => api.runtime.sendMessage({ type: 'SNAPGRAB_HEARTBEAT' }).catch(() => {});
beat();
setInterval(beat, 15000);
