# CodeWorkspace (codews) 系统架构与演进规划

## 一、架构定位与设计原则

CodeWorkspace 是一个面向多仓库（Multi-Repo）工程的**配置化版本编排器**。
它摒弃了传统的黑盒 Shell 脚本，引入了基于声明式 JSON 的状态流转机制。

### 核心设计
- **声明式驱动 (SSOT)**：Workspace JSON 是定义环境流转的唯一标准，拒绝 if/else 脚本逻辑黑盒。
- **安全沙箱 (Fail-Fast)**：绝对禁止脏工作区引发的环境穿透，在发生任何分支调度前进行严苛的状态机校验。
- **动态继承 (Dev Fork)**：通过局部重写机制实现基线环境派生，拒绝产生庞大、冗余且难以维护的扁平配置文件。

## 二、系统架构设计

核心引擎基于 Node.js 和 Commander。环境选择由命令参数决定，切换期间会持久化恢复记录。

## 模块依赖关系图
`bin/codews.js` → `src/cli.js` → `src/config.js`、`src/git.js` → `src/git/` → Git 子进程与文件系统。

## 核心业务流程
切换由 `workspaceFor` 解析环境，再由 `switchWorkspace` 预检、准备目标并调用 `checkoutWorkspace`，成功后输出摘要，检出失败时调用 `rollbackWorkspace`。批量操作经 `runWorkspaceAction` 进入 `pullWorkspace` 或 `resetWorkspace`，共用 `runWorkspaceOperation`。

## 架构模式
分层 CLI。命令层选择环境与参数，配置层解析继承，Git 层并行检查独立仓库并顺序写入工作树。

## 模块接口与通信方式
- 命令层向 Git 层传递解析后的工作区和选项。离线预览与实际切换复用路径和目标检查。
- Git 检查任务使用 `worker_threads` 传递仓库条目和检查结果，按输入顺序汇总。关联同一 Git 公共目录的获取任务排在同一组。
- Git 通过 `execFileSync` 接收参数数组。配置中的 Shell 钩子由 `runHookCommand` 单独执行。

## 关键模块标记
- `repository.js` 管理工作树边界、状态和嵌套路径，`query.js` 组织查询和快照数据。
- `switch.js` 调度检出，`recovery.js` 管理用户级恢复记录和逆序补偿。
- `operations.js` 在批量更新和还原时隔离单仓失败。
## 调度层次

```text
[ CLI 交互层 (Commander.js) ]
          ↓
[ 配置解析引擎 (Config Parser) ]
  - 智能向上寻址 (Local > Global)
  - 智能根目录倒推 (Smart Root Inference)
  - JSON 动态深度继承树 (Deep Merge)
          ↓
[ Git 调度引擎 (Subprocess) ]
  - 跨进程并发/串行调度
  - 前置安全沙箱 (Dirty Check)
  - 后置生命周期钩子 (Post Hooks)
```

## 三、核心工作流模型 (Dev Fork 机制)

### 3.1 确立稳定基线 (Base Workspace)
首先在全局维护一个基础配置文件，定义系统在某个节点（如发版时刻）所有底层组件的绝对稳定状态。
```json
{
  "name": "release_master",
  "repos": {
    "RepoX": { "branch": "master" },
    "RepoY": { "branch": "master" },
    "CoreLib": { "branch": "master" }
  }
}
```

### 3.2 局部按需派生 (Override Workspace)
当上层业务线的开发者只需要拉起环境并修改其中的 `RepoX` 组件时，无需复制大量无关配置，只需建立一个极简的子 JSON：
```json
{
  "base": "release_master.json",
  "repos": {
    "RepoX": {
      "branch": "bugfix_login_001"
    }
  }
}
```
**运行机制**：引擎在执行切换时，会通过动态继承自动拉取基线中的 `RepoY` 和 `CoreLib`，而唯独将 `RepoX` 切至业务所需的 Bugfix 分支。这极大地降低了环境维护与分支冲突的心智负担。

### 3.3 当前工作区的批量操作

`pull` 和 `reset --hard` 共用仓库发现、路径校验和结果汇总。默认递归扫描当前目录。指定环境后仅扫描选中仓库的子树，并保留对未选中嵌套仓库的路径保护。扫描不完整或路径重叠时，受影响的父仓库不执行写入。

`pull` 并行读取当前分支的上游并获取目标提交，写入前复核分支、HEAD 和嵌套路径，再按顺序快进。`reset --hard` 在本地将索引和工作树恢复到当前 `HEAD`。单仓失败时继续处理其余仓库，最后汇总失败并返回非零退出码。[命令用法](README.md#指令速查)

### 3.4 工作区信息查询

`show` 从解析后的环境配置生成克隆清单。`show --detail` 由 Git 层校验仓库根目录，再读取本地 `HEAD`。根目录校验确保尚未克隆的嵌套仓库不会显示父仓库的提交。

`status -e` 用环境配置限定仓库范围并校验本地版本。`status --fetch` 与 `pull` 共用上游解析、fetch 和提交差异比较逻辑。环境配置参与本地版本校验，上游取自各仓库当前检出的分支。 [命令用法](README.md#指令速查)

### 3.5 环境复现

`snapshot` 读取实际提交和远端地址，按相对路径构造不带 Hook 的配置。`diff` 先解析两份配置的继承关系，按仓库名比较结果。两条命令都不需要获取远端提交。[操作示例](README.md#导出与复现版本)

## 四、安全调度沙箱

为了避免跨子仓库切分支导致的“代码丢失”与“中间撕裂态”，底层引擎引入了多级防御机制：

1. **强阻断脏检查 (Strict Dirty Check)**
   默认执行 `switch` 时，先核对工作树根目录，再从 `git status --porcelain=v2 -z --branch` 读取分支、HEAD 和改动。受管子仓库独立检查，父仓暂存的子模块变更仍属于父仓。预检、状态、快照和补偿复用这一判断。

2. **高级逃生舱 (Escape Hatches)**
   `--stash` 与 `--force` 互斥。切换前先准备已有仓库的目标，分叉、获取失败或冲突会中止操作。
   - `--stash` 保存本地改动，记录生成的 stash 提交号。已暂存的子模块变更需要用户手动处理。
   - `--force` 使用非递归硬重置和带排除规则的清理。清理失败立即停止后续清理。已经删除的内容无法由补偿流程找回。

3. **游离态检出 (Detached Checkout)**
   对于极度敏感的特定历史版本依赖，系统支持跳过 `branch`，直接声明底层的 `commit` Hash 字段。此时引擎将自动跳过不可预测的 `git pull` 操作，执行无缝的静态快照锚定。

4. **失败补偿 (Failure Compensation)**
   CLI 按规范化工作区根目录建立用户级恢复记录，清理与检出各自登记状态。新克隆目录记录文件系统标识，已有仓库在检出前记录分支及 HEAD。发生异常时逆序补偿，目录被替换或出现新改动时保留现场。Hook 按配置序号记录，外部副作用和 fetch 更新的引用不自动撤销。

   `recover` 默认只读。显式恢复时会核对进程、目录、当前检出状态及原分支，跨进程保留新建目录供人工检查。[恢复操作](README.md#切换失败或进程中断)

## 五、演进路线与里程碑

### V1 阶段：核心 CLI (MVP) —— **已完成 ✅**
- **技术选型**：废弃早期构想的重型系统级语言（Rust）方案，彻底转向 Node.js 以换取极高的敏捷迭代能力。
- **核心成果**：建立配置驱动的多仓库编排能力。
  - [x] JSON Base/Override 动态继承引擎，大幅削减冗余配置
  - [x] 跨多仓库智能根目录倒推算法 (Smart Root Inference)
  - [x] 强制前置 Status 脏状态阻断安全沙箱机制
  - [x] 基础命令 `list` / `show` / `switch` / `status` / `pull` / `reset --hard`
  - [x] 高级安全检出机制：游离 Commit 锚定与 `--stash` / `--force` 双模式逃生舱

### V2 阶段：轻量级可视化交互 (Visual UX) —— **规划中 🚧**
鉴于动辄数十个仓库的手动 JSON 编辑易产生拼写错误，后续核心发力点在于消除最后一部分配置的心智负担。
**核心原则：坚决拒绝包含 Tauri / Electron 的重型桌面端框架，保持极客级轻量体验。**

- **里程碑 A：终端 UI (CLI TUI)**
  通过原生终端实现轻量级界面。执行 `codews edit` 呼出命令行动画菜单。开发者通过方向键与空格键，快速勾选需要覆盖的仓库，提供实时的远程分支联想补全，最终自动回写生成 JSON 结构。
- **里程碑 B：IDE 侧边栏集线器 (VSCode Extension)**
  向集成开发环境渗透。直接挂载于 VSCode 侧边栏，呈现全局 Workspace 的树状拓扑视图，支持可视化点选一键切换环境直达现场，并以红绿灯形式直观透出各个模块当前的脏状态与游离态。
