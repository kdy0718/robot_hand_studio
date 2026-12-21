# robot_hand_studio

Universal, protocol-driven web control and 3D digital-twin studio for robotic hands, starting at `v1.0.0`. It is a browser-side implementation that combines a tolerant Protocol P1 serial transport, a safety-aware command arbiter, dynamic node state, profile-driven kinematics, and an isolated Layout Lab analysis pipeline.

## Protocol P1 compatibility

| Profile | Status | Notes |
| --- | --- | --- |
| 3-finger human | Initial target | Human finger layout |
| 3-finger 120-degree symmetric | Initial target | Symmetric finger layout |
| 5-finger human | Architecture-ready | Dynamic `NodeId` and profile-based definitions |
| Wrist module | Architecture-ready | Reserved 0-DOF wrist in the profile schema |

The authoritative protocol specification is [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md).

## USB dongle workflow

1. Connect a compatible USB serial dongle.
2. Select and connect the device through Web Serial.
3. Keep the system `DISARMED` until the protocol reports a safe state.
4. Use `CommandArbiter.armMotion()` before POS/RAW, `MODE` to `RAW` or `PID`, jog, or nudge operations.
5. Treat `@TUNE STOP ACK` as the only confirmation that the global stop request has taken effect.

## End-to-End System Topology

```text
Browser (robot_hand_studio)
  |
  | ITransport
  +---- WebSerialTransport (115200 8N1)
  |       or
  +---- MockHandTransport (virtual clock / full Protocol P1 simulation)
  |
  v
main_esp USB dongle
  |
  | USB serial transport (galvanic isolation boundary from 12V motor power)
  v
ESP-NOW
  |
  v
wireless sub_esp finger/wrist modules
```

The physical boundary is important: the browser and `main_esp` USB dongle communicate over an isolated serial link, while motor power is kept outside that USB/digital boundary. `sub_esp` modules receive the protocol traffic through ESP-NOW.

# Backend & Core Architecture

## 1. Transport Layer

The `src/transport/` layer defines both the common contract and the two implementations.

| Module | Responsibility |
| --- | --- |
| `src/transport/types.ts` | Defines `ITransport`, `TransportKind`, `SendOptions`, `Unsubscribe`, outgoing-line validation, and received-line framing. |
| `src/transport/webSerial.ts` | Implements `WebSerialTransport` over browser Web Serial. |
| `src/transport/mockHand.ts` | Implements `MockHandTransport` for deterministic development and tests. |

### `ITransport`

`ITransport` is the only hardware-facing abstraction used by the protocol arbiter. It exposes `kind`, `isConnected()`, `connect()`, `disconnect()`, `sendLine()`, `onLine()`, and `onStateChange()`. `sendLine()` terminates the line with a newline, rejects invalid lines or write failures, and supports queued-write abort metadata through `SendOptions`.

### `WebSerialTransport`

`WebSerialTransport` opens serial with `SERIAL_OPTIONS`: 115200 baud, 8 data bits, 1 stop bit, and no parity (`115200 8N1`). It uses Web Serial read/write streams and UTF-8 decoding/encoding.

- Incoming text is split incrementally with `LineSplitter`, accepting CR, LF, and CRLF terminators and preserving partial frames.
- `MAX_INCOMING_LINE_CHARS` is `4096`; an overlong unterminated frame is discarded up to the next CR/LF.
- Outgoing text is rejected unless it is non-empty, has no CR/LF, NUL, or prohibited control character, and encodes to no more than `HUB_MAX_LINE_BYTES` = `127` UTF-8 bytes.
- The outgoing queue has one active writer. A STOP frame is recognized by `^STOP(?:[ \t]|$)/i`, cannot be cancelled, preempts queued non-STOP frames, and moves to the front of the write queue.
- ESP32-S3 USB-CDC setup asserts DTR and releases RTS with `port.setSignals({ dataTerminalReady: true, requestToSend: false })`; unsupported signal APIs are ignored.
- Writer teardown is bounded by `WRITER_RELEASE_TIMEOUT_MS` = `500` ms, preventing a stalled USB-CDC writer from blocking disconnect/reconnect.
- `WebSerialTransport` propagates write failures as `Error` results and rejects queued lines on disconnection or session teardown.

### `MockHandTransport`

`MockHandTransport` is a virtual Protocol P1 hub/node simulator. Its virtual clock advances with `step(dtMs)` and uses `TICK_MS` = `10` ms slices; `autoStep` uses an interval of 10 ms by default. Node execution latency defaults to `nodeLatencyMs` = `40` ms, and each node's tune queue defaults to `tuneQueueDepth` = `8`.

The mock validates and hosts Protocol P1 lines, emits telemetry, tunes, calibration replies, status/log lines, and boot information. It also supports explicit fault injection:

- `setFailNextWrite()` rejects the next transport write.
- `dropNextTuneAck()` executes the matching tune but loses the `@TUNE` acknowledgement.
- `rejectNextTune()` echoes `REJECTED` and sets tune error state.
- `rejectNextCal()` forces a `@CAL` error status.
- `injectStall()` sets an axis stall flag.
- `injectFailsafe()` latches failsafe until `MODE` or `STOP` clears it.

## 2. Protocol & Safety Arbiter Layer

The `src/protocol/` layer is the serial grammar and safety boundary.

| Module | Responsibility |
| --- | --- |
| `src/protocol/types.ts` | Protocol P1 line, enum, status, and data types. |
| `src/protocol/parser.ts` | Tolerant, order-independent parser with unknown-field preservation. |
| `src/protocol/arbiter.ts` | Priority mediation, arm state, confirmations, and command serialization. |

### Tolerant Parser

`parseLine()` is non-throwing. It accepts whitespace-delimited `key=value` fields, whitespace separated by spaces or tabs, and indexes fields by lower-cased key name rather than wire position. The first occurrence wins. `@TELEM`, `@CAL`, and `@TUNE` validate fields used by the client and return a structured `malformed` line for bad recognized records.

Unknown fields are retained in `extras` in `TelemLine`, `CalLine`, and `TuneLine`, preserving future `v1.1.x` fields without treating them as malformed. The parser also recognizes boot, `ERR:`, `WARN:`, and generic log records. `NodeId` remains dynamic and valid in the Protocol P1 range `MIN_NODE_ID` = `1` through `MAX_NODE_ID` = `5` for v1.1.1.

### `CommandArbiter`

`CommandArbiter` mediates priority and ownership:

- **P0 `STOP`:** global E-STOP is queue-bypassing and immediately disarms motion.
- **P1 TUNE/CAL/MODE:** single in-flight operations per node, with queued tune requests bounded by `MAX_QUEUED_TUNES_PER_NODE` = `8`.
- **P2 POS/RAW:** latest-value coalescing, flushed every `TIMING.POS_FLUSH_MS` = `100` ms while armed.

P2 writes preserve only the newest frame per key and have one outstanding write per key. P1 tune slots serialize one tune per node and hold a drain slot until an early-cancelled reply can no longer contaminate a later tune. Direct raw CLI passthrough is limited to unstructured safe lines.

`armMotion()` explicitly moves the arbiter to `ARMED`; connect, disconnect, reset, and normal disarm all reach `DISARMED`. `DISARMED` rejects buffered POS/RAW, PID/RAW modes, and jog/nudge operations, and reconnect always begins without replay.

Safety confirmations are data-driven, not inferred from a successful transport write:

- A global stop has a `confirmed: true` result only after matching `@TUNE ... cmd=STOP ... result=ACK` replies for every expected online node.
- Until confirmation, write failure, or the `STOP_HOST_TIMEOUT_MS` = `2000` ms fallback, arm cannot be re-enabled.
- `calExit()` confirms only `@CAL cmd=EXIT status=CAL_OK`; other CAL replies do not satisfy that exit confirmation.
- Tune confirmations use the matching transaction and `@TUNE` `ACK`/`REJECTED`/`TIMEOUT` result. Host fallbacks are `TUNE_HOST_TIMEOUT_MS` = `2000` ms; `SAVE_HOST_TIMEOUT_MS` = `3000` ms.
- The CAL fallback windows are `CAL_TIMEOUT_MS` = `800` ms and `CAL_SAVE_TIMEOUT_MS` = `2500` ms.

`sgzeroAndSave()` implements the `SGZERO -> SAVE` guard: `SGZERO` must receive `ACK` before `SAVE` is sent. Only `SAVE` `ACK` means persisted to NVS; rejecting or timing out the first stage never sends SAVE. A pending sequence is cancelled on target-node change, STOP, disconnect, or supersession, and `SG_STAGE_TIMEOUT_MS` = `4000` ms owns the overall stage guard.

The studio blocks `ADMIN_VERBS`: `WIFI`, `OTA`, `CH`, `SETWIFI`, `SETID`, and `SETCH`. `sendRaw()` also requires safety-aware structured APIs for `PID`, `PWM`, `LIM`, `STALL`, `DIR`, `SGZERO`, `CLRSTALL`, `SAVE`, `CAL`, `POS`, `RAW`, `MODE`, and `STOP`.

## 3. State, Kinematics & Motion Core

The `src/core/` layer owns dynamic state and profile-defined geometry.

| Module | Responsibility |
| --- | --- |
| `src/core/nodeStore.ts` | Dynamic `Map<NodeId, NodeState>` model and telemetry listeners. |
| `src/core/linkage.ts` | Gifu Hand III planar four-bar PIP-DIP coupling. |
| `src/core/profileSchema.ts` | Validated hand profile JSON and profile cloning helpers. |
| `src/core/kinematics.ts` | Z-up forward kinematics and immutable Layout Lab pose updates. |
| `src/core/interpolator.ts` | Visual-only critically damped or exponential telemetry smoothing. |
| `src/core/poseEngine.ts` | Local preset/custom-pose JSON and rate-limited playback. |

### `NodeStore`

`NodeStore` is keyed by `NodeId` in a live `Map<NodeId, NodeState>`; identity comes from protocol `id=`, not array index. `setLabel()` maintains a dynamic ID-to-label registry. `ingest()` dispatches telemetry, CAL, and tune records. `NodeState` contains real telemetry, decoded status flags, preserved unknown fields, monotonic arrival timing, measured `dtMs`, and the latest CAL/tune record.

The store does not assume a fixed 3-finger map. An unseen node is created dynamically, so the model is ready for 5-finger and wrist module expansion while v1.1.1 still validates node IDs `1..5`.

### Linkage and Forward Kinematics

`GIFU_HAND_III_DEFAULT_LINKAGE` defines the Gifu Hand III four-bar parameters `aMm` = `32`, `r3Mm` = `7`, `r4Mm` = `7`, `q3ZeroDeg` = `70`, and `q4ZeroDeg` = `30`. `solveDipAngleDeg()` uses an explicit closed-form `Math.atan2` assembly branch and clamps the `asin` argument to `[-1, 1]`; non-physical/degenerate cases and linear or none couplings have bounded fallbacks.

`profileSchema.ts` strictly validates hand profile JSON. It validates finite values, canonical node IDs, joint ranges, mesh paths, `meshAlignXyzRpy`, presets, relative assets, and duplicate node IDs. It also sets `DEFAULT_MODULE_CLEARANCE_MM` = `30` and `FLEX_MIN_DEG` = `0` / `FLEX_MAX_DEG` = `115`. The wrist must have `dof: 0`.

`kinematics.ts` follows the required Z-up root hierarchy:

```text
World -> Wrist (0-DOF reserved) -> Palm
      -> Base (XYZ, RPY) -> SG90 -> MCP -> PIP -> DIP -> Tip
```

Finger links extend along local `+Z`; RPY is applied as `Rz(yaw) * Ry(pitch) * Rx(roll)`. `computeHandFK()` creates finger entries for every profile finger and defaults missing targets to zero. `withUpdatedFingerBasePose()` provides immutable profile updates for the Layout Lab.

### Visual Interpolation and Pose Playback

`VisualInterpolator` is display-only smoothing for telemetry and never feeds interpolated values back to `NodeStore`. The default 80 ms time constant is `DEFAULT_TIME_CONSTANT_MS` = `80`; it supports critically damped second-order smoothing or exponential first-order smoothing. Its frame delta API, `step(dtMs)`, is unconditionally stable and ignores non-positive/non-finite deltas.

`PoseEngine` is local and never transmits. It imports/exports `robot_hand_studio.pose` JSON at format version `1`, clamps targets to profile joint ranges, and synchronizes trajectories. `DEFAULT_MAX_DEG_PER_SEC` = `90`; the largest joint delta runs at the requested rate, and no other joint exceeds the synchronized ratio.

## 4. Off-Thread Grasp & Placement Analysis

The `src/analysis/` layer separates pure placement/grasp computation from hardware control.

| Module | Responsibility |
| --- | --- |
| `src/analysis/graspAnalyzer.ts` | Pure clearance, voxel workspace, opposability, grasp, and snapshot comparison functions. |
| `src/analysis/graspTasks.ts` | Typed task and result protocol for worker/direct execution. |
| `src/analysis/graspWorker.ts` | Vite ES module Web Worker entry point. |
| `src/analysis/graspWorkerClient.ts` | Main-thread worker lifecycle, cancellation, and direct-call fallback. |

`checkModuleInterference()` uses the profile's module clearance (default `DEFAULT_MODULE_CLEARANCE_MM` = `30` mm) and reports finger-base distance deficits. `analyzeWorkspaceAndOpposability()` voxelizes the fingertip reachable workspace at `DEFAULT_VOXEL_SIZE_MM` = `6` mm. Default sample steps are `sg90: 7`, `mcp: 20`, and `pip: 20`; per-axis counts are limited to `MAX_AXIS_STEPS` = `200`, and the combined sample budget is limited to `MAX_TOTAL_SAMPLES` = `2,000,000`.

The opposability index is dimensionless:

```text
J = (1 / d^3) * sum(weight_i * overlapVolume_i)
```

For a thumb profile the reference is the thumb; symmetric profiles use each pair. `d` is the reference finger's total length in mm. The virtual test-object grasp search supports sphere, cylinder, and prism objects and scores contact fraction, mean opposition angle, and contact-polygon area. The score is a heuristic from `0` to `100`, not force closure.

`compareLayoutSnapshots()` produces an A/B row per draft snapshot with interference count, opposability `J`, overlap volume, contact count, and grasp score.

`graspWorker.ts` and `graspWorkerClient.ts` isolate analysis in a Vite ES module worker created from `new URL('./graspWorker.ts', import.meta.url)`. The worker imports only the typed task runner and pure grasp functions. It has **zero-import isolation** from `CommandArbiter` and `ITransport`, and therefore cannot reach browser serial or command APIs. `GraspWorkerClient` supersedes pending work, rejects stale promises, and terminates/recreates the worker for cancellation. It falls back to direct `runGraspTask()` calls only when `Worker` is unavailable or fails to start. Direct fallback is deferred through `queueMicrotask()`.

## 5. 3D Rendering & Zero-Code Asset Pipeline

The `src/viewer/` layer renders the digital twin and overlays; it does not send hardware commands.

| Module | Responsibility |
| --- | --- |
| `src/viewer/meshLoader.ts` | Asset URL resolution, STL validation, cache/reload, and procedural fallbacks. |
| `src/viewer/handViewer.ts` | Z-up Three.js scene, articulated and ghost rigs, and Layout Lab overlays. |
| `src/viewer/statusColors.ts` | Alarm, high-PWM, and normal per-link status colormap. |
| `src/viewer/handRig.ts` | Profile-driven rig construction and mesh/procedural link binding. |

`MeshLoader.urlFor()` resolves assets through `import.meta.env.BASE_URL` using `resolveAssetUrl()`. `MAX_STL_BYTES` is `64 * 1024 * 1024`. STL loads are rejected on HTTP failure, text/html content (including Vite SPA HTML fallback), files smaller than 15 bytes, oversized files, HTML signatures, parse failures, zero-vertex geometry, or non-finite positions. Missing entries are cached until `reloadMeshes()` clears the cache and retries registered slots.

`MeshLoader.loadMesh()` applies `meshAlignXyzRpy` as `[x, y, z, roll, pitch, yaw]` using `makeTransform()` before attaching the STL group. `HandViewer` uses procedural primitives as the default, CAD-style fallback. Dropping a valid STL into `assets/` and calling `reloadMeshes()` swaps the live asset; no source-code change is required for a zero-code mesh swap.

`HandViewer` configures a Z-up camera and grid, with a 400 mm / 40 division grid and 10 mm cells by default. It exposes the actual interpolated hand rig and a translucent ghost target rig. Workspace voxel clouds, overlap volume, virtual test objects, and interference warning rings are isolated overlay groups.

Status colors are resolved by exact precedence:

1. `FAILSAFE` flag or `mode === 'FAILSAFE'`, or the axis-specific stall, becomes `alarm` in crimson.
2. Otherwise an axis PWM magnitude of at least `HIGH_PWM_THRESHOLD` = `700` per-mille becomes `highPwm` in amber.
3. Otherwise the link is `normal` with alternating CAD monochrome colors.

MCP/axis A maps to the proximal link and PIP-DIP/axis B maps to the middle and distal links. SG90 has no PWM axis.

## Data & Command Flow

### Telemetry ingest

```text
ITransport -> onLine -> parseLine() -> NodeStore.ingest()
  -> VisualInterpolator.pushSample()/step()
  -> HandViewer.applyPose()
```

Connection/disconnection also clears or marks state through `CommandArbiter` and `NodeStore.markAllOffline()`. The parser remains tolerant of unknown tokens and future fields.

### Safe command egress

```text
UI/PoseEngine -> CommandArbiter -> ITransport -> WebSerialTransport/MockHandTransport
```

`PoseEngine` generates local rate-limited targets, while `CommandArbiter` owns arm state, priority, serialization, confirmation, and stop/cancel behavior. A transport `sendLine()` completion is never itself STOP or CAL confirmation.

### Isolated Layout Lab

```text
Draft Profile -> cloneProfile()/withUpdatedFingerBasePose()
              -> GraspWorkerClient -> graspWorker.ts -> graspAnalyzer.ts
              -> HandViewer Overlay
```

The Layout Lab never uses `ITransport`, `CommandArbiter`, or hardware command APIs. It mutates only a draft profile and visualizes the result in the viewer.

## Milestone Status

| Stage | Scope | Status |
| --- | --- | --- |
| Stage 0 | Core protocol and architecture foundation | Completed |
| Stage 1 | Protocol P1 transport, tolerant parser, safety arbiter, dynamic node state | Completed |
| Stage 2 | Profile-driven 3D twin, kinematics, linkage, interpolator, Layout Lab analysis core | Completed |
| Stage 3 | Control & Twin; Layout Lab UI | Next |
| Stage 4 | Calibration & Tune; Graph & CLI; `v1.0.0` release | Planned |
