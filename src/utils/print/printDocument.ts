/**
 * 浏览器打印：把排版后的 DOM 直接挂到当前文档里打印。
 *
 * 不再生成 PDF，也就不需要 PDF 查看器：
 * - 打印内容注入 document.body，屏幕态隐藏；
 * - 打印态隐藏 body 下其他所有节点，只留打印容器；
 * - @page 尺寸取画布物理毫米值，margin 为 0，一页纸恰好一页内容；
 * - 除最后一页外强制分页，避免浏览器自行插入分页符。
 *
 * 文字、表格线、条码由打印引擎按打印机分辨率矢量输出，不经过位图。
 */

import { pxToMm } from "@/utils/units";

export interface PrintDocumentOptions {
  /** getPrintHtml(..., { mode: "export" }) 的产物，根节点 id 为 print-export-root */
  html: string;
  /** 画布 CSS 像素宽度 */
  widthPx: number;
  /** 画布 CSS 像素高度 */
  heightPx: number;
}

export interface MountedPrintDocument {
  /** 等布局稳定后调起浏览器打印对话框 */
  print: () => Promise<void>;
  /** 移除注入的容器与样式 */
  dispose: () => void;
}

const PRINT_ROOT_ID = "print-designer-print-root";
const PRINT_STYLE_ID = "print-designer-print-style";
const PAGE_ROOT_ID = "print-export-root";
/** 打印对话框关闭（或用户取消）后清理；超时兜底避免残留节点。 */
const DISPOSE_FALLBACK_MS = 60_000;

const buildPrintStyle = (widthMm: number, heightMm: number) => `
@page { size: ${widthMm}mm ${heightMm}mm; margin: 0; }
html, body {
  margin: 0 !important;
  padding: 0 !important;
  height: auto !important;
  max-height: none !important;
  overflow: visible !important;
  background: #ffffff !important;
}
@media screen {
  #${PRINT_ROOT_ID} { display: none !important; }
}
@media print {
  /* 打印时只保留打印容器，应用自身的界面、弹层、Teleport 节点全部隐藏 */
  body > *:not(#${PRINT_ROOT_ID}) { display: none !important; }
  #${PRINT_ROOT_ID} { display: block !important; }
  #${PAGE_ROOT_ID} {
    display: block !important;
    width: auto !important;
    height: auto !important;
    margin: 0 !important;
    padding: 0 !important;
    align-items: stretch !important;
  }
  #${PAGE_ROOT_ID} > * {
    margin: 0 !important;
    box-shadow: none !important;
    page-break-after: always;
    break-after: page;
    page-break-inside: avoid;
    break-inside: avoid;
    overflow: hidden;
  }
  #${PAGE_ROOT_ID} > *:last-child {
    page-break-after: auto;
    break-after: auto;
  }
  * {
    -webkit-print-color-adjust: exact !important;
    print-color-adjust: exact !important;
  }
}
`;

const removeExisting = () => {
  document.getElementById(PRINT_ROOT_ID)?.remove();
  document.getElementById(PRINT_STYLE_ID)?.remove();
};

/**
 * 把打印内容挂进当前文档并返回控制句柄。
 * 屏幕态不可见，只有 @media print 时才参与输出。
 */
export const mountPrintDocument = (
  options: PrintDocumentOptions,
): MountedPrintDocument => {
  removeExisting();

  const widthMm = pxToMm(options.widthPx);
  const heightMm = pxToMm(options.heightPx);

  const style = document.createElement("style");
  style.id = PRINT_STYLE_ID;
  style.setAttribute("media", "print");
  style.textContent = buildPrintStyle(widthMm, heightMm);
  document.head.appendChild(style);

  const host = document.createElement("div");
  host.id = PRINT_ROOT_ID;
  host.innerHTML = options.html;
  document.body.appendChild(host);

  let disposed = false;
  let timer = 0;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    window.clearTimeout(timer);
    window.removeEventListener("afterprint", dispose);
    host.remove();
    style.remove();
  };

  window.addEventListener("afterprint", dispose);
  timer = window.setTimeout(dispose, DISPOSE_FALLBACK_MS);

  const print = async () => {
    // 等两帧让注入的节点完成布局，否则首帧打印可能出现空白页。
    await new Promise<void>((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
    );
    try {
      window.print();
    } catch (error) {
      dispose();
      throw error;
    }
  };

  return { print, dispose };
};
