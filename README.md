# dsh-bench

面向 Harness Bench 的 DeepSeek Harness（dsh）命令行 Agent 适配源码。

## 调用契约

Runner 通过以下形式调用 Agent：

```text
dsh --baseurl <模型服务地址> --key <临时密钥> prompt "<完整题面>"
```

Agent 使用非流式 Chat Completions 请求和 `Authorization: Bearer <key>` 鉴权，结束时输出 Harness Bench 要求的 `hb_result` JSON，并保存运行轨迹与题目产物。

## 目录说明

- `src/hb-dsh.mjs`：单次 headless 运行入口；解析参数/环境变量、安装 skills、生成 dsh profile、转换 JSONL 轨迹、收集产物并输出最终结果。
- `src/llm-bench-gateway.mjs`：Bench 模型网关适配层，负责非流式请求、鉴权、代理和证书环境继承。
- `src/search-core.mjs`：批量检索与搜索结果合并。
- `src/page-core.mjs`：网页正文、链接和图片提取，包含社交页面镜像/重试逻辑。
- `src/bench-web.mjs`：供 dsh 调用的网页打开、文件下载、图片读取等扩展工具。
- `src/media-core.mjs`：图片和多媒体处理辅助逻辑。
- `src/dsh_launcher.cs`：Windows 启动器，通过临时 UTF-8 文件和环境变量传递完整题面，避免引号、换行和中文参数被命令行截断。
- `skills/deep-web-research/`：多轮多源深度检索流程。
- `skills/image-reading/`：截图、榜单和图表读取流程。
- `skills/crypto-cipher-solver/`：古典密码自动求解说明与 `solver.py`。
- `bin/dsh.exe`：由 `src/dsh_launcher.cs` 编译得到的 Windows 启动器。

## 启动器编译

如需重新编译 `bin/dsh.exe`，可在 Windows 上使用 .NET Framework 编译器：

```powershell
C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe `
  /nologo /target:exe /out:bin\dsh.exe src\dsh_launcher.cs
```

当前启动器和 wrapper 中保留了本机 DeepSeek Harness 安装路径；迁移到其他机器时，需要按实际安装位置调整 `src/dsh_launcher.cs`、`src/hb-dsh.mjs`，或通过 `HB_DSH_EXE`、`HB_DSH_CLI_JS` 等环境变量覆盖运行时路径。

## 设计约束

Agent 内部不设置强制中断 LLM 的倒计时器。外部网络、模型请求或工具异常会作为错误上下文返回给模型，由模型决定重试、换路或收尾，避免请求被强行截断后丢失结尾和 usage 记录。