# EarGuard Server

自托管的耳机听力健康监测与 **世界卫生组织（WHO / ITU-T H.870）** 安全用耳建议 Web 工作台，基于 **Solid 2.0 + Vite 8 + Node.js 原生 `node:sqlite`** 构建。

> 配套 Windows 桌面端采集仓库：**[EarGuard-Windows-Client](https://github.com/ishidadao/EarGuard-Windows-Client)**

---

## 核心功能

- **实时遥测面板**：接收桌面端定时上报的实时声压级（`dB(A)`）、解码耳放 USB HID 硬件音量/增益档位、WASAPI 独占状态与预警信号。
- **WHO / ITU-T H.870 个性化护耳诊断引擎**：
  - 按成人安全标准（`80 dB(A) × 40 小时/周`，`3 dB` 交换率）与 **NIOSH** 日标准（`85 dB(A) × 8 小时/天`）动态计算本周剩余安全聆听时长；
  - 从**周剂量预算、器材增益匹配、单次连续佩戴时长（60-60 原则）、动态瞬态峰值冲击、深夜用耳习惯** 5 个维度输出具体可执行的调音与休息建议。
- **多维可视化分析**：
  - 当日分钟级等效声压 $L_{\text{eq}}$ 与瞬峰 $L_{\max}$ 趋势曲线；
  - 7 级声压区间暴露时长占比；
  - 24 小时用耳热力分布与近 14 天趋势对比。
- **零编译原生存储 & 轻量鉴权**：
  - 直接使用 Node.js 22.5+ 内置 `node:sqlite`（WAL 模式），无需安装编译 C++ 原生扩展或外部数据库；
  - 桌面端上传采用独立高熵 `Bearer Token`（支持一键轮换），Web 面板支持通过环境变量开启 `HttpOnly` 登录密码保护。

---

## 快速部署

### 环境要求
- **Node.js >= 22.5.0**（推荐使用 Node.js 22 LTS 或 24+，内置 `node:sqlite`）

### 1. 安装依赖并构建前端

```bash
git clone https://github.com/ishidadao/EarGuard-Server.git
cd EarGuard-Server

npm run install:all
npm run build:web
```

### 2. 配置环境变量并启动

```bash
cp .env.example .env
# 如需在公网暴露，建议在 .env 中设置 EARGUARD_ADMIN_PASSWORD 与 PUBLIC_BASE_URL
npm start
```

启动后访问 `http://localhost:3080`，点击右上角 **「桌面端接入配置」** 即可复制专属的 **API URL** 与 **Bearer Token** 填入 [EarGuard-Windows-Client](https://github.com/ishidadao/EarGuard-Windows-Client)。

---

## API 概览

| 方法 | 路径 | 鉴权方式 | 说明 |
| :--- | :--- | :--- | :--- |
| `POST` | `/api/earguard/ingest` | `Authorization: Bearer <eg_token>` | 桌面客户端上报实时状态、当日汇总与分钟样本 |
| `GET` | `/api/earguard/overview?date=YYYY-MM-DD` | Web 会话 Cookie（若配置密码） | 获取实时状态、历史统计与 WHO 评估报告 |
| `GET` | `/api/earguard/token` | Web 会话 Cookie | 查看当前桌面端接入 URL 与 Token |
| `POST` | `/api/earguard/token/rotate` | Web 会话 Cookie | 轮换生成新的桌面端上传 Token |

## License

[MIT](./LICENSE)
