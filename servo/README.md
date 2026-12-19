# Antigravity on Servo Wasm

![Two turns in Servo](preview.png)

这是独立于 Tauri 的 Linux 桌面入口。Servo 负责绘制和输入，Rust Wasm 组件通过
`servo:dom` 处理消息和工具记录。Node 只在本机监听，复用仓库中的 DSH CLI、
Antigravity 配置和品牌补丁。页面没有 JavaScript、Service Worker 或 iframe。

## 本地运行

使用 Node 26.13.1、Rust、cargo-component 0.21.1 和支持原生组件的
[Servo wasm-zed](https://github.com/tannal/servo/tree/wasm-zed)。
脚本默认寻找同级目录 `../servo-wasm/target/debug/servoshell`。
如果使用其他路径，通过 `SERVO` 环境变量指定可执行文件。

在 antigravity-dsh 根目录执行

```sh
npm ci
rustup target add wasm32-unknown-unknown
npm run servo:build
npm run servo:test
npm run servo
```

默认启动离线演示。点击预算和颜色按钮，每次都由真实 DSH 读取临时目录的
`brief.md`。本地模拟模型根据文件内容生成固定类型的回答，预期分别为
$25,710 和 Lagoon。点击 Stop 可以取消进行中的请求。

如果需要连接真实 DeepSeek API，在本地环境中配置 `DEEPSEEK_API_KEY` 后，
显式运行 `npm run servo -- --live`。该模式会发送请求并可能计费。密钥只传给
DSH 子进程，不传给 Servo 窗口。不要把密钥放进页面、URL 或 Git。
当前仅使用示例工作区，DSH 的 read-only 策略不提供操作系统级隔离。

## 会话与传输

- 每次启动创建独立临时目录和随机的回环地址。仅加载 HTML 和编译出的组件。
- `POST turn` 将用户消息写入 DSH 标准输入。每个窗口同时只运行一轮。
- `GET events/{id}/{cursor}` 每次等待最多十秒，返回会话、工具调用、结果状态和最终回答。
  通过游标读取事件，不逐 token 输出。客户端不接收完整工具返回值和内部诊断。
- `POST stop/{id}` 终止本轮 DSH 进程。单轮超时两分钟。后续请求复用最近成功的
  DSH 会话 ID。关闭启动器后删除临时目录，不保留会话历史。
- 当前还没有接入远端 Relay、设备选择、Android 嵌入和审批界面。
  接入远端时应复用原有 Relay 客户端和身份验证，避免在 Wasm 组件里复制连接逻辑。

## 来源

`wit/app.wit` 来自 [Servo 0a91fd3](https://github.com/tannal/servo/blob/0a91fd39107a3474cdeab4031fd071c99ef2cd34/components/script/wit/servo_dom.wit)，
保留 [MPL 2.0](wit/LICENSE-MPL-2.0)。更新宿主接口时同步该文件，重新构建组件并运行测试。
