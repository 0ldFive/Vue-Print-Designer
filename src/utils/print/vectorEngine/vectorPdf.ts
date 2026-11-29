import {
  PDFDocument,
  PDFImage,
  PDFOperator,
  PDFPage,
  appendBezierCurve,
  clip,
  closePath,
  concatTransformationMatrix,
  endPath,
  lineTo,
  moveTo,
  popGraphicsState,
  pushGraphicsState,
  rgb,
} from "pdf-lib";
import { SVGPathData } from "svg-pathdata";
import { multiplyMatrix, normalizePath } from "./geometry";
import type {
  VectorColor,
  VectorMatrix,
  VectorPage,
  VectorPdfDocument,
  VectorScene,
} from "./types";

const PT_PER_PX = 72 / 96;

const toRgb = (color: VectorColor) =>
  rgb(color.red, color.green, color.blue);

const clipOperators = (data: string, pageHeight: number): PDFOperator[] => {
  const operators: PDFOperator[] = [];
  const x = (value: number) => value * PT_PER_PX;
  const y = (value: number) => pageHeight - value * PT_PER_PX;
  for (const command of normalizePath(data).commands) {
    if (command.type === SVGPathData.MOVE_TO) {
      operators.push(moveTo(x(command.x), y(command.y)));
    } else if (command.type === SVGPathData.LINE_TO) {
      operators.push(lineTo(x(command.x), y(command.y)));
    } else if (command.type === SVGPathData.CURVE_TO) {
      operators.push(
        appendBezierCurve(
          x(command.x1),
          y(command.y1),
          x(command.x2),
          y(command.y2),
          x(command.x),
          y(command.y),
        ),
      );
    } else if (command.type === SVGPathData.CLOSE_PATH) {
      operators.push(closePath());
    }
  }
  operators.push(clip(), endPath());
  return operators;
};

const syncClips = (
  page: PDFPage,
  active: string[],
  next: string[],
  pageHeight: number,
) => {
  let common = 0;
  while (common < active.length && active[common] === next[common]) common++;
  for (let i = active.length; i > common; i--) {
    page.pushOperators(popGraphicsState());
  }
  active.length = common;
  for (let i = common; i < next.length; i++) {
    page.pushOperators(pushGraphicsState());
    page.pushOperators(...clipOperators(next[i], pageHeight));
    active.push(next[i]);
  }
};

const drawPath = (
  page: PDFPage,
  command: Extract<VectorPage["commands"][number], { kind: "path" }>,
  pageHeight: number,
) => {
  if (!command.fill && !command.stroke) return;
  page.drawSvgPath(command.data, {
    x: 0,
    y: pageHeight,
    scale: PT_PER_PX,
    color: command.fill ? toRgb(command.fill) : undefined,
    opacity: command.fill
      ? command.opacity * command.fill.alpha
      : undefined,
    borderColor: command.stroke ? toRgb(command.stroke) : undefined,
    borderOpacity: command.stroke
      ? command.opacity * command.stroke.alpha
      : undefined,
    borderWidth: command.stroke ? Math.max(0.01, command.strokeWidth || 1) : 0,
    borderDashArray: command.dashArray,
  });
};

export const buildVectorPdf = async (
  scene: VectorScene,
): Promise<VectorPdfDocument> => {
  const document = await PDFDocument.create();
  const images = new Map<string, Promise<PDFImage>>();

  for (const vectorPage of scene.pages) {
    const width = vectorPage.width * PT_PER_PX;
    const height = vectorPage.height * PT_PER_PX;
    const page = document.addPage([width, height]);
    const activeClips: string[] = [];

    for (const command of vectorPage.commands) {
      syncClips(page, activeClips, command.clips, height);
      if (command.kind === "path") {
        drawPath(page, command, height);
        continue;
      }

      let imagePromise = images.get(command.cacheKey);
      if (!imagePromise) {
        imagePromise =
          command.format === "png"
            ? document.embedPng(command.bytes)
            : document.embedJpg(command.bytes);
        images.set(command.cacheKey, imagePromise);
      }
      const image = await imagePromise;
      const pageMatrix: VectorMatrix = {
        a: PT_PER_PX,
        b: 0,
        c: 0,
        d: -PT_PER_PX,
        e: 0,
        f: height,
      };
      const matrix = multiplyMatrix(pageMatrix, command.matrix);
      page.pushOperators(
        pushGraphicsState(),
        concatTransformationMatrix(
          matrix.a,
          matrix.b,
          matrix.c,
          matrix.d,
          matrix.e,
          matrix.f,
        ),
      );
      page.drawImage(image, {
        x: 0,
        y: 0,
        width: 1,
        height: 1,
        opacity: command.opacity,
      });
      page.pushOperators(popGraphicsState());
    }
    syncClips(page, activeClips, [], height);
  }

  const bytes = await document.save({ useObjectStreams: false });
  const blob = new Blob([bytes], { type: "application/pdf" });
  return {
    save(filename: string) {
      const url = URL.createObjectURL(blob);
      const anchor = window.document.createElement("a");
      anchor.href = url;
      anchor.download = filename;
      window.document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    },
    output(_type: "blob") {
      return blob;
    },
  };
};
