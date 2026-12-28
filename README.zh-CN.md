# 🩺 agent-ctx-doctor（中文说明）

[![CI](https://github.com/shuaigeshangba/agent-ctx-doctor/actions/workflows/ci.yml/badge.svg)](https://github.com/shuaigeshangba/agent-ctx-doctor/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/agent-ctx-doctor.svg)](https://www.npmjs.com/package/agent-ctx-doctor)
[![npm downloads](https://img.shields.io/npm/dt/agent-ctx-doctor.svg)](https://www.npmjs.com/package/agent-ctx-doctor)
[![Platforms](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-007ec6.svg)](https://github.com/shuaigeshangba/agent-ctx-doctor/releases)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-blue.svg)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)

> **面向 AI 编程助手（`Codex CLI`、`Claude Code`、`Cursor`、`Gemini CLI`）与本地宿主机的「双维度实时健康监控 + 防降智检测与一键自愈」开源工具包。**

[English](./README.md) | [简体中文](./README.zh-CN.md) | [版本日志](./CHANGELOG.md) | [安全说明](./SECURITY.md)

<p align="center">
  <img src="https://raw.githubusercontent.com/shuaigeshangba/agent-ctx-doctor/main/docs/terminal-preview.svg" alt="agent-ctx-doctor 双维度体检终端示意图" width="880" />
</p>

很多开发者在使用 AI 编程助手时都会遇到突然**“降智”**的情况：明明写在 `AGENTS.md` 里的规范完全不听、同一个报错死循环改四五遍、单轮疯狂吞噬每周 Token 额度、或者执行终端命令频频卡死超时。

在真实工程环境中，AI 编程体验劣化由**两个维度共同决定**：
1. **维度一：Agent 认知与上下文健康度（防降智维度）**
   - `AGENTS.md` 超过 OpenAI Codex CLI 的 **32 KiB (`32,768 Bytes`) 红线被静默截断**、代码块未闭合或存在互相矛盾的规则；
   - 未配置 `.codexignore` / `.claudeignore`，导致 `dist/`、Unity `Library/`、超大 `lock` 文件污染检索，代码信噪比（SNR）暴跌；
   - 配置文件意外降级（如 `reasoning_effort = "low"`），或长会话累积超 10 万 Token 引发注意力衰减与改错死循环（Context Rot）。
2. **维度二：电脑宿主机实时健康度（算力与环境维度）**
   - 本机 CPU 满载热节流、内存吃紧触发 SSD Swap 频繁换页抖动、磁盘剩余空间不足；
   - 后台残留十几个孤儿 MCP Server / 语言服务器（`tsserver`、`pyright`、`rust-analyzer`）/ 无头浏览器抢占内存；
   - 到 AI API 网关的网络延迟过高或抖动断流。

**`agent-ctx-doctor`** 零外部运行时依赖（`v0.5.2`），同时支持 **Windows 原生置顶悬浮桌面版（`AI健康小医生.exe` + 右下角系统托盘常驻）** 与 **macOS 原生置顶悬浮桌面版（`AI健康小医生.app` + 顶部菜单栏常驻）**——平时极简显示不打扰，异常时脉冲告警按需展开；新增 **开发机满盘「大缓存刺客」只读透视雷达（`caches` / 悬浮窗一键扫描 Xcode、Unity、npm、大模型权重等 20+ 类缓存并定位到访达/资源管理器安全瘦身）与温度/内存迷你趋势折线**；同时支持 **`<0.05s` Git 提交前防降智守卫钩子（`guard --install`）**、**Mac / Win 显卡 GPU 负载与显存、芯片实时温度（CPU / GPU / NVMe 闪存 °C）、SSD 固态硬盘 SMART 寿命与写放大折寿监测**、**Unity / Godot / Unreal 游戏大工程无损防爆（保留 `.unity` 与 `.meta` GUID 引用检索）**与**一键自愈满血恢复**（安装包可直接从 [GitHub Releases](https://github.com/shuaigeshangba/agent-ctx-doctor/releases) 下载）。

<p align="center">
  <img src="https://raw.githubusercontent.com/shuaigeshangba/agent-ctx-doctor/main/docs/gui-preview.svg" alt="agent-ctx-doctor v0.2.0 可视化程序版界面" width="880" />
</p>

## 快速上手

```bash
# 1. 启动可视化程序版图形界面（100% 纯本地 127.0.0.1 离线运行，支持中英切换与一键自愈；也可直接双击 launchers/ 下的 Mac/Win 启动器）
npx agent-ctx-doctor ui

# 2. 终端一键双维度体检（Agent 防降智健康度 + 电脑实时健康度）
npx agent-ctx-doctor

# 3. 开启实时双维度动态监控大屏（每 2 秒刷新，附带 API 网关延迟探测）
npx agent-ctx-doctor live --net

# 4. 一键自愈解决降智：自动生成 .codexignore/.claudeignore、模块化拆分超长 AGENTS.md、生成满血交接锚点
npx agent-ctx-doctor fix --init-agents

# 5. 只读扫描本机 20+ 类大型开发/引擎/大模型缓存占用，释放 SSD 空间消除写放大折寿
npx agent-ctx-doctor caches

# 6. 安装 <0.05 秒 Git pre-commit 提交前防降智守卫（拦截 >32 KiB 截断、自相矛盾指令与未闭合代码块；支持 --uninstall 一键无损卸载）
npx agent-ctx-doctor guard --install

# 6. 运行“真假降智”金丝雀探针（离线死循环诊断 + 可选在线 API 多重约束推理实测）
npx agent-ctx-doctor probe

# 7. 当长会话开始胡言乱语时，3 秒浓缩 ~1200 Token 干净工程状态到 CONTEXT_HANDOFF.md 开新会话满血继续
npx agent-ctx-doctor handoff --note "继续完成登录态刷新单测"

# 8. 导出自动脱敏个人目录路径（~）的 Markdown 体检摘要（支持 --fail-under 分数门禁接入 GitHub Actions）
npx agent-ctx-doctor check --markdown --fail-under 70
```

## 内置 MCP Server 接入

支持直接作为标准 `stdio` MCP 服务挂载到 Codex CLI、Claude Code 与 Cursor，让 AI 在感觉卡壳时调用 `check_dual_health`、`heal_workspace_context` 和 `create_fresh_handoff` 自我体检与修复。配置示例详见英文主文档 [README.md](./README.md)。
