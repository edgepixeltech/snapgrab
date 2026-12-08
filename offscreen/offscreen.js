'use strict';
/* Chrome offscreen document: runs stream jobs (engine/streams.js) and hands back Blob URLs. */

const blobUrls = new Set();
const controllers = new Map(); // job id -> AbortController

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.target !== 'offscreen') return false;

  if (msg.type === 'SNAPGRAB_JOB_RUN') {
    const { job } = msg;
    const ctl = new AbortController();
    controllers.set(job.id, ctl);
    const onProgress = (p) => {
      chrome.runtime.sendMessage({ type: 'SNAPGRAB_JOB_PROGRESS', jobId: job.id, ...p }).catch(() => {});
    };
    SnapGrabEngine.runJob(job, { maxHeight: job.maxHeight, audioOnly: job.audioOnly, onProgress, signal: ctl.signal })
      .then((res) => {
        const files = res.files.map((f) => {
          const url = URL.createObjectURL(new Blob(f.parts, { type: f.mime }));
          blobUrls.add(url);
          return { url, ext: f.ext, suffix: f.suffix || '' };
        });
        sendResponse({ title: res.title, author: res.author, id: res.id, files });
      })
      .catch((e) => sendResponse({ error: String(e?.message || e), cancelled: e?.name === 'Cancelled' }))
      .finally(() => controllers.delete(job.id));
    return true;
  }

  if (msg.type === 'SNAPGRAB_JOB_CANCEL') {
    controllers.get(msg.jobId)?.abort();
    sendResponse(true);
    return false;
  }

  if (msg.type === 'SNAPGRAB_JOB_REVOKE') {
    for (const u of msg.urls || []) {
      if (blobUrls.delete(u)) URL.revokeObjectURL(u);
    }
    sendResponse(true);
    return false;
  }
  return false;
});
