import {installInput} from './ppsspp-input.mjs';
import {createAudio} from './ppsspp-audio.mjs';
import {contentAbi, contractSha256, validateContent, verifiedAsset} from './ppsspp-content.mjs';
export {contentAbi, contractSha256};

export const abi = 'ppsspp-host-v4';
export async function createPPSSPPHost({target, source, restore, onFailure, signal, content, assets, projectEntryPath}) {
  signal?.throwIfAborted();
  validateContent(source, content);
  const win = target.ownerDocument.defaultView;
  const canvas = target.ownerDocument.createElement('canvas'); canvas.width = 480; canvas.height = 272; canvas.id = 'canvas'; canvas.tabIndex = 0;
  target.append(canvas);
  let worker, audio;
  try {
    worker = new win.Worker(verifiedAsset(assets, 'ppsspp.worker.mjs'), {type: 'module'});
    audio = createAudio(win);
  } catch (error) {worker?.terminate(); canvas.remove(); throw error;}
  const pending = new Map();
  let sequence = 0, stopped = false, frames = 0, contentReady = false, stopPromise, ioActive = false;
  let saveStatus = {available: false, blocker: 'NOT_READY'};
  const clearTimer = item => {if (item.timer !== null) {win.clearTimeout(item.timer); item.timer = null;}};
  const armTimer = (id, item) => {
    clearTimer(item);
    if (item.deferOnIo && ioActive) return;
    item.timer = win.setTimeout(() => {pending.delete(id); item.reject(new Error('PPSSPP_OPERATION_TIMEOUT'));}, item.timeout);
  };
  const rejectAll = error => {for (const item of pending.values()) {clearTimer(item); item.reject(error);} pending.clear();};
  const fatal = error => {rejectAll(error); if (!stopped) {onFailure(error); void stop();}};
  worker.onerror = () => fatal(new Error('PPSSPP_WORKER_FAILED'));
  worker.onmessage = ({data}) => {
    if (data.kind === 'content-client-ready') {
      if (data.abi !== contentAbi || data.contractSha256 !== contractSha256) {fatal(Error('CONTENT_IO_ABI_MISMATCH')); return;}
      contentReady = true; return;
    }
    if (data.kind === 'audio') {audio.push(data.samples); return;}
    if (data.kind === 'frames') {frames = data.value; return;}
    if (data.kind === 'save-status') {saveStatus = data.value; return;}
    if (data.kind === 'diagnostic') {console.warn('PPSSPP:', data.message); return;}
    if (data.kind === 'io-activity') {
      ioActive = Boolean(data.active);
      for (const [id, item] of pending) {if (item.deferOnIo) armTimer(id, item);}
      return;
    }
    if (data.id === 0 && data.error) {fatal(new Error(data.error)); return;}
    const item = pending.get(data.id);
    if (!item) return;
    pending.delete(data.id); clearTimer(item);
    data.error ? item.reject(new Error(data.error)) : item.resolve(data.value);
  };
  function call(type, value, transfers = []) {
    if (stopped) return Promise.reject(new Error('PPSSPP_RUNTIME_EXITED'));
    const id = ++sequence, timeout = type === 'start' ? 90000 : type === 'stop' ? (ioActive ? 500 : 1500) : 15000, deferOnIo = type !== 'stop';
    return new Promise((resolve, reject) => {
      const item = {resolve, reject, timer: null, timeout, deferOnIo};
      pending.set(id, item);
      armTimer(id, item);
      worker.postMessage({id, type, value}, transfers);
    });
  }
  let input;
  function stop() {return stopPromise ??= Promise.resolve().then(stopNative);}
  async function stopNative() {
    if (stopped) return;
    input?.stop(); signal?.removeEventListener('abort', abort);
    const stopping = call('stop'); stopped = true;
    try {await stopping;} catch {} finally {worker.terminate(); rejectAll(new Error('PPSSPP_RUNTIME_EXITED')); canvas.remove(); await audio.stop();}
  }
  const abort = () => {void stop();};
  try {
    signal?.throwIfAborted(); signal?.addEventListener('abort', abort, {once: true});
    const surface = canvas.transferControlToOffscreen();
    await call('start', {canvas: surface, source, content, restore, assets, projectEntryPath}, [surface, content.port]);
    if (!contentReady) throw Error('CONTENT_IO_ABI_MISMATCH');
    signal?.throwIfAborted();
    input = installInput(win, value => {if (!stopped) worker.postMessage({id: -1, type: 'input', value});});
    canvas.focus();
  } catch (error) {await stop(); throw error;}
  return {
    canvas, frameCount: () => frames, stop,
    checkpoint: () => call('checkpoint'), screenshot: () => call('screenshot'),
    getCheckpointAvailability: () => stopped ? {available: false, blocker: 'NOT_READY'} : {...saveStatus},
    acknowledgeCheckpoint: bytes => call('acknowledge', bytes),
    async pause() {input.pause(true); await call('pause'); await audio.pause(true);},
    async resume() {await audio.pause(false); await call('resume'); input.pause(false);},
    setVolume: value => audio.volume(value),
  };
}
globalThis.__RETROM_PPSSPP_V1__ = {abi, contentAbi, contractSha256, createPPSSPPHost};
