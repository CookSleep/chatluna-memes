<div align="center">

<img src="docs/icon.svg" alt="ChatLuna Memes" width="128" height="128">

# ChatLuna Memes

[![License](https://img.shields.io/badge/license-MIT-10b981?style=flat-square)](LICENSE)
[![ChatLuna](https://img.shields.io/badge/ChatLuna-V2-8b5cf6?style=flat-square)](https://github.com/ChatLunaLab/chatluna)

**让 ChatLuna 会发表情包的 V2 插件**

把本地表情包和外部随机图 API 整理成一组随机图地址，注入 ChatLuna 的预设，模型就能按语境挑一张发出去。<br>
用 AI 为每张图生成标签和别名，模型可以按关键词找图；群里反复出现的图会被收进待审区，确认后一键归档。<br>
所有管理和设置都在 ChatLuna WebUI 里完成，保存后立即生效。

</div>

---

## ✨ 功能

### 🗂️ 表情包与外部图源
- **表情包**：上传本地图片或导入外链，每个表情包有自己的随机图地址，如 `/chatluna-memes/猫猫`。
- **外部图源**：把随机图 API 挂到同一个前缀下，访问时 302 跳转过去；添加前可以先试一下能不能取到图。
- **管理**：多选后批量移动、删除和标注，标签与别名跟着图片一起移动；重复上传会复用已有的图片和标注。

### 💬 ChatLuna 注入
- **两个变量**：`{chatluna_memes}` 是完整的使用说明，`{chatluna_memes_list}` 只有随机图清单，按需选一个填进预设。
- **提示词模板**：在「配置」里修改使用说明的模板，在「预览」里查看渲染后的完整文本。
- **自动更新**：增删表情包或外部图源后，变量内容随之更新，空表情包不会列出。

### 🏷️ AI 标注与搜索
- **自动标注**：用 ChatLuna 中的模型为上传、偷图和归档的图片生成标签与别名，也可以在编辑弹窗里手动识别。
- **按关键词找图**：随机图地址后加 `?q=关键词`，按别名、标签和文件名找最匹配的一张；不带表情包名时在全部表情包里搜索。
- **用量可控**：可以设置并发数、重试、超时和每日请求上限，在「预览」里查看任务进度并随时取消。

### 📥 自动收集与待审区
- **图片收集**：开启后，自动收集群聊中的图片放进待审区，默认只收集群聊中的表情包（忽略普通图片），也可切换为收集群聊中的所有图片。支持按黑名单／白名单筛选会话，出现次数、体积范围和每群每日上限都可以调整。
- **相似分组**：按感知哈希把相似的图片归为一组，方便整组归档或删除。
- **过期清理**：待审区的图片超过保留天数后自动删除。

---

## ✅ 前置条件

- ChatLuna V2，启用数据库服务。下载外部图片时还需启用 HTTP 服务。V2 包名为 `chatluna-plugin-memes`。
- 需要发图和管理页时启用 `server` 和 ChatLuna WebUI。
- ChatLuna 注入和 AI 标注需要 [ChatLuna](https://github.com/ChatLunaLab/chatluna)。AI 标注要选支持识图的模型。

## 🚀 使用

1. 启用插件后，在 ChatLuna WebUI 侧栏打开 **表情包**。
2. 在「表情包」中新建表情包，上传图片；需要的话在「外部图源」中添加随机图 API。
3. 在「配置」中开启 ChatLuna 注入，把 `{chatluna_memes}` 填入 ChatLuna 预设中合适的位置（例如介绍可用能力的部分）。**变量只有填进预设才会生效**。
4. 机器人对外的地址和实例的公开地址 不同时（例如经过反向代理），在「配置」中填写对外地址，否则模型拿到的地址无法访问。

### 随机图地址

| 地址 | 作用 |
| --- | --- |
| `/chatluna-memes/表情包名` | 从表情包中随机返回一张；外部图源则 302 跳转 |
| `/chatluna-memes/表情包名?q=关键词` | 在该表情包里按关键词找图，找不到时随机返回 |
| `/chatluna-memes?q=关键词` | 在全部表情包里按关键词找图 |
| `/chatluna-memes/表情包名/文件名` | 返回指定的本地图片 |

前缀可以在「配置」中修改，修改后已经发出去的旧地址会失效。

### 命令

| 命令 | 作用 |
| --- | --- |
| `chatluna.memes.list` | 列出可用的表情包和外部图源 |
| `chatluna.memes.stole <表情包名>` | 引用带图片的消息后发送，把图片存进表情包；别名 `偷了` |
| `chatluna.memes.tagall [-f]` | 为还没有标注的图片排队标注，`-f` 重新标注全部图片 |
| `chatluna.memes.untagall [-c <表情包名>]` | 清空全部或指定表情包的标注 |

除 `list` 外的命令需要 5 级权限。

## 从 V1 迁移

在 V2 实例中使用原图库时，一起迁移 `data/chatluna-memes/` 和数据库中的 `chatluna_memes_*` 表。标签、别名、外部图源和待审记录保存在数据库里。

## 🔁 从 memesluna 迁移

本项目是 fork [lumia1998/memesluna](https://github.com/lumia1998/koishi-plugin-memesluna) 后修改并独立发布的插件。首次启动时会自动迁移原插件的数据，只执行一次。不需要迁移的话，在首次启用前把插件配置里的 `migrateMemesluna` 关掉；关闭后首次启动不迁移，之后再开启也不会补做。之前迁移中途失败过的话不能关闭，请保持开启并重启插件以完成迁移。迁移内容：

- **设置**：读取原插件在管理页保存的设置，没有则读取 koishi.yml 中原插件的配置。原来的默认前缀 `/memesluna` 改为 `/chatluna-memes`，自定义的前缀保留。
- **数据**：复制 `data/memesluna` 中的图片，以及 `memesluna_*` 数据表中的表情包、外部图源和待审区记录。
- **原数据**：不会删除，确认无误后可以手动删除 `data/memesluna` 和 `memesluna_*` 数据表。
- **停用原插件**：迁移不需要原插件在运行。请先停用原插件再启用本插件，两者同时启用时路由会冲突。
- **预设**：`{memesluna}` 改名为 `{chatluna_memes}`，`{endpoint}` 改名为 `{chatluna_memes_list}`，需要在预设中一并替换。

## 🔒 数据与安全

- 图片保存在 `data/chatluna-memes`，设置保存在其中的 `.settings.json`，记录保存在 `chatluna_memes_*` 数据表中。
- 管理页使用 ChatLuna WebUI 的管理员会话，随机图地址可公开访问。
- 下载图片时拒绝直接指向内网 IP 的地址，并按文件内容判断真实格式，不信任扩展名。
- 管理页里的缩略图由浏览器直接加载。外链显示「无法预览」时，常见原因是防盗链、跨域限制或只有服务器能访问的内网地址，不代表机器人发图会失败。

## 开发与构建

使用 Node.js 24。在已构建的 ChatLuna V2 源码目录下检出本仓库到 `external/memes`，在插件目录执行 `npm ci --workspaces=false --legacy-peer-deps`、`npm run typecheck` 和 `npm run build`。类型检查和宿主集成测试使用 V2 自带的 Cordis、Koishi 命令服务及 ChatLuna 类型。

## 📄 许可

本项目基于 [MIT License](LICENSE) 开源。

## 🙏 致谢

- [memesluna](https://github.com/lumia1998/koishi-plugin-memesluna)（lumia1998）：本项目的前身，表情包路由、外部图源、AI 标注和自动收集都源自它。
- [Koishi](https://koishi.chat/)：聊天机器人框架。
- [ChatLuna](https://github.com/ChatLunaLab/chatluna)：提供变量注入和标注用的模型。
- [Photon](https://github.com/silvia-odwyer/photon)：计算感知哈希，用于相似图片检测。
