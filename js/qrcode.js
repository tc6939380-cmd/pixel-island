/*
 * Lightweight, zero-dependency, offline QR Code generator (Byte mode, ECC Level M, Versions 1..10)
 * Renders razor-sharp pixel-art QR codes onto any <canvas> without external CDNs!
 */
(function (global) {
  'use strict';

  // GF(256) log/exp tables for Reed-Solomon (primitive poly 0x11d)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  }
  function gfMul(a, b) {
    return a === 0 || b === 0 ? 0 : EXP[LOG[a] + LOG[b]];
  }
  function rsGenPoly(ecLen) {
    let poly = [1];
    for (let i = 0; i < ecLen; i++) {
      const next = new Array(poly.length + 1).fill(0);
      const factor = EXP[i];
      for (let j = 0; j < poly.length; j++) {
        next[j] ^= poly[j];
        next[j + 1] ^= gfMul(poly[j], factor);
      }
      poly = next;
    }
    return poly;
  }
  function rsEncode(data, ecLen) {
    const gen = rsGenPoly(ecLen);
    const out = new Uint8Array(ecLen);
    for (let i = 0; i < data.length; i++) {
      const coef = data[i] ^ out[0];
      out.copyWithin(0, 1);
      out[ecLen - 1] = 0;
      for (let j = 0; j < ecLen; j++) {
        out[j] ^= gfMul(gen[j + 1], coef);
      }
    }
    return out;
  }

  // Version specs for ECC Level L (max capacity up to ~271 bytes — plenty for any URL!)
  // [version, totalCodewords, ecPerBlock, g1Blocks, g1Data, g2Blocks, g2Data, alignCoords]
  const VERSIONS_L = [
    null,
    [1, 26, 7, 1, 19, 0, 0, []],
    [2, 44, 10, 1, 34, 0, 0, [6, 18]],
    [3, 70, 15, 1, 55, 0, 0, [6, 22]],
    [4, 100, 20, 1, 80, 0, 0, [6, 26]],
    [5, 134, 26, 1, 108, 0, 0, [6, 30]],
    [6, 172, 18, 2, 68, 0, 0, [6, 34]],
    [7, 196, 20, 2, 78, 0, 0, [6, 22, 38]],
    [8, 242, 24, 2, 97, 0, 0, [6, 24, 42]],
    [9, 292, 30, 2, 116, 0, 0, [6, 26, 46]],
    [10, 346, 18, 2, 68, 2, 69, [6, 28, 50]],
  ];

  // Format strings for ECC Level L (01) with mask 0..7 (pre-XORed with 0x5412)
  const FORMAT_L = [
    0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
  ];
  const VERSION_BITS = {
    7: 0x07c94, 8: 0x085bc, 9: 0x09a99, 10: 0x0a4d3,
  };

  function makeQrMatrix(text) {
    const bytes = new TextEncoder().encode(text);
    let spec = null;
    for (let v = 1; v < VERSIONS_L.length; v++) {
      const s = VERSIONS_L[v];
      const cap = s[3] * s[4] + s[5] * s[6];
      const overhead = v <= 9 ? 2 : 3; // 4-bit mode + 8/16-bit len
      if (bytes.length + overhead <= cap) {
        spec = s;
        break;
      }
    }
    if (!spec) throw new Error('QR URL too long');

    const [ver, totalCw, ecPerBlock, g1B, g1D, g2B, g2D, align] = spec;
    const dataCap = g1B * g1D + g2B * g2D;

    // Bit buffer
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // Byte mode
    pushBits(bytes.length, ver <= 9 ? 8 : 16);
    for (const b of bytes) pushBits(b, 8);
    // Terminator
    const capBits = dataCap * 8;
    const term = Math.min(4, capBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const padBytes = [0xec, 0x11];
    let pi = 0;
    while (bits.length < capBits) {
      pushBits(padBytes[pi++ & 1], 8);
    }

    const dataCw = new Uint8Array(dataCap);
    for (let i = 0; i < dataCap; i++) {
      let v = 0;
      for (let b = 0; b < 8; b++) v = (v << 1) | bits[i * 8 + b];
      dataCw[i] = v;
    }

    // Split into RS blocks & interleave
    const dataBlocks = [];
    const ecBlocks = [];
    let offset = 0;
    for (let i = 0; i < g1B; i++) {
      const blk = dataCw.subarray(offset, offset + g1D);
      offset += g1D;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlock));
    }
    for (let i = 0; i < g2B; i++) {
      const blk = dataCw.subarray(offset, offset + g2D);
      offset += g2D;
      dataBlocks.push(blk);
      ecBlocks.push(rsEncode(blk, ecPerBlock));
    }

    const finalBytes = [];
    const maxD = Math.max(g1D, g2D);
    for (let i = 0; i < maxD; i++) {
      for (const blk of dataBlocks) if (i < blk.length) finalBytes.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (const blk of ecBlocks) finalBytes.push(blk[i]);
    }

    const size = ver * 4 + 17;
    const mat = Array.from({ length: size }, () => new Int8Array(size));
    const func = Array.from({ length: size }, () => new Uint8Array(size));

    function setMod(r, c, dark, isFunc) {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mat[r][c] = dark ? 1 : 0;
      if (isFunc) func[r][c] = 1;
    }
    function drawFinder(r0, c0) {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const dark =
            (dr >= 0 && dr <= 6 && (dc === 0 || dc === 6)) ||
            (dc >= 0 && dc <= 6 && (dr === 0 || dr === 6)) ||
            (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4);
          setMod(r, c, dark, true);
        }
      }
    }
    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      setMod(6, i, (i & 1) === 0, true);
      setMod(i, 6, (i & 1) === 0, true);
    }

    // Alignment patterns
    for (const ar of align) {
      for (const ac of align) {
        if (func[ar][ac]) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const d = Math.max(Math.abs(dr), Math.abs(dc));
            setMod(ar + dr, ac + dc, d !== 1, true);
          }
        }
      }
    }

    // Dark module & reserve format/version areas
    setMod(size - 8, 8, true, true);
    for (let i = 0; i < 9; i++) {
      if (i !== 6) {
        func[8][i] = 1;
        func[i][8] = 1;
      }
    }
    for (let i = 0; i < 8; i++) {
      func[8][size - 1 - i] = 1;
      func[size - 1 - i][8] = 1;
    }
    if (ver >= 7) {
      const vb = VERSION_BITS[ver];
      for (let i = 0; i < 18; i++) {
        const bit = (vb >> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setMod(a, b, bit === 1, true);
        setMod(b, a, bit === 1, true);
      }
    }

    // Place data bits in zig-zag columns
    let bitIdx = 0;
    const totalBits = finalBytes.length * 8;
    let upward = true;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col = 5;
      for (let step = 0; step < size; step++) {
        const row = upward ? size - 1 - step : step;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (!func[row][c]) {
            let bit = 0;
            if (bitIdx < totalBits) {
              bit = (finalBytes[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
              bitIdx++;
            }
            mat[row][c] = bit;
          }
        }
      }
      upward = !upward;
    }

    // Pick best mask (0..7) using penalty score
    const maskFns = [
      (r, c) => (r + c) % 2 === 0,
      (r) => r % 2 === 0,
      (_, c) => c % 3 === 0,
      (r, c) => (r + c) % 3 === 0,
      (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
      (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
      (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
      (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
    ];

    let bestMask = 0;
    let bestScore = Infinity;
    for (let m = 0; m < 8; m++) {
      let score = 0;
      const fn = maskFns[m];
      for (let r = 0; r < size; r++) {
        let run = 1;
        let prev = mat[r][0] ^ (!func[r][0] && fn(r, 0) ? 1 : 0);
        for (let c = 1; c < size; c++) {
          const cur = mat[r][c] ^ (!func[r][c] && fn(r, c) ? 1 : 0);
          if (cur === prev) run++;
          else { if (run >= 5) score += 3 + (run - 5); run = 1; prev = cur; }
        }
        if (run >= 5) score += 3 + (run - 5);
      }
      if (score < bestScore) { bestScore = score; bestMask = m; }
    }

    // Apply best mask
    const fn = maskFns[bestMask];
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!func[r][c] && fn(r, c)) mat[r][c] ^= 1;
      }
    }

    // Write format info
    const fmt = FORMAT_L[bestMask];
    for (let i = 0; i < 15; i++) {
      const bit = ((fmt >> i) & 1) === 1;
      // Vertical strip
      if (i < 6) setMod(i, 8, bit, true);
      else if (i < 8) setMod(i + 1, 8, bit, true);
      else setMod(size - 15 + i, 8, bit, true);
      // Horizontal strip
      if (i < 8) setMod(8, size - 1 - i, bit, true);
      else if (i < 9) setMod(8, 15 - i, bit, true);
      else setMod(8, 14 - i, bit, true);
    }
    return mat;
  }

  function renderQrToCanvas(canvas, text, opts) {
    const o = opts || {};
    const dark = o.dark || '#07091a';
    const light = o.light || '#ffffff';
    const quiet = o.quiet != null ? o.quiet : 2;
    const mat = makeQrMatrix(text);
    const n = mat.length;
    const total = n + quiet * 2;
    const scale = Math.max(2, Math.floor((o.size || 168) / total));
    canvas.width = total * scale;
    canvas.height = total * scale;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.fillStyle = light;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = dark;
    for (let r = 0; r < n; r++) {
      for (let c = 0; c < n; c++) {
        if (mat[r][c]) {
          ctx.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
        }
      }
    }
    return canvas;
  }

  global.PixelQR = { makeQrMatrix, renderQrToCanvas };
})(window);
