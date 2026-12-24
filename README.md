# agy-radar (v0.2)

Google One 家庭组 Antigravity 用量、模型等效积分与思考强度（轻/中/重度）私密遥测看板。

- **零隐私采集**：仅统计 5 分钟时间桶、模型名、思考档位与 Token 纯数值，不读取提示词、代码、路径与 Google 凭据，支持 `audit` 与 `doctor` 本地自查。
- **时间线防串账**：每 2 分钟核验当前登录 Google 账号 SHA-256 哈希，切换到个人号自动进入免计待机并排除对应时段，切回家庭号不会回溯串账。
- **组长独立视角**：排行榜与累计差值偷跑告警仅对持有 `ADMIN_KEY` 的后台管理员可见，组员免 Git 一行命令即可完成安装。

## 组长一键部署

1. 首次推送代码至 GitHub 后，进入仓库主页右侧 **Packages** -> `agy-radar` -> **Package settings**，将镜像可见性改为 **Public**（公开拉取）。
2. 在服务器上创建 `.env`：
   ```env
   GITHUB_OWNER=你的GitHub用户名小写
   ADMIN_KEY=请设置至少16位高强度随机密码
   ```
3. 启动服务与自动热更新守护：
   ```bash
   docker compose up -d
   ```
4. 浏览器打开 `https://你的反代域名/admin`，输入 `ADMIN_KEY` 即可生成组员免克隆一键安装指令。

## 成员端自查命令（需 Node.js >= 22.13）

- 查看最近一次上报的纯数字报文：`node ~/.config/agy-radar/radar-agent.mjs audit`
- 本机数据源与账号识别健康诊断：`node ~/.config/agy-radar/radar-agent.mjs doctor`
