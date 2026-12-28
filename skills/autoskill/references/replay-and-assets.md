# 接口与压测

`autoskill case add-api 项目ID 用例ID "标题" 方法 完整网址 状态码 "预期响应片段"`。支持 GET、POST、PUT、PATCH、DELETE。请求体作为最后一个参数传入。

响应按字面匹配，断言业务字段和值，负例核对错误码和错误内容。以下示例仅在项目缺失时执行添加。

```sh
autoskill project list
autoskill project add docs "知识库" https://docs.example.org
autoskill case add-api docs ready "服务就绪" GET https://docs.example.org/api/status 200 '"state":"ready"'
autoskill replay docs ready run2
autoskill report docs
```

仅对获准压测且有响应断言的 GET 用例执行 `autoskill load 项目ID 用例ID 请求数 并发数`。请求数 1 到 100，并发数 1 到 4 且不超过请求数。报告成功数、失败数、`p95_us` 和 `first_error`。压测结果单独交付，不能用功能回放结果代替。
