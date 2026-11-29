import { usePrintSettings } from "@/composables/usePrintSettings";
import { deduplicateInlineStyles } from "../dom";
import { buildForeignObjectSvg } from "@/svg/templates";
import {
  detectBilevelPage,
  encodeBilevelRaster,
  encodeJpegRaster,
  encodeLosslessRaster,
  type PdfImageEncoding,
  type PdfPageImage,
} from "./pageRaster";

export interface DomToImageOptions {
  /** 画布背景色，用于 Canvas fillStyle 兜底 */
  canvasBackground: string;
  /** 是否输出渲染调试日志 */
  showRenderDebugLogs?: boolean;
  /** 每页渲染完成回调，用于上报进度 */
  onPageRendered?: (current: number, total: number) => void;
}

export interface DomToRasterOptions extends DomToImageOptions {
  /** PDF 图像编码策略 */
  imageEncoding: PdfImageEncoding;
  /** JPEG 编码质量，缺省按 printQuality 推导 */
  jpegQuality?: number;
}

/** 二值渲染的目标分辨率：300 dpi 是激光/热敏打印的清晰度门槛。 */
const BILEVEL_TARGET_DPI = 300;
/** 浏览器 CSS 像素基准密度。 */
const CSS_DPI = 96;
/** 浏览器 canvas 单边上限。 */
const MAX_CANVAS_SIDE = 16384;
/** canvas 面积上限，兼顾 Safari 与低内存设备。 */
const MAX_CANVAS_AREA = 40_000_000;

/**
 * 将已分好页的 DOM 容器渲染为 JPEG DataURL 数组。
 *
 * 实现路径：DOM 预处理（外部资源内联、canvas→img、inline style 去重）
 * → 序列化为 SVG foreignObject data URI
 * → 绘入 Canvas → toDataURL("image/jpeg")
 * → 按 batchSize 并发执行，减少主线程卡顿。
 */
// 判断（内联）transform 字符串是否包含旋转（rotate()/matrix/matrix3d 非对角分量）。
const transformHasRotation = (transform?: string | null) => {
  if (!transform || transform === "none") return false;
  if (/\brotate/i.test(transform)) return true;
  const matrix = transform.match(/matrix\(([^)]+)\)/);
  if (matrix) {
    const p = matrix[1].split(",").map((v) => Number.parseFloat(v));
    if (p.length >= 4) return Math.abs(p[1]) > 1e-4 || Math.abs(p[2]) > 1e-4;
  }
  const matrix3d = transform.match(/matrix3d\(([^)]+)\)/);
  if (matrix3d) {
    const p = matrix3d[1].split(",").map((v) => Number.parseFloat(v));
    if (p.length >= 6) return Math.abs(p[1]) > 1e-4 || Math.abs(p[4]) > 1e-4;
  }
  return false;
};

// 处于旋转上下文中的表格，其外层 overflow:hidden 容器会在 foreignObject→canvas
// 光栅化时把表格右/下外边框裁掉。导出态行列尺寸已固化、内容不会真正溢出，
// 故解除 table 到 page 之间祖先的 overflow 裁剪。仅对旋转表格生效，未旋转零回归。
const unclipRotatedTableAncestors = (page: HTMLElement) => {
  for (const table of Array.from(page.querySelectorAll<HTMLElement>("table"))) {
    const ancestors: HTMLElement[] = [];
    let rotated = false;
    let node: HTMLElement | null = table;
    while (node && node !== page) {
      if (transformHasRotation(node.style.transform)) rotated = true;
      ancestors.push(node);
      node = node.parentElement;
    }
    if (!rotated) continue;
    for (const el of ancestors) {
      el.style.setProperty("overflow", "visible");
    }
  }
};

/** 每次渲染都新建 ref + watcher 会造成泄漏，模块级复用一份设置状态即可。 */
let printSettingsCache: ReturnType<typeof usePrintSettings> | null = null;
const getPrintSettings = () => {
  if (!printSettingsCache) printSettingsCache = usePrintSettings();
  return printSettingsCache;
};

/** 按 printQuality 推导栅格倍率与 JPEG 质量。 */
const resolveQualityProfile = () => {
  const printSettings = getPrintSettings();
  const printQualityStr = printSettings?.printQuality?.value ?? "normal";

  if (printQualityStr === "fast") return { scale: 0.5, jpegQuality: 0.6 };
  if (printQualityStr === "high") return { scale: 1.5, jpegQuality: 0.9 };
  if (printQualityStr === "ultra") return { scale: 2, jpegQuality: 1.0 };
  return { scale: 1, jpegQuality: 0.8 };
};

/**
 * 计算二值渲染倍率：不低于 300 dpi，同时受 canvas 单边与面积上限约束。
 * 目标倍率算出来比现状还低时保持现状倍率，避免比 JPEG 路径更模糊。
 */
export const resolveBilevelScale = (
  baseScale: number,
  width: number,
  height: number,
): number => {
  if (width <= 0 || height <= 0) return baseScale;
  const desired = Math.max(baseScale, BILEVEL_TARGET_DPI / CSS_DPI);
  const sideCap = Math.min(
    MAX_CANVAS_SIDE / width,
    MAX_CANVAS_SIDE / height,
  );
  const areaCap = Math.sqrt(MAX_CANVAS_AREA / (width * height));
  const cap = Math.min(sideCap, areaCap);
  if (!Number.isFinite(cap) || cap <= 0) return baseScale;
  return Math.max(1, Math.min(Math.max(baseScale, desired), cap));
};

/**
 * 单页预处理：清掉 link/style、canvas 转图片、内联外部图片、样式去重，
 * 返回可直接包进 foreignObject 的 HTML 字符串。
 * 同一页需要多次光栅化（如先探测再按高分辨率重绘）时只做一次预处理。
 */
const preparePageHtml = async (
  page: HTMLElement,
  externalImageCache: Map<string, Promise<string>>,
): Promise<string> => {
  // 旋转表格光栅化前解除外层 overflow 裁剪，避免右/下外边框被 foreignObject 裁掉。
  unclipRotatedTableAncestors(page);

  // 0+1. 单次遍历完成两件事：移除 link/style + 将 <canvas> 转为 base64 img。
  // 两次独立的 querySelectorAll 合并为一次，减少 DOM 树遍历。
  for (const el of Array.from(
    page.querySelectorAll("link, style, canvas"),
  )) {
    if (el.tagName === "CANVAS") {
      const c = el as HTMLCanvasElement;
      const img = document.createElement("img");
      img.src = c.toDataURL("image/png");
      img.style.cssText = c.style.cssText;
      img.className = c.className;
      c.replaceWith(img);
    } else {
      el.remove();
    }
  }

  // 2a. 移除外部 background-image，防止 Canvas Tainted。
  // 用属性子串选择器仅取含 url() 的元素，避免把整棵树（大表格 2000+ 个 <td>）
  // 全部拉入 JS 数组——绝大多数元素没有 background-image，按需取可节省 ~10ms。
  for (const el of page.querySelectorAll<HTMLElement>("[style*='url(']")) {
    const bg = el.style.backgroundImage;
    if (bg && bg.includes("url(") && !bg.includes("data:")) {
      el.style.backgroundImage = "none";
    }
  }

  // 2b. 并行内联外部 <img>，避免 Canvas Tainted。
  // 直接用 "img" 选择器替代先 querySelectorAll("*") 再 JS 过滤的做法。
  const externalImgs = Array.from(
    page.querySelectorAll<HTMLImageElement>("img"),
  ).filter((img) => img.src && !img.src.startsWith("data:"));

  if (externalImgs.length > 0) {
    await Promise.all(
      externalImgs.map(async (img) => {
        const src = img.src;
        try {
          if (!externalImageCache.has(src)) {
            // 存入 Promise 占位，同批次其他页直接 await 这个共享 Promise
            const fetchPromise = (async () => {
              const res = await fetch(src);
              const blob = await res.blob();
              return new Promise<string>((resolve) => {
                const reader = new FileReader();
                reader.onloadend = () => resolve(reader.result as string);
                reader.readAsDataURL(blob);
              });
            })();
            externalImageCache.set(src, fetchPromise);
          }
          img.src = await externalImageCache.get(src)!;
        } catch (e) {
          console.warn("[Render Debug] Inline image failed", src, e);
          // 失败必须替换为空白 base64，否则 SVG 使用跨域 HTTP url 绘制进 Canvas 必报 Tainted SecurityError
          img.src =
            "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
        }
      }),
    );
  }

  // 3. 将重复的 inline style 提取为 <style> 块，减少序列化字符串体积。
  // DOM 已离线，此处 2000+ 元素的 className/removeAttribute 变更无任何重排开销。
  deduplicateInlineStyles(page);

  page.setAttribute("xmlns", "http://www.w3.org/1999/xhtml");

  // 清洗不可见控制字符，防止 XML 解析异常导致图片黑屏。
  // 先用 .test() 快速判断，无控制字符时跳过全字符串扫描。
  let htmlStr = new XMLSerializer().serializeToString(page);
  if (/[\x00-\x08\x0B\x0C\x0E-\x1F]/.test(htmlStr)) {
    htmlStr = htmlStr.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, "");
  }
  return htmlStr;
};

/** 把页面 HTML 包进 foreignObject 并生成 data URI（同一页可按不同倍率重复生成）。 */
const buildPageDataUrl = (
  html: string,
  width: number,
  height: number,
  scale: number,
  backgroundColor: string,
): string => {
  const svgString = buildForeignObjectSvg({
    width,
    height,
    scale,
    html,
    backgroundColor,
  });
  // Chrome 对 Blob URL 中含 <foreignObject> 的 SVG 加载到 Canvas 后强制标记 Tainted，
  // 必须使用 data URI。encodeURIComponent 对 SVG 内容（主要是 ASCII：CSS 属性名、数值、
  // 标签名等）的处理速度极快——ASCII 字符直接原样输出，只有中文内容字段才需要编码。
  // 实测比 TextEncoder+btoa 快约 70ms（后者对所有字符都需完整 UTF-8 + base64 编码）。
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svgString);
};

/**
 * 加载 data URI 并绘制到 canvas。
 * @param willReadFrequently 后续要 getImageData 读回像素时置 true，让 canvas 走 CPU 后端
 */
const rasterizePage = (
  url: string,
  width: number,
  height: number,
  scale: number,
  backgroundColor: string,
  willReadFrequently = false,
): Promise<HTMLCanvasElement> =>
  new Promise<HTMLCanvasElement>((resolve, reject) => {
    const img = new Image();
    img.onload = async () => {
      // 切分微任务/宏任务：防止并发 batch 引发多个 toDataURL 在同一事件循环触发导致连续卡顿
      await new Promise((r) => setTimeout(r, 0));

      const canvas = document.createElement("canvas");
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext("2d", { willReadFrequently });
      if (ctx) {
        (ctx as any).mozImageSmoothingEnabled = true;
        (ctx as any).webkitImageSmoothingEnabled = true;
        (ctx as any).msImageSmoothingEnabled = true;
        ctx.imageSmoothingEnabled = true;

        ctx.fillStyle = backgroundColor;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(img, 0, 0);
      }
      resolve(canvas);
    };
    img.onerror = (e) => {
      console.error("[Render Debug] SVG render failed:", e);
      reject(new Error("SVG to Image conversion failed."));
    };
    img.src = url;
  });

/** 按 batchSize 并发处理页面，单页 worker 返回什么就收集什么。 */
const mapPagesInBatches = async <T>(
  pages: HTMLElement[],
  worker: (page: HTMLElement, index: number) => Promise<T>,
  onPageRendered?: (current: number, total: number) => void,
  showRenderDebugLogs?: boolean,
  startTime = performance.now(),
): Promise<T[]> => {
  const batchSize = 3;
  const results: T[] = [];

  for (let i = 0; i < pages.length; i += batchSize) {
    // 主动出让主线程给上一批次可能的剩余副作用或 UI 渲染
    await new Promise((resolve) => setTimeout(resolve, 0));

    const batchStart = performance.now();
    const batch = pages.slice(i, i + batchSize);
    const batchResults = await Promise.all(
      batch.map((page, offset) => worker(page, i + offset)),
    );
    results.push(...batchResults);
    if (onPageRendered) {
      onPageRendered(Math.min(i + batchSize, pages.length), pages.length);
    }
    if (showRenderDebugLogs) {
      console.log(
        `[Render Debug] page batch ${Math.floor(i / batchSize) + 1} took ${(performance.now() - batchStart).toFixed(2)}ms`,
      );
    }
  }

  if (showRenderDebugLogs) {
    console.log(
      `[Render Debug] page rendering finished in ${(performance.now() - startTime).toFixed(2)}ms`,
    );
  }
  return results;
};

export const generatePageImages = async (
  container: HTMLElement,
  width: number,
  height: number,
  options: DomToImageOptions,
): Promise<string[]> => {
  const { canvasBackground, showRenderDebugLogs = false, onPageRendered } = options;

  const startTime = performance.now();
  if (showRenderDebugLogs) {
    console.log(
      `[Render Debug] Starting generatePageImages for ${container.children.length} pages`,
    );
  }

  const pages = Array.from(container.children).filter(
    (el) => !["STYLE", "LINK", "SCRIPT"].includes(el.tagName),
  ) as HTMLElement[];

  pages.forEach((page) => {
    page.style.top = "0px";
  });

  const { scale, jpegQuality } = resolveQualityProfile();
  const externalImageCache = new Map<string, Promise<string>>();

  try {
    return await mapPagesInBatches(
      pages,
      async (page) => {
        const html = await preparePageHtml(page, externalImageCache);
        const url = buildPageDataUrl(
          html,
          width,
          height,
          scale,
          canvasBackground,
        );
        const canvas = await rasterizePage(
          url,
          width,
          height,
          scale,
          canvasBackground,
        );
        // 使用 toDataURL 替代 toBlob + FileReader：
        // toBlob 虽在后台线程编码，但带来昂贵的 IPC 与多次事件循环列队延迟；
        // 批量打印时 V8 同步编码 <10ms，直接主线程提取 base64 反而更快。
        return canvas.toDataURL("image/jpeg", jpegQuality);
      },
      onPageRendered,
      showRenderDebugLogs,
      startTime,
    );
  } catch (err) {
    console.error("[Render Debug] generatePageImages error:", err);
    throw err;
  }
};

/**
 * 将分好页的 DOM 容器编码为 PDF 可直接嵌入的页面图像。
 *
 * 编码策略见 pageRaster.ts：
 * - jpeg：直接按 printQuality 倍率光栅化
 * - auto：先低倍率探测是否接近黑白，命中则按 300 dpi 重绘并二值打包；
 *         未命中则比较无损 RGB 与 JPEG 体积，取小者
 * - lossless：与 auto 相同的探测，未命中时强制无损 RGB
 */
export const generatePageRasters = async (
  container: HTMLElement,
  width: number,
  height: number,
  options: DomToRasterOptions,
): Promise<PdfPageImage[]> => {
  const {
    canvasBackground,
    showRenderDebugLogs = false,
    onPageRendered,
    imageEncoding,
  } = options;

  const startTime = performance.now();
  if (showRenderDebugLogs) {
    console.log(
      `[Render Debug] Starting generatePageRasters (${imageEncoding}) for ${container.children.length} pages`,
    );
  }

  const pages = Array.from(container.children).filter(
    (el) => !["STYLE", "LINK", "SCRIPT"].includes(el.tagName),
  ) as HTMLElement[];

  pages.forEach((page) => {
    page.style.top = "0px";
  });

  const profile = resolveQualityProfile();
  const baseScale = profile.scale;
  const jpegQuality = options.jpegQuality ?? profile.jpegQuality;
  const externalImageCache = new Map<string, Promise<string>>();
  const supportsLossless =
    typeof window !== "undefined" &&
    typeof (window as any).CompressionStream === "function";

  const encodePage = async (page: HTMLElement): Promise<PdfPageImage> => {
    const html = await preparePageHtml(page, externalImageCache);

    // 探测需要像素，必须先画一次；jpeg 模式不需要探测，省掉一次读回。
    if (imageEncoding === "jpeg" || !supportsLossless) {
      const canvas = await rasterizePage(
        buildPageDataUrl(html, width, height, baseScale, canvasBackground),
        width,
        height,
        baseScale,
        canvasBackground,
      );
      return encodeJpegRaster(canvas, jpegQuality);
    }

    const probeCanvas = await rasterizePage(
      buildPageDataUrl(html, width, height, baseScale, canvasBackground),
      width,
      height,
      baseScale,
      canvasBackground,
      true,
    );
    const detection = detectBilevelPage(probeCanvas);

    if (detection.bilevel) {
      const hiScale = resolveBilevelScale(baseScale, width, height);
      const hiCanvas =
        hiScale > baseScale
          ? await rasterizePage(
              buildPageDataUrl(html, width, height, hiScale, canvasBackground),
              width,
              height,
              hiScale,
              canvasBackground,
              true,
            )
          : probeCanvas;
      if (showRenderDebugLogs) {
        console.log(
          `[Render Debug] page bilevel hit: scale ${baseScale} → ${hiScale}, gray ${(detection.grayRatio * 100).toFixed(2)}%`,
        );
      }
      try {
        return await encodeBilevelRaster(hiCanvas);
      } catch (err) {
        if (showRenderDebugLogs) {
          console.warn("[Render Debug] bilevel encode failed, fallback jpeg", err);
        }
        return encodeJpegRaster(probeCanvas, jpegQuality);
      }
    }

    if (imageEncoding === "lossless") {
      try {
        return await encodeLosslessRaster(probeCanvas);
      } catch (err) {
        if (showRenderDebugLogs) {
          console.warn("[Render Debug] lossless encode failed, fallback jpeg", err);
        }
        return encodeJpegRaster(probeCanvas, jpegQuality);
      }
    }

    // auto：未命中黑白时，无损与 JPEG 比体积，防止彩色页体积翻车。
    const jpegImage = encodeJpegRaster(probeCanvas, jpegQuality);
    try {
      const losslessImage = await encodeLosslessRaster(probeCanvas);
      return losslessImage.data.length < jpegImage.data.length
        ? losslessImage
        : jpegImage;
    } catch (err) {
      if (showRenderDebugLogs) {
        console.warn("[Render Debug] lossless encode failed, fallback jpeg", err);
      }
      return jpegImage;
    }
  };

  try {
    return await mapPagesInBatches(
      pages,
      encodePage,
      onPageRendered,
      showRenderDebugLogs,
      startTime,
    );
  } catch (err) {
    console.error("[Render Debug] generatePageRasters error:", err);
    throw err;
  }
};
