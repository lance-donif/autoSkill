// Resolved element handles can span nested frames. Their boxes use main viewport coordinates.
export async function dragBetween(page, source, target) {
  const [from, to] = await Promise.all([source.boundingBox(), target.boundingBox()]);
  if (!from || !to) throw new Error('拖拽起点或终点已不可见');
  const fx = from.x + from.width / 2;
  const fy = from.y + from.height / 2;
  const tx = to.x + to.width / 2;
  const ty = to.y + to.height / 2;
  const isHtml5 = await source
    .evaluate((el) => Boolean(el?.draggable || el?.closest?.('[draggable="true"]')))
    .catch(() => false);
  if (isHtml5 && typeof source.dragTo === 'function') {
    await source.dragTo(target);
    return;
  }
  await page.mouse.move(fx, fy);
  await page.mouse.down();
  try {
    await page.mouse.move(tx, ty, { steps: 16 });
    await page.mouse.move(tx, ty);
  } finally {
    await page.mouse.up();
  }
  if (isHtml5 && typeof source.evaluate === 'function') {
    await source.evaluate((srcEl, dstEl) => {
      if (!srcEl || !dstEl) return;
      const dragNode = srcEl.draggable ? srcEl : (srcEl.closest('[draggable="true"]') || srcEl);
      const dt = new DataTransfer();
      const fire = (node, type, x, y) => node.dispatchEvent(
        new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: x, clientY: y }),
      );
      const sr = dragNode.getBoundingClientRect();
      const tr = dstEl.getBoundingClientRect();
      if (fire(dragNode, 'dragstart', sr.left + sr.width / 2, sr.top + sr.height / 2)) {
        fire(dstEl, 'dragenter', tr.left + tr.width / 2, tr.top + tr.height / 2);
        fire(dstEl, 'dragover', tr.left + tr.width / 2, tr.top + tr.height / 2);
        fire(dstEl, 'drop', tr.left + tr.width / 2, tr.top + tr.height / 2);
      }
      fire(dragNode, 'dragend', tr.left + tr.width / 2, tr.top + tr.height / 2);
    }, target).catch(() => undefined);
  }
}
