# capy-connect

把 Capy 接入 DeepSeek Harness 的插件。

模型推理在 Capy 云端，工具调用由 DSH 在本地执行。附带一组 Capy 账号管理工具和可视化面板。

## 安装

```sh
dsh plugin --profile web add github:helloloveworld/capy-connect
```

安装后重启 DSH 引擎。

## 配置

**1. 创建配置文件** `$DSH_HOME/capy-connect/config.json`

```json
{
  "apiKey": "capy_xxxxxxxx",
  "projectId": "project_xxxxxxxx",
  "workspaceRoot": "~/capy-ws"
}
```

API Key 在 [Capy Settings → API](https://capy.ai/settings/api) 创建。

**2. 配对设备**

打开面板「Capy 连接」，点「重新配对设备」，按提示在浏览器完成授权。

**3. 开启连接**

面板点「开启连接」，或：

```sh
echo on > $DSH_HOME/capy-connect/.conn
```

**4. 开始使用**

模型选择器里选择 Capy 提供的模型。

## 工具

插件注册以下工具，安装后自动可用。

| 工具 | 作用 |
|---|---|
| `capy_list_projects` | 列出项目 |
| `capy_list_threads` | 列出线程，最多 100 条 |
| `capy_get_thread` | 线程详情 |
| `capy_thread_messages` | 读取线程消息 |
| `capy_balance` | 查询余额 |
| `capy_watch_thread` | 观察线程事件流，最长 40 秒 |
| `capy_archive_thread` | 归档线程，需 `confirm: true` |
| `capy_interrupt_thread` | 打断运行中的线程，需 `confirm: true` |

## 面板

### dsh-go

对话详情页「插件」页签。

- **Capy 连接** — 网关与设备状态，连接开关、检测修复、设备配对
- **Capy 线程** — 线程列表，支持加载更多、查看详情、观察事件、打断、归档

### Web 界面

侧边栏「插件」中选择本插件，或从「设置」进入「Capy 连接」。

提供连接开关、网关与设备状态、API Key、工作区路径、设备配对。

修改工作区路径后，网关与设备隧道会自动重启以应用新路径。

## 配置项

| 字段 | 必填 | 默认 | 说明 |
|---|---|---|---|
| `apiKey` | 是 | — | Capy API Key |
| `projectId` | 是 | — | 项目 ID |
| `workspaceRoot` | 否 | `~/capy-ws` | 工作区路径 |
| `models` | 否 | `particle/particle-1` | 模型列表 |
| `port` | 否 | `3000` | 网关端口 |
| `proxyKey` | 否 | 自动生成 | 网关访问密钥 |

`models` 填写 Capy 支持的模型 ID 后重启网关生效。模型可用范围由 Capy 账号的额度决定。

## 数据位置

运行时数据存放在 `$DSH_HOME/capy-connect/`，与插件目录分离，插件目录可独立备份或分发。

```
config.json     配置，权限 600
device.json     设备凭据，权限 600
threads.json    对话与线程的映射
*.log           JSON 行日志
```

## 安全

设备守护会响应云端下发的执行请求，因此有三层护栏：

- **路径限制** — 文件操作限制在 `workspaceRoot` 内，敏感路径一律拒绝
- **命令 denylist** — 拦截破坏性操作、远程脚本执行、系统级操作等
- **环境最小化** — 子进程只继承必要变量，不传递平台密钥

denylist 属于纵深防御，不是安全边界。实际的边界是路径限制和账号保管。

## 架构

```
DSH  →  gateway (127.0.0.1:3000)  →  Capy 云端 agent
              ↓                           │
        DSH 执行工具  ◀──  <CMD>命令</CMD> ┘
              │
              └──  结果回传  ──▶  循环直到 <DONE>
```

设备隧道负责让 Capy 云端触达本机。

## 日志

```sh
grep '"level":"error"' $DSH_HOME/capy-connect/gateway.log   # 错误日志
grep -i guard $DSH_HOME/capy-connect/daemon.log              # 护栏记录
```

## 要求

Node.js 18 或更高版本。无第三方运行时依赖。

## 许可

MITNC-1.0（MIT + NO CLAUDE）—— 排除 Anthropic 及其关联方使用本项目代码。详见 [LICENSE](./LICENSE)。
