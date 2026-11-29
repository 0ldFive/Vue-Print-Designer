<script setup lang="ts">
import { onMounted, watch, ref, nextTick, computed, inject } from "vue";
import type { PrintElement } from "@/types";
import { useDesignerStore } from "@/stores/designer";
import { normalizeVariableKey } from "@/utils/variables";
const props = defineProps<{
  element: PrintElement;
}>();

const store = useDesignerStore();
const registerRenderTask = inject<((task: Promise<void>) => void) | null>(
  "registerRenderTask",
  null,
);

const barcodeRef = ref<SVGSVGElement | null>(null);

const resolvedContent = computed(() => {
  const variable = props.element.variable || "";
  if (store.isExporting && variable) {
    const key = normalizeVariableKey(variable);
    if (
      key &&
      (store as any).variables &&
      Object.prototype.hasOwnProperty.call((store as any).variables, key)
    ) {
      const value = (store as any).variables[key];
      if (value !== undefined && value !== null) {
        return String(value);
      }
    }
    if (key && Object.prototype.hasOwnProperty.call(store.testData, key)) {
      const value = store.testData[key];
      if (value !== undefined && value !== null) {
        return String(value);
      }
    }
  }

  // 即使不是导出模式，只要有 testData 并且有匹配的 variable，就展示 testData
  if (!store.isExporting && props.element.variable) {
    const key = normalizeVariableKey(props.element.variable);
    if (key && Object.prototype.hasOwnProperty.call(store.testData, key)) {
      const value = store.testData[key];
      if (value !== undefined && value !== null) {
        return String(value);
      }
    }
  }

  return props.element.variable || props.element.content || "12345678";
});

const renderBarcode = async () => {
  const svg = barcodeRef.value;
  if (!svg) return;
  svg.replaceChildren();
  try {
    const jsBarcodeModule = await import("jsbarcode");
    const JsBarcode = (jsBarcodeModule as any)?.default || jsBarcodeModule;
    const content = resolvedContent.value;
    const style = props.element.style as any;

    JsBarcode(svg, content, {
      format: style.barcodeFormat || "CODE128",
      lineColor: style.color || "#000000",
      width: Number(style.barcodeWidth) || 2,
      height: Number(style.barcodeHeight) || 40,
      displayValue: style.showText !== false && style.showText !== "false",
      fontOptions: style.fontOptions || "",
      font: style.font || "monospace",
      textAlign: style.textAlign || "center",
      textPosition: style.textPosition || "bottom",
      textMargin: Number(style.textMargin) || 2,
      fontSize: Number(style.fontSize) || 20,
      background: "transparent",
      margin: Number(style.margin) || 0,
    });

    const svgLength = (value: string | null, fallback: number) => {
      const parsed = Number.parseFloat(value || "");
      return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
    };
    const width = svgLength(svg.getAttribute("width"), 100);
    const height = svgLength(svg.getAttribute("height"), 100);
    svg.setAttribute("viewBox", `0 0 ${width} ${height}`);
    svg.setAttribute("width", "100%");
    svg.setAttribute("height", "100%");
  } catch (e) {
    svg.replaceChildren();
    console.error("Barcode render error", e);
    throw e;
  }
};

const scheduleRender = () => {
  const task = nextTick().then(renderBarcode);
  if (registerRenderTask) registerRenderTask(task);
  else task.catch(() => undefined);
};

onMounted(scheduleRender);

watch(
  () => [
    props.element.content,
    props.element.variable,
    props.element.style,
    props.element.width,
    props.element.height,
    store.isExporting,
    store.testData,
    (store as any).variables,
  ],
  scheduleRender,
  { deep: true },
);
</script>

<script lang="ts">
import type { ElementPropertiesSchema } from "@/types";
export const elementPropertiesSchema: ElementPropertiesSchema = {
  sections: [
    {
      title: "properties.section.content",
      tab: "properties",
      fields: [
        {
          label: "properties.label.content",
          type: "text",
          target: "element",
          key: "content",
          placeholder: "properties.label.barcodeContentPlaceholder",
        },
        {
          label: "properties.label.variable",
          type: "text",
          target: "element",
          key: "variable",
          placeholder: "@variable",
        },
      ],
    },
    {
      title: "properties.section.barcodeSettings",
      tab: "style",
      fields: [
        {
          label: "properties.label.format",
          type: "select",
          target: "style",
          key: "barcodeFormat",
          options: [
            { label: "properties.option.code128", value: "CODE128" },
            { label: "properties.option.ean13", value: "EAN13" },
            { label: "properties.option.upc", value: "UPC" },
            { label: "properties.option.code39", value: "CODE39" },
            { label: "properties.option.itf14", value: "ITF14" },
            { label: "properties.option.msi", value: "MSI" },
            { label: "properties.option.pharmacode", value: "pharmacode" },
          ],
        },
        {
          label: "properties.label.showText",
          type: "select",
          target: "style",
          key: "showText",
          options: [
            { label: "properties.option.yes", value: true },
            { label: "properties.option.no", value: false },
          ],
        },
        {
          label: "properties.label.color",
          type: "color",
          target: "style",
          key: "color",
        },
        {
          label: "properties.label.lineWidth",
          type: "number",
          target: "style",
          key: "barcodeWidth",
          placeholder: "2",
        },
        {
          label: "properties.label.barcodeHeight",
          type: "number",
          target: "style",
          key: "barcodeHeight",
          placeholder: "40",
        },
        {
          label: "properties.label.margin",
          type: "number",
          target: "style",
          key: "margin",
          placeholder: "0",
        },
        {
          label: "properties.label.fontSize",
          type: "number",
          target: "style",
          key: "fontSize",
          placeholder: "20",
        },
        {
          label: "properties.label.textPosition",
          type: "select",
          target: "style",
          key: "textPosition",
          options: [
            { label: "properties.option.bottom", value: "bottom" },
            { label: "properties.option.top", value: "top" },
          ],
        },
        {
          label: "properties.label.textAlign",
          type: "select",
          target: "style",
          key: "textAlign",
          options: [
            { label: "properties.option.left", value: "left" },
            { label: "properties.option.center", value: "center" },
            { label: "properties.option.right", value: "right" },
          ],
        },
      ],
    },
  ],
};
</script>

<template>
  <div class="w-full h-full flex items-center justify-center overflow-hidden">
    <svg
      ref="barcodeRef"
      class="w-full h-full pointer-events-none"
      role="img"
    />
  </div>
</template>
