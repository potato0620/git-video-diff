# git-video-diff

零依赖的本地 Git 视频可视化 Diff 工具。专为 Winc、Zed、终端等不内置视频 Diff 的开发场景打造，一键在浏览器中并排对比更新前（`HEAD`）与更新后（工作区）的视频改动。

## 核心特性

- **固定端口 + 实时监听**：默认监听 `http://127.0.0.1:4177/`（端口被占自动顺延；同一仓库重复执行自动复用现有实例）。替换、新增、还原或提交视频后，页面通过 SSE **自动实时刷新**，无需反复重跑命令。
- **多视频纵向列表 + 状态筛选**：支持一次查看整个仓库的所有改动视频，按 `全部` / `已修改` / `新增` / `已删除` 快速筛选。
- **关键指标高亮对比**：每张卡片直观对比更新前后的 **文件大小（含增减百分比）**、**视频尺寸**、**视频时长**，体积变小自动标绿，变大或尺寸/时长变动自动高亮。
- **独立静音自动播放**：左右双视频默认静音循环播放，保留各自原生控件独立拖动/暂停/开声/全屏；支持切换 `暗底` / `透明` / `浅底`，方便验收带透明通道的 WebM 动效。
- **多格式支持**：`.mp4`、`.webm`、`.mov`、`.m4v`、`.ogv`、`.ogg`、`.mkv`，支持 HTTP Range 分段拖动。
- **零依赖**：仅使用 Node.js 内置模块（要求 Node >= 18 + Git），支持 macOS / Linux / Windows。

## 安装

```bash
# 全局安装（装完任意仓库直接用 git video-diff）
pnpm add -g git-video-diff
# 或
npm i -g git-video-diff

# 也可以免安装直接临时运行
pnpx git-video-diff
```

若尚未发布到公开 npm，也可直接从 GitHub 安装：

```bash
pnpm add -g git+https://github.com/potato0620/git-video-diff.git
```

## 使用方式

```bash
# 1. 自动监听并对比当前仓库所有改动 / 新增的视频（默认端口 4177）
git video-diff

# 2. 只对比指定视频与 HEAD 版本
git video-diff src/assets/videos/demo.mp4

# 3. 直接对比任意两个本地视频（不依赖 Git）
git video-diff old.webm new.webm

# 4. 指定端口 / 仅输出链接不自动打开浏览器 / 关页即退
git video-diff --port 4200
git video-diff --no-open
git video-diff --once
```

### 配合 `git difftool`（可选）

```bash
git config --global difftool.video-diff.cmd 'git-video-diff "$LOCAL" "$REMOTE" "$MERGED" --once'
git difftool -t video-diff -y path/to/video.mp4
```

## AI Agent Skill

仓库自带 [`skills/git-video-diff/SKILL.md`](./skills/git-video-diff/SKILL.md)，可复制到项目的 `.agents/skills/` 或用户级 skills 目录中，让 AI 助手在压缩/替换视频素材后自动拉起或提示使用 `git video-diff` 验收。
