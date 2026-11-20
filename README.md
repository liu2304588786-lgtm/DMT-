# eNAT 自动 Mint 脚本

这是一个基于 Node.js 和 `viem` 的 eNAT 自动 mint 脚本，用于：

- 扫描历史区块，寻找还未被 mint 的目标区块
- 监听以太坊新块，在满足条件时自动发起 mint
- 将 mint 记录保存到本地状态文件，方便断点续跑

## 项目结构

```text
.
├─ minter.js         # 主脚本
├─ package.json      # 项目依赖与命令
├─ env.example       # 环境变量示例
├─ .gitignore        # Git 忽略规则
└─ README.md         # 项目说明
```

## 环境要求

- Node.js 18 或更高版本
- 一个可用的 Ethereum Mainnet RPC
- 一个专门用于执行脚本的钱包私钥

## 安装依赖

```bash
npm install
```

## 环境变量配置

参考 `env.example` 创建 `.env` 文件，并填写你自己的配置：

```env
PRIVATE_KEY=0x你的私钥
ETH_RPC_HTTP=https://你的-mainnet-rpc
ETH_RPC_WS=wss://你的-mainnet-ws-rpc
```

字段说明：

- `PRIVATE_KEY`：执行 mint 的钱包私钥
- `ETH_RPC_HTTP`：必填，用于链上查询和发送交易
- `ETH_RPC_WS`：可选，用于更快地监听新区块

## 运行方式

### 1. 历史扫描模式

只扫描历史区块并尝试补 mint：

```bash
npm run history
```

### 2. 实时监听模式

只监听新区块并尝试即时 mint：

```bash
npm run realtime
```

### 3. 混合模式

同时执行历史扫描和实时监听：

```bash
npm start
```

## 状态文件说明

程序运行时会生成 `state.json`，用于保存：

- 已扫描到的最新区块
- 已 mint 的区块记录
- 累计 mint 数量

该文件属于本地运行状态，默认不会上传到 Git 仓库。

## 使用建议

- 不要把真实 `.env` 文件上传到任何公开仓库
- 不要使用主钱包私钥，建议单独创建一个小额钱包
- 运行前先准备足够的 ETH 用于支付 gas
- 先用稳定 RPC 测试，避免因为限流导致脚本判断不准确

## 安全说明

本项目会直接使用私钥签名并发送链上交易，请务必：

- 只在你信任的本地环境中运行
- 妥善保管私钥，不要截图、不要发给他人
- 在使用前自行审阅代码逻辑和交易行为

## 许可证

如需开源发布，建议后续补充 `LICENSE` 文件。

<!-- felix-ai-shop:start -->

---

### 🛒 Felix AI 工具小铺

各种低价 AI 工具，稳定直供 → **[felixaitools.shop/](https://felixaitools.shop/)**

<!-- felix-ai-shop:end -->
