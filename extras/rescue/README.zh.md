# 救援包

[English](README.md)

你让一个写代码的助手在 nanocode 里一直开着，平时在手机上跟它说话。某天晚上它不理你了。这一套让你在手机上自己把它救回来，**全程不靠任何 AI**：发一句固定的话，一支普通脚本去做，做完告诉你结果。

有两个入口，都不需要那个助手活着：

- **聊天群**（飞书 / Lark）：一个小程序盯着群，只认固定的几句话。
- **网页**：给「坏的就是聊天」的时候用。四个按钮，用 nanocode 的登录口令进。

下面把那个助手叫「秘书」，和脚本回你的话一致。脚本回话、交代秘书都是中文；你发的话中英文都行，词表在 `words/*.json`，可以改。

| 你发 | 它做什么 |
| --- | --- |
| `状态` | 告诉你谁当值、能不能说话、会话服务好不好 |
| `救秘书` | 解开卡住的会话，叫它开口；叫不醒就换一个席位 |
| `强制接管 A2` | 换到 A2 这个席位 |
| `换秘书` | 随便换一个能说话的 |
| `重启 nanocode` | 再问你一次，然后重启 nanocode，把会话接回来 |
| `地址` | 手机能打开的网址 |
| `帮助` | 完整的词表 |

**席位**就是 nanocode 里的一个标签，加上它用的那个账号。最好有两三个席位、分在不同账号上：一个账号额度用光或者登录掉了，另一个能顶上。

## 能救什么，救不了什么

能救：

- 会话显示在忙、其实背后没有进程，或者进程在但早就不出东西了。你排着没送到的话，会按先后补给它；
- 席位额度用光、登录失效、用的模型不对：换另一个席位；
- nanocode 自己不应答：重启它，再把会话接回来。

只有当值的秘书真写出了一句回话，才会告诉你「好了」。换到一半失败，会全部退回原样。

救不了：

- 机器关了，或者连不上；
- 所有账号同时用光或者掉登录。它会告诉你哪一个要重新登录；
- 聊天坏了，**而且**手机也连不到这台机器。

这里只管接管和急救。看板、排班、多台机器之间切换，都不在里面。

## 五分钟配好

需要：Linux，能用 `systemctl --user`；Python 3.8 以上；Node 18 以上；`curl`；nanocode 用**你自己的用户**跑着（单人的 `node server/index.js`，不是多用户的 system mode）。

**1. 让 nanocode 成为一个用户服务。** 已经是了就跳过。在 nanocode 目录里，`npm install` 之后：

```bash
mkdir -p ~/.config/systemd/user
cat > ~/.config/systemd/user/nanocode.service <<EOF
[Service]
WorkingDirectory=$PWD
ExecStart=$(command -v node) server/index.js
Environment="PATH=$PATH"
Environment=PORT=9475
Restart=always
[Install]
WantedBy=default.target
EOF
systemctl --user daemon-reload && systemctl --user enable --now nanocode
loginctl enable-linger "$USER"      # 你退出登录以后它还在
```

nanocode 还没有登录口令的话，设一个（6 位以上），救援网页用的是同一个：

```bash
read -rsp '口令: ' T; printf '{"token":"%s"}' "$T" | curl -s localhost:9475/api/auth/token -H 'content-type: application/json' -d @-
```

**2. 每个账号登录一次**，各用各的配置目录，比如 `CLAUDE_CONFIG_DIR=~/.claude-team2 claude`，进去以后 `/login`。

**3. 写你的配置。**

```bash
cd extras/rescue
cp rescue.example.json ~/my-rescue.json
```

改两样：席位，和 `nano_store`（你那份 nanocode 目录里的 `data/nanocode.json`）。`tab` 都留空。聊天和手机地址见下面，可以以后再配。

**4. 建席位，再安装。**

```bash
python3 setup_seats.py --config ~/my-rescue.json    # 每个席位在 nanocode 里建一个标签，编号写回这份文件
./install.sh --config ~/my-rescue.json              # 装到 ~/.local/share/nanocode-rescue，起服务
./install.sh --check
```

`setup_seats.py` 还会把第一个 `auto` 席位记成现在当值的，并把 nanocode 的 `claude_driver` 设成 `cli`：这样每说一轮就是一个单独的进程，这一套靠它分清「真在忙」和「卡住了」。

### 接上聊天群

1. `npm i -g @larksuite/cli` 装上飞书命令行，用一个机器人应用登录；这个机器人要在你的群里，能读群消息、能发消息。
2. 群的编号填进 `chat_id`，你自己的 open id 填进 `owner_id`。只有这一个人说的话算数。
3. 改的是装好的那份 `~/.local/share/nanocode-rescue/rescue.json`；改完再跑一次 `./install.sh`，盯群的服务就起来了。

如果你另有一个把群消息转给秘书的「桥」，填上 `bridge_unit`（它要是从 `duty_env` 读当值的是谁，再填 `restart_units`）。这样换人以后会顺手重启它，你也可以发 `重启飞书桥`。

### 网页

网址是 `http://<地址>:9480/rescue`。`address` 填手机连得到这台机器的地址（局域网或 VPN）。它是明文的 HTTP，别放到公网上。

### 席位

| 键 | 意思 |
| --- | --- |
| `config_dir` | 这个账号的 `CLAUDE_CONFIG_DIR` |
| `model`、`effort` | 必须用哪个模型。别的模型回的话不算数 |
| `auto` | 可以不问你就自动选它 |
| `owner_only` | 只有你点名才用，比如很贵的模型 |
| `engine: "codex"`、`home`、`codexPath`、`env` | ChatGPT 席位：它的 `CODEX_HOME`、`codex` 程序的完整路径、要加的环境变量（比如代理）。从不自动选，只有你点名才上 |

```json
"C1": { "engine": "codex", "home": "~/.codex", "codexPath": "/usr/local/bin/codex", "model": "<模型名>", "effort": "high", "tab": "" }
```

nanocode 的 Codex 标签都用 `~/.codex` 里的账号，所以直接能用的是一个 ChatGPT 席位。加了席位以后，在装好的目录里跑一次 `python3 setup_seats.py`；有 ChatGPT 席位时，它还会把 nanocode 的 `codex_driver` 设成 `sdk`。

其他的键和默认值都在 `rescue_conf.py` 开头。配置每次用都重新读，改完不用重启；只有聊天和网页那几项要重跑 `install.sh`。

## 先演练一遍

现在就做一次，别等到出事那晚。在 `~/.local/share/nanocode-rescue` 里：

```bash
python3 rescuectl.py status            # 谁当值、能不能说话
./takeover.sh A2 --try                 # 让 A2 说一句，什么都不换
TAKEOVER_DRILL=1 ./takeover.sh A2 --force      # 真的换到 A2，并告诉它这是演练
TAKEOVER_DRILL=back ./takeover.sh A1 --force   # 换回来
./takeover.sh --verify                 # 各处记的当值是不是同一个
```

然后拿起手机：在群里发 `状态`，再打开网页登录一次。

想真演一次，就在秘书闲着的时候发 `救秘书`，它必须开口回一句。

## 怎么退

```bash
./install.sh --undo
```

退回上一次安装之前的样子：文件、配置、两个服务。nanocode、标签、账号都不动。状态和日志留在 `state_dir`（`~/.local/state/nanocode-rescue`）。

只想先停掉：`systemctl --user disable --now nanocode-rescue-watch nanocode-rescue-web`。

## 里面有什么

| 文件 | |
| --- | --- |
| `rescuectl.py` | 唯一的入口，聊天和网页都调它；只认固定的几个动作 |
| `takeover.sh` | 换人：体检、叫停旧的、改指向、交代新的、等它真开口 |
| `revive.sh` | 原地救 |
| `liveness.py` | 「这个席位还活着吗」只由它判 |
| `standdown.sh`、`wake.sh`、`restart-nanocode.sh` | 让旧秘书下班、投一句话、重启服务 |
| `rescue_watch.py`、`rescue_feishu.py`、`rescue_words.py`、`words/` | 聊天这一边 |
| `web/` | 网页 |
| `rescue_conf.py`、`rescue.example.json` | 配置 |
| `setup_seats.py`、`install.sh` | 建席位、安装 |

想接上你自己的东西，把 `site` 指到一个 shell 文件，在里面重写 `takeover.sh` 的 `site_*` 函数。
