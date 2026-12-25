/*
 * Pure-JS Tiny Animated Pixel GIF Encoder (GIF89a) for《像素出格》
 * Converts any large user-uploaded animated GIF on mobile into a crisp 48x48 pastel-framed
 * animated pixel GIF (~15-75 KB) that beams cleanly over public WSS MQTT!
 */
(function (global) {
  'use strict';

  function buildPalette332() {
    // 256-color fixed 6x8x5 RGB cube + grays — super fast, crisp pixel colors, zero per-frame re-quantization drift!
    const pal = new Uint8Array(256 * 3);
    let idx = 0;
    for (let r = 0; r < 6; r++) {
      for (let g = 0; g < 8; g++) {
        for (let b = 0; b < 5; b++) {
          pal[idx++] = Math.round((r * 255) / 5);
          pal[idx++] = Math.round((g * 255) / 7);
          pal[idx++] = Math.round((b * 255) / 4);
        }
      }
    }
    // 16 extra crisp grays + pastel pinks/cyans
    const extras = [
      [7, 9, 26], [255, 255, 255], [255, 158, 199], [104, 240, 223],
      [255, 230, 153], [135, 206, 255], [209, 179, 255], [245, 40, 107],
      [28, 219, 227], [255, 191, 54], [255, 152, 177], [139, 233, 217],
      [240, 245, 255], [180, 195, 235], [40, 50, 95], [16, 23, 59],
    ];
    for (const [r, g, b] of extras) {
      pal[idx++] = r; pal[idx++] = g; pal[idx++] = b;
    }
    return pal;
  }

  const PAL = buildPalette332();

  function rgbToIndex(r, g, b) {
    // Fast direct lookup into 6x8x5 cube + check pastel extras for exact border match
    const ri = Math.round((r * 5) / 255);
    const gi = Math.round((g * 7) / 255);
    const bi = Math.round((b * 4) / 255);
    let best = ri * 40 + gi * 5 + bi;
    let bestD =
      (r - PAL[best * 3]) ** 2 +
      (g - PAL[best * 3 + 1]) ** 2 +
      (b - PAL[best * 3 + 2]) ** 2;
    if (bestD < 140) return best;
    for (let i = 240; i < 256; i++) {
      const d =
        (r - PAL[i * 3]) ** 2 +
        (g - PAL[i * 3 + 1]) ** 2 +
        (b - PAL[i * 3 + 2]) ** 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    return best;
  }

  // Standard GIF LZW encoder (minCodeSize = 8)
  function lzwEncode(indices, minCodeSize) {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = eoiCode + 1;

    const out = [];
    let bitBuf = 0;
    let bitCount = 0;
    const emit = (code) => {
      bitBuf |= code << bitCount;
      bitCount += codeSize;
      while (bitCount >= 8) {
        out.push(bitBuf & 0xff);
        bitBuf >>= 8;
        bitCount -= 8;
      }
    };

    let dict = new Map();
    emit(clearCode);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      const found = dict.get(key);
      if (found !== undefined) {
        prefix = found;
      } else {
        emit(prefix);
        if (nextCode < 4096) {
          dict.set(key, nextCode++);
          if (nextCode > (1 << codeSize) && codeSize < 12) codeSize++;
        } else {
          emit(clearCode);
          dict = new Map();
          codeSize = minCodeSize + 1;
          nextCode = eoiCode + 1;
        }
        prefix = k;
      }
    }
    emit(prefix);
    emit(eoiCode);
    if (bitCount > 0) out.push(bitBuf & 0xff);
    return out;
  }

  function encodeAnimatedGif(width, height, frames) {
    // frames: [{ rgba: Uint8ClampedArray, delayCs: number }]
    const bytes = [];
    const push = (...vals) => { for (const v of vals) bytes.push(v & 0xff); };
    const pushStr = (s) => { for (let i = 0; i < s.length; i++) bytes.push(s.charCodeAt(i)); };
    const pushU16 = (v) => { bytes.push(v & 0xff, (v >> 8) & 0xff); };

    // Header
    pushStr('GIF89a');
    // Logical Screen Descriptor
    pushU16(width);
    pushU16(height);
    push(0xf7, 0x00, 0x00); // Global color table, 8-bit, 256 colors
    // Global Color Table (768 bytes)
    for (let i = 0; i < PAL.length; i++) bytes.push(PAL[i]);

    // Netscape 2.0 infinite loop application extension
    push(0x21, 0xff, 0x0b);
    pushStr('NETSCAPE2.0');
    push(0x03, 0x01, 0x00, 0x00, 0x00);

    for (const f of frames) {
      const delay = Math.max(4, Math.min(200, Math.round(f.delayCs || 10)));
      // Graphic Control Extension
      push(0x21, 0xf9, 0x04, 0x04);
      pushU16(delay);
      push(0x00, 0x00);

      // Image Descriptor
      push(0x2c);
      pushU16(0); pushU16(0);
      pushU16(width); pushU16(height);
      push(0x00);

      // Map RGBA -> palette indices
      const px = new Uint8Array(width * height);
      const d = f.rgba;
      for (let i = 0, p = 0; p < px.length; i += 4, p++) {
        px[p] = rgbToIndex(d[i], d[i + 1], d[i + 2]);
      }

      // LZW Data
      const minCodeSize = 8;
      push(minCodeSize);
      const lzw = lzwEncode(px, minCodeSize);
      let pos = 0;
      while (pos < lzw.length) {
        const chunkLen = Math.min(255, lzw.length - pos);
        push(chunkLen);
        for (let j = 0; j < chunkLen; j++) bytes.push(lzw[pos++]);
      }
      push(0x00); // Block terminator
    }

    push(0x3b); // Trailer
    return new Uint8Array(bytes);
  }

  function bytesToBase64Gif(u8) {
    let bin = '';
    const step = 8192;
    for (let i = 0; i < u8.length; i += step) {
      bin += String.fromCharCode.apply(null, u8.subarray(i, i + step));
    }
    return 'data:image/gif;base64,' + btoa(bin);
  }

  // Re-pixelates an uploaded GIF File into a crisp 48x48 animated pixel GIF with pastel frame!
  async function pixelateGifFile(file, borderHex, size, maxFrames) {
    size = size || 48;
    maxFrames = maxFrames || 16;
    if (typeof ImageDecoder === 'undefined') {
      return null; // Caller falls back to raw small GIF or static pixelated frame
    }
    const buf = await file.arrayBuffer();
    const decoder = new ImageDecoder({ data: buf, type: 'image/gif' });
    await decoder.tracks.ready;
    const track = decoder.tracks.selectedTrack;
    const count = Math.min(track ? track.frameCount : 1, 60);
    if (count <= 1) {
      decoder.close();
      return null;
    }

    const stride = Math.max(1, Math.ceil(count / maxFrames));
    const c = document.createElement('canvas');
    c.width = size;
    c.height = size;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = false;

    const frames = [];
    for (let i = 0; i < count; i += stride) {
      const res = await decoder.decode({ frameIndex: i });
      const img = res.image;
      const durUs = img.duration || 100000;
      const delayCs = Math.max(5, Math.round((durUs * stride) / 10000));

      ctx.fillStyle = borderHex || '#ff9ec7';
      ctx.fillRect(0, 0, size, size);
      // Center-crop square
      const iw = img.displayWidth || img.codedWidth;
      const ih = img.displayHeight || img.codedHeight;
      const side = Math.min(iw, ih);
      const sx = (iw - side) / 2;
      const sy = (ih - side) / 2;
      ctx.imageSmoothingEnabled = false;
      ctx.drawImage(img, sx, sy, side, side, 3, 3, size - 6, size - 6);
      ctx.strokeStyle = '#07091a';
      ctx.lineWidth = 2;
      ctx.strokeRect(0, 0, size, size);
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 2;
      ctx.strokeRect(2, 2, size - 4, size - 4);
      img.close();

      const imgData = ctx.getImageData(0, 0, size, size);
      frames.push({ rgba: imgData.data, delayCs });
    }
    decoder.close();

    const gifU8 = encodeAnimatedGif(size, size, frames);
    return {
      dataUrl: bytesToBase64Gif(gifU8),
      bytes: gifU8.length,
      frameCount: frames.length,
    };
  }

  global.PixelGif = { encodeAnimatedGif, bytesToBase64Gif, pixelateGifFile };
})(window);
