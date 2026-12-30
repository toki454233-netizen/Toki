// 从主进程收图片和数字文件，算完把结果交回去。这里能用的只有 bridge 这两个方法。
let current = null;
const ready = async (mode, model) => {
  if (current && current.name === mode) return current;
  if (current) { current.destroy(); current = null; }
  const up = await create(mode, parseModel(model.slice().buffer, MODES[mode]));
  try { up.check = await selfCheck(up); } catch (e) { up.destroy(); throw e; }
  current = up;
  return up;
};
bridge.onJob(async ({ id, mode, model, image, type }) => {
  try {
    const up = await ready(mode, model);
    if (!image) return bridge.reply({ id, ok: true, check: up.check, half: up.half, vendor: up.vendor });
    const bmp = await createImageBitmap(new Blob([image]));
    const { canvas, diff } = await upscale(up, bmp, (p) => bridge.reply({ id, progress: p }));
    const blob = await canvas.convertToBlob({ type, quality: 0.95 });
    bridge.reply({ id, ok: true, width: canvas.width, height: canvas.height, diff, vendor: up.vendor, data: new Uint8Array(await blob.arrayBuffer()) });
  } catch (e) {
    bridge.reply({ id, ok: false, error: String((e && e.message) || e).slice(0, 300) });
  }
});
