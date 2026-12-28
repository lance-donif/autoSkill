# 从首页点击进入文章并截图

按实际页面替换地址和定位。项目已存在时跳过添加。重录换录制 ID，重跑换运行 ID。

```sh
autoskill project list
autoskill project add docs "知识库" https://docs.example.org
autoskill record start rec1 docs diagram "核对在线检索流程"
autoskill record step rec1 goto https://docs.example.org/
autoskill pw open https://docs.example.org/
autoskill pw snapshot --raw
autoskill pw eval 'Array.from(document.links).filter(a => a.textContent.trim() === "知识检索").map(a => a.getAttribute("href"))'
autoskill pw click 'a[href="/guide"]'
autoskill record step rec1 click css 'a[href="/guide"]'
autoskill pw snapshot --raw
autoskill pw eval 'document.querySelectorAll("figure#online").length'
```

确认只匹配一个元素且包含目标图文后继续。

```sh
autoskill record step rec1 assert_text css "figure#online figcaption" "在线检索流程"
autoskill record step rec1 screenshot css "figure#online"
autoskill record step rec1 assert_visible css "figure#online svg"
autoskill record stop rec1
autoskill pw close
autoskill replay docs diagram run1
autoskill report docs
```

核对第 4 步的 PNG 包含图注、图形和完整文字。
