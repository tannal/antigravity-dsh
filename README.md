# Antigravity DSH

[English](README.en.md)

部署服务器，在被控机器上启动 daemon，然后在主控手机安装 [Android App](https://github.com/tannal/antigravity-dsh/releases)，填写 Hub 的 HTTPS 地址，在界面的 **Settings → Models** 配置 API Key。

Hub 控制接口需通过带身份认证的 HTTPS 反向代理或受保护的私有网络提供，不能仅依赖 HTTPS；当前预览版未提供服务端部署或认证配置向导。
