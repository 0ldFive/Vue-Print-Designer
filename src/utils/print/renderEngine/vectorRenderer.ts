import { resolveRenderCanvasSize } from "@/utils/continuousLayout";
import { isShadowDomContent, lockViewportScroll } from "../dom";
import type { VectorPdfDocument } from "../vectorEngine/types";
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

interface ProcessedContent {
  container: HTMLElement;
  tempWrapper: HTMLElement | null;
}

export interface VectorRendererDeps {
  store: DesignerStore;
  prepareEnvironment: PrepareEnvironmentFn;
  resolveRenderSource: (content: RenderContent) => Promise<RenderSource>;
  createReusableRenderSession: (
    content?: RenderContent,
  ) => Promise<ReusableRenderSession>;
  processContentForImage: (
    content: RenderContent,
    width: number,
    height: number,
    convertSvg?: boolean,
    getComputedStyleFn?: (element: Element) => CSSStyleDeclaration,
  ) => Promise<ProcessedContent>;
}

export const createVectorRenderer = (deps: VectorRendererDeps) => {
  const {
    store,
    prepareEnvironment,
    resolveRenderSource,
    createReusableRenderSession,
    processContentForImage,
  } = deps;

  const canvasSize = () =>
    resolveRenderCanvasSize(
      store.canvasSize,
      store.pages,
      store.continuousPaper,
    );

  const loadVectorEngine = () =>
    Promise.all([
      import("../vectorEngine/domScene"),
      import("../vectorEngine/vectorPdf"),
    ]);

  const createVectorPdfDocument = async (
    content: RenderContent,
  ): Promise<VectorPdfDocument> => {
    const restore = await prepareEnvironment({
      mutateStore: false,
      setExporting: false,
    });
    const restoreViewport = lockViewportScroll(!isShadowDomContent(content));
    let source: RenderSource | null = null;
    let tempWrapper: HTMLElement | null = null;
    try {
      const { width, height } = canvasSize();
      source = await resolveRenderSource(content);
      const processed = await processContentForImage(
        source.content,
        width,
        height,
        false,
        source.getComputedStyleFn,
      );
      tempWrapper = processed.tempWrapper;
      processed.container.style.visibility = "visible";
      const pages = Array.from(processed.container.children).filter(
        (page): page is HTMLElement => page instanceof HTMLElement,
      );
      const [{ domPagesToVectorScene }, { buildVectorPdf }] =
        await loadVectorEngine();
      const scene = await domPagesToVectorScene(pages);
      return await buildVectorPdf(scene);
    } finally {
      tempWrapper?.parentNode?.removeChild(tempWrapper);
      source?.cleanup?.();
      restoreViewport();
      restore();
    }
  };

  const createBatchVectorPdfDocument = async (
    items: (BatchRenderItem & { copies?: number })[],
    content: RenderContent,
    options?: { onProgress?: (current: number, total: number) => void },
  ): Promise<VectorPdfDocument> => {
    const restore = await prepareEnvironment({
      mutateStore: false,
      setExporting: false,
    });
    const restoreViewport = lockViewportScroll(!isShadowDomContent(content));
    let session: ReusableRenderSession | null = null;
    const pages: import("../vectorEngine/types").VectorPage[] = [];
    try {
      const { width, height } = canvasSize();
      session = await createReusableRenderSession(content);
      const [{ domPagesToVectorScene }, { buildVectorPdf }] =
        await loadVectorEngine();
      const expandedItems = items.flatMap((item) => {
        const requested = Number(item.copies ?? 1);
        const copies = Number.isFinite(requested)
          ? Math.max(1, Math.floor(requested))
          : 1;
        return Array.from({ length: copies }, () => item);
      });
      for (let index = 0; index < expandedItems.length; index++) {
        const item = expandedItems[index] || {};
        const variant = await session.renderVariant({
          variables: item.variables,
          testData: item.testData,
        });
        let tempWrapper: HTMLElement | null = null;
        try {
          const processed = await processContentForImage(
            variant.pages,
            width,
            height,
            false,
            variant.getComputedStyleFn,
          );
          tempWrapper = processed.tempWrapper;
          processed.container.style.visibility = "visible";
          const domPages = Array.from(processed.container.children).filter(
            (page): page is HTMLElement => page instanceof HTMLElement,
          );
          const scene = await domPagesToVectorScene(domPages);
          pages.push(...scene.pages);
        } finally {
          tempWrapper?.parentNode?.removeChild(tempWrapper);
        }
        options?.onProgress?.(index + 1, expandedItems.length);
      }
      return await buildVectorPdf({ pages });
    } finally {
      session?.dispose();
      restoreViewport();
      restore();
    }
  };

  return { createVectorPdfDocument, createBatchVectorPdfDocument };
};
