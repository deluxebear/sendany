# SendAny

[English](./README.md) | **简体中文**

[![Release](https://img.shields.io/github/v/release/deluxebear/sendany?display_name=tag)](https://github.com/deluxebear/sendany/releases/latest)
[![CI](https://github.com/deluxebear/sendany/actions/workflows/ci.yml/badge.svg)](https://github.com/deluxebear/sendany/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](./LICENSE)

SendAny 是一个基于 **Rust (Axum + Rustls + WebSocket)** 构建的**单二进制**局域网文件与消息互传工具，前端静态资源直接编译内嵌在可执行文件中。只需启动一个程序，扫码或打开局域网地址，即可在电脑与手机之间高速传输大文件、文件夹、图片和文本。

---

## 实机演示

<p align="center">
  <a href="https://github.com/deluxebear/sendany/releases/download/v0.1.0/sendany-promo.mp4">
    <img src="./docs/demo-preview.gif" alt="SendAny 双端实机演示" width="100%" />
  </a>
</p>

<p align="center">
  <sub>
    全程基于真实编译产物 <code>sendany</code> 实机录制（终端二维码启动、局域网发现、实时对话、传输协商、96 MB 多文件自动接收与中英文/扫码切换）。<br />
    ▶ <a href="https://github.com/deluxebear/sendany/releases/download/v0.1.0/sendany-promo.mp4"><strong>观看 / 下载完整 1080p 有声宣传视频 (sendany-promo.mp4 · 50s · 9.0 MB)</strong></a>
  </sub>
</p>

---

## 核心特性

- **单文件零依赖部署**：前端构建产物（`web/dist`）通过 `rust-embed` 在编译期打包进单个二进制文件中，无需安装 Node.js 或配置反向代理。
- **双通道传输与接收方协商**：
  - **⚡ 局域网中继模式（零落盘流式转发）**：通过本地 Rust WebSocket 服务端纯内存流式转发，服务端不写入临时文件，轻松绕过复杂的局域网 ICE/防火墙限制。
  - **🔗 纯 WebRTC P2P 直连模式**：信令握手完成后，文件分片与文本消息直接在两台终端浏览器之间加密直传。
  - **传输协商**：发送方可选择推荐传输通道，接收方可确认或协商传输方式。
- **大文件与文件夹流式落盘**：
  - 支持一次选择**多个文件**依次发送，也支持整个**文件夹**即时打包为 STORE 模式 ZIP 流式传输，避免大文件撑爆浏览器内存。
  - 桌面端浏览器优先使用 **File System Access API** 流式写盘；Safari / iOS / Firefox 自动使用 **OPFS Web Worker** 流式写盘（并在 120 秒或页面关闭时自动清理临时缓存）。
  - 每个文件传输完成均自动执行 **SHA-256** 校验。
- **聊天、剪贴板贴图与本地记录**：
  - 支持文本消息、剪贴板直接粘贴图片发送（`Ctrl+V` / `Cmd+V`）、图片缩略图预览、**自动接收**开关，以及存储在浏览器 `localStorage` 中的聊天与文件收发历史记录（记录保存位置提示与时间戳）。
- **内置本地 CA 与二维码引导**：
  - 首次启动自动生成持久化 Root CA 并签发包含本机所有局域网 IP SAN 的服务器证书（也支持 `--san` 扩展）。
  - 提供辅助 HTTP 引导页（`--http-port`，默认 `8080`）用于手机一键下载 `/ca.crt`，并在终端直接输出访问二维码。
  - 支持 `--password` 设置局域网共享访问口令与私人房间码隔离。
- **中英文双语与 PWA 支持**：
  - 内置**简体中文**与 **English** 界面（自动匹配浏览器语言并支持右上角即时切换与持久化），支持桌面与移动端安装为 PWA 应用。

---

## 安装

### 一键脚本安装（`curl | bash`）— Linux & macOS

自动识别系统与 CPU 架构，下载对应版本压缩包，校验 `SHA256SUMS.txt` 后安装到 `/usr/local/bin`（有权限时）或 `~/.local/bin`：

```bash
curl -fsSL https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh | bash
```

常用环境变量定制：

```bash
# 指定安装特定版本
curl -fsSL https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh | SENDANY_VERSION=v0.1.0 bash

# 指定安装目录
curl -fsSL https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh | SENDANY_INSTALL_DIR=/usr/local/bin bash
```

如果希望先审查脚本内容再运行：

```bash
curl -fsSLO https://raw.githubusercontent.com/deluxebear/sendany/main/install.sh
less install.sh
bash install.sh
```

### 从 GitHub Releases 下载预编译包

前往 [GitHub Releases](https://github.com/deluxebear/sendany/releases/latest) 下载对应平台的发布包：

| 系统 | 架构 | 文件名 |
| :--- | :--- | :--- |
| Linux | x86_64 | `sendany-linux-x86_64.tar.gz` |
| Linux | aarch64 (ARM64) | `sendany-linux-aarch64.tar.gz` |
| macOS | Apple Silicon (arm64) | `sendany-macos-aarch64.tar.gz` |
| macOS | Intel (x86_64) | `sendany-macos-x86_64.tar.gz` |
| Windows | x86_64 | `sendany-windows-x86_64.zip` |

验证校验和并解压运行（每个 Release 均附带 `SHA256SUMS.txt`）：

```bash
sha256sum -c SHA256SUMS.txt --ignore-missing
tar -xzf sendany-linux-x86_64.tar.gz
./sendany --version
```

### 从源码编译

前置依赖：**Node.js 20+**、**pnpm**、**Rust (stable)**。

```bash
git clone https://github.com/deluxebear/sendany.git
cd sendany

# 1. 先构建前端静态资源（会被 rust-embed 内嵌进 Rust 二进制）
cd web && pnpm install && pnpm run build && cd ..

# 2. 编译 Release 二进制
cargo build --release

# 3. 启动服务
./target/release/sendany
```

---

## 快速使用

直接启动：

```bash
sendany
```

启动后终端会输出：
- 主 **HTTPS 访问地址**（默认端口 `8443`）以及可直接手机扫码的终端**二维码**。
- 辅助 **HTTP 引导地址**（默认端口 `8080`），方便手机或新设备下载 `/ca.crt` 信任局域网自签证书。

常用启动示例：

```bash
# 指定端口与局域网访问口令
sendany --https-port 8443 --http-port 8080 --password mysecret

# 自定义 STUN 服务器（默认留空，纯离线局域网使用）
sendany --stun stun:stun.example.org:3478

# 外部反向代理负责 HTTPS 时关闭内置 TLS
sendany --no-tls --https-port 8080 --http-port 0
```

---

## 命令行参数与环境变量

所有参数均支持命令行或环境变量传入：

| 参数 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `--bind` | `SENDANY_BIND` | `0.0.0.0` | 监听地址。 |
| `--https-port` | `SENDANY_HTTPS_PORT` | `8443` | 主 HTTPS 服务端口（开启 `--no-tls` 时作为主 HTTP 端口）。 |
| `--http-port` | `SENDANY_HTTP_PORT` | `8080` | 辅助 HTTP 引导与 `/ca.crt` 证书下载端口（设为 `0` 可禁用）。 |
| `--no-tls` | `SENDANY_NO_TLS` | `false` | 关闭内置 HTTPS（适用于外部反向代理已提供 HTTPS 终结的场景）。 |
| `--tls-cert` | `SENDANY_TLS_CERT` | — | 外部 TLS 证书路径（PEM）。 |
| `--tls-key` | `SENDANY_TLS_KEY` | — | 外部 TLS 私钥路径（PEM）。 |
| `--data-dir` | `SENDANY_DATA_DIR` | `~/.config/sendany` | 持久化 CA 证书与运行数据目录。 |
| `--password` | `SENDANY_PASSWORD` | — | 可选局域网访问口令（同时保护网页配置与 WebSocket 信令）。 |
| `--stun` | `SENDANY_STUN` | — | 自定义 STUN 服务器地址（可重复传入，默认留空）。 |
| `--san` | `SENDANY_SAN` | — | 自签名证书附加 SAN 域名或 IP（可重复传入）。 |

---

## GitHub Actions 自动发版

项目已配置 [`.github/workflows/release.yml`](./.github/workflows/release.yml)，推送 `v*` 格式标签即可自动触发全平台编译与发版：

```bash
git tag -a v0.1.0 -m "Release v0.1.0"
git push origin v0.1.0
```

Workflow 会自动：
1. 构建并通过前端测试与静态资源编译（`web/dist`）；
2. 并行编译 Linux (`x86_64`, `aarch64`)、macOS (`aarch64`, `x86_64`) 与 Windows (`x86_64`) 产物；
3. 生成 `SHA256SUMS.txt` 并自动创建 GitHub Release、上传所有发行包与更新说明。

---

## 开源协议

基于 [MIT License](./LICENSE) 开源。
