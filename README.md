# Antigravity DSH

本分支新增 [Servo Wasm 桌面客户端](servo/README.md)，从仓库根目录运行 `npm ci`、`npm run servo:build` 和 `npm run servo`。默认使用本地模拟模型和真实 DSH 工具。

[English](README.en.md)

部署 Node Relay，在被控机器启动 daemon，然后在主控手机安装 [Android App](https://github.com/tannal/antigravity-dsh/releases)，填写 Relay 地址、Fleet 和 Token；连接后在 DSH 界面设置模型 API Key。

连接信息保存在手机应用的私有存储中，重启后会自动填入并重连；可在 App 顶部点“清除”删除。

当前版本为预览版，WS 不加密，建议使用受保护的 VPN 或 WSS。
