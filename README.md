# SendAny · 局域网 P2P 大文件与文本直传

SendAny 是一个基于 **Rust (Axum + Rustls + WebRTC 信令)** 构建的单二进制局域网点对点直传工具：

- **严格终端直连**：Rust 服务端仅负责网页静态资源托管、本地 HTTPS 证书引导与 WebSocket 信令（发现、房间、SDP/ICE 交换）。**所有文件分片和文本消息均通过 WebRTC DataChannel 在两台终端之间加密直传，绝不经过 Rust 服务。**
- **跨端大文件流式落盘**：桌面端优先使用 File System Access API 直接流式写盘；iOS Safari / Firefox / 移动端自动使用 OPFS Web Worker 流式写盘，文件夹自动流式打包为 STORE 模式 ZIP，防止大文件撑爆浏览器内存。
- **内置本地 CA 与双端口引导**：首次启动自动生成持久化 Root CA 并签发包含本机所有局域网 IP SAN 的服务器证书，提供 HTTP 引导页与 `/ca.crt` 一键下载，终端启动自动输出接入二维码。
- **生动可安装的 PWA 界面**：支持桌面 Chrome/Edge 与 iOS/Android 添加到主屏幕，提供发送纸飞机、带翅膀包裹进度条、SHA-256 校验彩带等流畅交互动效，并完整支持中文输入法安全回车发送。

## 快速运行

```bash
# 先构建前端静态资源（会被 rust-embed 内嵌进 Rust 二进制）
cd web && pnpm install && pnpm run build && cd ..

# 编译并启动 Rust 服务
cargo run --release
```

常用启动参数：

```bash
# 指定端口与局域网访问口令
./target/release/sendany --https-port 8443 --http-port 8080 --password mysecret

# 自定义 STUN 服务器（默认留空，纯离线局域网直连）
./target/release/sendany --stun stun:stun.example.org:3478

# 外部反向代理负责 HTTPS 时关闭内置 TLS
./target/release/sendany --no-tls --https-port 8080
```
