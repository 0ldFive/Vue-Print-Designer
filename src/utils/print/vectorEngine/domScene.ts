import {
  ellipsePath,
  identityMatrix,
  matrixAround,
  matrixFromDom,
  matrixScale,
  multiplyMatrix,
  parseColor,
  rectPath,
  scaleMatrix,
  transformPath,
  translateMatrix,
} from "./geometry";
import {
  fontBaselineRatio,
  glyphToPath,
  isBoldWeight,
  measureText,
  textToPath,
} from "./fontOutliner";
import type {
  VectorColor,
  VectorCommand,
  VectorMatrix,
  VectorPage,
  VectorScene,
} from "./types";

interface BoxRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ElementMeasure {
  rect: BoxRect;
  matrix: VectorMatrix;
}

interface TransformRecord {
  transform: string;
  origin: string;
}

const XHTML_NS = "http://www.w3.org/1999/xhtml";
const SVG_NS = "http://www.w3.org/2000/svg";

const number = (value: string | null | undefined, fallback = 0) => {
  const parsed = Number.parseFloat(value || "");
  return Number.isFinite(parsed) ? parsed : fallback;
};

const windowFor = (element: Element) =>
  element.ownerDocument.defaultView || window;

const styleFor = (element: Element) => windowFor(element).getComputedStyle(element);

const relativeRect = (element: Element, pageRect: DOMRect): BoxRect => {
  const rect = element.getBoundingClientRect();
  return {
    x: rect.left - pageRect.left,
    y: rect.top - pageRect.top,
    width: rect.width,
    height: rect.height,
  };
};

const parseOrigin = (origin: string, rect: BoxRect) => {
  const [x = "50%", y = "50%"] = origin.split(/\s+/);
  const resolve = (value: string, size: number) =>
    value.endsWith("%") ? (number(value) / 100) * size : number(value, size / 2);
  return { x: resolve(x, rect.width), y: resolve(y, rect.height) };
};

const domMatrix = (element: Element, value: string): VectorMatrix => {
  if (!value || value === "none") return identityMatrix();
  try {
    const win = windowFor(element);
    return matrixFromDom(new win.DOMMatrix(value));
  } catch {
    return identityMatrix();
  }
};

const prepareMeasures = (page: HTMLElement) => {
  const elements = [page, ...Array.from(page.querySelectorAll("*"))].filter(
    (element) =>
      element === page ||
      element.namespaceURI === XHTML_NS ||
      element.tagName.toLowerCase() === "svg",
  );
  const transforms = new Map<Element, TransformRecord>();
  for (const element of elements) {
    const style = styleFor(element);
    transforms.set(element, {
      transform: style.transform,
      origin: style.transformOrigin,
    });
    if (element !== page && "style" in element) {
      const styled = element as HTMLElement | SVGSVGElement;
      styled.style.transform = "none";
    }
  }
  void page.offsetWidth;

  const pageRect = page.getBoundingClientRect();
  const measures = new Map<Element, ElementMeasure>();
  const measure = (element: Element): ElementMeasure => {
    const existing = measures.get(element);
    if (existing) return existing;
    const rect = relativeRect(element, pageRect);
    const parent = element.parentElement;
    const parentMatrix =
      parent && parent !== element.ownerDocument.body
        ? measure(parent).matrix
        : identityMatrix();
    let matrix = parentMatrix;
    if (element !== page) {
      const record = transforms.get(element);
      if (record) {
        const origin = parseOrigin(record.origin, rect);
        const local = matrixAround(
          domMatrix(element, record.transform),
          rect.x + origin.x,
          rect.y + origin.y,
        );
        matrix = multiplyMatrix(parentMatrix, local);
      }
    }
    const result = { rect, matrix };
    measures.set(element, result);
    return result;
  };
  for (const element of elements) measure(element);
  return measures;
};

const effectiveOpacity = (element: Element, page: HTMLElement) => {
  let opacity = 1;
  let current: Element | null = element;
  while (current) {
    opacity *= number(styleFor(current).opacity, 1);
    if (current === page) break;
    current = current.parentElement;
  }
  return Math.max(0, Math.min(1, opacity));
};

const isHidden = (element: Element) => {
  const style = styleFor(element);
  return style.display === "none" || style.visibility === "hidden";
};

const borderRadius = (style: CSSStyleDeclaration, rect: BoxRect) => {
  const value = style.borderTopLeftRadius || "0";
  if (value.endsWith("%")) {
    return (number(value) / 100) * Math.min(rect.width, rect.height);
  }
  return number(value);
};

const transformedRect = (measure: ElementMeasure, radius = 0) =>
  transformPath(
    rectPath(
      measure.rect.x,
      measure.rect.y,
      measure.rect.width,
      measure.rect.height,
      radius,
    ),
    measure.matrix,
  );

const pushPath = (
  commands: VectorCommand[],
  data: string,
  options: {
    fill?: VectorColor;
    stroke?: VectorColor;
    strokeWidth?: number;
    dashArray?: number[];
    opacity: number;
    clips: string[];
  },
) => {
  if (!data || (!options.fill && !options.stroke)) return;
  commands.push({ kind: "path", data, ...options });
};

const borderDash = (style: string, width: number) => {
  if (style === "dashed") return [width * 3, width * 3];
  if (style === "dotted") return [width, width];
  return undefined;
};

const paintBox = (
  element: Element,
  measure: ElementMeasure,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  const style = styleFor(element);
  const { rect } = measure;
  if (rect.width <= 0 || rect.height <= 0) return;
  const radius = borderRadius(style, rect);
  const data = transformPath(
    rectPath(rect.x, rect.y, rect.width, rect.height, radius),
    measure.matrix,
  );
  const fill = parseColor(style.backgroundColor);
  const sides = ["Top", "Right", "Bottom", "Left"] as const;
  const borders = sides.map((side) => ({
    side,
    width: number(style[`border${side}Width` as const]),
    color: parseColor(style[`border${side}Color` as const]),
    style: style[`border${side}Style` as const],
  }));
  const visible = borders.filter(
    (border) => border.width > 0 && border.color && border.style !== "none",
  );
  const uniform = visible.length === 4 && visible.every(
    (border) =>
      border.width === visible[0].width &&
      border.style === visible[0].style &&
      JSON.stringify(border.color) === JSON.stringify(visible[0].color),
  );
  if (fill || (uniform && radius > 0)) {
    pushPath(commands, data, {
      fill,
      stroke: uniform && radius > 0 ? visible[0].color : undefined,
      strokeWidth: uniform ? visible[0].width : undefined,
      dashArray: uniform ? borderDash(visible[0].style, visible[0].width) : undefined,
      opacity,
      clips,
    });
  }
  if (visible.length && !(uniform && radius > 0)) {
    const lines: Record<string, string> = {
      Top: `M${rect.x} ${rect.y}L${rect.x + rect.width} ${rect.y}`,
      Right: `M${rect.x + rect.width} ${rect.y}L${rect.x + rect.width} ${rect.y + rect.height}`,
      Bottom: `M${rect.x + rect.width} ${rect.y + rect.height}L${rect.x} ${rect.y + rect.height}`,
      Left: `M${rect.x} ${rect.y + rect.height}L${rect.x} ${rect.y}`,
    };
    for (const border of visible) {
      pushPath(commands, transformPath(lines[border.side], measure.matrix), {
        stroke: border.color,
        strokeWidth: border.width,
        dashArray: borderDash(border.style, border.width),
        opacity,
        clips,
      });
    }
  }
};

const cssTextTransform = (text: string, transform: string) => {
  if (transform === "uppercase") return text.toUpperCase();
  if (transform === "lowercase") return text.toLowerCase();
  if (transform === "capitalize") return text.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
  return text;
};

const paintTextNode = async (
  node: Text,
  element: Element,
  measure: ElementMeasure,
  page: HTMLElement,
  pageRect: DOMRect,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  if (!node.data.trim()) return;
  const style = styleFor(element);
  const color = parseColor(style.color);
  if (!color) return;
  const doc = node.ownerDocument;
  const glyphs: { char: string; rect: DOMRect }[] = [];
  for (let offset = 0; offset < node.data.length; ) {
    const codePoint = node.data.codePointAt(offset);
    if (codePoint === undefined) break;
    const char = String.fromCodePoint(codePoint);
    const next = offset + char.length;
    const range = doc.createRange();
    range.setStart(node, offset);
    range.setEnd(node, next);
    const rect = range.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0 && !/[\r\n]/.test(char)) {
      glyphs.push({ char, rect });
    }
    offset = next;
  }
  if (!glyphs.length) return;

  const lines: { char: string; rect: DOMRect }[][] = [];
  for (const glyph of glyphs) {
    let line = lines.find(
      (candidate) => Math.abs(candidate[0].rect.top - glyph.rect.top) < 1,
    );
    if (!line) {
      line = [];
      lines.push(line);
    }
    line.push(glyph);
  }
  const fontSize = number(style.fontSize, 16);
  const bold = isBoldWeight(style.fontWeight);
  const metrics = await fontBaselineRatio(bold);

  for (const line of lines) {
    const left = Math.min(...line.map((glyph) => glyph.rect.left)) - pageRect.left;
    const right = Math.max(...line.map((glyph) => glyph.rect.right)) - pageRect.left;
    const top = Math.min(...line.map((glyph) => glyph.rect.top)) - pageRect.top;
    const lineHeight = Math.max(...line.map((glyph) => glyph.rect.height));
    const baseline =
      top +
      (lineHeight - (metrics.ascender - metrics.descender) * fontSize) / 2 +
      metrics.ascender * fontSize;
    for (const glyph of line) {
      const char = cssTextTransform(glyph.char, style.textTransform);
      if (!char.trim()) continue;
      const data = transformPath(
        await glyphToPath(char, {
          x: glyph.rect.left - pageRect.left,
          baseline,
          fontSize,
          fontWeight: style.fontWeight,
          fontStyle: style.fontStyle,
        }),
        measure.matrix,
      );
      pushPath(commands, data, { fill: color, opacity, clips });
    }

    const decorations = style.textDecorationLine.split(/\s+/);
    const decoration = (y: number) =>
      pushPath(
        commands,
        transformPath(`M${left} ${y}L${right} ${y}`, measure.matrix),
        {
          stroke: color,
          strokeWidth: Math.max(0.5, fontSize / 14),
          opacity,
          clips,
        },
      );
    if (decorations.includes("underline")) decoration(baseline + fontSize * 0.12);
    if (decorations.includes("line-through")) decoration(baseline - fontSize * 0.3);
  }
};

const imageBytes = async (image: HTMLImageElement) => {
  const src = image.currentSrc || image.src;
  if (!src) throw new Error("Cannot export an image without a source");
  const response = await fetch(src);
  if (!response.ok) throw new Error(`Unable to load image (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  const png = bytes[0] === 0x89 && bytes[1] === 0x50;
  const jpg = bytes[0] === 0xff && bytes[1] === 0xd8;
  if (png || jpg) return { bytes, format: png ? "png" as const : "jpg" as const, src };

  const canvas = image.ownerDocument.createElement("canvas");
  canvas.width = Math.max(1, image.naturalWidth);
  canvas.height = Math.max(1, image.naturalHeight);
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Unable to convert image for vector PDF");
  context.drawImage(image, 0, 0);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (value) => (value ? resolve(value) : reject(new Error("Image conversion failed"))),
      "image/png",
    ),
  );
  return { bytes: new Uint8Array(await blob.arrayBuffer()), format: "png" as const, src };
};

const objectPosition = (value: string) => {
  const [x = "50%", y = "50%"] = value.split(/\s+/);
  const parse = (part: string) => {
    if (part === "left" || part === "top") return 0;
    if (part === "right" || part === "bottom") return 1;
    if (part === "center") return 0.5;
    return part.endsWith("%") ? number(part) / 100 : 0.5;
  };
  return { x: parse(x), y: parse(y) };
};

const paintImage = async (
  image: HTMLImageElement,
  measure: ElementMeasure,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  const { bytes, format, src } = await imageBytes(image);
  const { rect } = measure;
  const style = styleFor(image);
  const naturalWidth = Math.max(1, image.naturalWidth);
  const naturalHeight = Math.max(1, image.naturalHeight);
  let scaleX = rect.width / naturalWidth;
  let scaleY = rect.height / naturalHeight;
  const containRatio = Math.min(rect.width / naturalWidth, rect.height / naturalHeight);
  if (style.objectFit === "contain" || style.objectFit === "cover" || style.objectFit === "scale-down") {
    const ratio = style.objectFit === "cover"
      ? Math.max(rect.width / naturalWidth, rect.height / naturalHeight)
      : style.objectFit === "scale-down"
        ? Math.min(1, containRatio)
        : containRatio;
    scaleX = ratio;
    scaleY = ratio;
  } else if (style.objectFit === "none") {
    scaleX = 1;
    scaleY = 1;
  }
  const width = naturalWidth * scaleX;
  const height = naturalHeight * scaleY;
  const position = objectPosition(style.objectPosition);
  const x = rect.x + (rect.width - width) * position.x;
  const y = rect.y + (rect.height - height) * position.y;
  const local = multiplyMatrix(
    translateMatrix(x, y + height),
    scaleMatrix(width, -height),
  );
  const ownClip = transformedRect(measure, borderRadius(style, rect));
  commands.push({
    kind: "image",
    bytes,
    format,
    matrix: multiplyMatrix(measure.matrix, local),
    opacity,
    clips: [...clips, ownClip],
    cacheKey: `${format}:${src}`,
  });
};

const svgNumber = (element: Element, name: string, fallback = 0) =>
  number(element.getAttribute(name), fallback);

const svgTransform = (element: Element): VectorMatrix => {
  try {
    const matrix = (element as SVGGraphicsElement).transform.baseVal.consolidate()?.matrix;
    return matrix ? matrixFromDom(matrix) : identityMatrix();
  } catch {
    return identityMatrix();
  }
};

const svgShapePath = (element: Element): string | undefined => {
  const tag = element.tagName.toLowerCase();
  if (tag === "path") return element.getAttribute("d") || undefined;
  if (tag === "rect") {
    return rectPath(
      svgNumber(element, "x"),
      svgNumber(element, "y"),
      svgNumber(element, "width"),
      svgNumber(element, "height"),
      Math.max(svgNumber(element, "rx"), svgNumber(element, "ry")),
    );
  }
  if (tag === "circle") {
    const radius = svgNumber(element, "r");
    return ellipsePath(svgNumber(element, "cx"), svgNumber(element, "cy"), radius, radius);
  }
  if (tag === "ellipse") {
    return ellipsePath(
      svgNumber(element, "cx"),
      svgNumber(element, "cy"),
      svgNumber(element, "rx"),
      svgNumber(element, "ry"),
    );
  }
  if (tag === "line") {
    return `M${svgNumber(element, "x1")} ${svgNumber(element, "y1")}L${svgNumber(element, "x2")} ${svgNumber(element, "y2")}`;
  }
  if (tag === "polyline" || tag === "polygon") {
    const points = (element.getAttribute("points") || "").trim().split(/[\s,]+/).map(Number);
    if (points.length < 4) return undefined;
    let data = `M${points[0]} ${points[1]}`;
    for (let i = 2; i < points.length - 1; i += 2) data += `L${points[i]} ${points[i + 1]}`;
    return data + (tag === "polygon" ? "Z" : "");
  }
  return undefined;
};

const withAlpha = (color: VectorColor | undefined, alpha: number) => {
  if (color) color.alpha *= Math.max(0, Math.min(1, alpha));
  return color;
};

const svgCoordinate = (element: Element, name: string, size: number) => {
  const value = element.getAttribute(name) || "0";
  return value.endsWith("%") ? (number(value) / 100) * size : number(value);
};

const paintSvgChildren = async (
  parent: Element,
  matrix: VectorMatrix,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
  viewportSize: { width: number; height: number },
) => {
  for (const element of Array.from(parent.children)) {
    const tag = element.tagName.toLowerCase();
    if (["defs", "title", "desc", "metadata", "style"].includes(tag)) continue;
    const style = styleFor(element);
    if (style.display === "none" || style.visibility === "hidden") continue;
    const nextMatrix = multiplyMatrix(matrix, svgTransform(element));
    const nextOpacity = opacity * number(style.opacity, 1);
    if (tag === "g" || tag === "svg") {
      await paintSvgChildren(element, nextMatrix, nextOpacity, clips, commands, viewportSize);
      continue;
    }
    if (tag === "text") {
      const text = element.textContent || "";
      if (!text.trim()) continue;
      const fontSize = number(style.fontSize, 16);
      const x = svgCoordinate(element, "x", viewportSize.width);
      let baseline = svgCoordinate(element, "y", viewportSize.height);
      if (/middle|central/.test(style.dominantBaseline)) baseline += fontSize * 0.35;
      const anchor = style.textAnchor || element.getAttribute("text-anchor") || "start";
      const width = await measureText(text, {
        fontSize,
        fontWeight: style.fontWeight,
        letterSpacing: style.letterSpacing === "normal" ? 0 : number(style.letterSpacing),
      });
      const adjustedX = anchor === "middle" ? x - width / 2 : anchor === "end" ? x - width : x;
      const data = transformPath(
        await textToPath(text, {
          x: adjustedX,
          baseline,
          fontSize,
          fontWeight: style.fontWeight,
          fontStyle: style.fontStyle,
        }),
        nextMatrix,
      );
      pushPath(commands, data, {
        fill: withAlpha(parseColor(style.fill) || parseColor("#000"), number(style.fillOpacity, 1)),
        opacity: nextOpacity,
        clips,
      });
      continue;
    }
    const data = svgShapePath(element);
    if (!data) {
      if (element.children.length) {
        await paintSvgChildren(element, nextMatrix, nextOpacity, clips, commands, viewportSize);
      }
      continue;
    }
    const strokeScale =
      style.vectorEffect === "non-scaling-stroke" ? 1 : matrixScale(nextMatrix);
    const strokeWidth = number(style.strokeWidth, 1) * strokeScale;
    pushPath(commands, transformPath(data, nextMatrix), {
      fill: withAlpha(parseColor(style.fill), number(style.fillOpacity, 1)),
      stroke: withAlpha(parseColor(style.stroke), number(style.strokeOpacity, 1)),
      strokeWidth,
      dashArray: style.strokeDasharray && style.strokeDasharray !== "none"
        ? style.strokeDasharray
            .split(/[\s,]+/)
            .map((part) => number(part) * strokeScale)
            .filter(Boolean)
        : undefined,
      opacity: nextOpacity,
      clips,
    });
  }
};

const paintSvg = async (
  svg: SVGSVGElement,
  measure: ElementMeasure,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  const { rect } = measure;
  const viewBox = (svg.getAttribute("viewBox") || "").trim().split(/[\s,]+/).map(Number);
  const hasViewBox = viewBox.length === 4 && viewBox.every(Number.isFinite) && viewBox[2] > 0 && viewBox[3] > 0;
  const viewportSize = hasViewBox
    ? { width: viewBox[2], height: viewBox[3] }
    : {
        width: svgNumber(svg, "width", rect.width) || rect.width,
        height: svgNumber(svg, "height", rect.height) || rect.height,
      };
  let viewport = translateMatrix(rect.x, rect.y);
  if (hasViewBox) {
    const ratio = Math.min(rect.width / viewBox[2], rect.height / viewBox[3]);
    const offsetX = (rect.width - viewBox[2] * ratio) / 2;
    const offsetY = (rect.height - viewBox[3] * ratio) / 2;
    viewport = multiplyMatrix(
      viewport,
      multiplyMatrix(
        translateMatrix(offsetX, offsetY),
        multiplyMatrix(scaleMatrix(ratio), translateMatrix(-viewBox[0], -viewBox[1])),
      ),
    );
  }
  await paintSvgChildren(
    svg,
    multiplyMatrix(measure.matrix, viewport),
    opacity,
    clips,
    commands,
    viewportSize,
  );
};

const backgroundUrl = (value: string) => {
  if (!value || value === "none") return "";
  const match = value.match(/url\(\s*["']?(.*?)["']?\s*\)/i);
  return match?.[1]?.trim() || "";
};

const loadBackgroundImage = async (element: Element, src: string) => {
  const image = element.ownerDocument.createElement("img");
  image.crossOrigin = "anonymous";
  image.src = src;
  if (typeof image.decode === "function") {
    await image.decode();
  } else if (!image.complete) {
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("Background image load failed"));
    });
  }
  return image;
};

const backgroundTileSize = (
  style: CSSStyleDeclaration,
  rect: BoxRect,
  naturalWidth: number,
  naturalHeight: number,
) => {
  const value = style.backgroundSize || "auto";
  if (value === "contain" || value === "cover") {
    const ratios = [rect.width / naturalWidth, rect.height / naturalHeight];
    const ratio = value === "contain" ? Math.min(...ratios) : Math.max(...ratios);
    return { width: naturalWidth * ratio, height: naturalHeight * ratio };
  }
  const parts = value.split(/\s+/);
  const parsePart = (part: string, size: number, natural: number) => {
    if (!part || part === "auto") return 0;
    if (part.endsWith("%")) return (number(part) / 100) * size;
    return number(part);
  };
  let width = parsePart(parts[0], rect.width, naturalWidth);
  let height = parsePart(parts[1], rect.height, naturalHeight);
  if (width <= 0 && height <= 0) return { width: naturalWidth, height: naturalHeight };
  if (width <= 0) width = (height / naturalHeight) * naturalWidth;
  if (height <= 0) height = (width / naturalWidth) * naturalHeight;
  return { width, height };
};

const backgroundAxis = (
  start: number,
  size: number,
  tile: number,
  mode: string,
  position: number,
) => {
  if (mode === "round") {
    const count = Math.max(1, Math.round(size / tile));
    const length = size / count;
    return Array.from({ length: count }, (_, index) => ({
      position: start + index * length,
      length,
    }));
  }
  if (mode === "space") {
    const count = Math.max(1, Math.floor(size / tile));
    const gap = (size - count * tile) / (count + 1);
    return Array.from({ length: count }, (_, index) => ({
      position: start + gap + index * (tile + gap),
      length: tile,
    }));
  }
  if (mode === "no-repeat") {
    return [{ position: start + (size - tile) * position, length: tile }];
  }
  const base = start + (size - tile) * position;
  const first = start + ((base - start) % tile) - tile;
  const values: { position: number; length: number }[] = [];
  for (let current = first; current < start + size; current += tile) {
    values.push({ position: current, length: tile });
  }
  return values;
};

const backgroundTiles = (
  style: CSSStyleDeclaration,
  rect: BoxRect,
  width: number,
  height: number,
) => {
  if (width <= 0 || height <= 0) return [];
  const position = objectPosition(style.backgroundPosition);
  const repeat = style.backgroundRepeat || "repeat";
  let [xMode = "repeat", yMode = xMode] = repeat.split(/\s+/);
  if (repeat === "repeat-x") [xMode, yMode] = ["repeat", "no-repeat"];
  if (repeat === "repeat-y") [xMode, yMode] = ["no-repeat", "repeat"];
  const xs = backgroundAxis(rect.x, rect.width, width, xMode, position.x);
  const ys = backgroundAxis(rect.y, rect.height, height, yMode, position.y);
  const tiles: { x: number; y: number; width: number; height: number }[] = [];
  for (const y of ys) {
    for (const x of xs) {
      if (tiles.length >= 10_000) return tiles;
      tiles.push({ x: x.position, y: y.position, width: x.length, height: y.length });
    }
  }
  return tiles;
};

const decodeSvgDataUrl = (src: string) => {
  const comma = src.indexOf(",");
  if (comma < 0) return "";
  const metadata = src.slice(0, comma);
  const data = src.slice(comma + 1);
  if (metadata.includes("base64")) {
    const binary = globalThis.atob(data);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  }
  return decodeURIComponent(data);
};

const paintSvgBackground = async (
  element: Element,
  measure: ElementMeasure,
  src: string,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  const markup = decodeSvgDataUrl(src);
  if (!markup) return;
  const win = windowFor(element);
  const parsed = new win.DOMParser().parseFromString(markup, "image/svg+xml");
  if (parsed.querySelector("parsererror")) return;
  const svg = element.ownerDocument.importNode(parsed.documentElement, true) as unknown as SVGSVGElement;
  svg.style.cssText = "position:fixed;left:-100000px;top:0;width:1px;height:1px;pointer-events:none";
  element.ownerDocument.body.appendChild(svg);
  try {
    const style = styleFor(element);
    const naturalWidth = svgNumber(svg, "width", measure.rect.width) || measure.rect.width;
    const naturalHeight = svgNumber(svg, "height", measure.rect.height) || measure.rect.height;
    const size = backgroundTileSize(style, measure.rect, naturalWidth, naturalHeight);
    const tileClips = [...clips, transformedRect(measure, borderRadius(style, measure.rect))];
    for (const tile of backgroundTiles(style, measure.rect, size.width, size.height)) {
      await paintSvg(
        svg,
        {
          rect: { x: tile.x, y: tile.y, width: tile.width, height: tile.height },
          matrix: measure.matrix,
        },
        opacity,
        tileClips,
        commands,
      );
    }
  } finally {
    svg.remove();
  }
};

const paintRasterBackground = async (
  element: Element,
  measure: ElementMeasure,
  src: string,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  const image = await loadBackgroundImage(element, src);
  const { bytes, format } = await imageBytes(image);
  const style = styleFor(element);
  const size = backgroundTileSize(
    style,
    measure.rect,
    Math.max(1, image.naturalWidth),
    Math.max(1, image.naturalHeight),
  );
  const tileClips = [...clips, transformedRect(measure, borderRadius(style, measure.rect))];
  for (const tile of backgroundTiles(style, measure.rect, size.width, size.height)) {
    const local = multiplyMatrix(
      translateMatrix(tile.x, tile.y + tile.height),
      scaleMatrix(tile.width, -tile.height),
    );
    commands.push({
      kind: "image",
      bytes,
      format,
      matrix: multiplyMatrix(measure.matrix, local),
      opacity,
      clips: tileClips,
      cacheKey: `${format}:${src}`,
    });
  }
};

const paintBackground = async (
  element: Element,
  measure: ElementMeasure,
  opacity: number,
  clips: string[],
  commands: VectorCommand[],
) => {
  const src = backgroundUrl(styleFor(element).backgroundImage);
  if (!src) return;
  try {
    if (src.startsWith("data:image/svg+xml")) {
      await paintSvgBackground(element, measure, src, opacity, clips, commands);
    } else {
      await paintRasterBackground(element, measure, src, opacity, clips, commands);
    }
  } catch (error) {
    console.warn("[Vector PDF] background skipped", error);
  }
};

const paintElement = async (
  element: Element,
  page: HTMLElement,
  pageRect: DOMRect,
  measures: Map<Element, ElementMeasure>,
  clips: string[],
  commands: VectorCommand[],
) => {
  if (isHidden(element)) return;
  const measure = measures.get(element);
  if (!measure) return;
  const opacity = effectiveOpacity(element, page);
  if (opacity <= 0) return;

  if (element.namespaceURI === SVG_NS && element.tagName.toLowerCase() === "svg") {
    await paintSvg(element as SVGSVGElement, measure, opacity, clips, commands);
    return;
  }

  paintBox(element, measure, opacity, clips, commands);
  await paintBackground(element, measure, opacity, clips, commands);
  if (element.tagName === "IMG") {
    try {
      await paintImage(element as HTMLImageElement, measure, opacity, clips, commands);
    } catch (error) {
      console.warn("[Vector PDF] image skipped", error);
    }
    return;
  }

  for (const node of Array.from(element.childNodes)) {
    if (node.nodeType === node.TEXT_NODE) {
      await paintTextNode(node as Text, element, measure, page, pageRect, opacity, clips, commands);
    }
  }

  const style = styleFor(element);
  const radius = borderRadius(style, measure.rect);
  const childClips =
    /hidden|clip/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)
      ? [...clips, transformedRect(measure, radius)]
      : clips;
  const children = Array.from(element.children)
    .map((child, index) => ({ child, index, z: number(styleFor(child).zIndex) }))
    .sort((a, b) => a.z - b.z || a.index - b.index);
  for (const { child } of children) {
    await paintElement(child, page, pageRect, measures, childClips, commands);
  }
};

export const domPagesToVectorScene = async (
  pages: HTMLElement[],
): Promise<VectorScene> => {
  const result: VectorPage[] = [];
  for (const page of pages) {
    const measures = prepareMeasures(page);
    const pageRect = page.getBoundingClientRect();
    const width = page.offsetWidth || pageRect.width;
    const height = page.offsetHeight || pageRect.height;
    const commands: VectorCommand[] = [];
    const pageClip = rectPath(0, 0, width, height);
    await paintElement(page, page, pageRect, measures, [pageClip], commands);
    result.push({ width, height, commands });
  }
  return { pages: result };
};
