// Bug screenshots are shared with the team inside the bug record, and a cloud
// record holds at most ~1 MB. Shrink and re-encode images in the browser so
// they fit comfortably (no separate file storage needed).

export const SCREENSHOT_MAX_SIDE = 1600;     // px, longest side
export const SCREENSHOT_MAX_CHARS = 600000;  // data-URL length (~450 KB)

// Scaled size that keeps the aspect ratio and fits within maxSide.
export function fitWithin(width, height, maxSide = SCREENSHOT_MAX_SIDE) {
  const scale = Math.min(1, maxSide / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

// Only real image data URLs may be rendered (they come from teammates too).
export function isSafeImageDataUrl(value) {
  return typeof value === 'string' && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/=]+$/.test(value);
}

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('This file could not be read as an image.')); };
    img.src = url;
  });
}

// Returns a JPEG data URL no longer than SCREENSHOT_MAX_CHARS.
export async function compressScreenshot(file) {
  const img = await loadImage(file);
  let { width, height } = fitWithin(img.naturalWidth || img.width, img.naturalHeight || img.height);
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  for (let attempt = 0; attempt < 8; attempt++) {
    canvas.width = width;
    canvas.height = height;
    ctx.fillStyle = '#ffffff'; // JPEG has no transparency
    ctx.fillRect(0, 0, width, height);
    ctx.drawImage(img, 0, 0, width, height);
    for (const quality of [0.85, 0.7, 0.55]) {
      const dataUrl = canvas.toDataURL('image/jpeg', quality);
      if (dataUrl.length <= SCREENSHOT_MAX_CHARS) return dataUrl;
    }
    width = Math.max(1, Math.round(width * 0.75));
    height = Math.max(1, Math.round(height * 0.75));
  }
  throw new Error('This image is too large to attach. Try a smaller screenshot.');
}
