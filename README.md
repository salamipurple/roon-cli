# roon-cli

`roon-cli` (alias `rcli`) runs a persistent local Roon Extension server. The
server keeps its Roon Core connection open while CLI commands use its localhost
API, avoiding a reconnect for every command.

Project source: <https://github.com/salamipurple/roon-cli>

## Requirements

- Node.js 18 or newer
- A running Roon Core reachable on the local network
- Roon authorization for the **Roon CLI** extension

## Install and run

```sh
npm install -g roon-cli
rcli --help
rcli server start
```

The server stays in the foreground. Leave it running while using commands in
another terminal. It discovers and connects to Roon; the first start may require
enabling **Roon CLI** in **Roon Settings > Setup > Extensions**. Both `roon-cli` and the shorter `rcli` are installed as commands.
Check the connection or stop the server with:

```sh
rcli server status
rcli server stop
```

The server listens only on
`127.0.0.1`; run commands on the same machine, or use SSH to reach a Raspberry
Pi. For always-on use, run it as a systemd service.

The extension authorization and local API credential are saved in the OS
configuration directory:

- macOS: `~/Library/Application Support/roon-cli/config.json`
- Linux: `$XDG_CONFIG_HOME/roon-cli/config.json` or `~/.config/roon-cli/config.json`
- Windows: `%APPDATA%\roon-cli\\config.json`

The local API token is private to the server's user account. Do not copy or
share the config file.

## Raspberry Pi systemd service

Install `roon-cli` on the Pi (`npm install -g roon-cli`). Create
`/etc/systemd/system/roon-cli.service`, replacing `roon` and its home directory
with the account you chose:

```ini
[Unit]
Description=Roon CLI Extension Server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=roon
Environment=HOME=/home/roon
ExecStart=/usr/bin/env rcli server start
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

Enable and start the service:

```sh
sudo systemctl daemon-reload
sudo systemctl enable --now roon-cli
sudo systemctl status roon-cli
```

Enable the extension in Roon once. Its authorization is stored in the service
user's home directory and reused after service restarts. Use `journalctl -u
roon-cli -f` to view server logs. Commands can be run on the Pi as the service
user, or over SSH, for example:

```sh
ssh roon@pi rcli zones
```

## Commands

Use a zone/output ID or its exact display name. `--json` is available on every
command for scripts. Core discovery waits up to 30 seconds; change this with
`--timeout <milliseconds>`.

```sh
rcli zones
rcli outputs --json
rcli control "Living Room" play
rcli volume "Living Room" up
rcli volume "Living Room" relative -2.5
rcli volume "Living Room" step 1
rcli mute "Living Room" toggle
rcli seek "Living Room" 90
rcli settings "Living Room" --shuffle true --loop loop
rcli group "Living Room" "Kitchen"
rcli transfer "Living Room" "Office"
rcli queue "Living Room"
rcli play-album "Living Room" "Kind of Blue"
rcli browse albums --pop-all --count 30
rcli browse --hierarchy search --input "Miles Davis" --pop-all
rcli browse-load albums --offset 30 --count 30
rcli image IMAGE_KEY --out cover.jpg --scale fit --width 600 --height 600
rcli watch zones --json
```

For general browsing, use the `item_key` returned for a selectable item:

```sh
rcli browse --pop-all
rcli browse --item-key ITEM_KEY
```

`play-album` searches Roon, requires an unambiguous album-name match, and
activates Roon's album play action:

```sh
rcli play-album "Living Room" "Kind of Blue"
```

The browse command executes the API's `browse` and `load` operations and prints
the list response. Set its hierarchy with a positional name or `--hierarchy`,
and use `--item-key`, `--input`, `--zone-id`, `--pop-levels`, `--refresh-list`,
`--session-key`, `--display-offset`, `--offset`, `--count`, and `--level` to
control the request. `browse-load` issues the API's `load` operation directly
against the current Roon browse session.

`settings` accepts the common shuffle, auto-radio, and loop settings as flags;
use `--settings '{"future_setting":true}'` to pass additional setting fields
supported by a Core.

## API coverage

The CLI maps the official client-side services as follows:

- **Browse:** `browse`, `load`
- **Image:** `get_image` (writes returned image bytes to `--out`)
- **Transport:** `get_zones`, `get_outputs`, `subscribe_zones`,
  `subscribe_outputs`, `subscribe_queue`, `control`, `seek`, `change_volume`,
  `mute`, `mute_all`, `pause_all`, `standby`, `toggle_standby`,
  `convenience_switch`, `transfer_zone`, `group_outputs`, `ungroup_outputs`,
  `change_settings`, and `play_from_here`

Volume changes support absolute, relative, and relative-step modes through
`volume set`, `volume relative`, and `volume step` respectively.

Use `queue` for a one-time queue snapshot and `watch queue <zone>` to keep
receiving subscription updates. `watch zones` and `watch outputs` stream their
corresponding updates until Ctrl-C.

The Roon Extension API also defines services an extension may **provide** to
Roon (for example status, settings UI, source control, or hardware volume
control). Those are extension-authoring interfaces, not services offered by a
Roon Core for this CLI to call; device-specific functionality must be implemented
by the extension that owns the device.

## License

MIT. See [LICENSE](./LICENSE).
