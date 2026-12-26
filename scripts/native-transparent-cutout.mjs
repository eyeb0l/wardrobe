import sharp from "sharp";

export const NATIVE_TRANSPARENCY_RECIPE = "native-transparent-opaque-interior-v1";

function invalidCutout(message) {
  return Object.assign(new Error(message), { code: "EINVALIDCUTOUT" });
}

// The image API has returned otherwise opaque fabric at alpha 253–254. Only
// correct pixels safely inside an already near-opaque region; leave every
// boundary, opening, sheer detail, and RGB value exactly as the model made it.
export async function normalizeGeneratedTransparency(bytes) {
  const metadata = await sharp(bytes).metadata();
  if (metadata.format !== "png" || !metadata.hasAlpha) {
    throw invalidCutout("The generated cutout has no transparent PNG background. The raw result was saved; regenerate the garment for review.");
  }
  const { data: before, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const after = Buffer.from(before);
  let transparentPixels = 0;
  let visiblePixels = 0;
  let correctedPixels = 0;
  for (let i = 3; i < before.length; i += 4) {
    if (before[i] <= 8) transparentPixels++;
    if (before[i] >= 128) visiblePixels++;
  }
  const area = width * height;
  const visited = new Uint8Array(area);
  const queue = new Int32Array(area);
  let head = 0, tail = 0;
  let borderPixels = 0;
  let transparentBorderPixels = 0;
  const checkBorder = (pixel) => {
    borderPixels++;
    if (before[pixel * 4 + 3] <= 8) {
      transparentBorderPixels++;
      if (!visited[pixel]) {
        visited[pixel] = 1;
        queue[tail++] = pixel;
      }
    }
  };
  for (let x = 0; x < width; x++) {
    checkBorder(x);
    if (height > 1) checkBorder((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    checkBorder(y * width);
    if (width > 1) checkBorder(y * width + width - 1);
  }
  while (head < tail) {
    const pixel = queue[head++];
    const x = pixel % width;
    const y = (pixel - x) / width;
    if (x > 0) { const n = pixel - 1; if (!visited[n] && before[n * 4 + 3] <= 8) { visited[n] = 1; queue[tail++] = n; } }
    if (x + 1 < width) { const n = pixel + 1; if (!visited[n] && before[n * 4 + 3] <= 8) { visited[n] = 1; queue[tail++] = n; } }
    if (y > 0) { const n = pixel - width; if (!visited[n] && before[n * 4 + 3] <= 8) { visited[n] = 1; queue[tail++] = n; } }
    if (y + 1 < height) { const n = pixel + width; if (!visited[n] && before[n * 4 + 3] <= 8) { visited[n] = 1; queue[tail++] = n; } }
  }
  const exteriorTransparentPixels = tail;
  if (transparentPixels < area * 0.01 || exteriorTransparentPixels < area * 0.01 || transparentBorderPixels < borderPixels * 0.5 || visiblePixels < area * 0.001) {
    throw invalidCutout("The generated cutout has no usable transparent background or visible garment. The raw result was saved; regenerate it for review.");
  }

  for (let y = 2; y < height - 2; y++) {
    for (let x = 2; x < width - 2; x++) {
      const alpha = (y * width + x) * 4 + 3;
      if (before[alpha] < 250 || before[alpha] === 255) continue;
      let interior = true;
      for (let dy = -2; dy <= 2 && interior; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          if (before[((y + dy) * width + x + dx) * 4 + 3] < 250) {
            interior = false;
            break;
          }
        }
      }
      if (interior) { after[alpha] = 255; correctedPixels++; }
    }
  }
  return {
    bytes: await sharp(after, { raw: { width, height, channels: 4 } }).png().toBuffer(),
    diagnostics: { width, height, transparentPixels, exteriorTransparentPixels, transparentBorderPixels, visiblePixels, correctedPixels },
  };
}
