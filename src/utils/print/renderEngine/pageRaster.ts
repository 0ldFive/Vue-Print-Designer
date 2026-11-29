/**
 * PDF 页面图像的编码层。
 *
 * 把一页 canvas 编码为 PDF 可直接嵌入的图像对象，支持三种形式：
 * - jpeg          有损压缩，体积最小，适合照片（现状行为）
 * - flate-bilevel 1 bit/像素的无损黑白位图，纯色标签与条码场景下最锐利
 * - flate-rgb     8 bit/像素的无损 RGB 位图，用于"接近黑白但并不纯粹"的页面兜底
 *
 * PDF 的 FlateDecode 要求 zlib（RFC1950）数据，浏览器 CompressionStream("deflate")
 * 的输出正是该格式，因此全程零第三方依赖。
 */

/** PDF 图像编码策略：jpeg 沿用现状，auto 自动择优，lossless 强制无损。 */
export type PdfImageEncoding = "jpeg" | "auto" | "lossless";

export type PdfPageImageKind = "jpeg" | "flate-bilevel" | "flate-rgb";

/** 已编码的页面图像，交给 pdfBuilder 组装成 XObject。 */
export interface PdfPageImage {
  kind: PdfPageImageKind;
  /** 编码后的字节：jpeg 为原始 JPEG，flate-* 为 zlib 压缩流 */
  data: Uint8Array;
  pixelWidth: number;
  pixelHeight: number;
}

/** 二值判定的采样总量上限，控制在 4 万点以稳定耗时。 */
const SAMPLE_BUDGET = 40_000;
/** 彩色像素占比上限，超过即认定页面含彩色内容。 */
const COLOR_RATIO_LIMIT = 0.002;
/** 中间灰占比上限，超过即认定页面含照片/渐变等内容。 */
const GRAY_RATIO_LIMIT = 0.12;
/** 通道差超过该值即视为彩色。 */
const COLOR_CHANNEL_DELTA = 8;
/** 非纯黑也非纯白的灰度区间。 */
const GRAY_LOW = 32;
const GRAY_HIGH = 224;

export interface BilevelDetection {
  bilevel: boolean;
  colorRatio: number;
  grayRatio: number;
}

const luminance = (r: number, g: number, b: number) =>
  (r * 299 + g * 587 + b * 114) / 1000;

const readPixels = (canvas: HTMLCanvasElement): ImageData | null => {
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;
  return ctx.getImageData(0, 0, canvas.width, canvas.height);
};

/**
 * 采样判断页面是否"接近黑白"。
 * 只在 1/step 的像素上取样，最多约 4 万点，与 canvas 尺寸无关。
 */
export const detectBilevelPage = (
  canvas: HTMLCanvasElement,
): BilevelDetection => {
  const image = readPixels(canvas);
  if (!image) return { bilevel: false, colorRatio: 1, grayRatio: 1 };

  const { data } = image;
  const pixelCount = canvas.width * canvas.height;
  if (pixelCount <= 0) return { bilevel: false, colorRatio: 1, grayRatio: 1 };

  const step = Math.max(1, Math.floor(Math.sqrt(pixelCount / SAMPLE_BUDGET)));
  let samples = 0;
  let colorHits = 0;
  let grayHits = 0;

  for (let p = 0; p < pixelCount; p += step) {
    const i = p * 4;
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    samples++;
    const delta = Math.max(
      Math.abs(r - g),
      Math.abs(g - b),
      Math.abs(r - b),
    );
    if (delta > COLOR_CHANNEL_DELTA) {
      colorHits++;
      continue;
    }
    const lum = luminance(r, g, b);
    if (lum > GRAY_LOW && lum < GRAY_HIGH) grayHits++;
  }

  const colorRatio = samples > 0 ? colorHits / samples : 1;
  const grayRatio = samples > 0 ? grayHits / samples : 1;
  return {
    bilevel: colorRatio <= COLOR_RATIO_LIMIT && grayRatio <= GRAY_RATIO_LIMIT,
    colorRatio,
    grayRatio,
  };
};

/**
 * 打包为 1 bit/像素的 DeviceGray 位图。
 * 约定 1 = 白、0 = 黑；每行按 ceil(width/8) 字节对齐（PDF 硬性要求），MSB 优先。
 */
export const packBilevelBytes = (canvas: HTMLCanvasElement): Uint8Array => {
  const { width, height } = canvas;
  const rowBytes = Math.ceil(width / 8);
  const out = new Uint8Array(rowBytes * height);
  const image = readPixels(canvas);
  if (!image) return out;

  const { data } = image;
  for (let y = 0; y < height; y++) {
    const rowStart = y * rowBytes;
    const srcRow = y * width * 4;
    for (let x = 0; x < width; x++) {
      const i = srcRow + x * 4;
      const lum = luminance(data[i], data[i + 1], data[i + 2]);
      if (lum >= 128) {
        out[rowStart + (x >> 3)] |= 0x80 >> (x & 7);
      }
    }
  }
  return out;
};

/** 打包为 8 bit/像素的 DeviceRGB 位图（丢弃 alpha）。 */
export const packRgbBytes = (canvas: HTMLCanvasElement): Uint8Array => {
  const { width, height } = canvas;
  const pixelCount = width * height;
  const out = new Uint8Array(pixelCount * 3);
  const image = readPixels(canvas);
  if (!image) return out;

  const { data } = image;
  for (let p = 0, o = 0; p < pixelCount; p++, o += 3) {
    const i = p * 4;
    out[o] = data[i];
    out[o + 1] = data[i + 1];
    out[o + 2] = data[i + 2];
  }
  return out;
};

/** 用浏览器原生 CompressionStream 生成 zlib 流；环境不支持时抛出，由调用方回退。 */
export const flateCompress = async (bytes: Uint8Array): Promise<Uint8Array> => {
  const scope = typeof window !== "undefined" ? window : globalThis;
  const CompressionCtor = (scope as any).CompressionStream;
  if (typeof CompressionCtor !== "function") {
    throw new Error("CompressionStream is not supported");
  }
  const stream = new Blob([bytes as unknown as BlobPart])
    .stream()
    .pipeThrough(new CompressionCtor("deflate"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
};

/** 把 DataURL 的 base64 主体解码为字节。 */
export const dataUrlToBytes = (dataUrl: string): Uint8Array => {
  const base64 = dataUrl.slice(dataUrl.indexOf(",") + 1);
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
};

/** 编码为不损二值位图。 */
export const encodeBilevelRaster = async (
  canvas: HTMLCanvasElement,
): Promise<PdfPageImage> => {
  const packed = packBilevelBytes(canvas);
  return {
    kind: "flate-bilevel",
    data: await flateCompress(packed),
    pixelWidth: canvas.width,
    pixelHeight: canvas.height,
  };
};

/** 编码为无损 RGB 位图。 */
export const encodeLosslessRaster = async (
  canvas: HTMLCanvasElement,
): Promise<PdfPageImage> => {
  const packed = packRgbBytes(canvas);
  return {
    kind: "flate-rgb",
    data: await flateCompress(packed),
    pixelWidth: canvas.width,
    pixelHeight: canvas.height,
  };
};

/** 编码为有损 JPEG（沿用 canvas.toDataURL，与旧链路完全一致）。 */
export const encodeJpegRaster = (
  canvas: HTMLCanvasElement,
  quality: number,
): PdfPageImage => {
  const dataUrl = canvas.toDataURL("image/jpeg", quality);
  return {
    kind: "jpeg",
    data: dataUrlToBytes(dataUrl),
    pixelWidth: canvas.width,
    pixelHeight: canvas.height,
  };
};
