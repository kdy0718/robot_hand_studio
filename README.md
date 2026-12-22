# robot_hand_studio

`robot_hand_studio`는 모듈식 로봇 손 `robot_hand_3f`를 위한 브라우저 기반 디지털 트윈, 레이아웃 시뮬레이터, calibration/tune 도구 및 control studio이다.

주요 대상은 3-finger human hand와 120-degree symmetric gripper이며, 동적 `NodeId`와 profile 기반 구조로 5-finger 및 wrist 확장을 준비한다.

## 현재 목표와 firmware pairing

| 항목 | 목표 |
| --- | --- |
| 대상 하드웨어 | `robot_hand_3f`, 3-finger modular hand |
| Main firmware | `v1.1.3` |
| Sub firmware | `v1.1.3` |
| Protocol | `PROTOCOL_VERSION = 1` (`P1`) frozen |
| Serial | `115200 8N1` |
| ESP-NOW packed wire | `MAGIC = 0x5248`, sequence, `msg_type`, `node_id`, protocol fields, CRC16-CCITT |
| CRC16-CCITT | polynomial `0x1021`, initial `0xFFFF`, no reflection/final XOR |
| Telemetry cadence | `10 Hz`, 100 ms |
| OTA | `CMD_ENTER_OTA` layout unchanged |

> [!WARNING]
> `v1.1.1`과 `v1.1.2`/`v1.1.3` 하드웨어를 혼합하지 말 것. 버전 간 SG90 coordinate convention과 MCP LUT angles가 다르다.

> [!IMPORTANT]
> Sub `v1.1.3`의 TB6612FNG `STBY`는 D3/GPIO4에서 제어되며 외부 10 kΩ pulldown을 가진다. 이것은 wire를 통한 추가 안전 토글이나 Studio 제어 항목이 아니다. 비연결 상태의 H-bridge coast / Hi-Z를 제공하는 non-wire hardware safety layer이며 active brake가 아니다.

권위 있는 P1 wire contract는 [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md)에 있다. 이 문서와 Studio의 protocol/mock/safety-gating layer(Stage 4-A)는 `firmware Main v1.1.3 / Sub v1.1.3`에 동기화되어 있다(`PROTOCOL_VERSION = 1` frozen).

## Stage 1부터 v1.0.0까지 개발 로드맵

| Stage | 목적 | 주요 deliverables | 현재 상태 |
| --- | --- | --- | --- |
| Stage 1 | Core communications, P1 protocol, safety middleware | `ITransport`, `WebSerialTransport`, `MockHandTransport`, tolerant P1 parser, `CommandArbiter`, `NodeStore` | Completed |
| Stage 2 | Kinematics, isolated analysis, 3D viewer foundation | `rhs_z_up_mm` FK, Gifu Hand III 4-bar PIP-DIP coupling, Web Worker grasp/workspace analysis, Three.js `HandViewer` | Completed |
| Stage 2.5 | 실 CAD 치수와 extension boundaries | real link dimensions, `moduleClearanceMm: 22 mm`, `OBSERVE_ONLY`, `AuxSensorStore`, `websocket`/`baudRate` transport boundaries | Completed |
| Stage 3 | 4-tab shell과 control/layout 제품화 | 4-tab `AppShell`, 공유 단일 `HandViewer`, `HardwareSession`/`HardwareActions`, `uiGating`, Control & Twin, Layout Lab, 두 hand profiles | Completed |
| Stage 4 (`v1.0.0_s4`) | `v1.1.3` sync, calibration/tune, graph/CLI | firmware sync, Calibration & Tune, uPlot graph, guarded `RawCLI` | Planned |
| `v1.0.0` release gate | 실제 hardware bring-up와 CAD mesh release | 실 hardware validation, Fusion 360 `.stl`, mesh alignment, final sign-off, v1.0.0 tag | Planned |

### Stage 1: Core Comms, Protocol & Safety Middleware

목적은 하드웨어 경로와 프로토콜 판독을 안전한 middleware 뒤로 격리하는 것이다.

- `ITransport`: `kind`, `isConnected()`, `connect()`, `disconnect()`, `sendLine()`, `onLine()`, `onStateChange()`를 제공하는 hardware-facing abstraction.
- `WebSerialTransport`: Chrome/Edge Web Serial API, `115200 8N1`, incremental CR/LF framing.
- `MockHandTransport`: virtual clock와 full P1 simulation을 제공하는 deterministic test/dev transport.
- P1 line parser:
  - `@TELEM`, `@CAL`, `@TUNE`, `STATUS`, boot/ERR/WARN/general log record 지원.
  - unknown/malformed token은 무시하거나 recognized `key=value`를 보존하는 tolerant parsing.
- `CommandArbiter`: P0 STOP 우선순위, P1 TUNE/CAL/MODE serialization, P2 POS/RAW coalescing, confirmation 및 timeout guard.
- `70 ms` CAL JOG stream과 physical stop/연결 상태에 따른 cancel.
- `NodeStore`: `Map<NodeId, NodeState>`로 node identity를 동적으로 관리.
- `NodeId`는 `1..5` 범위의 dynamic key이며 5-finger/wrist expansion을 전제로 한다.

Safety 핵심:

- transport write 성공만으로 STOP/CAL confirmation을 대체하지 않는다.
- global STOP은 matching `@TUNE ... cmd=STOP ... result=ACK` 확인 후만 confirmed가 된다.
- calibration exit은 `@CAL cmd=EXIT status=CAL_OK`를 받아야 confirmed가 된다.
- serial reconnect는 항상 `DISARMED`로 시작한다.
- `SGZERO -> SAVE`는 `SGZERO ACK` 후에만 `SAVE`를 전송하며, 두 단계 모두 독립적으로 persisted/timeout 상태를 관리한다.

### Stage 2: Kinematics, Analysis Worker & 3D Viewer Foundation

- 전방 운동학 좌표계는 `rhs_z_up_mm`이며 root hierarchy는 `World -> Wrist -> Palm -> Fingers`이다.
- Gifu Hand III planar 4-bar linkage로 PIP-DIP coupling을 계산한다.
- Three.js `HandViewer`가 procedural 3D rig와 telemetry-derived twin을 렌더링한다.
- `GraspWorkerClient`와 `graspWorker.ts`가 workspace/grasp/interference 계산을 isolated Web Worker에서 수행한다.
- analysis worker는 `ITransport` 또는 `CommandArbiter`를 import하거나 호출할 수 없다.

### Stage 2.5: Real CAD Dimensions & Extension Boundaries

실측/프로필 치수는 다음과 같다.

| 항목 | 값 |
| --- | --- |
| SG90 -> MCP | `44.5424 mm` |
| MCP -> PIP | `44 mm` |
| PIP -> DIP | `26 mm` |
| DIP -> Tip | `23.1457 mm` |
| `moduleClearanceMm` | `22 mm` |

추가 경계:

- `OBSERVE_ONLY` authority는 hardware motion을 비활성화하고 read-only 명령만 허용한다.
- `AuxSensorStore`는 Node/transport/arbiter와 분리된 bounded ring-buffer 저장소이다.
- `transportRegistry.ts`는 future `websocket` transport descriptor와 `baudRate` 선택을 위한 extension boundary를 제공한다.
- 현재 구현은 mock/serial 두 transport를 제공하며 websocket transport는 구현하지 않는다.

### Stage 3: 4-Tab Shell, Control & Twin, Layout Lab

Stage 3는 완료되었으며 4-tab composition과 profile-based twin을 제공한다.

1. `Control & Twin`
   - ARM/DISARM, local/observe authority, profile 선택, preset/custom pose, pose playback.
   - IDLE/PID/RAW mode entry, per-node PWM control, persistent E-STOP bar.
   - 3D digital twin과 전후 ghost rig를 표시한다.
2. `Layout Lab`
   - finger base XYZ/RPY 및 SG90/MCP/PIP joint limit 편집.
   - interference check, workspace overlap, virtual test-object grasp analysis.
   - A/B snapshot 비교와 profile JSON export.
   - preview pose와 draft profile은 메모리에서만 유지된다.
3. `Calibration & Tune`
   - 현재는 Stage 4 placeholder이다.
4. `Graph & CLI`
   - 현재는 Stage 4 placeholder이다.

완료된 hand profiles:

| Profile | 특성 |
| --- | --- |
| `3f_human` | Thumb opposed layout, human finger arrangement |
| `3f_sym120` | 120-degree symmetric, three symmetric fingers |

두 profile 모두 `moduleClearanceMm: 22`, MCP/PIP/DIP 실측 링크 치수, 0-DOF wrist와 preset을 포함한다.

### Stage 4: `v1.1.3` Sync, Calibration & Tune, Graph & CLI

**상태: Stage 4-A 완료, Stage 4-B 예정.** Stage 4-A(`v1.1.3` protocol/mock/facade/gating 동기화: `MOCK_HUB_FW = v1.1.3`, `MOCK_NODE_FW = v1.1.3`)는 완료되었다. Tab 3([src/ui/Calibration.ts](src/ui/Calibration.ts))와 Tab 4([src/ui/RealtimeGraph.ts](src/ui/RealtimeGraph.ts), [src/ui/RawCLI.ts](src/ui/RawCLI.ts))는 아직 Stage 4-B UI placeholder이다.

목적은 Studio를 실제 `robot_hand_3f v1.1.3`와 protocol/firmware term에서 동기화하고 calibration/tuning/observation 기능을 완성하는 것이다.

#### 4.1 Firmware 및 protocol sync

- Mock firmware를 split reporting으로 갱신: `MOCK_HUB_FW = v1.1.3`, `MOCK_NODE_FW = v1.1.3`.
- Protocol P1 frozen: `PROTOCOL_VERSION = 1`, `MAGIC = 0x5248`, CRC16-CCITT, 10 Hz telemetry, `CMD_ENTER_OTA` unchanged.
- [docs/protocol_p1_contract.md](docs/protocol_p1_contract.md)를 `v1.1.3` 기준으로 갱신한다.
- axis별 4-point LUT 단일 source를 적용한다.

| Axis | Point 0 | Point 1 | Point 2 | Point 3 | LUT 이름 |
| --- | --- | --- | --- | --- | --- |
| MCP, axis `A` | `0°` | `30°` | `60°` | `90°` | `CAL_POINT_DEG_BY_AXIS.A` |
| PIP, axis `B` | `0°` | `45°` | `90°` | `115°` | `CAL_POINT_DEG_BY_AXIS.B` |

#### 4.2 Tab 3: `Calibration & Tune`

권장 calibration 화면 흐름:

1. `Sensor Inspect (Read-Only)`는 기본 상태로 동작하며 `ARMED`와 Motion Locked가 동시에 유지되어야 한다.
2. `Motion Unlock`은 명시적 확인 후에만 calibration motion을 허용한다.
3. `CAL ENTER <id> <A|B>`로 sensor/axis calibration을 시작한다.
4. `SENS_A_OK` 또는 `SENS_B_OK`와 100 ms `@CAL` stream의 `bx/by/bz`를 관찰한다.
5. CAL JOG는 Arbiter의 `70 ms` refresh를 사용하고, release/focus loss에서 axis PWM `0`을 송출한다.
6. NUDGE는 `15–120 ms` preset으로 제공하며 inline `DIR`로 motor/sensor 방향을 확인한다.
7. 네 점을 모두 capture한 뒤 `CAL SAVE`를 전송한다.
   - save 조건은 `mask=0x0F`
   - 성공 확인은 `CAL_OK`
   - 실패하면 NVS를 저장하지 않는다.
8. `CAL EXIT <id>`는 `CAL_OK`로만 성공 확정한다.

Tune 화면은 다음 계측값을 profile-driven Control Table로 제공한다.

| 항목 | 허용 범위/규칙 |
| --- | --- |
| PID | axis별 `kp/ki/kd`, node `0..1000` |
| PWM | signed axis value `-1000..1000` 또는 tune `0..1000` min/max 규칙 |
| LIM | MCP/PIP link limit profile 및 hardware range |
| STALL | `pwm=0..1000`, `ms=20..5000` |
| MCP | `0..90°` |
| PIP | `0..115°` |
| SG90, F1 | `-10..90°` |
| SG90, F2/F3 | `-25..25°` |
| Hub guard | `-25..90°` |
| SGZERO | `-45..+45°` |
| DIR | motor/sensor sign은 `+1` 또는 `-1` |

`Tune SAVE`와 `SGZERO -> SAVE`는 분리된 sequence로 관리한다. 후자는 반드시 `SGZERO ACK`를 기다린 뒤 `SAVE`를 전송하고, `SAVE ACK`만 NVS persistence 성공으로 간주한다.

#### 4.3 Tab 4: `Graph & CLI`

Realtime graph:

- uPlot을 사용한 10 Hz telemetry visualization.
- `NodeStore.subscribeEvents()`로 event 구독.
- monotonic arrival timestamp를 X축으로 사용.
- bounded ring buffer로 메모리 상한을 유지.
- CSV export 제공.
- `sg90`은 실제 측정값이 아니라 *slew-limited commanded/emitted angle*로 명시한다.
- MCP는 axis A/PWM A, PIP-DIP는 axis B/PWM B로 시각화한다.

RawCLI:

- admin verb 차단: `WIFI`, `OTA`, `CH`, `SETWIFI`, `SETID`, `SETCH`.
- `SCAN`, `REBOOT`, `STOP`를 차단한다.
- `PID`, `PWM`, `LIM`, `STALL`, `DIR`, `SGZERO`, `CLRSTALL`, `SAVE`, `CAL`, `POS`, `RAW`, `MODE`, `STOP` 등 structured API를 직접 우회하는 line passthrough를 차단한다.
- `TELEM OFF`는 `local` authority에서만 허용하고 UI에 impact notice를 표시한다.
- `OBSERVE_ONLY`에서는 read-only allowlist만 허용한다:
  - `STATUS`
  - `HELP`
  - `?`
  - `TELEM <1-5|ALL>`
- unknown/malformed CLI 입력은 허용하지 않고 안전한 규격된 결과만 반환한다.

### Final `v1.0.0` release gate

다음 항목은 모두 완료돼야 한다.

1. 실 `v1.1.3` 3-finger hardware bring-up와 3-finger human/symmetric 동작 검증.
2. Fusion 360에서 제작한 `.stl`을 다음 위치에 배치:
   - `public/assets/meshes/3f_human/`
   - `public/assets/meshes/3f_sym120/`
3. profile의 `meshAlignXyzRpy`로 palm/finger mesh placement를 calibration한다.
4. P1 protocol, safety confirmation, UI gate 및 authority 동작을 final sign-off한다.
5. `v1.0.0` 태그를 생성한다.

현재 이 gate는 Planned이며 `.stl` 파일이나 hardware sign-off가 저장소에 존재하지 않는다.

## Final feature summary

### 4-tab architecture

| Tab | 구현 상태 | 주요 기능 |
| --- | --- | --- |
| Control & Twin | Completed | profile/preset/pose control, 3D twin, PID/RAW/IDLE, E-STOP/arm gating |
| Layout Lab | Completed | base pose/joint limit edit, interference/workspace/grasp, A/B snapshot, JSON export |
| Calibration & Tune | Planned | sensor inspect, 4-point LUT, JOG/NUDGE/DIR, CAL/Tune/SGZERO save |
| Graph & CLI | Planned | uPlot realtime graph, ring buffer, CSV, guarded RawCLI |

### Hand profiles

| Profile | Type | Node | Clearance | 주요 범위 |
| --- | --- | --- | --- | --- |
| `3f_human` | asymmetric human/thumb opposed | F1 Thumb, F2 Index, F3 Middle | `22 mm` | F1 SG90 `-10..90°`, F2/F3 SG90 `-25..25°` |
| `3f_sym120` | 120-degree symmetric | F1/F2/F3 symmetric | `22 mm` | symmetric SG90 ranges |

공통 링크와 관절:

| 항목 | 값 |
| --- | --- |
| Coordinate | `rhs_z_up_mm` |
| Root hierarchy | `World -> Wrist -> Palm -> Fingers` |
| SG90 -> MCP | `44.5424 mm` |
| MCP -> PIP | `44 mm` |
| PIP -> DIP | `26 mm` |
| DIP -> Tip | `23.1457 mm` |
| MCP | `0..90°` |
| PIP | `0..115°` |
| DIP | PIP-DIP four-bar coupling |
| Wrist | 0-DOF architecture |

### Technical parameters

| 항목 | 값 |
| --- | --- |
| Serial | `115200 8N1` |
| Telemetry | `100 ms`, `10 Hz` |
| P2 POS/RAW flush | `100 ms` |
| CAL JOG stream | `70 ms` |
| NUDGE | `15..120 ms` |
| Host tune timeout | `2000 ms` |
| SAVE timeout | `3000 ms` |
| CAL timeout | `800 ms` |
| CAL SAVE timeout | `2500 ms` |
| SGZERO -> SAVE overall timeout | `4000 ms` |
| STOP host timeout | `2000 ms` |
| Node identity | `1..5` dynamic `Map` |

## Safety and architecture invariants

### Single UI-to-hardware facade

```text
UI
  -> HardwareSession / HardwareActions
  -> CommandArbiter
  -> ITransport
  -> WebSerialTransport 또는 MockHandTransport
```

- UI tab은 `CommandArbiter` 또는 `ITransport`를 직접 import하지 않는다.
- 모든 Arbiter call은 `HardwareSession.act()`의 `async try-await-catch` 경로로 실행한다.
- transport의 `onLine()`와 store ingest는 Arbiter에 한 번만 연결한다.
- UI tab은 duplicate `transport.onLine()` subscription을 만들지 않는다.
- `NodeStore`는 `NodeId (1..5)`를 key로 하는 dynamic `Map`이다.

### Authority and arm state

- `OBSERVE_ONLY`에서는 global E-STOP이 항상 active이다.
- `OBSERVE_ONLY`는 새 motion을 막고 buffered/unsent local write를 제거하며, read-only allowlist만 허용한다.
- serial reconnect는 항상 `DISARMED`이다.
- ARM은 명시적 opt-in이다. transport write 성공이 motion arm 또는 confirmation을 의미하지 않는다.

`DISARM`과 physical `STOP`은 서로 다르다.

- `disarmMotion()`은 새 UI command와 buffered motion을 차단할 뿐이다.
- 이 호출은 physical `STOP`을 송출하거나 물리적 halt/STBY=LOW를 확인하지 않는다.
- physical stop confirmation은 오직 matching `@TUNE ... cmd=STOP result=ACK`이다.
- Emergency stop UI는 local latch와 동시에 Arbiter STOP을 전송한다.

### JOG safety lifecycle

CAL JOG는 Arbiter의 `70 ms` refresh를 재사용하며 UI에 별도 `setInterval`을 만들지 않는다.

다음 이벤트가 발생하면 JOG를 즉시 release하고 pending sequence를 취소한다.

- `pointerup`
- `pointerleave`
- `pointercancel`
- `touchcancel`
- `blur`
- `visibilitychange`
- `Esc`
- tab-node-axis switch
- `disconnect`
- `DISARM`
- E-STOP
- authority change

### Layout Lab isolation

- Layout Lab과 analysis worker는 communication/arbiter module을 import하지 않는다.
- draft profile, preview pose, snapshot은 local in-memory state이다.
- interference/workspace/grasp 분석은 hardware에 전송되지 않는다.

## Hardware bring-up workflow (`v1.1.3` + Stage 4)

아래 순서는 motor disconnected sensor inspect에서 시작해 N20 연결과 calibration/tune까지 진행한다.

### Phase 1: Motor-Disconnected Sensor Inspect

1. Studio에서 firmware `v1.1.3` pair를 확인하고 Web Serial로 hub에 연결한다.
2. 모터 전원이 해제된 상태에서 `ARMED`를 선택하고 Motion Locked를 유지한다.
3. 대상 node에 대해 `CAL ENTER <id> A` 또는 `CAL ENTER <id> B`를 전송한다.
4. `SENS_A_OK`/`SENS_B_OK`를 확인한다.
5. 100 ms `@CAL` stream을 관찰하고 `bx`, `by`, `bz`가 유효한지 확인한다.
6. 더미 sensor값이나 임의 값으로 calibration을 진행하지 않는다.
7. `CAL EXIT <id>`를 전송한다.
8. 성공 확인을 받지 않고 종료하거나 dummy LUT를 NVS에 저장하지 않는다.

### Phase 2-A: SG90 `0°` Neutral Horn Alignment

> [!WARNING]
> `RAW <id> 0 0`(`N20 ZERO`)은 N20 A/B PWM만 `0`으로 만든다. **SG90 target이나 neutral 위치를 설정, 이동, 검증하지 않으므로** neutral 정렬 명령으로 사용하지 않는다.

1. N20 모터 전원을 분리한 상태로 시작한다. `STBY`는 firmware가 제어하며 N20 축에 0이 아닌 PWM이 출력되면 HIGH가 되므로, `STBY=LOW`를 전원 분리 대신으로 간주하지 않는다.
2. SG90이 실제로 구동 중이어야 한다: `FAILSAFE`가 없는 `PID` 또는 `RAW` mode(`SG90 Ready`).
3. relative target `sg90_deg = 0`을 보낸다. 예: `POS <id> 0 <mcp_deg> <pip_deg>` (Studio에서는 해당 finger의 SG90 값을 `0`으로 설정). 아래가 이때의 물리 neutral이다.

| Finger | physical neutral |
| --- | --- |
| F1 | `50°` |
| F2 | `90°` |
| F3 | `90°` |

4. SG90 horn을 물리 neutral에 맞춘다.
5. `STOP ALL`을 보내고 confirmed(`@TUNE ... cmd=STOP result=ACK`)를 확인한다.
6. 확인 후에만 N20 전원을 연결한다.

### Phase 2-B: 4-Point LUT and tuning

1. 대상 node에 `CAL ENTER <id> <A|B>`를 전송한다.
2. low-PWM `NUDGE`로 작은 움직임만 확인한다.
3. inline `DIR` check로 motor/sensor sign을 검증한다.
4. `CAL JOG` 또는 NUDGE를 사용해 각 point를 천천히 접근한다.
5. axis별 지정 angle에서 `CAL CAP`을 수행한다.
   - MCP: `0°`, `30°`, `60°`, `90°`
   - PIP: `0°`, `45°`, `90°`, `115°`
6. 네 point를 모두 capture한 뒤 `CAL SAVE <id> <A|B>`를 전송한다.
7. 응답의 `mask=0x0F`와 `CAL_OK`를 확인한다.
8. `CAL EXIT <id>`로 calibration mode를 종료한다.
9. `CAL EXIT`에서 `CAL_OK`를 확인한다.
10. 필요 시 `SGZERO <id> <offset>`를 전송하고 ACK를 받은 뒤 `SAVE <id>`를 전송한다.
11. 마지막으로 axis별 `PID`, `PWM`, `LIM`, `STALL`을 tuning하고 `SAVE`로 persistent configuration을 저장한다.

## Project directory structure

```text
robot_hand_studio/
├─ docs/
│  └─ protocol_p1_contract.md
├─ public/
│  └─ assets/
│     ├─ profiles/
│     │  ├─ 3f_human.json
│     │  └─ 3f_sym120.json
│     └─ meshes/
│        ├─ common/.gitkeep
│        ├─ 3f_human/.gitkeep
│        └─ 3f_sym120/.gitkeep
├─ src/
│  ├─ analysis/
│  │  ├─ graspAnalyzer.ts
│  │  ├─ graspTasks.ts
│  │  ├─ graspWorker.ts
│  │  └─ graspWorkerClient.ts
│  ├─ core/
│  │  ├─ auxSensorStore.ts
│  │  ├─ interpolator.ts
│  │  ├─ kinematics.ts
│  │  ├─ linkage.ts
│  │  ├─ nodeStore.ts
│  │  ├─ poseEngine.ts
│  │  └─ profileSchema.ts
│  ├─ protocol/
│  │  ├─ arbiter.ts
│  │  ├─ parser.ts
│  │  └─ types.ts
│  ├─ transport/
│  │  ├─ mockHand.ts
│  │  ├─ types.ts
│  │  └─ webSerial.ts
│  ├─ ui/
│  │  ├─ AppShell.ts
│  │  ├─ Calibration.ts        # Stage 4 placeholder
│  │  ├─ RealtimeGraph.ts      # Stage 4 placeholder
│  │  ├─ RawCLI.ts             # Stage 4 placeholder
│  │  ├─ LayoutLab.ts
│  │  ├─ hardwareSession.ts
│  │  ├─ uiGating.ts
│  │  └─ ...
│  ├─ viewer/
│  │  ├─ handRig.ts
│  │  ├─ handViewer.ts
│  │  ├─ meshLoader.ts
│  │  └─ statusColors.ts
│  ├─ main.ts
│  └─ style.css
├─ tests/
├─ package.json
└─ README.md
```

`.gitkeep`은 placeholder이다. 현재 `public/assets/meshes/3f_human/`와 `public/assets/meshes/3f_sym120/`에는 실제 `.stl`이 없으며, Stage 4 이후의 release gate에서 Fusion 360 mesh를 추가한다.

## Local development

### Requirements

- Node.js와 npm
- Chrome 또는 Edge
- Web Serial API를 사용할 경우 HTTPS 또는 `localhost`
- Windows PowerShell에서는 npm 실행에 `npm.cmd` 사용 가능

예:

```powershell
npm.cmd install
npm.cmd run dev
```

### Verified npm scripts

| Script | 명령 | 용도 |
| --- | --- | --- |
| `dev` | `vite` | development server 실행 |
| `build` | `tsc --noEmit && vite build` | typecheck와 production build |
| `preview` | `vite preview` | production build preview |
| `test` | `vitest run` | test suite 한 번 실행 |
| `test:watch` | `vitest` | test watch mode |
| `typecheck` | `tsc --noEmit` | TypeScript typecheck |

PowerShell에서는 위 명령을 `npm.cmd run dev`, `npm.cmd run typecheck`, `npm.cmd test`, `npm.cmd run build` 또는 `npm.cmd run preview`처럼 실행할 수 있다.

로컬 개발은 기본적으로 Mock Hand를 사용하므로 실제 Web Serial hardware 없이도 UI와 P1 mock behavior를 검증할 수 있다. 실제 hardware 연결은 browser Web Serial API가 지원되는 Chrome/Edge 환경에서 수행한다.
