# 按任务选择命令

ID 用 1 到 64 位英文字母、数字、点、下划线或连字符，不能是单独的点或双点。网址和含空格的参数用引号包住。

查项目、用例和录制

```text
autoskill project list
autoskill context 项目ID
autoskill case list 项目ID
autoskill case show 项目ID 用例ID
autoskill record status 项目ID
```

全站回归按范围逐页盘点，优先验证关键状态变化，补充边界值、非法输入和异常恢复。单页任务直接录制。

```text
autoskill inventory scan 项目ID 页面ID 网址
autoskill inventory list 项目ID
```

查询和记录测试经验

```text
autoskill kb list 项目ID
autoskill kb search 项目ID 关键词
autoskill kb scrub "待脱敏文本"
autoskill kb upsert 项目ID 分类 "标题" "脱敏内容"
```

仅在明确要求删除并核对范围后执行。删除项目会同时删除关联的用例和运行。

```text
autoskill kb delete 条目ID
autoskill case delete 项目ID 用例ID
autoskill project delete 项目ID
```

仅导出用 `autoskill report 项目ID 输出目录`。查其他参数用 `autoskill help` 或 `autoskill record help`。
