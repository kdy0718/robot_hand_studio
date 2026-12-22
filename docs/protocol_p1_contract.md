# Protocol P1 Contract - firmware Main v1.1.3 / Sub v1.1.3

This document is the ground-truth ASCII serial contract for `robot_hand_3f` firmware Main `v1.1.3` /
Sub `v1.1.3`. `PROTOCOL_VERSION = 1` (`P1`) is frozen: `v1.1.3` changes no wire packet.
It is derived from the repository protocol, hub CLI, hub communications, node motor-control, calibration
GUI, and calibration documentation. It describes the public hub USB-CDC CLI and machine-readable hub
output. The ESP-NOW packed-wire structures are included only where needed to interpret ASCII behavior.

## 1. Transport & Framing

- Hub serial: `115200 8N1`.
- Node USB serial: `115200 8N1` also (node raw provisioning CLI).
- ESP32-S3 USB CDC is enabled in firmware builds with `ARDUINO_USB_MODE=1` and
  `ARDUINO_USB_CDC_ON_BOOT=1`. For the hub, a dedicated UART bridge may remove
  `ARDUINO_USB_CDC_ON_BOOT=1`. Hub and node firmware call `Serial.begin(115200)` and do not wait for
  a host to attach.
- ASCII host commands are line-oriented. End a command with CR, LF, or CRLF. The hub accepts CR or LF
  separately and dispatches when a terminator arrives.
- Maximum hub CLI input line: **127 bytes of text plus the NUL terminator** (128-byte buffer).
  If 128 or more characters are accumulated before CR/LF, the hub prints `ERR: line too long` at
  the next terminator.
- Maximum node raw-CLI input line: **159 bytes of text plus the NUL terminator** (160-byte buffer).
- Tokens are separated by spaces or tabs. Command names, subcommands, modes, axes, and target words
  are case-insensitive.
- `parseF()` accepts decimal or float syntax only if the whole token parses and narrowing to
  `float` remains finite; for example, `1e100` is rejected because it becomes `+Inf`.
- All integer numeric tokens are parsed strictly as whole decimal text. No trailing characters,
  hexadecimal syntax, or narrowing from an out-of-range value is accepted.

### Boot banner format

Exact hub boot prefixes:

```text
[BOOT] robot_hand_3f hub v1.1.3 (proto 1)
[HUB] ESP-NOW ready | MAC 02:52:48:00:00:00 | CH <1-13> | v1.1.3
```

The ESP-NOW line instead begins `[HUB] ESP-NOW INIT ERROR | ...` when radio initialization fails.

Exact node boot prefixes:

```text
[BOOT] robot_hand_3f node v1.1.3 (proto 1)
[BOOT] NVS config loaded (finger_id=<1-5>)
[BOOT] motor_cfg loaded | cal A=<0|1> B=<0|1>
```

When node state is absent, the corresponding NVS text is `defaults in use`.

## 2. Versioning & Extensibility

- `PROTOCOL_VERSION = 1`.
- `MAIN_FW_VER = "v1.1.3"`.
- `SUB_FW_VER = "v1.1.3"`.
- Do not mix `v1.1.1` hardware with `v1.1.2`/`v1.1.3`: the SG90 coordinate convention and MCP LUT
  angles differ.
- Hub telemetry version fields are:
  - `proto=<unsigned>`: protocol version carried by the node.
  - `fw=<text>`: node firmware string, NUL padded in the wire packet to 8 bytes.
- Phase 1 nodes do not report a protocol version. The hub represents them with `P0` and no
  `@TELEM` v1.1 line.
- ESP-NOW v1.1 packets use `MAGIC=0x5248`, a sequence number, `msg_type`, `node_id`, protocol fields,
  and CRC16-CCITT (poly `0x1021`, initial `0xFFFF`, no reflection/final XOR). The 94-byte
  `HubToSubPacket` Phase 1 prefix and `CMD_ENTER_OTA` layout are immutable and must not change.
- V1.1 control and telemetry packet sizes are exact and remain at or below 64 bytes:

| Packet | Direction | Size |
|---|---|---:|
| `CtrlCmdPacket` | hub -> node | 42 |
| `TelemPacket` | node -> hub | 48 |
| `TuneCmdPacket` | hub -> node | 23 |
| `CalibCmdPacket` | hub -> node | 16 |
| `CalibRespPacket` | node -> hub | 31 |
| Frozen `HubToSubPacket` | hub -> node | 94 |
| Legacy `SubToHubPacket` | Phase 1 node -> hub | 30 |

For forward-compatible `v1.1.x` clients:

- Parse `@TELEM`, `@CAL`, and `@TUNE` as whitespace-delimited `key=value` fields.
- A client should preserve unknown fields and ignore unknown keys without treating the line as
  malformed. It should require the known keys it uses and tolerate new keys inserted in any future
  position.
- Do not infer order by key position. The current wire and ASCII field order is documented below, but
  clients should index named keys.
- `NodeId` is currently the integer node/finger ID `1..5`, with dynamic mapping available through
  `node_id` in packet responses and `id=` in hub lines. The web studio must not assume physical
  finger 1 is always MCP only or hardcode finger count to three. Future 5-finger/wrist modules should
  be represented by a dynamic ID-to-label registry; it must use packet `node_id`/ASCII `id` rather
  than array index as identity. Only after firmware and protocol affordances expand beyond
  `MAX_FINGERS=5` may studios treat IDs above 5 as valid; in v1.1.3, hub CLI IDs and node IDs are
  strictly `1..5`.

## 3. Hub -> Host Messages

### `@TELEM`

Telemetered only with `TELEM <id|ALL|OFF>` or in the 1 Hz dashboard when `DASH ON`.
Each line is emitted at the requested 100 ms cadence and has this exact v1.1.3 key order:

```text
@TELEM id=<1-5> online=<0|1> proto=<n> fw=<string> mode=<MODE> cmd=<MODE> flags=0x<4HEX> sg90=<deg> mcp=<deg> pip=<deg> pwma=<signed-per-mille> pwmb=<signed-per-mille> txn=<0-255> rssi=<dBm> per=<percent> age=<ms>
```

Example:

```text
@TELEM id=1 online=1 proto=1 fw=v1.1.3 mode=PID cmd=PID flags=0x000F sg90=45.00 mcp=30.00 pip=60.00 pwma=100 pwmb=-80 txn=42 rssi=-60 per=0.0 age=20
```

Fields:

| Key | Type/range | Meaning |
|---|---|---|
| `id` | integer 1-5 | sender/finger node |
| `online` | integer 0/1 | hub considers the node online |
| `proto` | integer | protocol version |
| `fw` | text | node firmware string |
| `mode` | `IDLE`, `CALIB`, `RAW`, `PID`, `OTA`, `FAILSAFE`, `?` | actual/running node mode |
| `cmd` | same mode names | hub-command mode snapshot |
| `flags` | 16-bit hex | status bitmask; see below |
| `sg90` | degrees | neutral-relative, slew-limited SG90 command, not measured feedback |
| `mcp` | degrees | axis-A/calibrated MCP angle |
| `pip` | degrees | axis-B/calibrated PIP angle |
| `pwma` | signed integer -1000..1000 | command actually driven to axis A |
| `pwmb` | signed integer -1000..1000 | command actually driven to axis B |
| `txn` | integer 0-255 | last executed tune transaction; 0 means none since boot |
| `rssi` | dBm | receive RSSI |
| `per` | percent | rolling packet-error percentage |
| `age` | milliseconds | age of latest node telemetry |

### Status mode enum

| Wire value | ASCII |
|---:|---|
| 0 | `IDLE` |
| 1 | `CALIB` |
| 2 | `RAW` |
| 3 | `PID` |
| 4 | `OTA` |
| 5 | `FAILSAFE` |

### Status flag bits

| Flag | Bit | Wire mask |
|---|---:|---:|
| `FLAG_SENS_A_OK` | 0 | `0x0001` |
| `FLAG_SENS_B_OK` | 1 | `0x0002` |
| `FLAG_CAL_A_VALID` | 2 | `0x0004` |
| `FLAG_CAL_B_VALID` | 3 | `0x0008` |
| `FLAG_STALL_A` | 4 | `0x0010` |
| `FLAG_STALL_B` | 5 | `0x0020` |
| `FLAG_FAILSAFE` | 6 | `0x0040` |
| `FLAG_CALIB_ACTIVE` | 7 | `0x0080` |
| `FLAG_TUNE_ERR` | 8 | `0x0100` |

`FLAG_TUNE_ERR` is the status of `last_tune_txn`: set means rejected or NVS write failed.
`FLAG_FAILSAFE` means failsafe active or latched. The hub must send a fresh `MODE <id> IDLE` (or
`STOP <id>`) before PID, RAW, or calibration requests are accepted again.

Sending that command is not proof that the latch is gone. A client treats `FAILSAFE` as cleared only
when newer node telemetry shows it. Studio's `IDLE` confirmation requires, per node, a `@TELEM` whose
node data is newer than the send (arrival time minus `age`), with `mode=IDLE`, no `FLAG_FAILSAFE`, and
`cmd` not equal to `PID`, `RAW` or `CALIB`. Arming the host never clears a node `FAILSAFE`.

### `@CAL`

Event response lines use:

```text
@CAL id=<1-5> axis=<A|B> cmd=<ENTER|EXIT|JOG|NUDGE|CAP|SAVE|STREAM|?> status=<status> code=<0-7> mask=<0-15> point=<0-3> plane=<0|1|2> bx=<mT> by=<mT> bz=<mT> deg=<deg>
```

Examples:

```text
@CAL id=1 axis=A cmd=ENTER status=CAL_OK code=0 mask=0 point=0 plane=0 bx=10.000 by=-2.000 bz=5.000 deg=0.00
@CAL id=1 axis=A cmd=STREAM status=CAL_OK code=0 mask=3 point=0 plane=0 bx=10.000 by=-2.000 bz=5.000 deg=30.00
@CAL id=1 axis=A cmd=CAP status=CAL_OK code=0 mask=3 point=1 plane=0 bx=11.000 by=-1.000 bz=4.000 deg=30.00
@CAL id=1 axis=A cmd=EXIT status=CAL_OK code=0 mask=15 point=0 plane=0 bx=10.000 by=-2.000 bz=5.000 deg=45.00
```

Calibration status values:

| Code | Status | Meaning |
|---:|---|---|
| 0 | `CAL_OK` | operation succeeded |
| 1 | `ERR_NOT_STOPPED` | motor not stopped or capture/nudge already active |
| 2 | `ERR_NON_MONOTONIC` | captured four-point LUT is not strictly monotonic |
| 3 | `ERR_LOW_SPAN` | magnetic/angular span is too small |
| 4 | `ERR_INCOMPLETE` | fewer than all four slots are captured, or nudge PWM is zero |
| 5 | `ERR_SENSOR_FAIL` | TMAG5273 read failed or sensor offline |
| 6 | `ERR_BAD_STATE` | failsafe latch set or command requires calibration mode |
| 7 | `ERR_NVS_FAIL` | LUT valid in RAM, but NVS commit failed |

For `ERR_BAD_STATE`, the hub additionally prints exactly:

```text
ERR: node F<id> refused CAL (failsafe latch set): send MODE <id> IDLE or STOP <id>, then retry
```

The `mask` bit `i` is set when calibration slot `i` is captured. `point` is the slot index `0..3`, and
its angle depends on the axis. `plane` is `0=XY`, `1=YZ`, or `2=XZ`.

| Axis | `point=0` | `point=1` | `point=2` | `point=3` |
|---|---:|---:|---:|---:|
| `A` (MCP) | 0° | 30° | 60° | 90° |
| `B` (PIP) | 0° | 45° | 90° | 115° |

### `@TUNE`

Tune and tune-like operations use:

```text
@TUNE id=<1-5> cmd=<PID|PWM|LIM|STALL|DIR|SGZERO|CLRSTALL|SAVE|STOP|?> txn=<1-255> result=<ACK|REJECTED|TIMEOUT>
```

Examples:

```text
@TUNE id=1 cmd=PID txn=42 result=ACK
@TUNE id=1 cmd=SAVE txn=43 result=REJECTED
@TUNE id=1 cmd=STOP txn=44 result=TIMEOUT
```

An ACK means the tracked transaction was echoed by the node with `FLAG_TUNE_ERR` clear. `REJECTED`
means the node echoes the transaction with `FLAG_TUNE_ERR` set. `TIMEOUT` means no matching accepted
transaction acknowledgement arrived before the hub deadline.

### Non-`@` diagnostic log lines

Exact status/banner templates:

```text
--- HUB v1.1.3 (proto 1) | CH <1-13> | uptime <seconds>s ---
[F<id>] <ONLINE|OFFLINE> | <fw Pn|P0> ...
--------------------------------------------------------------
```

The full v1.1 node status line is exactly:

```text
[F<id>] <ONLINE|OFFLINE> | <fw> P<proto> | <mode> | MCP:<mcp> PIP:<pip> SG:<sg90> | PWM:<pwma>/<pwmb> | RSSI:<rssi>dBm | PER:<per>% | SENS:<OK|NONE> | FS:<0|1> | AGE:<ms>ms
```

Phase 1 nodes use:

```text
[F<id>] <ONLINE|OFFLINE> | <fw> P0 | RSSI:<rssi>dBm | PER:<per>% | SENS:<OK|NONE> | FS:<0|1> | AGE:<ms>ms
```

Other exact or common templates:

```text
DASH ON
DASH OFF
TELEM OFF
TELEM ON (@TELEM lines every 100 ms)
MODE <id|ALL> -> <IDLE|RAW|PID> (node confirms in @TELEM)
POS F<id> sg90=<deg> mcp=<deg> pip=<deg> (needs MODE <id> PID)
RAW F<id> A=<pwma> B=<pwmb> (needs MODE <id> RAW)
STOP sent to <Fid|ALL> (IDLE, failsafe latch cleared)
<TUNE-CMD> sent to F<id> (result follows as @TUNE ... ACK|REJECTED|TIMEOUT)
CAL <subcmd> sent to F<id> (result follows as @CAL ...)
OTA requested for <Fid|ALL> (node LED blinks 5 Hz; 120 s window)
WIFI credentials sent to ALL nodes (saved to node NVS)
REBOOT sent to <Fid|ALL>
Moving hub and all nodes to channel <1-13>
WARN: <count> tune result event(s) dropped (event queue full)
```

Known exact error forms include:

```text
ERR: line too long
ERR: usage MODE <1-5|ALL> <IDLE|RAW|PID>
ERR: usage POS <1-5> <sg90_deg> <mcp_deg> <pip_deg> [max_pwm 0-1000]
ERR: usage RAW <1-5> <pwmA> <pwmB>  (-1000..1000, needs MODE RAW)
ERR: usage STOP [1-5|ALL]
ERR: bad arguments for <TUNE-CMD> (type HELP)
ERR: usage CAL ...   (match this prefix only; the full v1.1.3 text is not verified here)
ERR: usage STATUS
ERR: usage DASH ON|OFF
ERR: usage TELEM <1-5|ALL|OFF>
ERR: usage SCAN
ERR: usage OTA <1-5|ALL>
ERR: usage WIFI <ssid> <pass> (no spaces)
ERR: invalid credentials (max 31 chars each) or radio not ready
ERR: usage REBOOT <1-5|ALL>
ERR: usage CH <1-13>
ERR: radio not ready
ERR: unknown command '<command>' (type HELP)
```

The `SCAN` command prints:

```text
[SCAN] CH | APs | strongest | interference
<quietest result> (use CH <1-13> to move hub and all nodes)
```

## 4. Host -> Hub CLI Commands

Commands are ASCII text. `ALL` means `0` at the ESP-NOW target layer but is printed as `ALL`.
No command may have extra tokens unless the syntax explicitly has a bracketed optional field.

### `SET` / node raw USB provisioning commands

There is no hub-CLI `SET` command. The following are raw-serial commands for a finger-node USB console:
they are not public web-studio hub commands.

| Command | Exact syntax | Arguments/range | Response |
|---|---|---|---|
| `SETID` | `SETID <1-5>` | exactly one integer 1-5 | `OK: finger_id saved to NVS`, then reboot instruction |
| `SETCH` | `SETCH <1-13>` | exactly one integer 1-13 | `OK: espnow_channel saved to NVS`, then reboot instruction |
| `SETWIFI` | `SETWIFI <ssid> [pass]` | no spaces; SSID/pass each less than 32 characters | success text plus live OTA credential update; otherwise NVS/usage error |
| `SHOWCFG` | `SHOWCFG` | no arguments | node config block |
| `REBOOT` | `REBOOT` | no arguments | `Rebooting...` then safely restart |
| `HELP` | `HELP` or `?` | no arguments | node raw-CLI help |

Exact node usage text:

```text
ERR: usage SETID <1-5>
ERR: usage SETCH <1-13>
ERR: usage SETWIFI <ssid> [pass] (max 31 chars each, no spaces)
ERR: usage SHOWCFG (no arguments)
ERR: usage REBOOT (no arguments)
ERR: NVS write failed or aborted (Core 1 did not acknowledge the flash hold)
```

`SETID` and `SETCH` stage a persisted copy and apply the running identity/channel only after reboot.
`SETWIFI` updates the live copy only after the staged NVS write succeeds.

### `SET` on the hub

There is no hub `SET` command in `hub_cli.cpp`. Do not expose or invent `SET`, `SETID`, `SETCH`, or
`SETWIFI` through the public web studio. Use the node-only raw-CLI names above if the studio is used
as a local engineering console, never as a public credential UI.

### `STOP`

```text
STOP [<1-5|ALL>]
```

- No target means one optional target token; `STOP` is valid and targets all nodes.
- `STOP 1` and `STOP ALL` are valid.
- Extra tokens reject the command.
- A successful result prints `STOP sent to <Fid|ALL> (IDLE, failsafe latch cleared)`.
- The hub sends IDLE immediately, purges pending non-STOP tune/calibration one-shots, and queues
  priority `TUNE_STOP`.

### `MODE`

```text
MODE <1-5|ALL> <IDLE|RAW|PID>
```

- Exactly 3 tokens.
- `ALL` is accepted.
- `MODE` updates the hub command snapshot and telemetry line reports actual and command modes.
- `PID` requires calibrated-valid and sensor-healthy axes; otherwise the node coast/stops that axis.
- A failsafe latch must be cleared with a fresh `MODE <id> IDLE` or `STOP <id>` before `PID`, `RAW`,
  or `CAL`.

### `POS`

```text
POS <1-5> <sg90_deg> <mcp_deg> <pip_deg> [max_pwm 0-1000]
```

- Exactly 4 or 5 tokens after tokenization.
- `sg90_deg`, `mcp_deg`, and `pip_deg` are parsed as finite `float`.
- Ranges: `sg90_deg` `-25..90` (neutral-relative), `mcp_deg` `0..90`, `pip_deg` `0..115`. Out-of-range
  angles are rejected, never clamped. Studio additionally applies the active profile's joint limits.
- Optional final `max_pwm` is integer `0..1000`.
- This command sets target/setpoint state; it does not activate PID by itself. Send `MODE <id> PID`
  afterward.

### `RAW`

```text
RAW <1-5> <pwmA> <pwmB>
```

- Exactly 3 tokens after the command.
- Both PWM values are signed integers `-1000..1000` per-mille.
- Activation is `MODE <id> RAW`.
- `RAW <id> 0 0` sets the N20 A/B PWM to 0 only. It does not change the SG90 target.

### Tune subcommands

`PID`, `PWM`, `LIM`, `STALL`, `DIR`, `SGZERO`, `CLRSTALL`, and `SAVE` all send tune one-shots
and report through `@TUNE`.

| Command | Exact syntax | Argument types/ranges |
|---|---|---|
| `PID` | `PID <1-5> <A\|B> <kp> <ki> <kd>` | exactly 6 tokens; each `kp/ki/kd` finite, node range 0..1000 |
| `PWM` | `PWM <1-5> <A\|B> <min> <max>` | exactly 5 tokens; finite; `0 <= min <= max <= 1000` |
| `LIM` | `LIM <1-5> <A\|B> <min_deg> <max_deg>` | finite; `0 <= min < max <= 90` (A) or `115` (B) |
| `STALL` | `STALL <1-5> <A\|B> <pwm> <ms>` | `pwm=0..1000`, `ms=20..5000` |
| `DIR` | `DIR <1-5> <A\|B> <motor_sign> <sensor_sign>` | finite, both values must be +1 or -1 |
| `SGZERO` | `SGZERO <1-5> <deg>` | finite `-45.0..45.0` degrees |
| `CLRSTALL` | `CLRSTALL <1-5> <A\|B>` | exactly 3 tokens |
| `SAVE` | `SAVE <1-5>` | exactly 2 tokens; commits RAM config to NVS `motor_cfg` |

The CLI sends a successful tune and prints:

```text
<CMD> sent to F<id> (result follows as @TUNE ... ACK|REJECTED|TIMEOUT)
```

Invalid argument or queue-admission failure prints `ERR: bad arguments for <CMD> (type HELP)`.

### `CAL` subcommands

| Command | Exact syntax | Argument/range rules |
|---|---|---|
| `CAL ENTER` | `CAL ENTER <1-5> <A\|B>` | exactly 4 tokens; axis must be A or B |
| `CAL EXIT` | `CAL EXIT <1-5>` | exactly 3 tokens |
| `CAL JOG` | `CAL JOG <1-5> <A\|B> <pwm>` | exactly 5; PWM integer `-450..450` |
| `CAL NUDGE` | `CAL NUDGE <1-5> <A\|B> <pwm> <ms>` | exactly 6; PWM `-450..450` but not zero; ms `1..1000` at CLI, node clamps to 15..120 ms |
| `CAL CAP` | `CAL CAP <1-5> <A\|B> <deg>` | exactly 5; A: `0\|30\|60\|90`, B: `0\|45\|90\|115` |
| `CAL SAVE` | `CAL SAVE <1-5> <A\|B>` | exactly 4 tokens |

Non-JOG calibration commands are retransmitted four times at 30 ms intervals. `CAL JOG` is sent once
per GUI stream tick and is not a repeating/txn one-shot.

#### Calibration permissions (Studio host policy)

| Call | Connected + local | `ARMED` | While `DISARMED` | In `observe_only` |
|---|---|---|---|---|
| `CAL EXIT` | required | not required | allowed (cleanup of JOG/NUDGE/`MODE_CALIB`) | blocked |
| `CAL ENTER`, `CAL CAP`, `CAL SAVE` | required | required | blocked | blocked |
| `CAL NUDGE`, `CAL JOG` | required | required | blocked | blocked |

`NUDGE` and `JOG` move motors, so the UI additionally gates them behind Motion Unlock, a ready node and
`MODE_CALIB`. A `CAL ENTER`, `NUDGE`, `CAP` or `SAVE` still queued in the host is dropped on disarm.

### `SGZERO`

`SGZERO` is a tune subcommand:

```text
SGZERO <1-5> <-45.0..45.0>
```

The GUI sequences `SGZERO` and waits for `@TUNE ... SGZERO ... ACK`, then sends `SAVE <id>`.

### `STATUS`

```text
STATUS
```

No arguments. Prints the hub header and one line for nodes `1..5`.

### `DASH`

```text
DASH ON
DASH OFF
```

Exactly 2 tokens. `ON` updates once immediately and then prints dashboard lines at 1 Hz.
`OFF` stops periodic dashboard output.

### `TELEM`

```text
TELEM <1-5|ALL|OFF>
```

Exactly 2 tokens. `OFF` disables all node telemetry. Target `ALL` enables the five v1.1 node slots.
Enabled lines are generated at 100 ms.

### `SCAN`

```text
SCAN
```

No arguments. Scans channels `1..13` and prints channel/AP RSSI/interference data; this command is
the one CLI operation that intentionally performs blocking radio work.

### Admin commands - dev-laptop / Raw-CLI-only

These commands are for radio/NVS provisioning or maintenance and must **not** be exposed as public
credential controls or credential entry fields in the web studio.

| Command | Exact syntax | Range/behavior |
|---|---|---|
| `CH` | `CH <1-13>` | exactly 2 tokens; strict decimal; moves hub and nodes |
| `WIFI` | `WIFI <ssid> <pass>` | exactly 3 tokens; no spaces; SSID/pass max 31 chars; sends to all nodes |
| `OTA` | `OTA <1-5\|ALL>` | exactly 2 tokens; opens 120-second ArduinoOTA window |
| `REBOOT` | `REBOOT <1-5\|ALL>` | exactly 2 tokens; reboot target/all nodes |

Responses:

```text
Moving hub and all nodes to channel <1-13>
WIFI credentials sent to ALL nodes (saved to node NVS)
OTA requested for <Fid|ALL> (node LED blinks 5 Hz; 120 s window)
REBOOT sent to <Fid|ALL>
ERR: radio not ready
```

### `HELP`

```text
HELP
?
```

Both are accepted. `HELP`/`?` has no arguments.

### Studio Raw CLI passthrough

Studio's raw line input is an allowlist: `HELP`, `?`, `STATUS` and `TELEM <1-5|ALL|OFF>`. In
`observe_only`, `TELEM OFF` is also blocked. The admin verbs above plus `SCAN`, `REBOOT`, `SETWIFI`,
`SETID` and `SETCH` are refused; `STOP`, `MODE`, `POS`, `RAW`, `CAL` and every tune command must go
through their structured APIs; everything else (including `DASH`) is refused. Letter case and extra
whitespace do not bypass these checks.

### `DISARM`, `IDLE` and `STOP`

| Action | Sent to nodes | What confirms it |
|---|---|---|
| Host `DISARM` | nothing (blocks host input and pose streaming only) | not a physical stop |
| `MODE <id\|ALL> IDLE` | the `MODE` command | per-node newer `@TELEM` (see `FAILSAFE` above) |
| `STOP [<id\|ALL>]` | priority STOP | `@TUNE ... cmd=STOP result=ACK` from every expected node |

### Sub `v1.1.3` hardware note: `TB6612FNG STBY`

`STBY` is driven by node GPIO `D3/GPIO4` with an external 10 kΩ pulldown. It is a non-wire hardware
safety layer: no packet, CLI command, telemetry field or Studio control exists for it. When low, the
H-bridge outputs are Hi-Z (motors coast). It is not an active brake.

## 5. Concurrency, Timing & Safety State Machine (`v1.1.3`)

### Heartbeat, telemetry, and freshness

- Hub `CtrlCmdPacket` heartbeat cadence: 100 ms (`10 Hz`), with a 20 ms TDMA stagger by node.
- Node telemetry cadence: 100 ms (`10 Hz`), TDMA slot `finger_id * 10 ms`.
- Hub CLI `@TELEM` cadence: 100 ms while enabled.
- The node failsafe timer uses accepted `CtrlCmdPacket` traffic only. A tune or calibration packet
  does not keep motion alive.
- A node remains safe after no accepted control packet for 500 ms. If a stale packet or 500 ms
  control timeout is detected, Core 1 coasts outputs and enters/latches `MODE_FAILSAFE`.
- On link-loss latch, the node stays `MODE_IDLE` with `FLAG_FAILSAFE`; a stale in-flight PID/RAW/
  calibration packet cannot re-arm it. Send a fresh `MODE <id> IDLE` or `STOP <id>`, then re-arm
  `MODE <id> PID` for normal motion.

### Tune queue and transaction matching

- The hub has one serial in-flight tune queue slot per node.
- A non-STOP tune is not sent while another tune tracked for that node has already been sent and
  is awaiting telemetry resolution.
- Every tune one-shot is sent four times, 30 ms apart.
- A tune transaction is integer `1..255`; transaction 0 means no execution. The hub avoids a new
  transaction equal to a node's last echo and randomizes counters at hub boot.
- The first transmission is marked sent before ESP-NOW transmit, and starts an ACK timeout.
- Normal tune timeout is 1500 ms. `SAVE` timeout is 2500 ms.
- The node echoes `last_tune_txn` in telemetry only after executing the command. The hub resolves
  exactly the ring entry whose transaction matches and only if that entry was actually sent.
- Older echoes/entries never implicitly produce `ACK`; they continue until timeout or their own
  matching echo.

### `STOP` preemption

`STOP` is terminal and priority:

1. Hub mode is set to `MODE_IDLE` and an IDLE heartbeat is marked due immediately.
2. Pending non-STOP tune/calibration one-shots for the target are purged.
3. `TUNE_STOP` is queued with priority and is never refused; only queued STOPs or tracking space
   may be evicted to admit the new STOP.
4. The priority pass sends the due `TUNE_STOP` before the regular 10 Hz heartbeat.
5. The first in-flight heartbeat cannot re-arm motion. Core 1 consumes STOP, coasts outputs, forces
   `MODE_IDLE`, and acknowledges `@TUNE STOP` only after Core 1 accepted/coasted it.
6. `@TUNE ... STOP ACK` is the GUI's and clients' confirmation rule.

Possible STOP/tune results:

- `ACK`: node consumed the operation and returned no `FLAG_TUNE_ERR`.
- `REJECTED`: node echoed the transaction with `FLAG_TUNE_ERR`.
- `TIMEOUT`: no accepted matching transaction echo arrived before the deadline.
- ESP-NOW write failure before first transmission: hub unsends the tracking entry and retries the
  first transmission; it does not report success.
- Purged pending tune/calibration traffic is reported by the tune result mechanism as `TIMEOUT`
  when it was an outstanding tune.

### Calibration enter/exit and jog

- `CAL ENTER` is deferred. If the node is latched, it responds immediately `ERR_BAD_STATE`.
- Otherwise, it waits up to 300 ms for the hub's `MODE_CALIB` heartbeat to be really applied.
  It then emits `CAL_OK`; if the wait expires or latch state remains, it emits
  `ERR_BAD_STATE`.
- `CAL EXIT` atomically stops/coasts outputs, cancels jog/nudge/capture/deferred ENTER, leaves
  calibration, sets the stored mode `MODE_IDLE`, and responds:
  `@CAL ... cmd=EXIT status=CAL_OK code=0 ...`.
- `CAL NUDGE pwm=0` is rejected with `ERR_INCOMPLETE`; a zero value could otherwise be raised to
  the configured positive `pwm_min`.
- `CAL JOG` uses a hold-to-jog deadman of 150 ms. It is streamed by the GUI every 70 ms.
- A jog value is clamped to `+/-450` per-mille (`45%` duty). No packet for 150 ms clears jog motion;
  the GUI also sends PWM 0 on release and on focus loss.
- Nudge duration is clamped to `15..120 ms`; nudge PWM is clamped to at least configured positive
  `pwm_min` and at most 450 per-mille.
- Capture waits 50 ms, then averages 32 sensor samples. The GUI allows 800 ms for round-trip timeout,
  and capture answers only with all axes stopped and a valid online sensor.

### SGZERO -> SAVE pending-save state

The GUI implements the SG90 offset sequence as a two-stage state:

1. Send `SGZERO <id> <offset>` and set `_sg_save_pending` to wait for the correlated
   `@TUNE ... cmd=SGZERO`.
2. Only on `result=ACK` send `SAVE <id>` and wait for `@TUNE ... cmd=SAVE`.
3. Only the `SAVE ACK` indicates that SGZERO was persisted to NVS `motor_cfg`.

The pending SGZERO/SAVE state is cleared or abandoned on:

- GUI disconnect or close.
- `STOP` / E-STOP.
- target-node change.
- axis change does not itself clear `_sg_save_pending`; the GUI only calls `_stop_jog()` and refreshes
  capture state.
- timeout: 4 seconds per SG stage in the GUI.
- `SGZERO REJECTED/TIMEOUT`: no `SAVE` is sent.
- `SAVE REJECTED/TIMEOUT`: offset remains RAM-only, with success lost on reboot.

### Soft limits

- PID target and clamp range are `0..90` degrees on axis A (MCP) and `0..115` degrees on axis B (PIP).
- `LIM` is accepted only if `0 <= lim_min < lim_max <=` that axis maximum.
- PID limits are clamped individually against the calibrated observable range. If NVS limits lie
  outside the range, they are corrected in RAM on load.
- Before output, a target outside `lim_min..lim_max` is clamped. At an endpoint, outward drive is
  zeroed and PID integral state is cleared.
- No axis runs in `MODE_POS_PID` unless calibration is valid and the corresponding sensor is online.

## 6. Source provenance

The contract is grounded in:

- `shared/common_protocol/common_protocol.h`
- `main_esp/core/hub_cli.cpp`
- `main_esp/core/hub_comms.cpp`
- `sub_esp/control/motor_ctrl.cpp`
- `tools/calib_gui.py`
- `docs/v1.1_control_calibration.md`

No file in `robot_hand_3f` was modified while this document was generated.

The `v1.1.3` updates (versions, per-axis LUT angles, angle bounds, `STBY` note) come from the Studio
Stage 4-A specification. They have not been re-checked against `v1.1.3` firmware source or hardware.
