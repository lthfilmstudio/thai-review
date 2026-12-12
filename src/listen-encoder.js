/* 每堂課只啟動一個 Worker 和一個 LAME encoder。分批接收 PCM，
   回覆後才收下一批，最後一批才 flush，避免在接縫插入編碼空白。 */
importScripts('./vendor/WasmMediaEncoder.min.js');

let encoder;
const parts = [];
let phase = 0;

self.onmessage = async ({ data: { pcm, final } }) => {
  try {
    if (!encoder) {
      const response = await fetch('./vendor/mp3.wasm');
      if (!response.ok) throw new Error(`MP3 encoder HTTP ${response.status}`);
      encoder = await self.WasmMediaEncoder.createEncoder('audio/mpeg', await response.arrayBuffer());
      encoder.configure({ sampleRate: 24000, channels: 1, bitrate: 64, outputSampleRate: 24000 });
    }

    // 延續原有 40 Hz / -26 dBFS 底音，避免鎖屏跟讀留白時被判為靜音。
    // 每 600 個取樣一週，延續前一批的相位，避免接縫爆音。
    for (let i = 0; i < pcm.length; i++) {
      pcm[i] += 0.05 * Math.sin(phase * Math.PI / 300);
      phase = (phase + 1) % 600;
    }

    const chunks = [];
    for (let i = 0; i < pcm.length; i += 16384) {
      // encoder 下一次呼叫會覆寫同一塊記憶體。
      chunks.push(encoder.encode([pcm.subarray(i, i + 16384)]).slice());
    }
    if (final) chunks.push(encoder.finalize().slice());
    parts.push(new Blob(chunks));
    self.postMessage(final ? { blob: new Blob(parts, { type: 'audio/mpeg' }) } : {});
  } catch (error) {
    self.postMessage({ error: error.message || '無法編碼 MP3' });
  }
};
