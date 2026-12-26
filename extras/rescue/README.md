# Rescue kit

[中文](README.zh.md)

You run a coding agent in nanocode around the clock and talk to it from your phone. One evening it stops answering. This kit gets you out of that from the phone, **with no AI in the loop**: you send a fixed phrase, a plain script does the work and reports back.

There are two ways in, and neither needs the agent:

- **Chat** (Feishu/Lark). A small listener reads the group and reacts to a fixed list of phrases.
- **A web page**, for when chat is what broke. Four buttons, protected by the nanocode login token.

Replies and messages to the agent are in Chinese. The phrases you send can be Chinese or English, and `words/*.json` is yours to edit.

| You send | It does |
| --- | --- |
| `状态` / `status` | says who is on duty, whether it can talk, whether nanocode is up |
| `救秘书` / `rescue agent` | frees the stuck session and makes the agent answer; if that fails, hands over to another seat |
| `强制接管 A2` / `take over A2` | switches to seat A2 |
| `换秘书` / `switch agent` | switches to any seat that can talk |
| `重启 nanocode` / `restart nanocode` | asks once more, then restarts nanocode and brings the session back |
| `地址` / `address` | the links to open on the phone |
| `帮助` / `help` | the full list |

A **seat** is one nanocode tab plus the account it runs on. Two or three seats on different accounts is what makes switching useful: when one account is out of quota or logged out, another takes over.

## What it can and cannot fix

It can fix:

- a session marked busy that has no process behind it, or a process that stopped producing anything. Messages you had queued are delivered afterwards, in order;
- a seat that is out of quota, logged out or answering with the wrong model: another seat takes over;
- nanocode itself not answering: it is restarted, and the session comes back.

"Done" is only reported after the agent on duty has really written a reply. If a switch fails halfway, everything is put back.

It cannot fix:

- the machine being off or unreachable;
- every account being out of quota or logged out at once. It tells you which one needs a login;
- chat being down **and** the phone having no route to the machine.

It covers takeover and first aid only. Dashboards, schedulers and running it across several machines are not part of it.

## Set up in five minutes

You need Linux with user-level systemd, Python 3.8+, Node 18+, `curl`, and nanocode running **as your own user** (the single-user server, `node server/index.js`, not the multi-user system mode).

**1. nanocode as a user service.** Skip this if you already have one. From your nanocode checkout, after `npm install`:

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
loginctl enable-linger "$USER"      # keep it running after you log out
```

Give nanocode a login token if it has none; the rescue page uses the same one (6 characters or more):

```bash
read -rsp 'token: ' T; printf '{"token":"%s"}' "$T" | curl -s localhost:9475/api/auth/token -H 'content-type: application/json' -d @-
```

**2. Log in each account** in its own config directory, for example `CLAUDE_CONFIG_DIR=~/.claude-team2 claude`, then `/login`.

**3. Write your config.**

```bash
cd extras/rescue
cp rescue.example.json ~/my-rescue.json
```

Edit it: your seats, and `nano_store` (the `data/nanocode.json` inside your nanocode checkout). Leave each `tab` empty. For chat and the phone address, see below; both can wait.

**4. Make the seats, then install.**

```bash
python3 setup_seats.py --config ~/my-rescue.json    # makes one nanocode tab per seat, writes the ids into the file
./install.sh --config ~/my-rescue.json              # copies everything to ~/.local/share/nanocode-rescue, starts the services
./install.sh --check
```

`setup_seats.py` also writes down the first `auto` seat as the one on duty, and sets nanocode's `claude_driver` to `cli`: each turn is then a process of its own, which is how the kit tells a stuck session from a busy one.

### Chat

1. Install the Lark CLI with `npm i -g @larksuite/cli` and log it in with a bot app that is a member of your group and may read and send messages there.
2. Put the group's id into `chat_id` and your own open id into `owner_id`. Only messages from that one person count.
3. Edit the installed file, `~/.local/share/nanocode-rescue/rescue.json`, and run `./install.sh` again so that the listener is started.

If you also run a bridge that forwards chat to the agent, set `bridge_unit` (and `restart_units`, if it reads who is on duty from `duty_env`). The kit then restarts it after a switch and can restart it on request.

### Web page

The page is at `http://<address>:9480/rescue`. Set `address` to what your phone can reach this machine at (a LAN or VPN address). Do not put it on the open internet: it is plain HTTP.

### Seats

| Key | Meaning |
| --- | --- |
| `config_dir` | the account's `CLAUDE_CONFIG_DIR` |
| `model`, `effort` | what it must run on. A reply from another model does not count |
| `auto` | may be picked without asking |
| `owner_only` | only when the owner names it, for example an expensive model |
| `engine: "codex"`, `home`, `codexPath`, `env` | a ChatGPT seat: its `CODEX_HOME`, the full path of the `codex` program, extra environment such as a proxy. Never picked automatically, only when you name it |

```json
"C1": { "engine": "codex", "home": "~/.codex", "codexPath": "/usr/local/bin/codex", "model": "<model>", "effort": "high", "tab": "" }
```

nanocode runs all Codex tabs on the account in `~/.codex`, so one ChatGPT seat is what works out of the box. After adding a seat, run `python3 setup_seats.py` in the installed directory; with a ChatGPT seat it also sets nanocode's `codex_driver` to `sdk`.

All other keys, with their defaults, are at the top of `rescue_conf.py`. The config is read again on every use, so an edit needs no restart, except for the chat and web settings.

## Rehearse it

Do this once now, not on the evening you need it. From `~/.local/share/nanocode-rescue`:

```bash
python3 rescuectl.py status            # who is on duty, can it talk
./takeover.sh A2 --try                 # makes A2 say one sentence. Nothing is switched
TAKEOVER_DRILL=1 ./takeover.sh A2 --force      # really switches to A2 and tells it this is a drill
TAKEOVER_DRILL=back ./takeover.sh A1 --force   # and back again
./takeover.sh --verify                 # all pointers agree
```

Then from the phone: send `状态` in the group, open the web page and log in.

To rehearse the real thing, send `救秘书` while the agent is idle. It has to answer.

## Undo

```bash
./install.sh --undo
```

This puts back what was there before the last install: the files, the config, and the two services. Nanocode, the tabs and the accounts are not touched. State and logs stay in `state_dir` (`~/.local/state/nanocode-rescue`).

To only stop it: `systemctl --user disable --now nanocode-rescue-watch nanocode-rescue-web`.

## What is in here

| File | |
| --- | --- |
| `rescuectl.py` | the single entry point; chat and web both call it, and it only knows a fixed set of actions |
| `takeover.sh` | the switch: check, stop the old agent, move the pointers, brief the new one, wait until it answers |
| `revive.sh` | rescue in place |
| `liveness.py` | the one judge of "is this seat alive" |
| `standdown.sh`, `wake.sh`, `restart-nanocode.sh` | send the old agent home, deliver a message, restart the service |
| `rescue_watch.py`, `rescue_feishu.py`, `rescue_words.py`, `words/` | the chat side |
| `web/` | the page |
| `rescue_conf.py`, `rescue.example.json` | configuration |
| `setup_seats.py`, `install.sh` | setup |

To hook in your own machinery, point `site` at a shell file that redefines the `site_*` functions in `takeover.sh`.
