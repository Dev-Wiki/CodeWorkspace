# CodeWorkspace (codews)

CodeWorkspace 是一款轻量级、配置驱动的多仓库 (Multi-Repo) 工作区环境管理工具。专为解决大型复杂项目（如多仓库交叉依赖、定制化 Bugfix 分支环境）而设计。

## 核心特性

- **配置驱动**：告别难以维护的、硬编码的 Shell 脚本，所有分支配置使用标准 JSON 声明。
- **动态继承 (Dev Fork)**：利用 Base 继承机制，只需几行 JSON 即可派生出局部的 Bugfix 环境，未修改的仓库自动继承基线分支。
- **切换前检查**：`validate` 校验配置，`switch --dry-run` 预览目标版本、清理范围和 Hook 数量。普通切换遇到未提交改动会中止。
- **失败补偿**：切换失败时逆序恢复可以安全还原的仓库，保留需人工处理的现场。进程中断后可用 `recover` 查看记录。
- **版本复现**：用 `snapshot` 导出各仓库当前的完整提交号，用 `diff` 比较继承合并后的环境。
- **自动层级拉取**：原生支持无限级深度的子目录嵌套与自定义 Hook (如 `git lfs pull`, `unzip`)。
- **批量维护**支持用 `pull` 更新各仓库的当前分支，用 `reset --hard` 将各仓库的本地改动还原到各自的 `HEAD`。
- **克隆清单与更新检查**可用 `show` 分享各仓库的克隆信息，用 `status --fetch` 查看各仓库当前分支与上游的提交差异。

## 安装

需要 Node.js 20 或更新版本、npm 和 Git。先确认终端可以访问项目使用的 Git 远端。

```bash
# 方案一：通过 HTTPS 源码压缩包直装（推荐，避开 SSH 鉴权拦截）
npm install -g https://github.com/Dev-Wiki/CodeWorkspace/tarball/master

# 方案二：传统克隆安装
git clone https://github.com/Dev-Wiki/CodeWorkspace.git
cd CodeWorkspace
npm install -g .
```

安装后用 `codews --version` 查看版本。源码版本见 [package.json](package.json)。

## 指令速查

```bash
# 列出当前上下文中所有可用的环境配置
codews list [namespace]

# 离线检查与预览
codews validate <env_name> [--json]
codews switch <env_name> --dry-run [--stash | --force] [--no-hooks] [--json]

# 切换工作区到指定的配置
codews switch <env_name> [--stash | --force] [--full | --targeted] [--no-hooks]

# 导出版本、比较环境与处理上次中断
codews snapshot [name] [-e <env_name>]
codews snapshot [-e <env_name>] -o <file>
codews diff <from> <to> [--json]
codews recover [--root <path>] [--apply | --acknowledge]

# 原地更新多仓库的当前分支
codews pull [--force] [-e <env_name>]

# 丢弃各仓库的未提交改动，恢复到各自的 HEAD
codews reset --hard [-e <env_name>]

# 列出每个仓库的克隆 URL、配置分支和相对存放路径，可直接发给同事
codews show <env_name>

# 附上本机实际检出的分支、短 SHA、提交日期和标题
codews show <env_name> --detail

# 递归检查自动发现的 Git 仓库的脏状态与当前分支（包含深层嵌套仓库）
codews status

# 检查当前目录是否严格符合某个环境配置（跨分支校验、缺漏校验、Hash比对）
codews status -e <env_name>
# 完全匹配时退出码为 0；缺仓、脏仓、版本不匹配或状态读取失败时退出码为 1

# 获取各仓库当前分支的上游提交，查看更新情况
codews status --fetch
codews status --fetch -e <env_name>
codews status -e <env_name> --json --jobs 4
```

全局选项 `-j, --jobs <n>` 控制并行检查和 fetch 的上限，可放在子命令前后。默认 4，范围 1 到 32，设为 1 即串行。适用于 `status`、`show --detail`、`snapshot`、`pull` 与 `switch` 的并行阶段。共享 Git 引用的 worktree 按组获取更新。工作树写入、Hook 和回滚仍顺序执行。

### 自动发现仓库的范围

`pull`、`reset --hard`、`status` 和 `snapshot` 省略 `-e` 时，从当前目录递归查找仓库。扫描会跳过任意层级的 `.git`、`.codews`、`.cache`、`node_modules` 和 `oh_modules` 子目录。目录名按完整名称匹配，`node_modules-backup` 等其他目录仍会扫描。其他路径是否被 `.gitignore` 忽略不影响仓库发现。

需要操作缓存或依赖目录中的仓库时，在环境配置中写明它的 `path`，再用 `-e <env_name>` 选择该环境。比如配置了 `"path": "node_modules/lib"` 的 `deps` 环境可用 `codews pull -e deps` 更新。

跳过仓库发现只影响目标列表。父仓库仍会检查自身的文件改动。写入可能与嵌套仓库冲突时，工具会检查相关目录以防覆盖。**`pull --force` 仍会清理缓存和依赖目录中属于父仓库的未跟踪及忽略文件**，同时保留未选中的独立嵌套仓库。

### 先检查，再切换

```bash
codews validate release_master
codews switch release_master --dry-run
codews switch release_master --stash
codews status -e release_master --json
```

`validate` 检查继承、字段、仓库根目录、路径冲突和本地可解析的版本。缺仓时需提供 URL。需要远端才能确认的目标会标明，离线通过并不保证网络可用或远端存在该版本。

`--dry-run` 不执行 fetch、清理、stash、检出或 Hook。用与实际切换相同的参数预览，例如 `codews switch dev --force --dry-run` 会列出本地改动以及 Git 预计清理的文件。默认模式被未提交改动阻止时返回 1。

- `--stash` 把本地改动和普通未跟踪文件存入各仓库的 stash。切换后由用户决定何时恢复。父仓已暂存子模块变更时请先手动处理。
- **`--force` 会丢弃本地未提交改动并清理未跟踪及忽略文件**。清理排除根级 `.codews/` 与嵌套仓库。它和 `--stash` 互斥，已经清掉的文件无法靠切换回滚找回。
- `--no-hooks` 跳过配置中的 `post_hooks`。只在信任配置及其继承链时启用这些 Shell 命令。该选项不控制 Git 自己的钩子。

已有本地分支按实际跟踪的上游快进，领先时保留本地提交，分叉或获取失败时中止。没有上游的本地分支会提示并跳过更新。首次检出远程分支使用 `origin` 或唯一远端。锁定提交时进入游离 HEAD。

### 导出与复现版本

```bash
codews snapshot stable -e release_master
codews diff release_master stable
codews switch stable --dry-run
codews switch stable
```

命名快照写入工作区的 `.codews/stable.json`。省略名称时向标准输出写 JSON，或用 `-o` 指定新文件。已有文件不会被覆盖。默认递归读取当前目录，`-e` 可限定范围并保留配置中的仓库名。

快照保存相对路径、可用的克隆 URL 和本机实际 HEAD 的完整提交号。它不包含本地未提交文件、分支或 Hook。没有可用 URL 时需预先准备本地仓库。跨机器使用前请确认远端能提供这些提交，分享前检查本地路径。位于工作区根目录的仓库（`path` 为 `.`）也需要提前准备好。

`diff` 按仓库名比较合并后的配置，显示增删以及路径、URL、分支、提交、深度和 Hook 变化。Hook 仅显示数量，数量相同但内容不同也会标记变化。正常完成比较返回 0。

### 切换失败或进程中断

切换失败时查看标准错误的 `Switch recovery report`，其中包含已执行的清理、可用的 stash 提交号、Hook 序号和各仓库的逆序恢复结果。远端引用更新和 Hook 的外部副作用不会自动撤销。

进程意外退出后，在原工作区根目录运行 `codews recover` 查看 JSON 记录，也可以用 `--root` 指定根目录。记录按工作区保存在当前用户的 `~/.codews/.recovery/`。存在未完成记录时，新切换会暂停。

- `codews recover --apply` 尝试恢复仍能核对目录、分支和提交且没有新改动的已有仓库。中断时新建的目录保留给人工检查。
- 如果提示 `manual-recovery-required`，先检查改动和 stash。完成手动恢复后，`codews recover --acknowledge` 只清除记录。

### 查看状态与自动化

`show` 从继承合并后的环境配置读取 URL 和分支，尚未克隆的仓库也会列出。HTTP(S) 地址会省略内嵌的认证信息。
`--detail` 在 `Local HEAD` 行显示本机实际版本，全程离线。配置锁定了提交时，`Pinned` 单独显示配置值。

`status` 默认只检查本机。加上 `--fetch` 后，每行的 `Upstream` 显示当前分支跟踪的上游和比较结果。
例如，`[DIRTY]  Branch: main  Upstream: origin/main behind 3` 表示本地有未提交改动，上游还有 3 个提交可拉取。
其他结果包括 `up to date`、`ahead N` 和 `diverged (ahead N, behind M)`。
fetch 会刷新 Git 的上游记录，工作区文件、暂存内容和当前检出的版本都保持原样。

`-e` 选定要检查的仓库，同时校验环境配置。即使当前分支与配置分支不同，`Upstream` 仍对应当前分支。
游离 HEAD 或未配置上游时显示 `N/A` 和原因。某个仓库的查询失败会显示 `[ERROR]`，继续检查其余仓库，最终返回退出码 `1`。
领先、落后或分叉仅供参考。需要快进更新时再运行 `codews pull`。

`status --json` 输出一个包含 `environment`、`root`、`ok`、`repositories` 与扫描错误 `errors` 的对象。各仓按选择顺序返回名称、路径、实际分支、完整 HEAD 和 `dirty`。环境检查另外返回 `expected` 与版本是否匹配的 `matches`，缺仓标记 `missing`，读取失败给出 `error`。加 `--fetch` 后，`upstream` 包含上游名称、目标提交、`ahead`、`behind` 或不适用原因 `reason`。命令级错误返回 `ok: false` 和 `error`。

`--force` 清理失败时会中止切换，并显示失败的仓库、具体操作和 Git 原始错误。
若提示文件无法删除，可先关闭占用该仓库文件的 IDE（如 DevEco Studio）及索引进程，检查文件权限后重试。

切换前会统一校验配置中所有已存在的仓库目录，确认其实际 Git 工作区根目录与配置路径一致。
嵌套仓库、worktree 和已初始化的 submodule 均可通过校验；若目录缺少或损坏 Git 元数据、实际指向父仓库，
会在任何清理或切换操作开始前中止。尚不存在的仓库路径仍按原有克隆流程处理。

`--force` 清理父仓库时，会显式排除配置中的子仓库路径，并由各子仓库分别执行清理，保留单个 `-f` 的保护。
父仓库的 reset 不递归重置 submodule；检查父仓库状态时，配置中的子仓库由各自的状态检查负责。
若父仓库的 HEAD 或暂存区跟踪了与配置子仓库路径重叠的普通文件，会提前报错，避免 reset 覆盖子仓库内容；
切换已有仓库前也会检查目标版本的路径冲突。Git 的 submodule 记录（gitlink）不视为普通文件冲突。

### 原地更新多仓库

在工作区根目录运行 `codews pull`，会递归发现当前目录及其下的 Git 仓库，按各仓库当前分支的上游执行快进更新。
`codews pull -e <env_name>` 用已有配置限定仓库范围。使用全局配置时，请从目标工作区根目录运行。
配置只提供仓库路径，更新目标仍取自当前分支的上游。命令无需写入工作区配置或活动环境记录。

普通 `pull` 遇到未提交改动会保留它们，并继续处理其他仓库。`pull --force` 在确认仓库可快进或已包含上游提交后，
会丢弃未提交改动并清理未跟踪及被忽略的文件。清理时排除 `.codews/` 和独立的嵌套仓库。已提交的本地改动会保留。
分支分叉、游离 HEAD、缺少上游或缺仓时会报告对应仓库。命令结束时汇总结果，任一仓库失败则返回退出码 `1`。

### 批量还原本地改动

`codews reset --hard` 沿用 `pull` 的仓库发现方式。可用 `-e <env_name>` 限定范围，且使用全局配置时须从目标工作区根目录执行。
各仓库在本地恢复到自己的 `HEAD`，丢弃暂存和工作区中的未提交改动，保留当前分支与已提交的改动。

普通未跟踪文件和忽略文件会保留。按照 Git 硬重置的行为，妨碍恢复已跟踪文件的路径可能被移除。
父仓库的已跟踪路径与嵌套仓库冲突时会报告失败。命令继续处理其他仓库，任一仓库失败则返回退出码 `1`。

## 配置寻址与全局使用指南 (Local > Global)

`codews` 引擎内置了“就近向上查找”机制。你可以自由选择将配置文件（`.codews/*.json`）放在**工程内部**或**全局环境**中。

### 1. 局部（工程级）使用方式

在你的具体工程根目录（例如 `D:\Code\ProjectA`）下创建 `.codews` 文件夹：
```text
D:\Code\ProjectA\
  ├── .codews\
  │   ├── release_master.json
  │   └── bugfix_01.json
  ├── RepoX\
  └── RepoY\
```
在 `ProjectA` 或子目录（如 `RepoX`）下执行 `codews switch release_master` 时，工具逐级向上查找同名配置。命中局部配置后固定以该 `.codews` 所在的工程目录为根。`list` 也按就近优先列出可用环境，同名只显示实际生效的一份。

### 2. 全局（系统级）使用方式

如果你有多个大工程，希望集中管理所有基线配置，可以使用全局目录 `~/.codews/`（Windows 上通常是 `C:\Users\你的用户名\.codews\`）。

强烈建议在全局模式下通过**子文件夹划分命名空间**：
```text
C:\Users\YourName\.codews\
  ├── ProjectA\
  │   └── release_v1.0.json
  └── ProjectB\
      └── release_master.json
```

**全局跨项目调用方式**：
在全局存储后，你可以在任意目录下，通过追加文件夹名称（命名空间）直接切换不同项目的环境：
```bash
# 切换 ProjectA 环境
codews switch ProjectA/release_v1.0
```

**智能根目录倒推 (Smart Root Inference)**：
使用全局配置执行 `switch`、`validate`、`show`、`status -e` 或 `snapshot -e` 时，会将规范化后的完整相对路径与当前 Git 根目录进行匹配。唯一匹配时倒推工作区根目录，多个候选根时中止，无匹配时使用当前目录。全局配置下的 `pull -e` 和 `reset --hard -e` 仍从工作区根目录运行。

## 配置匹配逻辑 (Matching Rule)

**常见疑惑：工具怎么知道我当前的子仓库 `RepoX` 属于哪个全局配置文件？**

**答案：工具本身不猜测，全靠你主动指定。**

当你执行 `codews switch <配置名>` 时，引擎的执行链路如下：
1. **寻找配置文件**：输入 `codews switch ProjectB/release_master` 后，若逐级查找没有命中局部配置，再读取 `~/.codews/ProjectB/release_master.json`。
2. **读取映射表**：工具打开该 JSON，查看里面的 `"repos"` 节点。
3. **相对路径执行**：引擎以智能推断出的根目录（或当前终端目录）为基准，去寻找或拉取 JSON 里配置的相对路径（如 `"path": "RepoX"`）。

因此，并不是 `RepoX` 自动对应了全局的某个文件，而是你主动用指定的 JSON 文件对该目录下的所有子文件夹下达了 Git 调度指令。

## JSON 配置文件规范

配置分为 `base` (可选继承) 和 `repos` (核心定义) 两个关键节点。

### 基线配置示例 (`release_master.json`)
```json
{
  "name": "release_master",
  "repos": {
    "RepoX": {
      "path": "RepoX",
      "url": "ssh://git@xxx/RepoX.git",
      "branch": "master"
    },
    "RepoY_Nested": {
      "path": "RepoX/common/base/RepoY_Nested",
      "url": "ssh://git@xxx/RepoY_Nested.git",
      "branch": "release_1.0",
      "commit": "a1b2c3d",
      "depth": 1,
      "post_hooks": [
        "powershell -Command \"...\""
      ]
    }
  }
}
```
**说明**：
- `branch`：检出的分支名称。
- `commit` 优先于 `branch`，可使用完整提交号或本地唯一的十六进制缩写（至少 4 位）。可复现环境建议使用完整提交号。
- `depth` 为非负整数。普通分支默认深度 1，指定提交时默认全量。0 或 `--full` 表示全量克隆。已有仓库不会因 `--full` 自动补齐历史。
- 同时设置 `commit` 和正数 `depth` 时，首次克隆可交互选择或用 `--targeted` 先按提交浅拉取，远端拒绝时回退到全量克隆。非交互环境默认全量。`--targeted` 与 `--full` 互斥。
- `post_hooks` 是按顺序执行的非空 Shell 命令字符串数组。

环境名支持命名空间，不接受空名称或目录回退。`base` 相对于当前 JSON 解析，需留在同一 `.codews` 内。继承完成后至少保留一个仓库。仓库路径要落在工作区内，多个配置项不能指向同一个实际目录。切换时需要分支或提交，批量维护可只配置路径。

`path`、`url`、`branch` 和 `commit` 会作为独立参数传给 Git，包含空格或引号时无需额外添加 Shell 转义。`post_hooks` 明确属于 Shell 命令，仍按配置中的命令文本执行。

### 继承重写示例 (`bugfix_01.json`)
利用 Base 机制实现局部覆盖（Override）：
```json
{
  "base": "release_master",
  "repos": {
    "RepoX": {
      "branch": "bugfix_login"
    },
    "RepoY_Nested": {
      "ignore": true
    }
  }
}
```
**优势与特性**：
1. **自动补全后缀**：`base` 字段可以简写，引擎会自动补充 `.json`。
2. **缺省继承**：未声明的仓库（如另外 3 个仓），引擎会自动将它们兜底检出为 `release_master` 的分支状态。
3. **按字段覆盖**：子配置只写 `commit` 时，会继承基线的 `url` 和 `branch`，最终检出锁定的提交。
4. **一票否决**：`"ignore": true` 拥有最高优先级，会将该仓库从本次运行环境中连根拔起彻底剔除，不再耗费任何性能巡检。

---

## 架构与演进规划

关于本工具的设计哲学（为何放弃 Rust）、系统架构演进，以及未来的 V2 可视化交互界面（TUI / VSCode 插件）规划，请参阅独立的架构白皮书：

👉 [ARCHITECTURE.md](ARCHITECTURE.md)

## 项目文档

文档导航、维护规则与代码库审计入口见 [docs/README.md](docs/README.md)。

## 编程语言
JavaScript

## 构建系统
npm / package.json

## 核心模块
- `src/cli.js` 处理命令参数、输出格式和退出状态。
- `src/config.js` 查找环境、解析继承、比较配置并写出快照。
- `src/git.js` 汇集 `src/git/` 中的查询、切换、批量维护和恢复接口。

## 使用说明
- 安装：npm install -g .
- 构建：N/A
- 运行：codews list
