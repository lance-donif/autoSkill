# 页面网格线测量

在浏览器页面中测量控件、文字和表格的对齐情况。

## 接口

- 调用 `window.__gridlines({ draw, containers })`，可用 CSS 选择器指定测量容器。每个符合条件的容器返回一项，包含基准线、行、偏离项和表格列的测量结果。默认选择器可从 `window.__gridlines.containers` 读取。[probe.js:window.__gridlines]

## 不变量

- 仅测量宽度大于 120 像素、高度大于 24 像素且可见的容器。普通行的水平基准取整像素坐标的众数，允许偏差 1 像素。[probe.js:window.__gridlines]
- 表格按单元格的 `colSpan` 推算列号。左对齐列分别检查文字与边框的起点，右对齐列检查末端，居中列跳过水平检查。[probe.js:measureTables]

## 副作用

- 加载脚本会注册页面全局函数。每次测量先删除文档中带 `data-gridline` 属性的元素。默认向页面添加辅助线；传入 `draw: false` 仍会清除旧线。[probe.js:window.__gridlines]

## 验证

在仓库根目录运行 `npm test`。
