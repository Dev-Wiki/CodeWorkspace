# HARNESS — 项目构建与验证契约

本文件是项目构建、验证和执行环境的唯一事实源。
它定义可执行命令、运行条件和验证边界，不替代 `AGENTS.md` 中的行为、安全与修改约束。

## 项目类型
Node.js CommonJS 多仓库命令行工具

## 编译与启动问题排查
- **WorkingDirectory**（工作目录）：仓库根目录
- **RecommendedTerminal**（建议终端）：PowerShell（Windows）或项目兼容 shell
- **CanRunBuildHere**（当前环境能否构建）：unknown
- **BuildCommand**（构建命令）：N/A
- **Reason**（原因）：项目无独立编译或打包步骤

## 自动识别构建命令候选

- **build**: `N/A`
- **test**: `npm run harness:test`
- **quick**: `npm run harness:quick`
- **bugfix**: `npm run harness:bugfix`
- **full**: `npm run harness:full`

## 已确认命令（人工维护）

- **build**: `N/A`（项目无独立编译或打包步骤）
- **test**: `npm run harness:test`
- **quick**: `npm run harness:quick`
- **bugfix**: `npm run harness:bugfix`
- **full**: `npm run harness:full`

以上命令均在仓库根目录执行，适用于 Node.js CommonJS CLI，设备要求为 `none`。命令入口由 `package.json` 维护；测试使用 Node.js 内置 test runner，不依赖额外测试框架。

复杂项目可为同一 Purpose 维护多条已确认记录。每条记录使用 `Purpose / Command / WorkingDirectory / Platform / Variant / Preconditions / DeviceRequirement / Shell / Environment / Evidence / Status`；简单项目继续使用上面的单值字段。

## 高风险目录
- `src/` 包含配置读取、路径推断和命令参数处理。
- `src/git/` 涉及 Git 子进程、工作树写入、目录清理和恢复。

## 禁改区域
- bin: 构建产物

## 版本控制元数据保护

`.git/` 属于禁改区域，禁止直接编辑版本控制元数据。

## 自动识别候选
- 项目使用 Node.js 内置测试运行器。快速验证检查语法，缺陷修复验证运行测试，完整验证包含两者。
- 本地 Git 测试使用临时目录，覆盖嵌套仓库、失败补偿、并发限制和进程中断。

## 需人工确认
- 在共享环境执行配置前，核实局部和全局 `.codews` 的来源及继承链中 Shell 钩子的可信性。
