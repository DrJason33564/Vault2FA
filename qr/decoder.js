// SPDX-License-Identifier: MIT
'use strict';

(() => {
  if(window.Vault2FAQrDecoder) return;
  async function imageDataFromFile(file){
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    if(window.createImageBitmap){
      let bitmap;
      try {
        bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch (_) {
        bitmap = await createImageBitmap(file);
      }
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      try {
        ctx.drawImage(bitmap, 0, 0);
        return ctx.getImageData(0, 0, canvas.width, canvas.height);
      } finally {
        if(bitmap.close) bitmap.close();
      }
    }

    const url = URL.createObjectURL(file);
    try {
      const img = await new Promise((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error('Image load failed.'));
        el.src = url;
      });
      canvas.width = img.naturalWidth || img.width;
      canvas.height = img.naturalHeight || img.height;
      ctx.drawImage(img, 0, 0);
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    } finally {
      URL.revokeObjectURL(url);
    }
  }

  function* buildDecodeCandidates(imageData){
    const maxDimension = Math.max(imageData.width, imageData.height);
    const isLargeImage = maxDimension > 2000;
    // 对高像素相机图片先扫描较小候选图，避免在原图正反色解码上浪费时间。
    const targetMaxDimensions = isLargeImage ? [1200, 1600, 900, 700, 500, 'full'] : ['full', 1600, 1200, 900, 700, 500];
    const seenSizes = new Set();

    // Allocate scaled pixels only when that candidate is actually attempted.
    for(const targetMaxDimension of targetMaxDimensions){
      const ratio = targetMaxDimension === 'full' ? 1 : Math.min(1, targetMaxDimension / maxDimension);
      const width = Math.max(1, Math.round(imageData.width * ratio));
      const height = Math.max(1, Math.round(imageData.height * ratio));
      const sizeKey = `${width}x${height}`;
      if(seenSizes.has(sizeKey)) continue;
      seenSizes.add(sizeKey);
      yield { name: ratio === 1 ? 'full' : `scaled-${width}x${height}`, width, height,
        data: resizeImageData(imageData, width, height) };
    }
  }

  function resizeImageData(imageData, width, height){
    if(width === imageData.width && height === imageData.height) return imageData.data;
    const src = imageData.data;
    const dst = new Uint8ClampedArray(width * height * 4);
    const xRatio = imageData.width / width;
    const yRatio = imageData.height / height;
    for(let y = 0; y < height; y++){
      const sy = Math.min(imageData.height - 1, Math.floor(y * yRatio));
      for(let x = 0; x < width; x++){
        const sx = Math.min(imageData.width - 1, Math.floor(x * xRatio));
        const sIdx = (sy * imageData.width + sx) * 4;
        const dIdx = (y * width + x) * 4;
        dst[dIdx] = src[sIdx];
        dst[dIdx + 1] = src[sIdx + 1];
        dst[dIdx + 2] = src[sIdx + 2];
        dst[dIdx + 3] = src[sIdx + 3];
      }
    }
    return dst;
  }


  function toJsQrInversionAttempt(inversionAttempt){
    // jsQR 1.4.0 does not build the inverted matrix for `onlyInvert`,
    // which can make its locator receive an undefined matrix. `invertFirst`
    // starts with the same inverted scan while keeping the vendored library intact.
    return inversionAttempt === 'onlyInvert' ? 'invertFirst' : inversionAttempt;
  }

  async function decodeQrText(file, options = {}){
    const qrt = options.translate || (key => key);
    const debugInfo = options.debug || (async () => {});
    if(typeof window.jsQR !== 'function') throw new Error(qrt('qrLibFail'));
    const imageData = await imageDataFromFile(file);
    if(options.debug) await debugInfo('QR image payload prepared for decoder', {
      width: imageData.width,
      height: imageData.height,
      pixelBytes: imageData.data ? imageData.data.length : 0,
      pixelSha256: await sha256Hex(imageData.data),
    });
    const candidates = buildDecodeCandidates(imageData);
    const inversionAttempts = ['dontInvert', 'onlyInvert'];
    for(const candidate of candidates){
      for(const inversionAttempt of inversionAttempts){
        const startedAt = Date.now();
        const jsQrInversionAttempt = toJsQrInversionAttempt(inversionAttempt);
        const result = window.jsQR(candidate.data, candidate.width, candidate.height, { inversionAttempts: jsQrInversionAttempt });
        await debugInfo('QR decode attempt', {
          candidate: candidate.name,
          inversionAttempt,
          jsQrInversionAttempt,
          width: candidate.width,
          height: candidate.height,
          elapsedMs: Date.now() - startedAt,
          hasValue: !!(result && result.data),
        });
        if(result && result.data) return result.data;
      }
    }
    return '';
  }

  async function sha256Hex(bytes){
    try {
      if(!bytes || !bytes.buffer) return '';
      const hash = await crypto.subtle.digest('SHA-256', bytes.buffer);
      return Array.from(new Uint8Array(hash)).map((b) => b.toString(16).padStart(2, '0')).join('');
    } catch (_) {
      return '';
    }
  }

  window.Vault2FAQrDecoder = { decodeQrText };
})();
