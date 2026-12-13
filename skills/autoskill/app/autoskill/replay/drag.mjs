// Resolved element handles can span nested frames. Their boxes use main viewport coordinates.
export async function dragBetween(page, source, target) {
  const [from, to] = await Promise.all([source.boundingBox(), target.boundingBox()]);
  if (!from || !to) throw new Error('拖拽起点或终点已不可见');
  const x = to.x + to.width / 2;
  const y = to.y + to.height / 2;
  await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
  await page.mouse.down();
  try {
    await page.mouse.move(x, y, { steps: 16 });
    await page.mouse.move(x, y);
  } finally {
    await page.mouse.up();
  }
}
