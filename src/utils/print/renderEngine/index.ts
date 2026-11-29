import { createIframeRenderer } from "./iframeRenderer";
import { createPagination } from "./pagination";
import { createImageRenderer } from "./imageRenderer";
import { createVectorRenderer } from "./vectorRenderer";
import type {
  DesignerStore,
  PrepareEnvironmentFn,
  CreateRepeatedPagesFn,
} from "./types";

// 组装渲染引擎的三个子模块，对外暴露统一能力。
export const createRenderEngine = (deps: {
  store: DesignerStore;
  prepareEnvironment: PrepareEnvironmentFn;
  createRepeatedPages: CreateRepeatedPagesFn;
}) => {
  const { store, prepareEnvironment, createRepeatedPages } = deps;

  const { resolveRenderSource, createReusableRenderSession } =
    createIframeRenderer({
      store,
      createRepeatedPages,
    });
  const { updatePageNumbers, handleTablePagination } = createPagination({
    store,
  });
  const {
    getPrintHtml,
    processContentForImage,
    generatePageImages,
    createPdfDocument,
    createBatchPdfDocument,
  } = createImageRenderer({
    store,
    prepareEnvironment,
    resolveRenderSource,
    createReusableRenderSession,
    handleTablePagination,
    updatePageNumbers,
  });
  const { createVectorPdfDocument, createBatchVectorPdfDocument } =
    createVectorRenderer({
      store,
      prepareEnvironment,
      resolveRenderSource,
      createReusableRenderSession,
      processContentForImage,
    });

  return {
    getPrintHtml,
    resolveRenderSource,
    processContentForImage,
    generatePageImages,
    createPdfDocument,
    createBatchPdfDocument,
    createVectorPdfDocument,
    createBatchVectorPdfDocument,
  };
};
