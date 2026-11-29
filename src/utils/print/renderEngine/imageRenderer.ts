import { pxToMm } from "@/utils/units";
import {
  resolveRenderCanvasSize,
  type ContinuousLayout,
} from "@/utils/continuousLayout";
import {
  cleanupForExport,
  cleanElement,
  cloneElementWithStyles,
  createCloneStyleCache,
  deduplicateInlineStyles,
  isShadowDomContent,
  lockViewportScroll,
} from "../dom";
import { usePrintSettings } from "@/composables/usePrintSettings";
import { generatePageImages, generatePageRasters } from "./domToImage";
import { buildPdfFromPages } from "./pdfBuilder";
import type { PdfImageEncoding, PdfPageImage } from "./pageRaster";
import type {
  DesignerStore,
  PrepareEnvironmentFn,
  RenderContent,
} from "./types";
import type {
  BatchRenderItem,
  RenderSource,
  ReusableRenderSession,
} from "./iframeRenderer";

export interface ImageRendererDeps {
  store: DesignerStore;
  prepareEnvironment: PrepareEnvironmentFn;
  resolveRenderSource: (content: RenderContent) => Promise<RenderSource>;
  createReusableRenderSession: (
    content?: RenderContent,
  ) => Promise<ReusableRenderSession>;
  handleTablePagination: (
    container: HTMLElement,
    pageHeight: number,
    headerHeight: number,
    footerHeight: number,
    copyHeader: boolean,
    copyFooter: boolean,
  ) => number;
  updatePageNumbers: (container: HTMLElement, totalPages: number) => void;
}

/** PDF 导出可选参数，缺省时读取全局设置。 */
export interface PdfEncodingOptions {
  imageEncoding?: PdfImageEncoding;
}

// 创建图片/PDF 渲染模块：负责 HTML 预处理、分页截图与 PDF 生成。
export const createImageRenderer = (deps: ImageRendererDeps) => {
  const {
    store,
    prepareEnvironment,
    resolveRenderSource,
    createReusableRenderSession,
    handleTablePagination,
    updatePageNumbers,
  } = deps;

  const yieldToMainThread = () =>
    new Promise<void>((resolve) => setTimeout(resolve, 0));

  const toFixedCssPx = (value: number) =>
    `${Math.max(0, Number(value.toFixed(2)))}px`;

  const resolveNumericLineHeight = (cell: HTMLElement) => {
    const computed = window.getComputedStyle(cell);
    const lineHeight = Number.parseFloat(computed.lineHeight || "");
    if (Number.isFinite(lineHeight) && lineHeight > 0) return lineHeight;

    const fontSize = Number.parseFloat(computed.fontSize || "");
    return Number.isFinite(fontSize) && fontSize > 0 ? fontSize * 1.2 : 0;
  };

  // 判断 CSS transform 是否包含旋转（rotate()/matrix/matrix3d 的非对角分量）。
  const cssTransformHasRotation = (transform: string | null | undefined) => {
    if (!transform || transform === "none") return false;
    if (/\brotate/i.test(transform)) return true;
    const matrix = transform.match(/matrix\(([^)]+)\)/);
    if (matrix) {
      const parts = matrix[1].split(",").map((v) => Number.parseFloat(v));
      if (parts.length >= 4) {
        return Math.abs(parts[1]) > 1e-4 || Math.abs(parts[2]) > 1e-4;
      }
    }
    const matrix3d = transform.match(/matrix3d\(([^)]+)\)/);
    if (matrix3d) {
      const parts = matrix3d[1].split(",").map((v) => Number.parseFloat(v));
      if (parts.length >= 6) {
        return Math.abs(parts[1]) > 1e-4 || Math.abs(parts[4]) > 1e-4;
      }
    }
    return false;
  };

  // 沿祖先链（直到所在 page）检测元素是否处于旋转上下文中。
  const isWithinRotatedContext = (el: HTMLElement, boundary: HTMLElement) => {
    const win = el.ownerDocument.defaultView || window;
    let node: HTMLElement | null = el;
    while (node) {
      if (cssTransformHasRotation(win.getComputedStyle(node).transform)) {
        return true;
      }
      if (node === boundary) break;
      node = node.parentElement;
    }
    return false;
  };

  // 从表格向上查找最近的 overflow 裁剪容器（表格 host / 所在页面）。
  // 表格固化尺寸若超出该容器，最外圈折叠边框会被 overflow:hidden 剪掉，
  // 表现为预览缺右边框/底边框。
  const findTableClipHost = (table: HTMLTableElement): HTMLElement | null => {
    let node: HTMLElement | null = table.parentElement;
    while (node) {
      const overflow = window.getComputedStyle(node).overflow;
      if (overflow === "hidden" || overflow === "clip") return node;
      node = node.parentElement;
    }
    return null;
  };

  // 独立 HTML 会在客户端 WebView 中重新排版表格；序列化前固化当前浏览器测得的几何，
  // 避免表格高度被目标渲染器撑大后覆盖后续绝对定位元素。
  const stabilizeStandaloneHtmlTableLayout = (pages: HTMLElement[]) => {
    pages.forEach((page) => {
      const tables = Array.from(page.querySelectorAll<HTMLTableElement>("table"));

      tables.forEach((table) => {
        // 旋转表格的 getBoundingClientRect 返回旋转后的外接矩形（90° 时宽高互换），
        // 用它固化会破坏 table-layout:fixed 的列宽行高。旋转时改用与 transform 无关的
        // offsetWidth/offsetHeight（布局尺寸）；未旋转保持原 getBoundingClientRect 行为。
        const rotated = isWithinRotatedContext(table, page);
        const tableRect = table.getBoundingClientRect();
        const tableWidth = rotated ? table.offsetWidth : tableRect.width;
        const tableHeight = rotated ? table.offsetHeight : tableRect.height;
        if (tableWidth <= 0 || tableHeight <= 0) return;

        // 固化尺寸前先 clamp 到裁剪容器可容纳的范围，防止外侧折叠边框被 overflow 裁掉。
        const clipHost = findTableClipHost(table);
        const clipWidth =
          clipHost && clipHost.clientWidth > 0
            ? clipHost.clientWidth
            : tableWidth;
        const clipHeight =
          clipHost && clipHost.clientHeight > 0
            ? clipHost.clientHeight
            : tableHeight;
        const fixedWidth = Math.min(tableWidth, clipWidth);
        const fixedHeight = Math.min(tableHeight, clipHeight);

        table.style.setProperty("table-layout", "fixed");
        table.style.setProperty("box-sizing", "border-box");
        table.style.setProperty("width", toFixedCssPx(fixedWidth));
        table.style.setProperty("min-width", toFixedCssPx(fixedWidth));
        table.style.setProperty("height", toFixedCssPx(fixedHeight));
        table.style.setProperty("min-height", toFixedCssPx(fixedHeight));

        // border-collapse 下表格实际渲染宽 = max(指定宽, 列宽总和 + 折叠边框修正)。
        // 列宽含小数时会撑破上面的 clamp，最外圈边框仍会被裁剪；
        // 把列宽整体压缩，使列宽总和回到 clamp 后的可用宽度内。
        const stabilizedWidth = rotated
          ? table.offsetWidth
          : table.getBoundingClientRect().width;
        const widthOverflow = stabilizedWidth - fixedWidth;
        if (widthOverflow > 0.01) {
          const cols = Array.from(
            table.querySelectorAll<HTMLTableColElement>("colgroup col"),
          );
          const colWidthTotal = cols.reduce(
            (sum, col) => sum + (Number.parseFloat(col.style.width) || 0),
            0,
          );
          if (colWidthTotal > 0 && colWidthTotal > widthOverflow) {
            const scale = (colWidthTotal - widthOverflow) / colWidthTotal;
            cols.forEach((col) => {
              const w = Number.parseFloat(col.style.width);
              if (w > 0) {
                col.style.width = toFixedCssPx(w * scale);
              }
            });
          }
        }

        const rows = Array.from(table.querySelectorAll<HTMLTableRowElement>("tr"));
        rows.forEach((row) => {
          const rowRect = row.getBoundingClientRect();
          const rowHeight = rotated ? row.offsetHeight : rowRect.height;
          if (rowHeight > 0) {
            row.style.setProperty("height", toFixedCssPx(rowHeight));
            row.style.setProperty("min-height", toFixedCssPx(rowHeight));
          }

          const cells = Array.from(row.children).filter(
            (child): child is HTMLTableCellElement =>
              child instanceof HTMLTableCellElement,
          );

          cells.forEach((cell) => {
            const cellRect = cell.getBoundingClientRect();
            const cellWidth = rotated ? cell.offsetWidth : cellRect.width;
            const cellHeight = rotated ? cell.offsetHeight : cellRect.height;
            if (cellWidth > 0) {
              cell.style.setProperty("width", toFixedCssPx(cellWidth));
              cell.style.setProperty("min-width", toFixedCssPx(cellWidth));
            }
            if (cellHeight > 0) {
              cell.style.setProperty("height", toFixedCssPx(cellHeight));
              cell.style.setProperty("min-height", toFixedCssPx(cellHeight));
            }

            const lineHeight = resolveNumericLineHeight(cell);
            if (lineHeight > 0) {
              const lineHeightPx = toFixedCssPx(lineHeight);
              cell.style.setProperty("line-height", lineHeightPx);
              Array.from(cell.children).forEach((child) => {
                if (!(child instanceof HTMLElement)) return;
                if (window.getComputedStyle(child).position === "absolute") return;
                child.style.setProperty("line-height", lineHeightPx);
              });
            }

            cell.style.setProperty("box-sizing", "border-box");
          });
        });
      });
    });
  };

  // 表格外框在导出态不渲染（PrintRenderer 会置 isExporting=true，TableElement 的
  // 左/右/下外边框叠层因此不输出），旋转表格还会因半像素取整丢失外边框。
  // 这里按单元格边框样式复刻设计器的外边框叠层，供预览与导出（图片/PDF/HTML）
  // 共用，保证三者视觉一致。同一父节点内只补一次，重复调用幂等。
  const addTableEdgeOverlays = (pages: HTMLElement[]) => {
    pages.forEach((page) => {
      const tables = Array.from(
        page.querySelectorAll<HTMLTableElement>("table"),
      );
      tables.forEach((table) => {
        const rotated = isWithinRotatedContext(table, page);
        const parent = table.parentElement;
        if (!parent) return;
        const cell = table.querySelector<HTMLElement>("td, th");
        if (!cell) return;
        const cellStyle = window.getComputedStyle(cell);
        const width = cellStyle.borderTopWidth;
        const style = cellStyle.borderTopStyle;
        const color = cellStyle.borderTopColor;
        if (style === "none" || !(Number.parseFloat(width) > 0)) return;

        // 两种场景需要并存：
        // 1) 未分页：表格内容高于元素框，被 overflow 裁掉，外框应以元素框为基准；
        // 2) 已分页：外层包装的 overflow 可能仍是 hidden，但表格已按内容展开、
        //    并未被裁，此时外框必须跟随表格实际高度，否则只覆盖容器那一截。
        // 因此只有「确实把表格裁短的容器」才作为外框基准。
        const tableBox = table.getBoundingClientRect();
        let frameHost: HTMLElement | null = null;
        let ancestor: HTMLElement | null = parent;
        while (ancestor && ancestor !== page) {
          // 分页包装层（data-print-wrapper）不是元素框，它比表格宽、比表格矮，
          // 一旦被当作外框基准就会出现「右侧多一条、底部缺一条」。
          if (ancestor.hasAttribute("data-print-wrapper")) break;
          const ancestorRect = ancestor.getBoundingClientRect();
          // 只要祖先盒子在任一方向小于表格盒子，就说明表格已溢出该层容器，
          // 外框必须以元素框为基准。这里不再额外判断 overflow 计算值：
          // 导出克隆后 overflow 不一定可靠，而「祖先更小」已足以说明溢出。
          // 若不切换基准，横向溢出会让右边框落在容器之外被裁掉，
          // 表现为设计态/预览态有右边框、导出图片却没有。
          // 容差取 0.5：表格在 fixed 布局下常因折叠边框只比容器宽不到 1px，
          // 这点溢出已足以把 1px 右边框整条裁掉，用 2px 容差会漏判。
          const overflowsVertically = ancestorRect.height + 0.5 < tableBox.height;
          const overflowsHorizontally = ancestorRect.width + 0.5 < tableBox.width;
          if (overflowsVertically || overflowsHorizontally) {
            frameHost = ancestor;
            break;
          }
          ancestor = ancestor.parentElement;
        }
        const host = frameHost ?? parent;
        if (
          host.querySelector(':scope > [data-print-table-edge-overlay="true"]')
        ) {
          return;
        }
        // border-collapse 下最右列 / 最后一行的边框会与表格边界折叠，
        // 计算样式仍是 1px 但实际不绘制。因此外框三条边一律补齐，
        // 叠加在单元格边框上（位置重合，视觉仍是一条线）。
        const borderParts: string[] = [];
        if (rotated) {
          borderParts.push(`border:${width} ${style} ${color};`);
        } else {
          borderParts.push(`border-left:${width} ${style} ${color};`);
          borderParts.push(`border-right:${width} ${style} ${color};`);
          borderParts.push(`border-bottom:${width} ${style} ${color};`);
        }

        if (window.getComputedStyle(host).position === "static") {
          host.style.setProperty("position", "relative");
        }

        let overlayPosition: string;
        if (rotated || frameHost) {
          // 与设计态一致：铺满元素框根节点。
          overlayPosition = "left:0;top:0;width:100%;height:100%;";
          // 元素框本身贴住页面底边时，底边线会被页面裁掉，最多内缩 1px。
          if (!rotated) {
            const hostRect = host.getBoundingClientRect();
            const pageRect = page.getBoundingClientRect();
            const overflowBottom = hostRect.bottom - pageRect.bottom;
            if (overflowBottom > 0) {
              overlayPosition =
                "left:0;top:0;width:100%;height:calc(100% - 1px);";
            }
          }
        } else {
          // 已分页：按表格自身盒子精确对齐（不能用 offsetWidth，它是整数，
          // 会在右侧多出 1px 变成「双线粗边」）。
          const pageRect = page.getBoundingClientRect();
          const hostRect = host.getBoundingClientRect();
          const tableRect = table.getBoundingClientRect();
          // 表格若压到页面右/底边，右/底边线会被页面裁，各收进半个像素保证可见。
          const maxVisibleWidth = Math.max(
            1,
            pageRect.right - tableRect.left - 0.5,
          );
          const maxVisibleHeight = Math.max(
            1,
            pageRect.bottom - tableRect.top - 0.5,
          );
          const overlayWidth = Math.min(tableRect.width, maxVisibleWidth);
          const overlayHeight = Math.min(tableRect.height, maxVisibleHeight);
          overlayPosition =
            `left:${tableRect.left - hostRect.left - host.clientLeft}px;` +
            `top:${tableRect.top - hostRect.top - host.clientTop}px;` +
            `width:${overlayWidth}px;` +
            `height:${overlayHeight}px;`;
        }

        const overlay = host.ownerDocument.createElement("div");
        overlay.setAttribute("data-print-table-edge-overlay", "true");
        overlay.style.cssText =
          "position:absolute;" +
          overlayPosition +
          "box-sizing:border-box;" +
          borderParts.join("") +
          "pointer-events:none;";
        host.appendChild(overlay);
      });
    });
  };

  // 生成打印预览 HTML：兼容字符串与 DOM 节点两种输入。
  // mode="preview"（默认）保留去重后的 <style>+class 形式以减小体积；
  // mode="export" 输出完全内联、无 class/数据属性的独立 HTML 文档。
  const getPrintHtml = async (
    content?: RenderContent,
    options: {
      mode?: "preview" | "export";
      onStageProgress?: (progress: {
        current: number;
        total: number;
        message?: string;
      }) => void;
    } = {},
  ): Promise<string> => {
    const startTime = performance.now();
    const mode = options.mode ?? "preview";
    const reportStageProgress = (
      current: number,
      message?: string,
      total = 100,
    ) => {
      options.onStageProgress?.({ current, total, message });
    };

    reportStageProgress(42);
    if (store.showRenderDebugLogs) {
      console.log("[Render Debug] Starting getPrintHtml");
    }

    const targetContent =
      content ||
      (Array.from(document.querySelectorAll(".print-page")) as HTMLElement[]);
    const restore = await prepareEnvironment({
      mutateStore: false,
      setExporting: false,
    });

    // 连续纸：页高取内容底边，仅用于本次渲染，不写回 store。
    const { width, height } = resolveRenderCanvasSize(
      store.canvasSize,
      store.pages,
      store.continuousPaper,
    );

    let resultContainer: HTMLElement | null = null;
    let tempWrapper: HTMLElement | null = null;
    let cleanup: (() => void) | null = null;

    try {
      reportStageProgress(48);
      const source = await resolveRenderSource(targetContent);
      cleanup = source.cleanup;

      const processStart = performance.now();
      reportStageProgress(52);
      const result = await processContentForImage(
        source.content,
        width,
        height,
        true,
        source.getComputedStyleFn,
        {
          onPagePrepared: (current, total) => {
            const ratio = total > 0 ? current / total : 1;
            const stageValue = 52 + Math.round(Math.min(1, ratio) * 26);
            reportStageProgress(Math.min(78, stageValue));
          },
          onPaginationStart: () => {
            reportStageProgress(82);
          },
          onPaginationDone: () => {
            reportStageProgress(90);
          },
        },
      );
      if (store.showRenderDebugLogs) {
        console.log(`[Render Debug] processContentForImage took ${(performance.now() - processStart).toFixed(2)}ms`); // 包括克隆DOM、清洗、等20ms以及处理分页的耗时
      }
      resultContainer = result.container;
      tempWrapper = result.tempWrapper;

      const previewContainer = document.createElement("div");
      previewContainer.style.width = "100%";
      previewContainer.style.display = "flex";
      previewContainer.style.flexDirection = "column";
      previewContainer.style.alignItems = "center";

      const paginatedPages = Array.from(resultContainer.children).filter(
        (el) => !["STYLE", "LINK", "SCRIPT"].includes(el.tagName),
      ) as HTMLElement[];

      stabilizeStandaloneHtmlTableLayout(paginatedPages);

      // 表格外框叠层在 processContentForImage 已统一补齐，这里幂等调用一次兜底。
      addTableEdgeOverlays(paginatedPages);

      paginatedPages.forEach((page, index) => {
        const clone = page.cloneNode(true) as HTMLElement;
        const isLastPage = index === paginatedPages.length - 1;

        clone.style.position = "relative";
        clone.style.left = "auto";
        clone.style.top = "auto";
        clone.style.width = `${width}px`;
        clone.style.height = `${height}px`;
        clone.style.margin = isLastPage ? "0" : "0 0 20px 0";
        clone.style.backgroundColor = store.canvasBackground;
        clone.style.transform = "none";

        previewContainer.appendChild(clone);
      });

      if (mode === "export") {
        // 清理会移除所有 class，但保留 id；打印文档靠该 id 定位根节点与每页容器。
        previewContainer.id = "print-export-root";
        cleanupForExport(previewContainer);
      } else {
        deduplicateInlineStyles(previewContainer);
      }

      reportStageProgress(96);

      const totalTime = performance.now() - startTime;
      if (store.showRenderDebugLogs) {
        console.log(`[Render Debug] getPrintHtml finished in ${totalTime.toFixed(2)}ms`);
      }

      return previewContainer.outerHTML;
    } finally {
      if (tempWrapper && tempWrapper.parentNode) {
        tempWrapper.parentNode.removeChild(tempWrapper);
      }
      if (cleanup) {
        cleanup();
      }
      restore();
    }
  };

  // 将 SVG 转为 Canvas，避免导出图片时丢失矢量内容。
  const svgToCanvas = async (root: HTMLElement) => {
    const svgs = Array.from(root.querySelectorAll("svg"));
    if (svgs.length === 0) return;

    await Promise.all(
      svgs.map((svg) => {
        return new Promise<void>((resolve) => {
          const parent = svg.parentElement as HTMLElement | null;
          if (!parent) return resolve();
          const style = getComputedStyle(parent);
          const w = parseFloat(style.width);
          const h = parseFloat(style.height);
          const canvas = document.createElement("canvas");
          canvas.width = Number.isFinite(w) ? Math.max(1, Math.round(w)) : 10;
          canvas.height = Number.isFinite(h) ? Math.max(1, Math.round(h)) : 10;
          const ctx = canvas.getContext("2d");
          if (!ctx) return resolve();
          
          svg.setAttribute("width", `${w}px`);
          svg.setAttribute("height", `${h}px`);
          if (!svg.getAttribute("xmlns")) {
            svg.setAttribute("xmlns", "http://www.w3.org/2000/svg");
          }

          const serializer = new XMLSerializer();
          const str = serializer.serializeToString(svg);
          const svgBlob = new window.Blob([str], { type: "image/svg+xml;charset=utf-8" });
          const url = URL.createObjectURL(svgBlob);
          const drawImg = new Image();

          drawImg.onload = () => {
            ctx.drawImage(drawImg, 0, 0);
            URL.revokeObjectURL(url);

            const img = document.createElement("img");
            img.src = canvas.toDataURL("image/png");
            img.style.width = `${w}px`;
            img.style.height = `${h}px`;
            img.style.display = "block";

            svg.before(img);
            if (svg.parentNode) {
              svg.parentNode.removeChild(svg);
            }
            resolve();
          };
          drawImg.onerror = () => {
            URL.revokeObjectURL(url);
            resolve();
          };
          drawImg.src = url;
        });
      })
    );
  };

  // 创建临时容器（保留兼容能力，供按页拼接流程复用）。
  const createTempContainer = (
    width: number,
    height: number,
    pagesCount: number,
  ): HTMLElement => {
    const temp = document.createElement("div");
    temp.className = "print_temp_container";
    temp.style.cssText =
      "position:fixed;left:0;top:0;z-index:-9999;overflow:hidden;height:0;box-sizing:border-box;";

    const container = document.createElement("div");
    container.style.position = "relative";
    container.style.width = `${width}px`;
    container.style.height = `${height * pagesCount}px`;
    container.style.backgroundColor = "#ffffff";

    temp.appendChild(container);
    document.body.appendChild(temp);

    return container;
  };

  const parseCssNumber = (value: string) => {
    const parsed = parseFloat(value);
    return Number.isFinite(parsed) ? parsed : null;
  };

  const isAxisAlignedTransform = (transform: string) => {
    if (!transform || transform === "none") return true;
    if (!transform.startsWith("matrix(")) return false;

    const values = transform
      .slice(7, -1)
      .split(",")
      .map((item) => parseFloat(item.trim()));

    if (values.length < 4 || values.some((value) => !Number.isFinite(value))) {
      return false;
    }

    const b = values[1];
    const c = values[2];
    return Math.abs(b) <= 0.001 && Math.abs(c) <= 0.001;
  };

  // 完全位于画布外的元素不参与后续分页与导出渲染。
  const isWrapperFullyOutsideCanvas = (
    wrapper: HTMLElement,
    canvasWidth: number,
    canvasHeight: number,
  ) => {
    const left = parseCssNumber(wrapper.style.left);
    const top = parseCssNumber(wrapper.style.top);
    const wrapperWidth = parseCssNumber(wrapper.style.width);
    const wrapperHeight = parseCssNumber(wrapper.style.height);

    if (
      left === null ||
      top === null ||
      wrapperWidth === null ||
      wrapperHeight === null ||
      wrapperWidth <= 0 ||
      wrapperHeight <= 0
    ) {
      return false;
    }

    const transform = wrapper.style.transform || "";
    if (!isAxisAlignedTransform(transform)) {
      return false;
    }

    const right = left + wrapperWidth;
    const bottom = top + wrapperHeight;
    return (
      right <= 0 || bottom <= 0 || left >= canvasWidth || top >= canvasHeight
    );
  };

  const clamp = (value: number, min: number, max: number) => {
    if (!Number.isFinite(value)) return min;
    return Math.min(Math.max(value, min), max);
  };

  const readRatio = (value: string | undefined) => {
    if (value === undefined) return null;
    const parsed = Number.parseFloat(value);
    if (!Number.isFinite(parsed)) return null;
    return clamp(parsed, 0, 1);
  };

  const getCellBorderInsetRect = (
    cellEl: HTMLElement,
    wrapperRect: DOMRect,
  ) => {
    const rect = cellEl.getBoundingClientRect();
    const style = window.getComputedStyle(cellEl);
    const toPx = (value: string) => {
      const parsed = Number.parseFloat(value);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
    };

    return {
      left: Math.max(rect.left + toPx(style.borderLeftWidth), wrapperRect.left),
      top: Math.max(rect.top + toPx(style.borderTopWidth), wrapperRect.top),
      right: Math.min(
        rect.right - toPx(style.borderRightWidth),
        wrapperRect.right,
      ),
      bottom: Math.min(
        rect.bottom - toPx(style.borderBottomWidth),
        wrapperRect.bottom,
      ),
    };
  };

  const inlineEmbeddedWrapperIntoTableCell = (
    wrapper: HTMLElement,
    wrapperById: Map<string, HTMLElement>,
  ) => {
    const tableId = wrapper.dataset.embeddedTableId;
    const rowIndexRaw = wrapper.dataset.embeddedCellRowIndex;
    const colField = wrapper.dataset.embeddedCellColField;
    const section = wrapper.dataset.embeddedCellSection || "body";
    if (!tableId || rowIndexRaw === undefined || !colField) return false;

    const tableWrapper = wrapperById.get(tableId);
    if (!tableWrapper || tableWrapper === wrapper) return false;

    const rowIndex = Number(rowIndexRaw);
    if (!Number.isFinite(rowIndex)) return false;

    const candidateCells = tableWrapper.querySelectorAll<HTMLElement>(
      "td[data-field][data-row-index][data-section]",
    );

    let matchedCell: HTMLElement | null = null;
    for (const cellEl of candidateCells) {
      if (
        cellEl.dataset.field === colField &&
        cellEl.dataset.rowIndex === String(rowIndex) &&
        (cellEl.dataset.section || "body") === section
      ) {
        matchedCell = cellEl;
        break;
      }
    }

    if (!matchedCell) return false;

    const tableRect = tableWrapper.getBoundingClientRect();
    const cellRect = getCellBorderInsetRect(matchedCell, tableRect);
    const cellWidth = Math.max(0, cellRect.right - cellRect.left);
    const cellHeight = Math.max(0, cellRect.bottom - cellRect.top);
    if (cellWidth <= 0 || cellHeight <= 0) return false;

    const offsetXRatio = readRatio(wrapper.dataset.embeddedAnchorOffsetXRatio);
    const offsetYRatio = readRatio(wrapper.dataset.embeddedAnchorOffsetYRatio);
    const widthRatio = readRatio(wrapper.dataset.embeddedAnchorWidthRatio);
    const heightRatio = readRatio(wrapper.dataset.embeddedAnchorHeightRatio);
    const fillsWidth = wrapper.dataset.embeddedAnchorFillsWidth === "true";
    const fillsHeight = wrapper.dataset.embeddedAnchorFillsHeight === "true";

    let nextWidth: number;
    let nextHeight: number;
    let nextLeft: number;
    let nextTop: number;
    const wrapperRect = wrapper.getBoundingClientRect();
    nextWidth = Math.max(0, wrapperRect.width);
    nextHeight = Math.max(0, wrapperRect.height);

    if (
      offsetXRatio !== null &&
      offsetYRatio !== null &&
      widthRatio !== null &&
      heightRatio !== null
    ) {
      if (fillsWidth) nextWidth = cellWidth;
      if (fillsHeight) nextHeight = cellHeight;
      nextLeft = wrapperRect.left - cellRect.left;
      nextTop = wrapperRect.top - cellRect.top;
    } else {
      nextLeft = wrapperRect.left - cellRect.left;
      nextTop = wrapperRect.top - cellRect.top;
    }

    matchedCell.style.position = "relative";
    matchedCell.style.overflow = "visible";
    wrapper.setAttribute("data-print-embedded-wrapper", "true");
    wrapper.removeAttribute("data-print-wrapper");
    wrapper.removeAttribute("data-flow-id");
    wrapper.removeAttribute("data-flow-kind");
    wrapper.removeAttribute("data-original-top");
    wrapper.removeAttribute("data-original-height");
    wrapper.style.position = "absolute";
    wrapper.style.left = `${nextLeft}px`;
    wrapper.style.top = `${nextTop}px`;
    wrapper.style.width = `${nextWidth}px`;
    wrapper.style.height = `${nextHeight}px`;
    wrapper.style.margin = "0";
    wrapper.style.right = "auto";
    wrapper.style.bottom = "auto";
    wrapper.style.clipPath = "none";

    matchedCell.appendChild(wrapper);
    return true;
  };

  // 渲染前预处理：克隆页面、清理节点、分页并同步页码。
  const processContentForImage = async (
    content: RenderContent,
    width: number,
    height: number,
    convertSvg = true,
    getComputedStyleFn: (
      elt: Element,
    ) => CSSStyleDeclaration = window.getComputedStyle,
    options: {
      onPagePrepared?: (current: number, total: number) => void;
      onPaginationStart?: () => void;
      onPaginationDone?: () => void;
      // 连续纸布局：只作用于导出的克隆 DOM，绝不改动画布本身。
      continuousLayout?: ContinuousLayout | null;
    } = {},
  ) => {
    const doc = document;
    const tempHost = doc.createElement("div");
    tempHost.style.position = "fixed";
    tempHost.style.left = "0";
    tempHost.style.top = "0";
    tempHost.style.width = "0";
    tempHost.style.height = "0";
    tempHost.style.overflow = "hidden";
    tempHost.style.zIndex = "-9999";
    tempHost.style.visibility = "hidden";
    tempHost.style.pointerEvents = "none";
    tempHost.className = "print_temp_container";
    doc.body.appendChild(tempHost);

    const container = doc.createElement("div");
    container.style.position = "absolute";
    container.style.left = "0";
    container.style.top = "0";
    container.style.width = `${width}px`;
    container.style.height = `${height}px`;
    tempHost.appendChild(container);

    let pages: HTMLElement[] = [];
    let preservePrePaginatedPages = false;
    let layoutHostCleanup: (() => void) | null = null;
    if (typeof content === "string") {
      // 字符串内容先注入到不受尺寸约束的临时容器，让浏览器完成布局，
      // 避免 flex 等布局在固定尺寸 absolute 容器中崩塌
      // 注意：layoutHost 必须有正常的视口宽度，否则外层 flex 容器
      // （width: 100%）会解析为 0，导致 .print-page 被压缩成不可见内容
      const layoutHost = doc.createElement("div");
      layoutHost.style.cssText =
        `position:fixed;left:-100000px;top:0;width:${width}px;z-index:-9999;opacity:0;pointer-events:none;`;
      doc.body.appendChild(layoutHost);
      layoutHost.innerHTML = content;
      await new Promise((resolve) => requestAnimationFrame(resolve));
      // 优先提取 .print-page 元素；若外层有包裹容器则深入其子元素
      const printPages = layoutHost.querySelectorAll(".print-page");
      if (printPages.length > 0) {
        pages = Array.from(printPages) as HTMLElement[];
        preservePrePaginatedPages = true;
      } else {
        pages = Array.from(layoutHost.children).filter(
          (el) => !["STYLE", "LINK", "SCRIPT"].includes(el.tagName),
        ) as HTMLElement[];
      }
      // 延迟清理：cloneElementWithStyles 需要 layoutHost 仍在 DOM 中
      // 才能正确读取 getComputedStyle
      layoutHostCleanup = () => layoutHost.remove();
    } else if (Array.isArray(content)) {
      pages = content;
    } else {
      if (content.classList.contains("design-workspace")) {
        pages = Array.from(content.children) as HTMLElement[];
      } else {
        pages = [content];
      }
    }

    const cloneStart = performance.now();
    // 跨页共享样式缓存：同模板多页文档结构相同，第 2+ 页几乎全部命中缓存，
    // 将后续页的 getComputedStyle 调用量从 ~N 降至接近 0。
    const sharedStyleCache = createCloneStyleCache();
    const totalPages = pages.length || 1;
    for (let idx = 0; idx < pages.length; idx++) {
      const page = pages[idx];
      const clone = cloneElementWithStyles(page, getComputedStyleFn, sharedStyleCache);

      // 修复：原生 cloneNode 无法克隆 Canvas 内容，导致图表/条形码等打印空白
      const originalCanvases = Array.from(page.querySelectorAll ? page.querySelectorAll("canvas") : []);
      if (originalCanvases.length > 0) {
        const clonedCanvases = Array.from(clone.querySelectorAll("canvas"));
        originalCanvases.forEach((orig, i) => {
          const cClone = clonedCanvases[i] as HTMLCanvasElement;
          cClone.width = (orig as HTMLCanvasElement).width;
          cClone.height = (orig as HTMLCanvasElement).height;
          const ctx = cClone.getContext("2d");
          if (ctx) ctx.drawImage(orig as HTMLCanvasElement, 0, 0);
        });
      }
      
      clone.style.position = "absolute";
      clone.style.left = "0";
      clone.style.top = `${idx * height}px`;
      clone.style.width = `${width}px`;
      clone.style.height = `${height}px`;
      clone.style.transform = "none";
      clone.style.backgroundColor = store.canvasBackground;

      // ── 关键修复：在 clone 挂入 live DOM 之前完成 cleanElement ────────────────────
      // cleanElement 是递归函数，会访问整棵树的每一个节点并调用多次 classList.remove。
      // 对 200 行 × 10 列表格（2000+ 元素），每次调用产生 ~16000 次样式失效事件。
      // 若在 container.appendChild(clone) 之后调用，这些失效会堆积到 live DOM 上，
      // 紧随其后的 getBoundingClientRect()（SVG 尺寸修复）会强制 flush 全部失效，
      // 造成一次代价极高的强制全局重排。
      // cleanElement 只读写 inline style 和 classList，不依赖 DOM 挂载，可安全离线执行。
      cleanElement(clone);

      // 连续纸：把布局烘焙到克隆页面上（表格撑高、下方元素下移、页高取内容高）。
      // 必须在 cleanElement 之前读取 data-element-id —— 清理会移除这些标记属性。
      // 只改克隆，设计器画布全程不动，导出时不会出现抖动。
      const continuousLayout = options.continuousLayout;
      if (continuousLayout) {
        clone.style.height = `${continuousLayout.contentHeight}px`;
        const flowWrappers = Array.from(
          clone.querySelectorAll<HTMLElement>(".element-wrapper[data-element-id]"),
        );
        flowWrappers.forEach((wrapper) => {
          const id = wrapper.getAttribute("data-element-id") || "";
          const targetHeight = continuousLayout.heightById.get(id);
          if (targetHeight !== undefined) {
            wrapper.style.height = `${targetHeight}px`;
          }
          const shift = continuousLayout.shiftById.get(id) || 0;
          if (shift) {
            const currentTop = Number.parseFloat(wrapper.style.top || "0");
            wrapper.style.top = `${(Number.isFinite(currentTop) ? currentTop : 0) + shift}px`;
          }
        });
      }

      container.appendChild(clone);

      clone
        .querySelectorAll('[data-print-exclude="true"]')
        .forEach((el) => el.remove());

      const wrappers = Array.from(
        clone.querySelectorAll<HTMLElement>(".element-wrapper"),
      );
      const wrapperById = new Map<string, HTMLElement>();
      wrappers.forEach((wrapper) => {
        const id = wrapper.getAttribute("data-element-id");
        if (id) wrapperById.set(id, wrapper);
      });

      // 阶段1：批量只读并标记
      const wrapperTasks = wrappers.map((w, wrapperIndex) => {
        const el = w as HTMLElement;

        if (inlineEmbeddedWrapperIntoTableCell(el, wrapperById)) {
          return null;
        }

        if (isWrapperFullyOutsideCanvas(el, width, height)) {
          el.remove();
          return null;
        }

        const top = parseFloat(el.style.top || "");
        const elHeight = parseFloat(el.style.height || "");
        const resolvedTop = Number.isFinite(top) ? top : 0;
        const resolvedHeight = Number.isFinite(elHeight)
          ? elHeight
          : el.getBoundingClientRect().height;

        return { el, resolvedTop, resolvedHeight, wrapperIndex };
      }).filter(Boolean);

      // 阶段2：集中写入DOM属性，避免 Layout Thrashing
      wrapperTasks.forEach((task) => {
        if (!task) return;
        const { el, resolvedTop, resolvedHeight, wrapperIndex } = task;

        el.setAttribute("data-print-wrapper", "true");
        el.setAttribute("data-original-top", `${resolvedTop}`);
        el.setAttribute("data-original-height", `${resolvedHeight}`);
        el.setAttribute("data-origin-page-index", `${idx}`);
        const wrapperSeq = `${idx}-${wrapperIndex}`;
        el.setAttribute("data-wrapper-seq", wrapperSeq);

        const table = el.querySelector("table");
        const autoHeightEl = el.querySelector('[data-auto-height="true"]');
        const marginTop = store.pageSpacingY || 0;
        const marginBottom = store.pageSpacingY || 0;
        const isHeaderTable =
          !!table &&
          store.showHeaderLine &&
          store.headerHeight > 0 &&
          resolvedTop + resolvedHeight <= store.headerHeight + marginTop;
        const isFooterTable =
          !!table &&
          store.showFooterLine &&
          store.footerHeight > 0 &&
          resolvedTop >= height - store.footerHeight - marginBottom;

        if (table && (isHeaderTable || isFooterTable)) {
          table.setAttribute("data-auto-paginate", "false");
          el.removeAttribute("data-flow-id");
          el.removeAttribute("data-flow-kind");
        } else if (
          table &&
          table.getAttribute("data-auto-paginate") === "true"
        ) {
          el.setAttribute("data-flow-id", wrapperSeq);
          el.setAttribute("data-flow-kind", "table");
        } else if (autoHeightEl) {
          el.setAttribute("data-flow-id", wrapperSeq);
          el.setAttribute("data-flow-kind", "auto-height");
        } else {
          el.removeAttribute("data-flow-id");
          el.removeAttribute("data-flow-kind");
        }
      });

      // cleanElement 已在 appendChild 之前调用（见上方注释），此处删除重复调用。
      const svgs = Array.from(clone.querySelectorAll("svg"));
      // 阶段1：批量只读 SVG 尺寸，避免在写入 width/height 后引起 Layout Thrashing
      const svgTasks = svgs.map((svg) => ({
        svg,
        rect: svg.getBoundingClientRect(),
        w: svg.getAttribute("width"),
        h: svg.getAttribute("height")
      }));
      // 阶段2：批量写入修正样式
      svgTasks.forEach(({ svg, rect, w, h }) => {
        if (rect.width === 0 || rect.height === 0) {
          if (w) svg.style.width = w.includes("px") ? w : `${w}px`;
          if (h) svg.style.height = h.includes("px") ? h : `${h}px`;
        }
      });
      options.onPagePrepared?.(idx + 1, totalPages);

      // 大文档时主动让出主线程，避免外层进度 ticker 长时间无法触发。
      if (idx < pages.length - 1 || wrappers.length > 32) {
        await yieldToMainThread();
      }
    }

    // 字符串内容的 layoutHost 在克隆完成后方可移除
    layoutHostCleanup?.();

    if (store.showRenderDebugLogs) {
      console.log(`[Render Debug] 1. DOM cloning & pre-processing took ${(performance.now() - cloneStart).toFixed(2)}ms`);
    }

    // 让出一个宏任务帧，确保浏览器完成挂载后的样式刷新
    const waitStart = performance.now();
    await yieldToMainThread();
    if (store.showRenderDebugLogs) {
      console.log(`[Render Debug] 2. DOM wait took ${(performance.now() - waitStart).toFixed(2)}ms`);
    }

    if (convertSvg) {
      const svgStart = performance.now();
      await svgToCanvas(container);
      if (store.showRenderDebugLogs) {
        console.log(`[Render Debug] 3. convertSvg took ${(performance.now() - svgStart).toFixed(2)}ms`);
      }
    }

    const paginStart = performance.now();
    options.onPaginationStart?.();
    await yieldToMainThread();
    const pagesCount = preservePrePaginatedPages
      ? Array.from(container.children).filter(
          (el) => !["STYLE", "LINK", "SCRIPT"].includes(el.tagName),
        ).length
      : handleTablePagination(
          container,
          height,
          store.headerHeight,
          store.footerHeight,
          store.showHeaderLine,
          store.showFooterLine,
        );
    options.onPaginationDone?.();
    await yieldToMainThread();

    updatePageNumbers(container, pagesCount);
    container.style.height = `${height * pagesCount}px`;

    // 分页拆分完成后统一补表格外框叠层（导出渲染不输出 TableElement 的设计态外框）。
    addTableEdgeOverlays(
      Array.from(container.children).filter(
        (el) => !["STYLE", "LINK", "SCRIPT"].includes(el.tagName),
      ) as HTMLElement[],
    );

    if (store.showRenderDebugLogs) {
      console.log(`[Render Debug] 4. handleTablePagination & updatePageNumbers took ${(performance.now() - paginStart).toFixed(2)}ms (generated ${pagesCount} pages)`);
    }

    return { container, tempWrapper: tempHost, pagesCount };
  };

  // 每次调用 usePrintSettings 都会新建状态与 watcher，这里复用一份。
  let cachedPrintSettings: ReturnType<typeof usePrintSettings> | null = null;
  const getPrintSettings = () => {
    if (!cachedPrintSettings) cachedPrintSettings = usePrintSettings();
    return cachedPrintSettings;
  };

  // 解析本次导出的 PDF 图像编码：显式参数优先，其次全局设置，最后回退 auto。
  const resolveImageEncoding = (
    explicit?: PdfImageEncoding,
  ): PdfImageEncoding => {
    if (explicit) return explicit;
    try {
      return getPrintSettings().pdfImageEncoding.value ?? "auto";
    } catch {
      return "auto";
    }
  };

  // 将每页 DOM 编码为 PDF 图像，按编码策略分派到 JPEG / 二值 Flate / RGB Flate。
  const renderPageRasters = async (
    container: HTMLElement,
    width: number,
    height: number,
    options?: {
      imageEncoding?: PdfImageEncoding;
      onPageRendered?: (current: number, total: number) => void;
    },
  ): Promise<PdfPageImage[]> => {
    return generatePageRasters(container, width, height, {
      canvasBackground: store.canvasBackground,
      showRenderDebugLogs: store.showRenderDebugLogs,
      imageEncoding: resolveImageEncoding(options?.imageEncoding),
      onPageRendered: options?.onPageRendered,
    });
  };

  // 将每页 DOM 渲染为 JPEG DataURL（委托给 domToImage 模块）。
  const renderPageImages = async (
    container: HTMLElement,
    width: number,
    height: number,
    options?: { onPageRendered?: (current: number, total: number) => void },
  ): Promise<string[]> => {
    return generatePageImages(container, width, height, {
      canvasBackground: store.canvasBackground,
      showRenderDebugLogs: store.showRenderDebugLogs,
      onPageRendered: options?.onPageRendered,
    });
  };

  // 生成 PDF 文档对象，并按编码策略写入每页图像。
  const createPdfDocument = async (
    content: RenderContent,
    options?: PdfEncodingOptions,
  ) => {
    const startTime = performance.now();
    if (store.showRenderDebugLogs) {
      console.log(`[Render Debug] Starting createPdfDocument`);
    }

    const restore = await prepareEnvironment({
      mutateStore: false,
      setExporting: false,
    });
    const restoreViewport = lockViewportScroll(!isShadowDomContent(content));

    // 连续纸：页高取内容底边，仅用于本次渲染，不写回 store。
    const { width, height } = resolveRenderCanvasSize(
      store.canvasSize,
      store.pages,
      store.continuousPaper,
    );
    const widthMm = pxToMm(width);
    const heightMm = pxToMm(height);

    let tempWrapper: HTMLElement | null = null;
    let cleanup: (() => void) | null = null;

    try {
      const source = await resolveRenderSource(content);
      cleanup = source.cleanup;

      const processStart = performance.now();
      const { container, tempWrapper: wrapper } = await processContentForImage(
        source.content,
        width,
        height,
        true,
        source.getComputedStyleFn,
      );
      tempWrapper = wrapper;
      if (store.showRenderDebugLogs) {
        console.log(`[Render Debug] PDF processContentForImage took ${(performance.now() - processStart).toFixed(2)}ms`); // 包括克隆DOM、清洗、等20ms以及处理分页的耗时
      }

      const pageRasters = await renderPageRasters(container, width, height, {
        imageEncoding: options?.imageEncoding,
      });

      const addImagesStart = performance.now();

      const pdf = buildPdfFromPages(pageRasters, widthMm, heightMm);

      if (store.showRenderDebugLogs) {
        console.log(`[Render Debug] addImage to PDF took ${(performance.now() - addImagesStart).toFixed(2)}ms`);
      }

      if (store.showRenderDebugLogs) {
        console.log(`[Render Debug] createPdfDocument finished in ${(performance.now() - startTime).toFixed(2)}ms`);
      }

      return pdf;
    } finally {
      if (tempWrapper && tempWrapper.parentNode) {
        tempWrapper.parentNode.removeChild(tempWrapper);
      }
      if (cleanup) {
        cleanup();
      }
      restoreViewport();
      restore();
    }
  };

  // 批量套打：复用单个 iframe 逐条渲染不同变量 → 累积每页图像 → 一次性合成多页 PDF。
  // 与“逐条 createPdfDocument + 手动拼接”产物等价，但只挂一次 iframe、只建一次 PDF。
  const createBatchPdfDocument = async (
    items: BatchRenderItem[],
    content: RenderContent,
    options?: PdfEncodingOptions & {
      onProgress?: (current: number, total: number) => void;
    },
  ) => {
    const restore = await prepareEnvironment({
      mutateStore: false,
      setExporting: false,
    });
    const restoreViewport = lockViewportScroll(!isShadowDomContent(content));

    // 连续纸：页高取内容底边，仅用于本次渲染，不写回 store。
    const { width, height } = resolveRenderCanvasSize(
      store.canvasSize,
      store.pages,
      store.continuousPaper,
    );
    const widthMm = pxToMm(width);
    const heightMm = pxToMm(height);

    let session: ReusableRenderSession | null = null;
    const allPageRasters: PdfPageImage[] = [];

    try {
      session = await createReusableRenderSession(content);
      const total = items.length;

      for (let i = 0; i < total; i++) {
        const item = items[i] || {};
        const { pages, getComputedStyleFn } = await session.renderVariant({
          variables: item.variables,
          testData: item.testData,
        });

        let tempWrapper: HTMLElement | null = null;
        try {
          const { container, tempWrapper: wrapper } =
            await processContentForImage(
              pages,
              width,
              height,
              true,
              getComputedStyleFn,
            );
          tempWrapper = wrapper;
          const pageRasters = await renderPageRasters(container, width, height, {
            imageEncoding: options?.imageEncoding,
          });
          for (const raster of pageRasters) allPageRasters.push(raster);
        } finally {
          if (tempWrapper && tempWrapper.parentNode) {
            tempWrapper.parentNode.removeChild(tempWrapper);
          }
        }

        options?.onProgress?.(i + 1, total);
      }

      return buildPdfFromPages(allPageRasters, widthMm, heightMm);
    } finally {
      if (session) session.dispose();
      restoreViewport();
      restore();
    }
  };

  return {
    getPrintHtml,
    processContentForImage,
    generatePageImages: renderPageImages,
    createPdfDocument,
    createBatchPdfDocument,
  };
};
